import type { TeamState, TeamTask, WorkspaceSource, WorkspaceView } from '@tring/shared/team'

/** The Overview's cards, grouped by tab, and what search and the filters keep. Pure. */

export type WorkspaceStatus = WorkspaceView['status']

export interface OverviewFilter {
  query: string
  status: WorkspaceStatus | 'all'
  /** Only workspaces with something waiting on you. */
  approvals: boolean
  source: WorkspaceSource | 'all'
}

export const NO_FILTER: OverviewFilter = { query: '', status: 'all', approvals: false, source: 'all' }

export interface WorkspaceCard {
  id: string
  name: string
  source: WorkspaceSource
  /** "repo · branch" per repo, for a mono line. */
  places: string[]
  terminals: number
  activeAgents: number
  status: WorkspaceStatus
  /** Why it is stalled; only while it is. */
  stall?: string
  done: number
  total: number
  approvals: number
  errors: number
  /** Its tab was closed. */
  closed: boolean
  phase: WorkspaceView['phase']
}

export interface ProjectGroup {
  projectId: string | null
  name: string
  workspaces: WorkspaceCard[]
}

/** Most urgent first, so what needs you is at the top of each tab. */
const URGENCY: Record<WorkspaceStatus, number> = { error: 0, waiting: 1, stalled: 2, working: 3, review: 4, ready: 5, idle: 6, empty: 7 }

export function places(w: Pick<WorkspaceView, 'repos'>): string[] {
  return w.repos.map((r) => (r.branch ? `${r.repo} · ${r.branch}` : r.repo))
}

export function toCard(w: WorkspaceView): WorkspaceCard {
  const total = Object.values(w.counts).reduce((a, b) => a + b, 0)
  return {
    id: w.id, name: w.name, source: w.source, places: places(w), terminals: w.sessionIds.length,
    activeAgents: w.activeAgents, status: w.status, done: w.counts.done, total,
    approvals: w.approvals, errors: w.errors, closed: w.projectId === null, phase: w.phase,
    ...(w.status === 'stalled' && w.stall ? { stall: w.stall } : {}),
  }
}

/** Every word of the query is somewhere in its name, repos, branches, ticket or task titles and keys. */
export function matchesQuery(w: WorkspaceView, tasks: readonly TeamTask[], query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const hay = [
    w.name, w.ticketKey ?? '', w.projectName ?? '',
    ...w.repos.flatMap((r) => [r.repo, r.branch ?? '', r.worktree ?? '']),
    ...tasks.filter((t) => t.workspaceId === w.id).flatMap((t) => [t.title, t.key]),
  ].join('\n').toLowerCase()
  return words.every((word) => hay.includes(word))
}

export function matchesFilter(w: WorkspaceView, tasks: readonly TeamTask[], f: OverviewFilter): boolean {
  if (f.status !== 'all' && w.status !== f.status) return false
  if (f.approvals && w.approvals === 0) return false
  if (f.source !== 'all' && w.source !== f.source) return false
  return matchesQuery(w, tasks, f.query)
}

/**
 * Groups in tab order (`projectOrder`, the bar's), then tabs the client does
 * not know yet, then workspaces whose tab was closed. A group with nothing
 * left after filtering is dropped. `onlyProject` narrows to one tab.
 */
export function overviewGroups(
  state: Pick<TeamState, 'workspaces' | 'tasks'>, f: OverviewFilter, projectOrder: readonly string[], onlyProject: string | null = null,
): ProjectGroup[] {
  const groups = new Map<string | null, ProjectGroup>()
  for (const w of state.workspaces) {
    if (onlyProject !== null && w.projectId !== onlyProject) continue
    if (!matchesFilter(w, state.tasks, f)) continue
    let g = groups.get(w.projectId)
    if (!g) {
      g = { projectId: w.projectId, name: w.projectId === null ? 'Closed tabs' : w.projectName ?? 'Unnamed tab', workspaces: [] }
      groups.set(w.projectId, g)
    }
    g.workspaces.push(toCard(w))
  }
  for (const g of groups.values()) {
    g.workspaces.sort((a, b) => URGENCY[a.status] - URGENCY[b.status] || a.name.localeCompare(b.name))
  }
  const rank = (id: string | null): number => {
    if (id === null) return Number.MAX_SAFE_INTEGER
    const i = projectOrder.indexOf(id)
    return i < 0 ? projectOrder.length : i
  }
  return [...groups.values()].sort((a, b) => rank(a.projectId) - rank(b.projectId) || a.name.localeCompare(b.name))
}

/** Whether any filter narrows the list, for the empty state's wording. */
export function isFiltered(f: OverviewFilter): boolean {
  return f.query.trim() !== '' || f.status !== 'all' || f.approvals || f.source !== 'all'
}
