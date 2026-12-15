import {
  NOTE_KINDS, TASK_COLUMNS, TASK_PRIORITIES, TEAM_ROLES,
  type ActivityEvent, type ActivityKind, type Actor, type NoteKind, type TaskColumn, type TaskPriority,
  type RosterMember, type TeamComment, type TeamDecision, type TeamOp, type TeamTask, type TileRef, type Workspace,
  type WorkspaceNote, type WorkspacePhase, type WorkspaceRepo,
} from '@tring/shared/team'
import { DEFAULT_TEAM_ROSTER, rosterRoles } from '@tring/shared/workflow'
import { findMember, memberLabel, memberName, memberOfTile, nextMemberId, pickName, seatRoster } from './roster.ts'

/**
 * The Super-Orchestrator board: workspaces, their tasks, comments, decisions
 * and memory notes, changed one operation at a time.
 *
 * Pure: every operation takes the state, who is acting and the clock, and
 * hands back a new state plus the activity it caused. Nothing here reads a
 * terminal or a transcript — a task moves only because an Actor moved it.
 */

/** What team.json holds. */
export interface BoardState {
  workspaces: Workspace[]
  tasks: TeamTask[]
  comments: TeamComment[]
  decisions: TeamDecision[]
  notes: Record<string, WorkspaceNote[]>
  /** Newest first. */
  activity: ActivityEvent[]
}

export const ACTIVITY_CAP = 2000
export const DEFAULT_MAX_AGENTS = 4
export const MAX_AGENTS_LIMIT = 16
const TITLE_MAX = 200
const ROLE_MAX = 40
const TEXT_MAX = 20_000

export function emptyBoard(): BoardState {
  return { workspaces: [], tasks: [], comments: [], decisions: [], notes: {}, activity: [] }
}

/** A plan's task, as the orchestrator proposes it. */
export interface PlannedTask {
  title: string
  description?: string
  priority?: TaskPriority
  role?: string | null
  /** The roster member suggested to take it, by name. */
  member?: string | null
}

/** What the agents' and orchestrator's tools do beyond the user's TeamOps. */
export type AgentOp =
  | { op: 'claimTask'; taskId: string }
  | { op: 'reportProgress'; taskId: string; note: string; percent?: number | null }
  | { op: 'requestDecision'; workspaceId: string; taskId?: string | null; question: string; options?: string[]; context?: string }
  | { op: 'withdrawDecision'; decisionId: string }
  | { op: 'handover'; taskId: string; summary: string; toRole?: string | null }
  | { op: 'proposePlan'; workspaceId: string; tasks: PlannedTask[] }
  | { op: 'startWorkspace'; name: string; projectId: string | null; brief: string; ticketKey?: string | null; repos?: WorkspaceRepo[]; maxAgents?: number }
  /** tring itself: a commit, a branch change, an agent exiting. */
  | { op: 'logActivity'; workspaceId: string | null; kind: ActivityKind; text: string; taskId?: string; sessionId?: string }
  /** A decision's answer was typed into the asking tile (deliver.ts). */
  | { op: 'markDelivered'; decisionId: string }
  /** A tile's Claude conversation is known now (SessionStart): its seat and tasks know it by it from here on. */
  | { op: 'noteClaude'; sessionId: string; claude: string }
  /** The orchestrator opened this tile for the workspace (assign_task): deleting the workspace closes it. */
  | { op: 'spawnedTile'; workspaceId: string; sessionId: string }

export type BoardOp = TeamOp | AgentOp

/** The ops a screen may send (`team` messages); the rest are the tools' and tring's own. */
export const TEAM_OPS: ReadonlySet<string> = new Set<TeamOp['op']>([
  'createWorkspace', 'updateWorkspace', 'deleteWorkspace', 'attachTile', 'detachTile', 'setRole', 'createTask',
  'updateTask', 'moveTask', 'assignTask', 'deleteTask', 'comment', 'answerDecision', 'addNote', 'approvePlan', 'dismissError',
  'assignMember', 'addMember', 'updateMember', 'removeMember',
])

export interface BoardContext {
  /** A live tile by session id; null when there is none. */
  tile?(sessionId: string): TileRef | null
  /** A discovered workspace not stored yet (derived, ticket): stored the first time something changes it. */
  discovered?(workspaceId: string): Workspace | null
  /** The agent limit a new workspace starts with. */
  maxAgents?: number
  /** The roles a new team's roster starts with (Settings → teamRoster). */
  rosterRoles?: readonly string[]
  /** This tile's agent has exited, or its tile is gone: its tasks can be taken over. */
  gone?(tile: TileRef): boolean
  /** The live tile is one of the workspace's own (Team.memberOf, T10). */
  member?(workspaceId: string, sessionId: string): boolean
}

export interface ApplyResult {
  state: BoardState
  events: ActivityEvent[]
  /** Why nothing changed, in words; the state is then the one passed in. */
  error?: string
  /** The id of what the op created: a workspace, task, comment, decision or note. */
  id?: string
}

class OpError extends Error {}
const fail = (msg: string): never => { throw new OpError(msg) }

/** One `@mention`, its word in group 1. */
export const MENTION = /(?<![\w@.])@([A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*)/g

/** `@tester`, `@slot-3`, `@orchestrator`, `@user`, `@<tile name>`: lower-cased, each once. */
export function parseMentions(text: string): string[] {
  const out = new Set<string>()
  for (const m of text.matchAll(MENTION)) out.add(m[1]!.toLowerCase())
  return [...out]
}

/** An agent holding these tasks still counts against its workspace's limit: it holds none, or one not done. */
export function onUnfinishedWork(held: readonly Pick<TeamTask, 'column'>[]): boolean {
  return !held.length || held.some((t) => t.column !== 'done')
}

/** A task by id, or by its key ("T3", any case) within `workspaceId` when given. */
export function findTask(state: BoardState, ref: string, workspaceId?: string | null): TeamTask | undefined {
  const byId = state.tasks.find((t) => t.id === ref)
  if (byId) return !workspaceId || byId.workspaceId === workspaceId ? byId : undefined
  const key = ref.trim().toUpperCase()
  const hits = state.tasks.filter((t) => t.key === key && (!workspaceId || t.workspaceId === workspaceId))
  return hits.length === 1 ? hits[0] : undefined
}

/** Applies one op. Never throws: an invalid op comes back as `error` with the state unchanged. */
export function apply(
  state: BoardState,
  op: BoardOp,
  actor: Actor,
  now: number,
  newId: () => string,
  ctx: BoardContext = {},
): ApplyResult {
  const d: BoardState = {
    workspaces: state.workspaces.map((w) => ({
      ...w, repos: [...w.repos], tiles: [...w.tiles], detached: [...w.detached], roles: { ...w.roles },
      ...(w.roster ? { roster: w.roster.map((m) => ({ ...m })) } : {}),
      ...(w.spawned ? { spawned: [...w.spawned] } : {}),
    })),
    tasks: state.tasks.map((t) => ({ ...t })),
    // Comments and events are never edited, only added or removed.
    comments: [...state.comments],
    decisions: state.decisions.map((x) => ({ ...x, options: [...x.options] })),
    notes: Object.fromEntries(Object.entries(state.notes).map(([k, v]) => [k, [...v]])),
    activity: state.activity,
  }
  const events: ActivityEvent[] = []
  const log = (workspaceId: string | null, kind: ActivityKind, text: string, extra: { taskId?: string; sessionId?: string } = {}): void => {
    events.push({ id: newId(), workspaceId, at: now, kind, actor, text, ...extra })
  }
  try {
    const id = run(d, op, actor, now, newId, ctx, log)
    d.activity = [...events.slice().reverse(), ...state.activity].slice(0, ACTIVITY_CAP)
    return { state: d, events, ...(id ? { id } : {}) }
  } catch (err) {
    if (err instanceof OpError) return { state, events: [], error: err.message }
    throw err
  }
}

type Log = (workspaceId: string | null, kind: ActivityKind, text: string, extra?: { taskId?: string; sessionId?: string }) => void

function run(d: BoardState, op: BoardOp, actor: Actor, now: number, newId: () => string, ctx: BoardContext, log: Log): string | undefined {
  const ws = (id: unknown): Workspace => {
    if (typeof id !== 'string') return fail('workspaceId is required')
    const have = d.workspaces.find((w) => w.id === id)
    if (have) return have
    const found = ctx.discovered?.(id)
    if (!found) return fail(`no workspace ${id}`)
    // Stored from now on, so what is done to it outlives its tiles.
    const stored = { ...found, repos: [...found.repos], tiles: [...found.tiles], detached: [...found.detached], roles: { ...found.roles } }
    d.workspaces.push(stored)
    return stored
  }
  const task = (id: unknown): TeamTask => {
    if (typeof id !== 'string') return fail('taskId is required')
    return d.tasks.find((t) => t.id === id) ?? fail(`no task ${id}`)
  }
  const tileOf = (sessionId: unknown): TileRef => {
    if (typeof sessionId !== 'string') return fail('sessionId is required')
    return ctx.tile?.(sessionId) ?? fail(`no live tile ${sessionId}`)
  }
  const touch = (w: Workspace): void => { w.updatedAt = now }
  const memberIn = (w: Workspace, id: unknown): RosterMember => {
    if (typeof id !== 'string') return fail('memberId is required')
    return w.roster?.find((m) => m.id === id) ?? fail(`${w.name} has no member ${id}`)
  }
  const nameFor = (w: Workspace, raw: unknown, except: RosterMember | null): string => {
    const n = memberName(String(raw ?? '')) ?? fail('a member name is a letter, then letters, digits, _ or -, at most 24, so an @mention can reach it')
    // "@tester" is the testers; a member called Tester would take their mentions.
    const lower = n.toLowerCase()
    if (TEAM_ROLES.includes(lower) || w.roster?.some((m) => m.role === lower)) return fail(`${n} is a role; give the member a personal name`)
    if (w.roster?.some((m) => m !== except && m.name.toLowerCase() === lower)) return fail(`${w.name} already has a member called ${n}`)
    return n
  }

  switch (op.op) {
    case 'createWorkspace': {
      const w = newWorkspace(newId(), name(op.name), op.projectId ?? null, 'manual', 'active', text(op.brief ?? '', 'brief', true), actor, now, ctx)
      d.workspaces.push(w)
      log(w.id, 'workspace-created', `created workspace ${w.name}`)
      return w.id
    }
    case 'startWorkspace': {
      const w = newWorkspace(newId(), name(op.name), op.projectId ?? null, 'team', 'planning', text(op.brief ?? '', 'brief', true), actor, now, ctx)
      w.ticketKey = op.ticketKey ?? null
      w.repos = (op.repos ?? []).map((r) => ({ ...r }))
      if (op.maxAgents !== undefined) w.maxAgents = agents(op.maxAgents)
      w.roster = seatRoster(w.id, ctx.rosterRoles?.length ? ctx.rosterRoles : rosterRoles(DEFAULT_TEAM_ROSTER))
      // None yet: deleting it closes only what assign_task opens from here on (Team.removalOf).
      w.spawned = []
      d.workspaces.push(w)
      log(w.id, 'workspace-created', `started workspace ${w.name} with ${w.roster.map(memberLabel).join(', ')}`)
      return w.id
    }
    case 'updateWorkspace': {
      const w = ws(op.workspaceId)
      const changed: string[] = []
      if (op.name !== undefined) { w.name = name(op.name); w.renamed = true; changed.push('name') }
      if (op.brief !== undefined) { w.brief = text(op.brief, 'brief', true); changed.push('brief') }
      if (op.phase !== undefined) { w.phase = phase(op.phase); changed.push(`phase ${w.phase}`) }
      if (op.maxAgents !== undefined) { w.maxAgents = agents(op.maxAgents); changed.push(`agent limit ${w.maxAgents}`) }
      if (op.managed !== undefined && (op.managed !== false) !== (w.managed !== false)) {
        w.managed = op.managed !== false
        changed.push(w.managed ? 'the orchestrator manages its team' : 'the orchestrator no longer manages its team')
      }
      if (!changed.length) return fail('nothing to change')
      touch(w)
      log(w.id, 'workspace-updated', `changed ${w.name}: ${changed.join(', ')}`)
      return w.id
    }
    case 'deleteWorkspace': {
      const w = ws(op.workspaceId)
      d.workspaces = d.workspaces.filter((x) => x.id !== w.id)
      d.tasks = d.tasks.filter((t) => t.workspaceId !== w.id)
      d.comments = d.comments.filter((c) => c.workspaceId !== w.id)
      d.decisions = d.decisions.filter((x) => x.workspaceId !== w.id)
      delete d.notes[w.id]
      log(null, 'workspace-deleted', `deleted workspace ${w.name}`)
      return w.id
    }
    case 'attachTile': {
      const w = ws(op.workspaceId)
      const t = tileOf(op.sessionId)
      moveTile(d, w, t)
      touch(w)
      log(w.id, 'workspace-updated', `attached ${tileLabel(t)} to ${w.name}`, { sessionId: op.sessionId })
      return w.id
    }
    case 'detachTile': {
      const w = ws(op.workspaceId)
      const t = tileOf(op.sessionId)
      w.tiles = w.tiles.filter((x) => !sameTile(x, t))
      if (!w.detached.some((x) => sameTile(x, t))) w.detached.push(t)
      touch(w)
      log(w.id, 'workspace-updated', `took ${tileLabel(t)} out of ${w.name}`, { sessionId: op.sessionId })
      return w.id
    }
    case 'setRole': {
      const w = ws(op.workspaceId)
      const t = tileOf(op.sessionId)
      const r = role(op.role)
      const key = `${t.projectId}:${t.slot}`
      if (r) w.roles[key] = r
      else delete w.roles[key]
      touch(w)
      log(w.id, 'workspace-updated', r ? `${tileLabel(t)} is ${r}` : `${tileLabel(t)} has no role`, { sessionId: op.sessionId })
      return w.id
    }
    case 'createTask': {
      const w = ws(op.workspaceId)
      const column = op.column === undefined ? 'backlog' : col(op.column)
      if (column === 'blocked') return fail('a new task cannot start blocked; block it with a reason once it exists')
      const t = newTask(d, w, newId(), { title: op.title, description: op.description, priority: op.priority, role: op.role }, column, actor, now)
      log(w.id, 'task-created', `created ${t.key} ${t.title}`, { taskId: t.id })
      return t.id
    }
    case 'updateTask': {
      const t = task(op.taskId)
      const changed: string[] = []
      if (op.title !== undefined) { t.title = title(op.title); changed.push('title') }
      if (op.description !== undefined) { t.description = text(op.description, 'description', true); changed.push('description') }
      if (op.priority !== undefined) { t.priority = prio(op.priority); changed.push(`priority ${t.priority}`) }
      if (op.role !== undefined) { t.role = role(op.role); changed.push(t.role ? `role ${t.role}` : 'no role') }
      if (op.blockedReason !== undefined) {
        if (t.column !== 'blocked') return fail(`${t.key} is not blocked; move it to blocked with a reason`)
        const why = (op.blockedReason ?? '').trim()
        if (!why) return fail('a blocked task needs a reason')
        t.blockedReason = text(why, 'reason')
        changed.push('reason')
      }
      if (!changed.length) return fail('nothing to change')
      t.updatedAt = now
      log(t.workspaceId, 'task-updated', `${t.key}: ${changed.join(', ')}`, { taskId: t.id })
      return t.id
    }
    case 'moveTask': {
      const t = task(op.taskId)
      const to = col(op.column)
      if (!Number.isInteger(op.index)) return fail('index must be a whole number')
      const from = t.column
      if (to === 'blocked') {
        const why = (op.blockedReason ?? (from === 'blocked' ? t.blockedReason : '') ?? '').trim()
        if (!why) return fail('moving a task to blocked needs a reason')
        t.blockedReason = text(why, 'reason')
      } else {
        t.blockedReason = null
      }
      place(d, t, to, op.index)
      if (to === 'in-progress' && t.startedAt === null) t.startedAt = now
      t.completedAt = to === 'done' ? (from === 'done' ? t.completedAt ?? now : now) : null
      t.updatedAt = now
      log(t.workspaceId, 'task-moved', from === to ? `reordered ${t.key} in ${to}` : `moved ${t.key} ${from} → ${to}${to === 'blocked' ? `: ${t.blockedReason}` : ''}`, { taskId: t.id })
      return t.id
    }
    case 'assignTask': {
      const t = task(op.taskId)
      if (op.sessionId === null) {
        t.assignee = null
        t.member = null
        t.updatedAt = now
        log(t.workspaceId, 'task-assigned', `unassigned ${t.key}`, { taskId: t.id })
        return t.id
      }
      const tile = tileOf(op.sessionId)
      t.assignee = tile
      t.updatedAt = now
      const w = ws(t.workspaceId)
      // Working on a task puts the tile in its workspace.
      moveTile(d, w, tile)
      // A seat runs in the tile the orchestrator opened for it; any other tile holds the task as itself.
      const m = op.memberId !== undefined ? memberIn(w, op.memberId) : memberOfTile(w.roster, tile)
      if (m && op.memberId !== undefined) {
        // One agent, one member: whoever this tile ran for before, it runs for m now.
        for (const other of w.roster ?? []) if (other !== m && memberOfTile([other], tile)) other.tile = null
        m.tile = tile
      }
      t.member = m?.id ?? null
      log(t.workspaceId, 'task-assigned', `assigned ${t.key} to ${m ? memberLabel(m) : tileLabel(tile)}`, { taskId: t.id, sessionId: op.sessionId })
      return t.id
    }
    case 'assignMember': {
      const t = task(op.taskId)
      const w = ws(t.workspaceId)
      t.updatedAt = now
      if (op.memberId === null) {
        t.member = null
        t.assignee = null
        log(w.id, 'task-assigned', `unassigned ${t.key}`, { taskId: t.id })
        return t.id
      }
      const m = memberIn(w, op.memberId)
      t.member = m.id
      // Its running tile takes it at once; a seat without one waits for the orchestrator to start it.
      const live = m.tile?.sessionId && !ctx.gone?.(m.tile) && ctx.member?.(w.id, m.tile.sessionId) !== false ? m.tile : null
      t.assignee = live
      if (live) moveTile(d, w, live)
      log(w.id, 'task-assigned', `assigned ${t.key} to ${memberLabel(m)}`, { taskId: t.id, ...(live?.sessionId ? { sessionId: live.sessionId } : {}) })
      return t.id
    }
    case 'addMember': {
      const w = ws(op.workspaceId)
      w.roster ??= []
      const r = role(op.role) ?? fail('a member needs a role')
      const m: RosterMember = { id: nextMemberId(w.roster), name: op.name === undefined ? pickName(w.id, w.roster.map((x) => x.name)) : nameFor(w, op.name, null), role: r, tile: null }
      w.roster.push(m)
      touch(w)
      log(w.id, 'workspace-updated', `added ${memberLabel(m)} to ${w.name}'s team`)
      return m.id
    }
    case 'updateMember': {
      const w = ws(op.workspaceId)
      const m = memberIn(w, op.memberId)
      const was = memberLabel(m)
      if (op.name !== undefined) m.name = nameFor(w, op.name, m)
      if (op.role !== undefined) m.role = role(op.role) ?? fail('a member needs a role')
      touch(w)
      log(w.id, 'workspace-updated', `${was} is now ${memberLabel(m)}`)
      return m.id
    }
    case 'removeMember': {
      const w = ws(op.workspaceId)
      const m = memberIn(w, op.memberId)
      const open = d.tasks.filter((t) => t.workspaceId === w.id && t.member === m.id && t.column !== 'done')
      if (open.length) return fail(`${m.name} holds ${open.map((t) => t.key).join(', ')}; reassign ${open.length === 1 ? 'it' : 'them'} first`)
      w.roster = w.roster!.filter((x) => x.id !== m.id)
      for (const t of d.tasks) if (t.member === m.id) t.member = null
      touch(w)
      log(w.id, 'workspace-updated', `removed ${memberLabel(m)} from ${w.name}'s team`)
      return m.id
    }
    case 'deleteTask': {
      const t = task(op.taskId)
      d.tasks = d.tasks.filter((x) => x.id !== t.id)
      renumber(d, t.workspaceId, t.column)
      d.comments = d.comments.filter((c) => c.taskId !== t.id)
      for (const x of d.decisions) if (x.taskId === t.id) x.taskId = null
      log(t.workspaceId, 'task-deleted', `deleted ${t.key} ${t.title}`, { taskId: t.id })
      return t.id
    }
    case 'comment': {
      const w = ws(op.workspaceId)
      const taskId = op.taskId ?? null
      if (taskId !== null && task(taskId).workspaceId !== w.id) return fail(`task ${taskId} is not in ${w.name}`)
      const c = addComment(d, w.id, taskId, actor, text(op.text, 'comment'), now, newId())
      log(w.id, 'comment', `${actor.label}: ${clip(c.text, 120)}`, taskId ? { taskId } : {})
      return c.id
    }
    case 'answerDecision': {
      const x = d.decisions.find((y) => y.id === op.decisionId) ?? fail(`no decision ${op.decisionId}`)
      if (x.status !== 'open') return fail(`that decision was ${x.status} already`)
      const answer = text(op.answer, 'answer')
      x.status = 'answered'
      x.answer = answer
      x.answeredAt = now
      // The thread keeps the answer where the team reads.
      addComment(d, x.workspaceId, x.taskId, actor, `Decision: ${x.question}\nAnswer: ${answer}`, now, newId())
      log(x.workspaceId, 'decision-answered', `${clip(x.question, 80)} → ${clip(answer, 80)}`, x.taskId ? { taskId: x.taskId } : {})
      return x.id
    }
    case 'addNote': {
      const w = ws(op.workspaceId)
      const kind = noteKind(op.kind)
      const taskId = op.taskId ?? null
      if (taskId !== null) task(taskId)
      const n: WorkspaceNote = { id: newId(), kind, text: text(op.text, 'note'), by: actor, at: now, taskId }
      ;(d.notes[w.id] ??= []).push(n)
      log(w.id, 'note', `${kind}: ${clip(n.text, 120)}`, taskId ? { taskId } : {})
      return n.id
    }
    case 'approvePlan': {
      const w = ws(op.workspaceId)
      if (w.phase !== 'awaiting-approval') return fail(`${w.name} has no plan waiting for approval`)
      w.phase = 'active'
      touch(w)
      log(w.id, 'plan-approved', `approved the plan for ${w.name}`)
      return w.id
    }
    case 'proposePlan': {
      const w = ws(op.workspaceId)
      if (!Array.isArray(op.tasks) || op.tasks.length === 0) return fail('a plan needs at least one task')
      // A plan proposed again replaces the earlier one: the orchestrator's own backlog tasks nobody has
      // assigned, edited, moved, reported on or commented on. Anything else stays.
      const replaced = new Set(d.tasks.filter((t) => t.workspaceId === w.id && t.column === 'backlog' && !t.assignee &&
        t.createdBy.kind === 'orchestrator' && t.updatedAt === t.createdAt && !t.report &&
        !d.comments.some((c) => c.taskId === t.id)).map((t) => t.id))
      if (replaced.size) {
        d.tasks = d.tasks.filter((t) => !replaced.has(t.id))
        renumber(d, w.id, 'backlog')
      }
      for (const p of op.tasks) {
        const t = newTask(d, w, newId(), p, 'backlog', actor, now)
        // A suggestion only: the user approves the plan, and the orchestrator starts the member.
        const m = p.member ? findMember(w.roster, p.member) : undefined
        if (p.member && !m) return fail(`${w.name} has no member ${p.member}; its team: ${(w.roster ?? []).map((x) => x.name).join(', ') || 'none'}`)
        if (m) t.member = m.id
      }
      w.phase = 'awaiting-approval'
      touch(w)
      log(w.id, 'plan-proposed', `proposed ${op.tasks.length} task${op.tasks.length === 1 ? '' : 's'} for ${w.name}${replaced.size ? `, replacing ${replaced.size}` : ''}`)
      return w.id
    }
    case 'noteClaude': {
      if (typeof op.sessionId !== 'string' || typeof op.claude !== 'string') return fail('sessionId and claude are required')
      for (const w of d.workspaces) for (const m of w.roster ?? []) if (m.tile?.sessionId === op.sessionId && !m.tile.claude) m.tile = { ...m.tile, claude: op.claude }
      for (const t of d.tasks) if (t.assignee?.sessionId === op.sessionId && !t.assignee.claude) t.assignee = { ...t.assignee, claude: op.claude }
      // A spawned tile follows its conversation (a /clear starts another): a restart finds it by the one it runs now.
      for (const w of d.workspaces) {
        if (w.spawned?.some((t) => t.sessionId === op.sessionId && t.claude !== op.claude)) {
          w.spawned = w.spawned.map((t) => (t.sessionId === op.sessionId ? { ...t, claude: op.claude } : t))
        }
      }
      return undefined
    }
    case 'spawnedTile': {
      const w = ws(op.workspaceId)
      const t = tileOf(op.sessionId)
      if (actor.kind !== 'orchestrator') return fail('only the orchestrator opens a workspace\'s tiles')
      // The slot's earlier tile is gone: this one takes its place.
      w.spawned = [...(w.spawned ?? []).filter((x) => !sameTile(x, t)), t]
      return w.id
    }
    case 'claimTask': {
      const t = task(op.taskId)
      if (actor.kind !== 'agent' || !actor.sessionId) return fail('only a tile agent can claim a task')
      const tile = tileOf(actor.sessionId)
      const from = t.assignee && !sameTile(t.assignee, tile) ? t.assignee : null
      // Taken over only from an agent that has exited or gone: a live one still has it.
      if (from && !ctx.gone?.(from)) return fail(`${t.key} is assigned to ${tileLabel(from)}, which is still running`)
      const roster = ws(t.workspaceId).roster
      const mine = memberOfTile(roster, tile)
      const waiting = !t.assignee && t.member ? roster?.find((m) => m.id === t.member) : undefined
      if (waiting && waiting.id !== mine?.id) return fail(`${t.key} waits for ${memberLabel(waiting)}; ask for it to be reassigned first`)
      t.assignee = tile
      t.member = mine?.id ?? null
      if (from) log(t.workspaceId, 'task-assigned', `${actor.label} took over ${t.key} from ${tileLabel(from)}, which has exited`, { taskId: t.id, sessionId: actor.sessionId })
      if (t.column === 'backlog') {
        place(d, t, 'in-progress', Number.MAX_SAFE_INTEGER)
        if (t.startedAt === null) t.startedAt = now
      }
      t.updatedAt = now
      log(t.workspaceId, 'task-assigned', `${actor.label} claimed ${t.key}`, { taskId: t.id, sessionId: actor.sessionId })
      return t.id
    }
    case 'reportProgress': {
      const t = task(op.taskId)
      const p = op.percent
      if (p !== undefined && p !== null && (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 100)) return fail('percent must be 0–100')
      t.report = { percent: typeof p === 'number' ? Math.round(p) : null, note: text(op.note, 'note'), by: actor, at: now }
      t.updatedAt = now
      log(t.workspaceId, 'task-updated', `${t.key} reported${t.report.percent !== null ? ` ${t.report.percent}%` : ''}: ${clip(t.report.note, 100)}`, { taskId: t.id })
      return t.id
    }
    case 'requestDecision': {
      const w = ws(op.workspaceId)
      const taskId = op.taskId ?? null
      if (taskId !== null && task(taskId).workspaceId !== w.id) return fail(`task ${taskId} is not in ${w.name}`)
      const options = (op.options ?? []).map((o) => typeof o === 'string' ? o.trim() : '').filter(Boolean)
      if (options.length > 8) return fail('at most 8 options')
      const x: TeamDecision = {
        id: newId(), workspaceId: w.id, taskId, askedBy: actor,
        question: text(op.question, 'question'), options: options.map((o) => clip(o, TITLE_MAX)),
        context: text(op.context ?? '', 'context', true),
        status: 'open', answer: null, answeredAt: null, deliveredAt: null, createdAt: now,
      }
      d.decisions.push(x)
      log(w.id, 'decision-requested', `${actor.label} asks: ${clip(x.question, 120)}`, taskId ? { taskId } : {})
      return x.id
    }
    case 'withdrawDecision': {
      const x = d.decisions.find((y) => y.id === op.decisionId) ?? fail(`no decision ${op.decisionId}`)
      if (x.status !== 'open') return fail(`that decision was ${x.status} already`)
      x.status = 'withdrawn'
      log(x.workspaceId, 'decision-withdrawn', `withdrew: ${clip(x.question, 120)}`, x.taskId ? { taskId: x.taskId } : {})
      return x.id
    }
    case 'handover': {
      const t = task(op.taskId)
      const summary = text(op.summary, 'summary')
      const to = op.toRole === undefined ? t.role : role(op.toRole)
      const n: WorkspaceNote = { id: newId(), kind: 'handover', text: `${t.key}: ${summary}`, by: actor, at: now, taskId: t.id }
      ;(d.notes[t.workspaceId] ??= []).push(n)
      t.assignee = null
      t.role = to
      t.blockedReason = null
      t.completedAt = null
      place(d, t, 'backlog', Number.MAX_SAFE_INTEGER)
      t.updatedAt = now
      log(t.workspaceId, 'note', `handover of ${t.key}${to ? ` to ${to}` : ''}: ${clip(summary, 100)}`, { taskId: t.id })
      return t.id
    }
    case 'logActivity': {
      log(op.workspaceId, op.kind, text(op.text, 'text'), {
        ...(op.taskId ? { taskId: op.taskId } : {}), ...(op.sessionId ? { sessionId: op.sessionId } : {}),
      })
      return undefined
    }
    case 'markDelivered': {
      const x = d.decisions.find((y) => y.id === op.decisionId) ?? fail(`no decision ${op.decisionId}`)
      x.deliveredAt = now
      return x.id
    }
  }
  return fail(`unknown op ${(op as { op?: unknown }).op as string}`)
}

function newWorkspace(
  id: string, name: string, projectId: string | null, source: Workspace['source'], phase: WorkspacePhase,
  brief: string, actor: Actor, now: number, ctx: BoardContext,
): Workspace {
  return {
    id, name, projectId, source, derivedKey: null, ticketId: null, ticketKey: null, brief, repos: [], tiles: [],
    detached: [], phase, maxAgents: ctx.maxAgents ?? DEFAULT_MAX_AGENTS, roles: {}, createdBy: actor, createdAt: now,
    updatedAt: now, taskSeq: 0,
  }
}

function newTask(d: BoardState, w: Workspace, id: string, p: PlannedTask, column: TaskColumn, actor: Actor, now: number): TeamTask {
  const seq = Math.max(w.taskSeq ?? 0, ...d.tasks.filter((t) => t.workspaceId === w.id).map((t) => Number(t.key.slice(1)) || 0)) + 1
  const t: TeamTask = {
    id, workspaceId: w.id, key: `T${seq}`, title: title(p.title), description: text(p.description ?? '', 'description', true),
    column, order: d.tasks.filter((x) => x.workspaceId === w.id && x.column === column).length,
    priority: p.priority === undefined ? 'medium' : prio(p.priority), role: p.role === undefined ? null : role(p.role),
    assignee: null, blockedReason: null, report: null, createdBy: actor, createdAt: now, updatedAt: now,
    startedAt: column === 'in-progress' ? now : null, completedAt: column === 'done' ? now : null,
  }
  w.taskSeq = seq
  w.updatedAt = now
  d.tasks.push(t)
  return t
}

function addComment(d: BoardState, workspaceId: string, taskId: string | null, author: Actor, body: string, at: number, id: string): TeamComment {
  const c: TeamComment = { id, workspaceId, taskId, author, text: body, mentions: parseMentions(body), at }
  d.comments.push(c)
  return c
}

/** Moves `t` to `index` in `column` (clamped), keeping both columns numbered 0, 1, 2… */
function place(d: BoardState, t: TeamTask, column: TaskColumn, index: number): void {
  const from = t.column
  const others = d.tasks.filter((x) => x.workspaceId === t.workspaceId && x.column === column && x.id !== t.id)
    .sort((a, b) => a.order - b.order)
  others.splice(Math.max(0, Math.min(index, others.length)), 0, t)
  t.column = column
  others.forEach((x, i) => { x.order = i })
  if (from !== column) renumber(d, t.workspaceId, from)
}

function renumber(d: BoardState, workspaceId: string, column: TaskColumn): void {
  d.tasks.filter((x) => x.workspaceId === workspaceId && x.column === column)
    .sort((a, b) => a.order - b.order)
    .forEach((x, i) => { x.order = i })
}

/**
 * Puts a tile in workspace `w` and out of every other workspace it was
 * attached to: one workspace's agent at a time, so its tasks, mentions and
 * lists agree on whose it is (T10). Refused while it holds unfinished tasks
 * elsewhere: they would be left with an agent that is no longer that
 * workspace's, out of its limit, mentions and stall watch.
 */
function moveTile(d: BoardState, w: Workspace, t: TileRef): void {
  const held = d.tasks.filter((x) => x.workspaceId !== w.id && x.column !== 'done' && x.assignee && sameTile(x.assignee, t))
  if (held.length) {
    const there = d.workspaces.find((x) => x.id === held[0]!.workspaceId)?.name ?? 'another workspace'
    fail(`${tileLabel(t)} still holds ${held.map((x) => x.key).join(', ')} in ${there}; hand ${held.length === 1 ? 'it' : 'them'} over (or finish) first`)
  }
  for (const other of d.workspaces) {
    if (other.id !== w.id && other.tiles.some((x) => sameTile(x, t))) other.tiles = other.tiles.filter((x) => !sameTile(x, t))
  }
  w.detached = w.detached.filter((x) => !sameTile(x, t))
  if (!w.tiles.some((x) => sameTile(x, t))) w.tiles.push(t)
}

/** One tile: the same tab and slot, whatever session it is running now. */
export function sameTile(a: TileRef, b: TileRef): boolean {
  return a.projectId === b.projectId && a.slot === b.slot
}

function tileLabel(t: TileRef): string {
  return t.name ? `${t.name} (slot ${t.slot})` : `slot ${t.slot}`
}

function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > n ? `${one.slice(0, n - 1)}…` : one
}

function name(v: unknown): string {
  const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : ''
  if (!s) return fail('a name is required')
  return clip(s, TITLE_MAX)
}

function title(v: unknown): string {
  const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : ''
  if (!s) return fail('a title is required')
  if (s.length > TITLE_MAX) return fail(`a title is at most ${TITLE_MAX} characters`)
  return s
}

function text(v: unknown, what: string, empty = false): string {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s && !empty) return fail(`${what} is required`)
  if (s.length > TEXT_MAX) return fail(`${what} is at most ${TEXT_MAX} characters`)
  return s
}

function role(v: unknown): string | null {
  if (v === null || v === undefined) return null
  if (typeof v !== 'string') return fail('role must be text')
  const s = v.trim().toLowerCase().replace(/\s+/g, '-')
  if (!s) return null
  if (s.length > ROLE_MAX) return fail(`a role is at most ${ROLE_MAX} characters`)
  return s
}

function col(v: unknown): TaskColumn {
  return TASK_COLUMNS.includes(v as TaskColumn) ? v as TaskColumn : fail(`unknown column ${String(v)}`)
}

function prio(v: unknown): TaskPriority {
  return TASK_PRIORITIES.includes(v as TaskPriority) ? v as TaskPriority : fail(`unknown priority ${String(v)}`)
}

function noteKind(v: unknown): NoteKind {
  return NOTE_KINDS.includes(v as NoteKind) ? v as NoteKind : fail(`unknown note kind ${String(v)}`)
}

function phase(v: unknown): WorkspacePhase {
  const all: WorkspacePhase[] = ['planning', 'awaiting-approval', 'active', 'done', 'archived']
  return all.includes(v as WorkspacePhase) ? v as WorkspacePhase : fail(`unknown phase ${String(v)}`)
}

function agents(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > MAX_AGENTS_LIMIT) return fail(`the agent limit is a whole number from 1 to ${MAX_AGENTS_LIMIT}`)
  return v
}
