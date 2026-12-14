import { TASK_COLUMNS, type TaskColumn, type TeamTask } from '@tring/shared/team'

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
export function reportedPercent(t: Pick<TeamTask, 'report'>): number | null {
  const p = t.report?.percent
  return typeof p === 'number' && Number.isFinite(p) ? Math.max(0, Math.min(100, Math.round(p))) : null
}
