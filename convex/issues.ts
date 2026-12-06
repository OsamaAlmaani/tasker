import { defineMutation } from './lib/definitions'
import { ConvexError, v } from 'convex/values'
import { internal } from './_generated/api'
import { mutation, query } from './_generated/server'
import type { Doc, Id } from './_generated/dataModel'
import type { MutationCtx } from './_generated/server'
import {
  issueChecklistItemValidator,
  issuePriorityValidator,
  issueStatusValidator,
  type IssueChecklistItem,
} from './constants'
import {
  isAdmin,
  requireIssueViewAccess,
  requireIssueWriteAccess,
  requireProjectIssueDeleteAccess,
  requireProjectViewAccess,
  requireProjectWriteAccess,
} from './lib/auth'
import { createActivity } from './lib/activity'
import { queueReviewThreadSync } from './lib/githubReviewSync'
import { shouldNotifyAssigneeChange } from './lib/notifications'
import { matchesIssueFilters, matchesIssueSearch, validateDateFilters } from './lib/issueFilters'
import { buildDescriptionFields, descriptionDocValidator, type DescriptionDoc } from './lib/issueDescriptions'
import {
  ensureProjectCustomFieldsExist,
  normalizeIssueCustomFieldValues,
} from './lib/projectCustomFields'
import { ensureProjectLabelsExist } from './lib/projectLabels'
import {
  getIssueChecklistProgress,
  normalizeIssueChecklistItems,
} from './lib/issueChecklists'
import {
  ensureProjectStatusExists,
  normalizeProject,
  normalizeProjectStatuses,
} from './lib/projectStatuses'

function buildSearchText(title: string, description?: string) {
  return `${title} ${description ?? ''}`.trim().toLowerCase()
}

function prepareDescription(description?: string, descriptionDoc?: unknown) {
  try {
    return buildDescriptionFields(description, descriptionDoc)
  } catch (error) {
    throw new ConvexError({ code: 'VALIDATION_ERROR', message: (error as Error).message })
  }
}

function normalizeIssueLabels(labels: string[]) {
  return [...new Set(labels.map((label) => label.trim()).filter(Boolean))]
}

function validateIssueDates(startDate?: number | null, dueDate?: number | null) {
  for (const date of [startDate, dueDate]) {
    if (date != null && !Number.isFinite(new Date(date).getTime())) {
      throw new ConvexError({
        code: 'VALIDATION_ERROR',
        message: 'Task dates must be valid dates.',
      })
    }
  }
  if (
    startDate != null && dueDate != null &&
    Math.floor(startDate / 86_400_000) > Math.floor(dueDate / 86_400_000)
  ) {
    throw new ConvexError({
      code: 'VALIDATION_ERROR',
      message: 'Start date cannot be after due date.',
    })
  }
}

type IssueUpdateChanges = {
  title?: string
  description?: string
  descriptionDoc?: DescriptionDoc | null
  status?: Doc<'issues'>['status']
  priority?: Doc<'issues'>['priority']
  assigneeId?: Id<'users'> | null
  listId?: Id<'issueLists'> | null
  parentIssueId?: Id<'issues'> | null
  cascadeDescendantsToDone?: boolean
  labels?: string[]
  checklistItems?: IssueChecklistItem[]
  customFieldValues?: Record<string, string | number | boolean>
  startDate?: number | null
  dueDate?: number | null
  archived?: boolean
}

type IssueProgress = {
  childIssueCount: number
  completedChildIssueCount: number
  childCompletionRate: number
  hasChildren: boolean
  checklistItems: IssueChecklistItem[]
  checklistItemCount: number
  completedChecklistItemCount: number
  checklistCompletionRate: number
  hasChecklist: boolean
}

function buildIssueProgressMap(issues: Doc<'issues'>[]) {
  const childrenByParent = new Map<string, Doc<'issues'>[]>()

  for (const issue of issues) {
    if (!issue.parentIssueId) {
      continue
    }

    const siblings = childrenByParent.get(issue.parentIssueId) ?? []
    siblings.push(issue)
    childrenByParent.set(issue.parentIssueId, siblings)
  }

  const progressByIssueId = new Map<string, IssueProgress>()
  for (const issue of issues) {
    const childIssues = childrenByParent.get(issue._id) ?? []
    const completedChildIssueCount = childIssues.filter(
      (childIssue) => childIssue.status === 'done',
    ).length

    progressByIssueId.set(issue._id, {
      childIssueCount: childIssues.length,
      completedChildIssueCount,
      childCompletionRate: childIssues.length
        ? completedChildIssueCount / childIssues.length
        : 0,
      hasChildren: childIssues.length > 0,
      ...getIssueChecklistProgress(issue.checklistItems),
    })
  }

  return progressByIssueId
}

function decorateIssueWithProgress(
  issue: Doc<'issues'>,
  progressByIssueId: Map<string, IssueProgress>,
) {
  return {
    ...issue,
    ...(progressByIssueId.get(issue._id) ?? {
      childIssueCount: 0,
      completedChildIssueCount: 0,
      childCompletionRate: 0,
      hasChildren: false,
      ...getIssueChecklistProgress(issue.checklistItems),
    }),
  }
}

async function ensureAssigneeAllowed(
  ctx: MutationCtx,
  projectId: Id<'projects'>,
  assigneeId: Id<'users'>,
) {
  const assignee = await ctx.db.get(assigneeId)
  if (!assignee || !assignee.isActive) {
    throw new ConvexError({
      code: 'VALIDATION_ERROR',
      message: 'Assignee not found or inactive.',
    })
  }

  if (isAdmin(assignee.globalRole)) {
    return assignee
  }

  const membership = await ctx.db
    .query('projectMembers')
    .withIndex('by_projectId_userId', (q) =>
      q.eq('projectId', projectId).eq('userId', assigneeId),
    )
    .unique()

  if (!membership) {
    throw new ConvexError({
      code: 'VALIDATION_ERROR',
      message: 'Assignee must be a member of this project.',
    })
  }

  return assignee
}

async function ensureIssueListBelongsToProject(
  ctx: MutationCtx,
  projectId: Id<'projects'>,
  listId: Id<'issueLists'>,
) {
  const issueList = await ctx.db.get(listId)
  if (!issueList || issueList.projectId !== projectId) {
    throw new ConvexError({
      code: 'VALIDATION_ERROR',
      message: 'Issue list not found in this project.',
    })
  }

  return issueList
}

async function ensureParentIssueBelongsToProject(
  ctx: MutationCtx,
  projectId: Id<'projects'>,
  parentIssueId: Id<'issues'>,
) {
  const parentIssue = await ctx.db.get(parentIssueId)
  if (
    !parentIssue ||
    parentIssue.projectId !== projectId ||
    parentIssue.deletedAt ||
    parentIssue.archived
  ) {
    throw new ConvexError({
      code: 'VALIDATION_ERROR',
      message: 'Parent issue not found in this project.',
    })
  }

  if (parentIssue.parentIssueId) {
    throw new ConvexError({
      code: 'VALIDATION_ERROR',
      message: 'Only top-level issues can have sub-issues.',
    })
  }

  return parentIssue
}

async function ensureIssueCanBecomeChild(ctx: MutationCtx, issue: Doc<'issues'>) {
  const childIssues = await ctx.db
    .query('issues')
    .withIndex('by_parentIssueId', (q) => q.eq('parentIssueId', issue._id))
    .collect()

  const hasVisibleChildren = childIssues.some(
    (childIssue) => !childIssue.deletedAt && !childIssue.archived,
  )
  if (hasVisibleChildren) {
    throw new ConvexError({
      code: 'VALIDATION_ERROR',
      message: 'An issue with sub-issues cannot be converted into a child issue.',
    })
  }
}

async function ensureNoIssueCycle(
  ctx: MutationCtx,
  issueId: Id<'issues'>,
  parentIssueId: Id<'issues'>,
) {
  if (issueId === parentIssueId) {
    throw new ConvexError({
      code: 'VALIDATION_ERROR',
      message: 'An issue cannot be its own parent.',
    })
  }

  let cursor: Id<'issues'> | undefined = parentIssueId
  while (cursor) {
    if (cursor === issueId) {
      throw new ConvexError({
        code: 'VALIDATION_ERROR',
        message: 'This parent issue would create a cycle.',
      })
    }

    const currentIssue: Doc<'issues'> | null = await ctx.db.get(cursor)
    cursor = currentIssue?.parentIssueId
  }
}

// Returns the roots and their non-deleted descendants, breadth first.
// By default it walks the parent index, reading only the tree itself: callers
// that run once per task (bulk status updates) would otherwise reload the whole
// project each time and exceed Convex's per-function read limit. Pass
// `scanProject` when there are many roots, so the project is read once instead
// of issuing one index query per task.
async function collectIssueDescendants(
  ctx: MutationCtx,
  projectId: Id<'projects'>,
  rootIssueIds: Id<'issues'>[],
  { scanProject = false }: { scanProject?: boolean } = {},
) {
  let childrenOf: (issueId: Id<'issues'>) => Promise<Id<'issues'>[]>
  if (scanProject) {
    const issues = await ctx.db
      .query('issues')
      .withIndex('by_projectId', (q) => q.eq('projectId', projectId))
      .collect()
    const childrenByParent = new Map<string, Id<'issues'>[]>()
    for (const issue of issues) {
      if (!issue.parentIssueId || issue.deletedAt) {
        continue
      }
      const siblings = childrenByParent.get(issue.parentIssueId) ?? []
      siblings.push(issue._id)
      childrenByParent.set(issue.parentIssueId, siblings)
    }
    childrenOf = async (issueId) => childrenByParent.get(issueId) ?? []
  } else {
    childrenOf = async (issueId) =>
      (
        await ctx.db
          .query('issues')
          .withIndex('by_projectId_parentIssueId', (q) =>
            q.eq('projectId', projectId).eq('parentIssueId', issueId),
          )
          .collect()
      )
        .filter((child) => !child.deletedAt)
        .map((child) => child._id)
  }

  const issueIds: Id<'issues'>[] = []
  const queue: Id<'issues'>[] = [...rootIssueIds]
  const visited = new Set<string>()

  while (queue.length) {
    const currentIssueId = queue.shift()
    if (!currentIssueId || visited.has(currentIssueId)) {
      continue
    }

    visited.add(currentIssueId)
    issueIds.push(currentIssueId)
    queue.push(...(await childrenOf(currentIssueId)))
  }

  return issueIds
}

async function getVisibleIssueDescendants(
  ctx: MutationCtx,
  projectId: Id<'projects'>,
  rootIssueId: Id<'issues'>,
) {
  const descendantIds = await collectIssueDescendants(ctx, projectId, [rootIssueId])
  const descendants = (
    await Promise.all(descendantIds.map((issueId) => ctx.db.get(issueId)))
  ).filter((issue): issue is Doc<'issues'> => Boolean(issue))

  return descendants.filter((issue) => !issue.deletedAt && !issue.archived)
}

async function getVisibleIssueAncestors(
  ctx: MutationCtx,
  issue: Doc<'issues'>,
) {
  const ancestors: Doc<'issues'>[] = []
  let cursor = issue.parentIssueId

  while (cursor) {
    const parentIssue = await ctx.db.get(cursor)
    if (!parentIssue || parentIssue.deletedAt || parentIssue.archived) {
      break
    }

    ancestors.push(parentIssue)
    cursor = parentIssue.parentIssueId
  }

  return ancestors
}

function getIssueSelectionDepth(
  issueId: Id<'issues'>,
  issueById: Map<Id<'issues'>, Doc<'issues'>>,
  depthByIssueId: Map<Id<'issues'>, number>,
): number {
  const cachedDepth = depthByIssueId.get(issueId)
  if (cachedDepth !== undefined) {
    return cachedDepth
  }

  const issue = issueById.get(issueId)
  if (!issue?.parentIssueId || !issueById.has(issue.parentIssueId)) {
    depthByIssueId.set(issueId, 0)
    return 0
  }

  const depth =
    getIssueSelectionDepth(issue.parentIssueId, issueById, depthByIssueId) + 1
  depthByIssueId.set(issueId, depth)
  return depth
}

// Shared transaction helper. Callers must enforce issue write access first.
export async function applyIssueUpdate(
  ctx: MutationCtx,
  {
    issue,
    user,
    changes,
    now = Date.now(),
  }: {
    issue: Doc<'issues'>
    user: Doc<'users'>
    changes: IssueUpdateChanges
    now?: number
  },
) {
  const project = await ctx.db.get(issue.projectId)
  if (!project) {
    throw new ConvexError({
      code: 'NOT_FOUND',
      message: 'Project not found.',
    })
  }

  const patch: Record<string, unknown> = {
    updatedAt: now,
  }
  let nextParentIssue:
    | Doc<'issues'>
    | null
    | undefined = changes.parentIssueId !== undefined ? null : undefined

  if (changes.title !== undefined) {
    patch.title = changes.title.trim()
  }
  if (changes.description !== undefined || changes.descriptionDoc !== undefined) {
    Object.assign(patch, prepareDescription(changes.description ?? issue.description, changes.descriptionDoc))
  }
  // Sub-tasks completed together with this task, for review thread sync.
  let cascadedToDone: Id<'issues'>[] = []
  if (changes.status !== undefined) {
    if (!ensureProjectStatusExists(project, changes.status)) {
      throw new ConvexError({
        code: 'VALIDATION_ERROR',
        message: 'This status does not belong to the current project.',
      })
    }

    if (changes.status === 'done') {
      const visibleDescendants = await getVisibleIssueDescendants(
        ctx,
        issue.projectId,
        issue._id,
      )
      const unfinishedDescendants = visibleDescendants.filter(
        (descendant) => descendant._id !== issue._id && descendant.status !== 'done',
      )

      if (
        unfinishedDescendants.length > 0 &&
        !changes.cascadeDescendantsToDone
      ) {
        throw new ConvexError({
          code: 'VALIDATION_ERROR',
          message:
            'This issue has unfinished sub-issues. Confirm to mark all descendants as done.',
        })
      }

      if (changes.cascadeDescendantsToDone) {
        await Promise.all(
          unfinishedDescendants.map((descendant) =>
            ctx.db.patch(descendant._id, {
              status: 'done',
              completedAt: now,
              updatedAt: now,
            }),
          ),
        )
        cascadedToDone = unfinishedDescendants.map((descendant) => descendant._id)
      }
    } else {
      const visibleAncestors = await getVisibleIssueAncestors(ctx, issue)
      const doneAncestor = visibleAncestors.find(
        (ancestor) => ancestor.status === 'done',
      )

      if (doneAncestor) {
        throw new ConvexError({
          code: 'VALIDATION_ERROR',
          message: `Cannot move this sub-issue out of done while parent issue #${doneAncestor.issueNumber} is still done. Reopen the parent first.`,
        })
      }
    }

    patch.status = changes.status
    patch.completedAt = changes.status === 'done' ? now : undefined
  }
  if (changes.priority !== undefined) {
    patch.priority = changes.priority
  }
  if (changes.assigneeId !== undefined) {
    if (changes.assigneeId) {
      await ensureAssigneeAllowed(ctx, issue.projectId, changes.assigneeId)
    }
    patch.assigneeId = changes.assigneeId ?? undefined
  }
  if (changes.listId !== undefined) {
    if (issue.parentIssueId) {
      const parentIssue = await ensureParentIssueBelongsToProject(
        ctx,
        issue.projectId,
        issue.parentIssueId,
      )

      if (changes.listId !== parentIssue.listId) {
        throw new ConvexError({
          code: 'VALIDATION_ERROR',
          message: 'Sub-tasks always inherit their parent task list.',
        })
      }
    } else if (changes.listId) {
      await ensureIssueListBelongsToProject(ctx, issue.projectId, changes.listId)
    }
    patch.listId = changes.listId ?? undefined
  }
  if (changes.parentIssueId !== undefined) {
    if (changes.parentIssueId) {
      nextParentIssue = await ensureParentIssueBelongsToProject(
        ctx,
        issue.projectId,
        changes.parentIssueId,
      )
      await ensureNoIssueCycle(ctx, issue._id, changes.parentIssueId)
      await ensureIssueCanBecomeChild(ctx, issue)
      patch.listId = nextParentIssue.listId
    }
    patch.parentIssueId = changes.parentIssueId ?? undefined
  }
  if (changes.labels !== undefined) {
    const nextLabels = normalizeIssueLabels(changes.labels)
    if (!ensureProjectLabelsExist(project, nextLabels)) {
      throw new ConvexError({
        code: 'VALIDATION_ERROR',
        message: 'One or more labels do not belong to the current project.',
      })
    }
    patch.labels = nextLabels
  }
  if (changes.checklistItems !== undefined) {
    patch.checklistItems = normalizeIssueChecklistItems(changes.checklistItems)
  }

  if (changes.customFieldValues !== undefined) {
    if (
      !ensureProjectCustomFieldsExist(
        project,
        Object.keys(changes.customFieldValues),
      )
    ) {
      throw new ConvexError({
        code: 'VALIDATION_ERROR',
        message: 'One or more custom fields do not belong to the current project.',
      })
    }

    try {
      patch.customFieldValues = normalizeIssueCustomFieldValues(
        project.customFields,
        changes.customFieldValues,
      )
    } catch (error) {
      throw new ConvexError({
        code: 'VALIDATION_ERROR',
        message:
          error instanceof Error
            ? error.message
            : 'One or more custom field values are invalid.',
      })
    }
  }
  if (changes.startDate !== undefined || changes.dueDate !== undefined) {
    validateIssueDates(
      changes.startDate === undefined ? issue.startDate : changes.startDate,
      changes.dueDate === undefined ? issue.dueDate : changes.dueDate,
    )
  }
  if (changes.startDate !== undefined) {
    patch.startDate = changes.startDate ?? undefined
  }
  if (changes.dueDate !== undefined) {
    patch.dueDate = changes.dueDate ?? undefined
  }
  if (changes.archived !== undefined) {
    patch.archived = changes.archived
  }

  const nextTitle = (patch.title as string | undefined) ?? issue.title
  const nextDescription =
    (patch.description as string | undefined) ?? issue.description
  patch.searchText = buildSearchText(nextTitle, nextDescription)

  await ctx.db.patch(issue._id, patch)

  const nextListId =
    'listId' in patch ? patch.listId as Id<'issueLists'> | undefined : issue.listId
  if (nextListId !== issue.listId) {
    const descendantIds = await collectIssueDescendants(ctx, issue.projectId, [issue._id])
    const descendantIssues = (
      await Promise.all(descendantIds.map((issueId) => ctx.db.get(issueId)))
    ).filter((descendant): descendant is Doc<'issues'> => Boolean(descendant))

    await Promise.all(
      descendantIssues
        .filter((descendant) => descendant._id !== issue._id && !descendant.deletedAt)
        .map((descendant) =>
          ctx.db.patch(descendant._id, {
            listId: nextListId,
            updatedAt: now,
          }),
        ),
    )
  }

  await ctx.db.patch(issue.projectId, {
    updatedAt: now,
  })

  await createActivity(ctx, {
    actorId: user._id,
    projectId: issue.projectId,
    issueId: issue._id,
    entityType: 'issue',
    entityId: issue._id,
    action: 'issue.updated',
    metadata: {
      changedFields: Object.keys(patch),
    },
  })

  if (changes.status !== undefined && changes.status !== issue.status) {
    await createActivity(ctx, {
      actorId: user._id,
      projectId: issue.projectId,
      issueId: issue._id,
      entityType: 'issue',
      entityId: issue._id,
      action: 'issue.status_changed',
      metadata: {
        from: issue.status,
        to: changes.status,
      },
    })
  }

  if (changes.status !== undefined && (changes.status === 'done') !== (issue.status === 'done')) {
    await queueReviewThreadSync(ctx, {
      issueIds: [issue._id, ...cascadedToDone],
      done: changes.status === 'done',
      userId: user._id,
    })
  }

  if (changes.priority !== undefined && changes.priority !== issue.priority) {
    await createActivity(ctx, {
      actorId: user._id,
      projectId: issue.projectId,
      issueId: issue._id,
      entityType: 'issue',
      entityId: issue._id,
      action: 'issue.priority_changed',
      metadata: {
        from: issue.priority,
        to: changes.priority,
      },
    })
  }

  if (changes.assigneeId !== undefined && changes.assigneeId !== issue.assigneeId) {
    await createActivity(ctx, {
      actorId: user._id,
      projectId: issue.projectId,
      issueId: issue._id,
      entityType: 'issue',
      entityId: issue._id,
      action: 'issue.assignee_changed',
      metadata: {
        from: issue.assigneeId,
        to: changes.assigneeId,
      },
    })

    if (shouldNotifyAssigneeChange(issue.assigneeId, changes.assigneeId)) {
      await ctx.runMutation(internal.notifications.createAssignmentNotification, {
        recipientUserId: changes.assigneeId as Id<'users'>,
        actorUserId: user._id,
        actorName: user.name,
        projectId: issue.projectId,
        projectKey: project.key,
        projectName: project.name,
        issueId: issue._id,
        issueNumber: issue.issueNumber,
        issueTitle: nextTitle,
      })
    }
  }

  if (changes.listId !== undefined && changes.listId !== issue.listId) {
    await createActivity(ctx, {
      actorId: user._id,
      projectId: issue.projectId,
      issueId: issue._id,
      entityType: 'issue',
      entityId: issue._id,
      action: 'issue.list_changed',
      metadata: {
        from: issue.listId,
        to: changes.listId,
      },
    })
  }

  return await ctx.db.get(issue._id)
}

export const listByProject = query({
  args: {
    projectId: v.id('projects'),
    search: v.optional(v.string()),
    status: v.optional(issueStatusValidator),
    statuses: v.optional(v.array(issueStatusValidator)),
    priority: v.optional(issuePriorityValidator),
    assigneeId: v.optional(v.union(v.id('users'), v.null())),
    startFrom: v.optional(v.string()),
    startTo: v.optional(v.string()),
    dueFrom: v.optional(v.string()),
    dueTo: v.optional(v.string()),
    creatorId: v.optional(v.id('users')),
    listId: v.optional(v.union(v.id('issueLists'), v.null())),
    includeArchived: v.optional(v.boolean()),
    onlyMine: v.optional(v.boolean()),
    sortBy: v.optional(
      v.union(
        v.literal('updated_desc'),
        v.literal('created_desc'),
        v.literal('priority_desc'),
        v.literal('due_asc'),
      ),
    ),
  },
  handler: async (ctx, args) => {
    try {
      validateDateFilters(args)
    } catch (error) {
      throw new ConvexError({ code: 'VALIDATION_ERROR', message: (error as Error).message })
    }
    const project = await ctx.db.get(args.projectId)
    if (!project) {
      return []
    }

    const { user } = await requireProjectViewAccess(ctx, args.projectId)

    const issues = await ctx.db
      .query('issues')
      .withIndex('by_projectId', (q) => q.eq('projectId', args.projectId))
      .collect()

    const progressSourceIssues = issues.filter((issue) => {
      if (issue.deletedAt) {
        return false
      }
      if (!args.includeArchived && issue.archived) {
        return false
      }
      return true
    })
    const progressByIssueId = buildIssueProgressMap(progressSourceIssues)

    const search = args.search?.trim().toLowerCase()

    let rows = issues.filter((issue) => {
      if (!args.includeArchived && issue.archived) {
        return false
      }
      if (issue.deletedAt) {
        return false
      }
      if (args.status && issue.status !== args.status) {
        return false
      }
      if (args.statuses?.length && !args.statuses.includes(issue.status)) {
        return false
      }
      if (args.priority && issue.priority !== args.priority) {
        return false
      }
      if (!matchesIssueFilters(issue, args)) {
        return false
      }
      if (args.creatorId && issue.createdBy !== args.creatorId) {
        return false
      }
      if (args.listId !== undefined) {
        if (args.listId === null && issue.listId !== undefined) {
          return false
        }
        if (args.listId !== null && issue.listId !== args.listId) {
          return false
        }
      }
      if (search && !matchesIssueSearch(issue, search)) {
        return false
      }
      if (args.onlyMine && issue.assigneeId !== user._id) {
        return false
      }
      return true
    })

    switch (args.sortBy ?? 'updated_desc') {
      case 'created_desc':
        rows = rows.sort((a, b) => b.createdAt - a.createdAt)
        break
      case 'priority_desc': {
        const weight = {
          none: 0,
          low: 1,
          medium: 2,
          high: 3,
          urgent: 4,
        }
        rows = rows.sort((a, b) => {
          const diff = weight[b.priority] - weight[a.priority]
          if (diff !== 0) {
            return diff
          }
          return b.updatedAt - a.updatedAt
        })
        break
      }
      case 'due_asc':
        rows = rows.sort((a, b) => {
          const aDue = a.dueDate ?? Number.MAX_SAFE_INTEGER
          const bDue = b.dueDate ?? Number.MAX_SAFE_INTEGER
          if (aDue === bDue) {
            return b.updatedAt - a.updatedAt
          }
          return aDue - bDue
        })
        break
      case 'updated_desc':
      default:
        rows = rows.sort((a, b) => b.updatedAt - a.updatedAt)
        break
    }

    return rows.map((issue) => decorateIssueWithProgress(issue, progressByIssueId))
  },
})

export const getById = query({
  args: {
    issueId: v.id('issues'),
  },
  handler: async (ctx, args) => {
    const issue = await ctx.db.get(args.issueId)
    if (!issue || issue.deletedAt) {
      return null
    }

    const projectExists = await ctx.db.get(issue.projectId)
    if (!projectExists) {
      return null
    }

    const { project } = await requireProjectViewAccess(ctx, issue.projectId)
    const normalizedProject = normalizeProject(project)

    const projectIssues = await ctx.db
      .query('issues')
      .withIndex('by_projectId', (q) => q.eq('projectId', issue.projectId))
      .collect()
    const visibleIssues = projectIssues.filter(
      (projectIssue) => !projectIssue.deletedAt && !projectIssue.archived,
    )
    const progressByIssueId = buildIssueProgressMap(visibleIssues)

    const assignee = issue.assigneeId ? await ctx.db.get(issue.assigneeId) : null
    const reporter = await ctx.db.get(issue.reporterId)
    const creator =
      issue.createdBy === issue.reporterId ? reporter : await ctx.db.get(issue.createdBy)
    const parentIssue =
      issue.parentIssueId && !issue.archived
        ? projectIssues.find(
            (projectIssue) =>
              projectIssue._id === issue.parentIssueId &&
              !projectIssue.deletedAt &&
              !projectIssue.archived,
          ) ?? null
        : null
    const childIssues = (
      await Promise.all(
        visibleIssues
          .filter((projectIssue) => projectIssue.parentIssueId === issue._id)
          .sort((left, right) => left.issueNumber - right.issueNumber)
          .map(async (childIssue) => ({
            issue: decorateIssueWithProgress(childIssue, progressByIssueId),
            assignee: childIssue.assigneeId
              ? await ctx.db.get(childIssue.assigneeId)
              : null,
          })),
      )
    ).filter((row) => row.issue)

    return {
      issue: decorateIssueWithProgress(issue, progressByIssueId),
      project: normalizedProject,
      assignee,
      reporter,
      creator,
      parentIssue: parentIssue
        ? decorateIssueWithProgress(parentIssue, progressByIssueId)
        : null,
      childIssues,
    }
  },
})

export const createDefinition = defineMutation({
  args: {
    projectId: v.id('projects'),
    title: v.string(),
    description: v.optional(v.string()),
    descriptionDoc: v.optional(descriptionDocValidator),
    status: v.optional(issueStatusValidator),
    priority: v.optional(issuePriorityValidator),
    assigneeId: v.optional(v.id('users')),
    listId: v.optional(v.id('issueLists')),
    parentIssueId: v.optional(v.id('issues')),
      labels: v.optional(v.array(v.string())),
      checklistItems: v.optional(v.array(issueChecklistItemValidator)),
      customFieldValues: v.optional(
        v.record(v.string(), v.union(v.string(), v.number(), v.boolean())),
      ),
    startDate: v.optional(v.number()),
    dueDate: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const project = await ctx.db.get(args.projectId)
    if (!project) {
      throw new ConvexError({
        code: 'NOT_FOUND',
        message: 'Project not found.',
      })
    }
    const { user } = await requireProjectWriteAccess(ctx, args.projectId)
    const normalizedProjectStatuses = normalizeProjectStatuses(project.statuses)
    const defaultStatusKey =
      normalizedProjectStatuses.find((status) => status.key === 'todo')?.key ??
      'todo'
    const nextStatus = args.status ?? defaultStatusKey

    if (!ensureProjectStatusExists(project, nextStatus)) {
      throw new ConvexError({
        code: 'VALIDATION_ERROR',
        message: 'This status does not belong to the current project.',
      })
    }

    if (args.assigneeId) {
      await ensureAssigneeAllowed(ctx, args.projectId, args.assigneeId)
    }
    let parentIssue: Doc<'issues'> | null = null
    if (args.parentIssueId) {
      parentIssue = await ensureParentIssueBelongsToProject(
        ctx,
        args.projectId,
        args.parentIssueId,
      )
    } else if (args.listId) {
      await ensureIssueListBelongsToProject(ctx, args.projectId, args.listId)
    }
    const nextLabels = normalizeIssueLabels(args.labels ?? [])
    if (!ensureProjectLabelsExist(project, nextLabels)) {
      throw new ConvexError({
        code: 'VALIDATION_ERROR',
        message: 'One or more labels do not belong to the current project.',
      })
    }

    const nextCustomFieldValues = (() => {
      if (!args.customFieldValues) {
        return {}
      }

      if (
        !ensureProjectCustomFieldsExist(project, Object.keys(args.customFieldValues))
      ) {
        throw new ConvexError({
          code: 'VALIDATION_ERROR',
          message: 'One or more custom fields do not belong to the current project.',
        })
      }

      try {
        return normalizeIssueCustomFieldValues(
          project.customFields,
          args.customFieldValues,
        )
      } catch (error) {
        throw new ConvexError({
          code: 'VALIDATION_ERROR',
          message:
            error instanceof Error
              ? error.message
              : 'One or more custom field values are invalid.',
        })
      }
    })()

    validateIssueDates(args.startDate, args.dueDate)
    const descriptionFields = prepareDescription(args.description, args.descriptionDoc)

    const now = Date.now()
    let counter = await ctx.db
      .query('projectCounters')
      .withIndex('by_projectId', (q) => q.eq('projectId', args.projectId))
      .unique()

    if (!counter) {
      const counterId = await ctx.db.insert('projectCounters', {
        projectId: args.projectId,
        nextIssueNumber: 1,
        updatedAt: now,
      })
      counter = await ctx.db.get(counterId)
    }

    if (!counter) {
      throw new ConvexError({
        code: 'INTERNAL_ERROR',
        message: 'Failed to initialize project issue counter.',
      })
    }

    const issueNumber = counter.nextIssueNumber
    await ctx.db.patch(counter._id, {
      nextIssueNumber: issueNumber + 1,
      updatedAt: now,
    })

    const issueId = await ctx.db.insert('issues', {
      projectId: args.projectId,
      issueNumber,
      title: args.title.trim(),
      ...descriptionFields,
      searchText: buildSearchText(args.title, descriptionFields.description),
      listId: parentIssue?.listId ?? args.listId,
      parentIssueId: args.parentIssueId,
      status: nextStatus,
      priority: args.priority ?? 'none',
      assigneeId: args.assigneeId,
      reporterId: user._id,
      createdBy: user._id,
      labels: nextLabels,
      checklistItems: normalizeIssueChecklistItems(args.checklistItems ?? []),
      customFieldValues: nextCustomFieldValues,
      startDate: args.startDate,
      dueDate: args.dueDate,
      archived: false,
      createdAt: now,
      updatedAt: now,
      completedAt: nextStatus === 'done' ? now : undefined,
    })

    await ctx.db.patch(args.projectId, {
      updatedAt: now,
    })

    await createActivity(ctx, {
      actorId: user._id,
      projectId: args.projectId,
      issueId,
      entityType: 'issue',
      entityId: issueId,
      action: 'issue.created',
      metadata: {
        issueNumber,
        title: args.title,
        parentIssueId: args.parentIssueId,
      },
    })

    if (args.assigneeId) {
      await ctx.runMutation(internal.notifications.createAssignmentNotification, {
        recipientUserId: args.assigneeId,
        actorUserId: user._id,
        actorName: user.name,
        projectId: args.projectId,
        projectKey: project.key,
        projectName: project.name,
        issueId,
        issueNumber,
        issueTitle: args.title.trim(),
      })
    }

    return await ctx.db.get(issueId)
  },
})
export const create = mutation(createDefinition)

export const updateDefinition = defineMutation({
  args: {
    issueId: v.id('issues'),
    title: v.optional(v.string()),
    description: v.optional(v.string()),
    descriptionDoc: v.optional(v.union(descriptionDocValidator, v.null())),
    status: v.optional(issueStatusValidator),
    priority: v.optional(issuePriorityValidator),
    assigneeId: v.optional(v.union(v.id('users'), v.null())),
    listId: v.optional(v.union(v.id('issueLists'), v.null())),
    parentIssueId: v.optional(v.union(v.id('issues'), v.null())),
    cascadeDescendantsToDone: v.optional(v.boolean()),
    labels: v.optional(v.array(v.string())),
    checklistItems: v.optional(v.array(issueChecklistItemValidator)),
    customFieldValues: v.optional(
      v.record(v.string(), v.union(v.string(), v.number(), v.boolean())),
    ),
    startDate: v.optional(v.union(v.number(), v.null())),
    dueDate: v.optional(v.union(v.number(), v.null())),
    archived: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const { issue, user } = await requireIssueWriteAccess(ctx, args.issueId)
    return await applyIssueUpdate(ctx, {
      issue,
      user,
      changes: args,
    })
  },
})
export const update = mutation(updateDefinition)

export const bulkUpdateDefinition = defineMutation({
  args: {
    issueIds: v.array(v.id('issues')),
    status: v.optional(issueStatusValidator),
    priority: v.optional(issuePriorityValidator),
    assigneeId: v.optional(v.union(v.id('users'), v.null())),
    archived: v.optional(v.boolean()),
    cascadeDescendantsToDone: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const uniqueIssueIds = [...new Set(args.issueIds)]
    if (!uniqueIssueIds.length) {
      throw new ConvexError({
        code: 'VALIDATION_ERROR',
        message: 'Select at least one task.',
      })
    }

    if (
      args.status === undefined &&
      args.priority === undefined &&
      args.assigneeId === undefined &&
      args.archived === undefined
    ) {
      throw new ConvexError({
        code: 'VALIDATION_ERROR',
        message: 'Choose at least one bulk action.',
      })
    }

    if (uniqueIssueIds.length > 100) {
      throw new ConvexError({
        code: 'VALIDATION_ERROR',
        message: 'Bulk actions are limited to 100 tasks at a time.',
      })
    }

    const selectedIssues = []
    for (const issueId of uniqueIssueIds) {
      selectedIssues.push(await requireIssueWriteAccess(ctx, issueId))
    }

    const issueById = new Map(
      selectedIssues.map(({ issue }) => [issue._id, issue]),
    )
    const depthByIssueId = new Map<Id<'issues'>, number>()
    const orderedSelections = [...selectedIssues].sort((left, right) => {
      const leftDepth = getIssueSelectionDepth(
        left.issue._id,
        issueById,
        depthByIssueId,
      )
      const rightDepth = getIssueSelectionDepth(
        right.issue._id,
        issueById,
        depthByIssueId,
      )

      if (args.status && args.status !== 'done') {
        return leftDepth - rightDepth
      }

      return rightDepth - leftDepth
    })

    const results = []
    for (const { issue, user } of orderedSelections) {
      results.push(
        await applyIssueUpdate(ctx, {
          issue,
          user,
          changes: {
            status: args.status,
            priority: args.priority,
            assigneeId: args.assigneeId,
            archived: args.archived,
            cascadeDescendantsToDone: args.cascadeDescendantsToDone,
          },
        }),
      )
    }

    return {
      issueIds: uniqueIssueIds,
      updatedIssueCount: results.length,
    }
  },
})
export const bulkUpdate = mutation(bulkUpdateDefinition)

export const removeDefinition = defineMutation({
  args: {
    issueId: v.id('issues'),
  },
  handler: async (ctx, args) => {
    const { issue, user } = await requireIssueWriteAccess(ctx, args.issueId)
    await requireProjectIssueDeleteAccess(ctx, issue.projectId)

    const now = Date.now()
    const issueIdsToDelete = await collectIssueDescendants(
      ctx,
      issue.projectId,
      [args.issueId],
    )

    await Promise.all(
      issueIdsToDelete.map((issueId) =>
        ctx.db.patch(issueId, {
          deletedAt: now,
          archived: true,
          updatedAt: now,
        }),
      ),
    )

    await ctx.db.patch(issue.projectId, {
      updatedAt: now,
    })

    await createActivity(ctx, {
      actorId: user._id,
      projectId: issue.projectId,
      issueId: issue._id,
      entityType: 'issue',
      entityId: issue._id,
      action: 'issue.deleted',
      metadata: {
        issueNumber: issue.issueNumber,
        deletedIssueCount: issueIdsToDelete.length,
      },
    })

    return {
      issueId: issue._id,
      deletedIssueCount: issueIdsToDelete.length,
      deletedAt: now,
    }
  },
})
export const remove = mutation(removeDefinition)

export const bulkRemoveDefinition = defineMutation({
  args: {
    projectId: v.id('projects'),
    issueIds: v.array(v.id('issues')),
  },
  handler: async (ctx, args) => {
    const { user } = await requireProjectIssueDeleteAccess(ctx, args.projectId)
    const uniqueIssueIds = [...new Set(args.issueIds)]
    if (!uniqueIssueIds.length) {
      throw new ConvexError({
        code: 'VALIDATION_ERROR',
        message: 'Select at least one task.',
      })
    }

    const selectedIssues: Doc<'issues'>[] = []
    for (const issueId of uniqueIssueIds) {
      const issue = await ctx.db.get(issueId)
      if (!issue || issue.deletedAt || issue.projectId !== args.projectId) {
        throw new ConvexError({
          code: 'VALIDATION_ERROR',
          message: 'A selected task is no longer available in this project.',
        })
      }
      selectedIssues.push(issue)
    }

    const issueIdsToDelete = await collectIssueDescendants(
      ctx,
      args.projectId,
      uniqueIssueIds,
      { scanProject: true },
    )
    const now = Date.now()

    await Promise.all(
      issueIdsToDelete.map((issueId) =>
        ctx.db.patch(issueId, {
          deletedAt: now,
          archived: true,
          updatedAt: now,
        }),
      ),
    )
    await ctx.db.patch(args.projectId, { updatedAt: now })

    for (const issue of selectedIssues) {
      await createActivity(ctx, {
        actorId: user._id,
        projectId: args.projectId,
        issueId: issue._id,
        entityType: 'issue',
        entityId: issue._id,
        action: 'issue.deleted',
        metadata: { issueNumber: issue.issueNumber, bulk: true },
      })
    }

    return { deletedIssueCount: issueIdsToDelete.length, deletedAt: now }
  },
})
export const bulkRemove = mutation(bulkRemoveDefinition)

export const activity = query({
  args: {
    issueId: v.id('issues'),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const issue = await ctx.db.get(args.issueId)
    if (!issue || issue.deletedAt) {
      return []
    }

    await requireIssueViewAccess(ctx, args.issueId)

    return await ctx.db
      .query('activities')
      .withIndex('by_issueId', (q) => q.eq('issueId', args.issueId))
      .order('desc')
      .take(Math.min(args.limit ?? 50, 200))
  },
})
