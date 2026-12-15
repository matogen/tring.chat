import { currentTask, holds, TASK_COLUMNS, type TaskColumn, type TeamState, type TeamTask } from '@tring/shared/team'
import { agentDot } from './dom.ts'

/** The Board's columns, drag-and-drop index maths and the phone's column switcher. Pure. */

export const COLUMN_LABEL: Record<TaskColumn, string> = {
  backlog: 'Backlog', 'in-progress': 'In Progress', review: 'Review', done: 'Done', blocked: 'Blocked',
}

export interface BoardColumn {
  column: TaskColumn
  label: string
  tasks: TeamTask[]
}

/** A workspace's tasks in the five columns, each in its managed order. */
export function boardColumns(tasks: readonly TeamTask[], workspaceId: string): BoardColumn[] {
  const mine = tasks.filter((t) => t.workspaceId === workspaceId)
  return TASK_COLUMNS.map((column) => ({
    column,
    label: COLUMN_LABEL[column],
    tasks: mine.filter((t) => t.column === column).sort((a, b) => a.order - b.order || a.createdAt - b.createdAt),
  }))
}

/**
 * Where a card dropped at `y` lands among the cards still in the column (the
 * dragged one left out): the number of cards whose middle is above it.
 */
export function dropIndex(midpoints: readonly number[], y: number): number {
  let n = 0
  for (const m of midpoints) if (m < y) n++
  return n
}

/**
 * The moveTask to send, or null when the card would land where it already is.
 * `index` is the task's final position in the target column with itself left
 * out (the contract with the server's board.ts), clamped to the column.
 */
export function moveFor(
  columns: readonly BoardColumn[], taskId: string, to: TaskColumn, index: number,
): { column: TaskColumn; index: number } | null {
  const from = columns.find((c) => c.tasks.some((t) => t.id === taskId))
  const target = columns.find((c) => c.column === to)
  if (!from || !target) return null
  const others = target.tasks.filter((t) => t.id !== taskId).length
  const at = Math.max(0, Math.min(Math.floor(index), others))
  if (from.column === to && from.tasks.findIndex((t) => t.id === taskId) === at) return null
  return { column: to, index: at }
}

/** The phone's chips, one column at a time. */
export interface ColumnChip {
  column: TaskColumn
  label: string
  count: number
  active: boolean
}

export function columnChips(columns: readonly BoardColumn[], active: TaskColumn): ColumnChip[] {
  return columns.map((c) => ({ column: c.column, label: c.label, count: c.tasks.length, active: c.column === active }))
}

/** "Move to…": every other column; the task goes to its bottom. */
export function moveOptions(columns: readonly BoardColumn[], task: Pick<TeamTask, 'id' | 'column'>): Array<{ column: TaskColumn; label: string; index: number }> {
  return columns.filter((c) => c.column !== task.column).map((c) => ({ column: c.column, label: c.label, index: c.tasks.length }))
}

/** The reported percentage, clamped for a bar; null when the agent gave none. */
export function reportedPercent(t: Pick<TeamTask, 'report'> & Partial<Pick<TeamTask, 'column'>>): number | null {
  // Done is done, whatever was last reported on the way.
  if (t.column === 'done' && t.report) return 100
  const p = t.report?.percent
  return typeof p === 'number' && Number.isFinite(p) ? Math.max(0, Math.min(100, Math.round(p))) : null
}

/** A card's status dot: its class (theme.css .st-*) and what it says. */
export interface CardSignal { cls: string; label: string }

/** Roles that review a task rather than build it. */
const REVIEWS = /review|tester/i

/**
 * The dot on a task's card, for that TASK. One agent works task after task,
 * so its live state belongs on the card of the task it is on now
 * (currentTask), and nowhere else: a done task never pulses busy, nor turns
 * red, because of what its agent does since.
 * - Done: done. Blocked: blocked.
 * - Review: under review while a reviewer at work last wrote on it; else waiting for review.
 * - In progress (or assigned in the backlog): the assignee's live state on its
 *   current task; queued behind the task it is on, or idle, otherwise.
 * Null for an unassigned task that is not done, blocked or in review.
 */
export function cardSignal(t: TeamTask, state: Pick<TeamState, 'tasks' | 'agents' | 'comments'>): CardSignal | null {
  if (t.column === 'done') return { cls: 'st-done', label: 'done' }
  if (t.column === 'blocked') return { cls: 'st-exited', label: 'blocked' }
  if (t.column === 'review') {
    const reviewer = state.agents.find((a) => a.status === 'busy' && REVIEWS.test(a.role ?? '') && lastCommentedOn(state, a.sessionId) === t.id)
    return reviewer
      ? { cls: 'st-busy', label: `under review by ${reviewer.name ?? `slot ${reviewer.slot}`}` }
      : { cls: 'st-idle', label: 'waiting for review' }
  }
  if (!t.assignee) return null
  // By its taskIds first: a respawned or restored agent has a new session id.
  const a = state.agents.find((x) => x.taskIds.includes(t.id)) ?? state.agents.find((x) => x.sessionId === t.assignee!.sessionId)
  if (!a) return { cls: 'st-exited', label: 'its tile is closed' }
  const live = { cls: agentDot(a), label: a.waiting ? `waiting on you (${a.waiting})` : a.error ?? a.status }
  const on = currentTask(state.tasks, a)
  if (on?.id === t.id) return live
  if (on) return { cls: 'st-idle', label: `queued: its agent is on ${on.key}` }
  // Nothing in progress: an agent that works on its only unfinished task, never moved there, is on it.
  const open = state.tasks.filter((x) => x.column !== 'done' && holds(a, x))
  if (open.length === 1 && open[0]!.id === t.id && (a.status === 'busy' || a.waiting)) {
    return { ...live, label: `${live.label}; the task is not moved to In Progress` }
  }
  return { cls: 'st-idle', label: 'assigned, idle' }
}

/** The task an agent last wrote a comment on; null for none, or one on the workspace. */
function lastCommentedOn(state: Pick<TeamState, 'comments'>, sessionId: string): string | null {
  let last: { at: number; taskId: string | null } | null = null
  for (const c of state.comments) if (c.author.sessionId === sessionId && (!last || c.at >= last.at)) last = c
  return last?.taskId ?? null
}
