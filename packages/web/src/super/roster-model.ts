import type { AgentView, RosterMember, TeamState, TeamTask, WorkspaceView } from '@tring/shared/team'

/** A workspace's team on screen (T9): its seats, each with what it runs and holds. Pure. */

export interface Seat {
  member: RosterMember
  /** The tile running it now, when one does. */
  agent: AgentView | null
  /** "working", "idle", "waiting", "exited" or "no agent". */
  state: string
  /** Keys of its unfinished tasks. */
  tasks: string[]
}

/** The agent running a seat, as the server matched it (AgentView.member): by its agent, never just its slot. */
export function seatAgent(state: Pick<TeamState, 'agents'>, m: RosterMember, workspaceId: string): AgentView | null {
  return state.agents.find((a) => a.member === m.name && a.workspaceId === workspaceId) ?? null
}

export function seats(state: Pick<TeamState, 'agents' | 'tasks'>, w: Pick<WorkspaceView, 'id' | 'roster'>): Seat[] {
  return (w.roster ?? []).map((member) => {
    const agent = seatAgent(state, member, w.id)
    const state_ = !agent ? 'no agent' : agent.status === 'exited' ? 'exited' : agent.waiting ? 'waiting'
      : agent.status === 'busy' ? 'working' : 'idle'
    const tasks = state.tasks.filter((t) => t.workspaceId === w.id && t.member === member.id && t.column !== 'done')
      .sort((a, b) => a.order - b.order).map((t) => t.key)
    return { member, agent, state: state_, tasks }
  })
}

/**
 * Who a task is with, in words: "Maya · developer", "(not started)" while its
 * member runs no agent; a tile's name when no member holds it; null when
 * nobody does.
 */
export function assigneeLabel(t: Pick<TeamTask, 'member' | 'assignee'>, w: Pick<WorkspaceView, 'roster'>, tileName: (t: NonNullable<TeamTask['assignee']>) => string): string | null {
  const m = t.member ? w.roster?.find((x) => x.id === t.member) : undefined
  if (m) return `${m.name} · ${m.role}${t.assignee ? '' : ' (not started)'}`
  return t.assignee ? tileName(t.assignee) : null
}
