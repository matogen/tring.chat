import type { ProjectInfo, ScreenSnapshot, SessionInfo, WorkspaceAgentInfo } from '@tring/shared/protocol'
import type { TeamOp, TeamState } from '@tring/shared/team'
import type { Route } from './nav-model.ts'

/** What the Super-Orchestrator needs from main.ts: the socket, the ring's state, and the one real terminal. */
export interface SuperHost {
  send: (op: TeamOp) => void
  projects: () => ProjectInfo[]
  session: (id: string) => SessionInfo | undefined
  lastShot: (id: string) => ScreenSnapshot | undefined
  /**
   * Shows a tile, or the orchestrator agent, in the real focus terminal,
   * re-parented into `into`. The same FocusTerminal the ring uses.
   */
  showTerminal: (into: HTMLElement, id: string | 'agent' | `workspace:${string}`) => void
  /** A workspace's Workspace Orchestrator as the daemon last said; undefined before it was first opened. */
  workspaceAgent: (workspaceId: string) => WorkspaceAgentInfo | undefined
  /** Starts (or resumes) it, or starts it again in the same conversation or a fresh one. */
  openWorkspaceAgent: (workspaceId: string, restart?: 'resume' | 'fresh') => void
  /** Starts an exited tile again in place: its command, or with `resume` its Claude conversation. */
  respawn: (id: string, resume: boolean) => void
  /** Gives the focus terminal back to the ring. */
  releaseTerminal: () => void
  /** Leaves the command centre for that tile, the normal way (a phone's focus, or a tile with no workspace). */
  openTile: (id: string) => void
  agentRunning: () => boolean
  /** The Orchestrator's own card panel (InboxPanel), hosted in the Approvals rail while mounted. */
  inboxEl: HTMLElement
  phone: () => boolean
  toast: (message: string) => void
}

/** What every part draws from. */
export interface Ctx {
  state: TeamState
  route: Route
  host: SuperHost
  go: (r: Route) => void
  /** That workspace's Terminals, with this tile in the focus terminal. */
  showTile: (workspaceId: string, sessionId: string) => void
  /** That workspace's Board, with this task's drawer open. */
  openTask: (workspaceId: string, taskId: string) => void
  phone: boolean
  now: number
}
