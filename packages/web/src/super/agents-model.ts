import type { AgentView, TeamState, WorkspaceView } from '@tring/shared/team'

/** The global Agents panel: one row per agent, what needs you first. Pure. */

export interface AgentRow {
  sessionId: string
  name: string
  project: string
  workspaceId: string | null
  workspace: string | null
  tasks: string[]
  role: string | null
  model: string
  status: AgentView['status']
  parked: boolean
  waiting: AgentView['waiting']
  error: string | null
  /** Its last tool failure: activity, shown muted, never its status. */
  note: string | null
  lastActivityAt: number
}

/** Waiting on you, then failing, working, finished, idle, exited. */
export function agentRank(a: Pick<AgentView, 'waiting' | 'error' | 'status'>): number {
  if (a.waiting) return 0
  if (a.error) return 1
  return { busy: 2, done: 3, idle: 4, exited: 5 }[a.status] ?? 6
}

export function sortAgents<T extends Pick<AgentView, 'waiting' | 'error' | 'status' | 'lastActivityAt' | 'sessionId'>>(agents: readonly T[]): T[] {
  return [...agents].sort((a, b) =>
    agentRank(a) - agentRank(b) || b.lastActivityAt - a.lastActivityAt || a.sessionId.localeCompare(b.sessionId))
}

/**
 * A workspace's own agents: its live tiles (discovered, plus attached, minus
 * detached). The only ones its tasks can be assigned to or that are listed in
 * it (T10); the named roster (T9) adds its members here.
 */
export function membersOf(state: Pick<TeamState, 'agents'>, w: Pick<WorkspaceView, 'sessionIds'>): AgentView[] {
  const ids = new Set(w.sessionIds)
  return state.agents.filter((a) => ids.has(a.sessionId))
}

/** Every agent; inside a workspace (`inWorkspace`), only its own. */
export function agentRows(state: Pick<TeamState, 'agents' | 'workspaces' | 'tasks'>, inWorkspace: Pick<WorkspaceView, 'sessionIds'> | null = null): AgentRow[] {
  const ws = new Map(state.workspaces.map((w) => [w.id, w.name]))
  const keys = new Map(state.tasks.map((t) => [t.id, t.key]))
  return sortAgents(inWorkspace ? membersOf(state, inWorkspace) : state.agents).map((a) => ({
    sessionId: a.sessionId,
    name: a.member ?? a.name ?? `slot ${a.slot}`,
    project: a.projectName,
    workspaceId: a.workspaceId,
    workspace: a.workspaceId ? ws.get(a.workspaceId) ?? null : null,
    tasks: a.taskIds.map((id) => keys.get(id)).filter((k): k is string => !!k),
    role: a.role,
    model: a.model ?? '—',
    status: a.status,
    parked: a.parked,
    waiting: a.waiting,
    error: a.error,
    note: a.note ?? null,
    lastActivityAt: a.lastActivityAt,
  }))
}

/**
 * What a tile offers once its process has exited: a restart in place always,
 * and its Claude conversation back (`claude --resume`) when it ran one. A
 * live tile offers neither: nothing about it needs recovering.
 */
export function exitActions(status: AgentView['status'], claude: boolean): Array<'restart' | 'resume'> {
  if (status !== 'exited') return []
  return claude ? ['restart', 'resume'] : ['restart']
}

/** What the status dot says in words. */
export function statusWords(a: Pick<AgentRow, 'status' | 'waiting' | 'error' | 'parked'>): string {
  if (a.waiting) return `waiting: ${a.waiting}`
  if (a.error) return 'error'
  if (a.parked) return 'parked'
  return { busy: 'working', done: 'done', idle: 'idle', exited: 'exited' }[a.status]
}
