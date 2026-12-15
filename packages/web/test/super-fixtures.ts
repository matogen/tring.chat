import type { AgentView, TeamTask, WorkspaceView } from '@tring/shared/team'

/** Builders for the Super-Orchestrator view-model tests. */

const you = { kind: 'user' as const, label: 'you' }

export const workspace = (over: Partial<WorkspaceView>): WorkspaceView => ({
  id: 'w1', name: 'payments', projectId: 'p1', source: 'derived', derivedKey: null, ticketId: null, ticketKey: null,
  brief: '', repos: [], tiles: [], detached: [], phase: 'active', maxAgents: 4, roles: {},
  createdBy: you, createdAt: 0, updatedAt: 0,
  projectName: 'api', sessionIds: [], counts: { backlog: 0, 'in-progress': 0, review: 0, done: 0, blocked: 0 },
  activeAgents: 0, approvals: 0, errors: 0, status: 'idle',
  ...over,
})

export const task = (over: Partial<TeamTask>): TeamTask => ({
  id: 't1', workspaceId: 'w1', key: 'T1', title: 'Task', description: '', column: 'backlog', order: 0,
  priority: 'medium', role: null, assignee: null, blockedReason: null, report: null,
  createdBy: you, createdAt: 0, updatedAt: 0, startedAt: null, completedAt: null,
  ...over,
})

export const agent = (over: Partial<AgentView>): AgentView => ({
  sessionId: 's1', projectId: 'p1', projectName: 'api', slot: 1, name: null, claude: true, status: 'idle',
  parked: false, exitCode: null, model: null, role: null, workspaceId: null, taskIds: [], repo: null, branch: null,
  cwd: '/code', lastActivityAt: 0, waiting: null, openCards: 0, error: null, note: null,
  ...over,
})
