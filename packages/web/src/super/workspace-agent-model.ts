import type { WorkspaceAgentInfo } from '@tring/shared/protocol'

/**
 * What a workspace's "Workspace Orchestrator" tab does with what the daemon
 * says of its conversation (workspace-agents.ts). Pure: super-workspace-agent.test.ts.
 */
export interface AgentPane {
  /** Ask the daemon to start (or resume) it: the first time the tab opens, once per visit. */
  open: boolean
  /** Its terminal goes in the pane. */
  show: boolean
  /** Said over the empty pane, when there is no terminal to show. */
  note: string
  /** Start it again: after an exit, an error, or on request. */
  restart: boolean
}

export function agentPane(info: WorkspaceAgentInfo | undefined, s: { phone: boolean; asked: boolean }): AgentPane {
  if (s.phone) {
    return { open: false, show: false, restart: false, note: 'The Workspace Orchestrator is on a desktop for now. On this phone, talk to the orchestrator in its tab.' }
  }
  if (!info || !info.enabled) {
    return { open: !s.asked, show: false, restart: false, note: 'Starting the Workspace Orchestrator for this workspace…' }
  }
  if (info.error) return { open: false, show: false, restart: true, note: `The Workspace Orchestrator could not start: ${info.error}` }
  if (!info.id) return { open: false, show: false, restart: false, note: 'Starting the Workspace Orchestrator for this workspace…' }
  return { open: false, show: true, restart: info.status === 'exited', note: '' }
}
