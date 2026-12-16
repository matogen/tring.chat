import {
  NOTE_KINDS, type ActivityEvent, type ActivityKind, type NoteKind, type TeamState, type WorkspaceNote,
} from '@tring/shared/team'

/** Where the Super-Orchestrator is, its breadcrumb, and the Activity and Context lists. Pure. */

export type WorkspaceTab = 'board' | 'terminals' | 'activity' | 'context' | 'orchestrator'
/** The Workspace Orchestrator's tab sits next to Context (workspace-agents.ts on the daemon). */
export const WORKSPACE_TABS: readonly WorkspaceTab[] = ['board', 'terminals', 'activity', 'context', 'orchestrator']
export const TAB_LABEL: Record<WorkspaceTab, string> = {
  board: 'Board', terminals: 'Terminals', activity: 'Activity', context: 'Context', orchestrator: 'Workspace Orchestrator',
}

/**
 * No workspace: the Overview (of one tab when `projectId` is set).
 * `agent`: the orchestrator agent's own terminal, outside every workspace.
 */
export interface Route {
  projectId: string | null
  workspaceId: string | null
  tab: WorkspaceTab
  agent: boolean
}

export const HOME: Route = { projectId: null, workspaceId: null, tab: 'board', agent: false }

export interface Crumb {
  label: string
  /** Where a click goes; null for the crumb you are on. */
  to: Route | null
}

/** A route to something that no longer exists falls back to what still does. */
export function resolveRoute(r: Route, state: Pick<TeamState, 'workspaces'>, projectIds: readonly string[]): Route {
  if (r.agent) return r
  if (r.workspaceId) {
    const w = state.workspaces.find((x) => x.id === r.workspaceId)
    if (w) return { ...r, projectId: w.projectId }
    return { ...HOME, projectId: r.projectId && projectIds.includes(r.projectId) ? r.projectId : null }
  }
  if (r.projectId && !projectIds.includes(r.projectId) && !state.workspaces.some((w) => w.projectId === r.projectId)) return HOME
  return r
}

/** Super-Orchestrator › project › workspace › Board, always four deep where there is a workspace. */
export function breadcrumb(r: Route, state: Pick<TeamState, 'workspaces'>, projectName: (id: string) => string | null): Crumb[] {
  const root: Crumb = { label: 'Super-Orchestrator', to: r.agent || r.projectId || r.workspaceId ? HOME : null }
  if (r.agent) return [root, { label: 'Orchestrator agent', to: null }]
  const w = r.workspaceId ? state.workspaces.find((x) => x.id === r.workspaceId) ?? null : null
  const pid = w ? w.projectId : r.projectId
  const pname = w
    ? (w.projectId === null ? 'Closed tab' : w.projectName ?? (w.projectId ? projectName(w.projectId) : null) ?? 'Unnamed tab')
    : pid ? projectName(pid) ?? 'Unnamed tab' : 'All projects'
  const project: Crumb = { label: pname, to: w || !pid ? { ...HOME, projectId: pid } : null }
  if (!w) {
    if (!pid) return [root, { label: 'All projects', to: null }, { label: 'Overview', to: null }]
    return [root, { ...project, to: null }, { label: 'Overview', to: null }]
  }
  return [
    root, project,
    { label: w.name, to: r.tab === 'board' ? null : { ...r, tab: 'board' } },
    { label: TAB_LABEL[r.tab], to: null },
  ]
}

/** Activity's filter groups: the kinds a person thinks in. */
export type ActivityFilter = 'all' | 'tasks' | 'comments' | 'decisions' | 'agents' | 'git' | 'workspace'
export const ACTIVITY_FILTERS: ReadonlyArray<{ id: ActivityFilter; label: string }> = [
  { id: 'all', label: 'All' }, { id: 'tasks', label: 'Tasks' }, { id: 'comments', label: 'Comments & notes' },
  { id: 'decisions', label: 'Decisions' }, { id: 'agents', label: 'Agents' }, { id: 'git', label: 'Git' },
  { id: 'workspace', label: 'Workspace' },
]

const GROUP: Record<ActivityKind, Exclude<ActivityFilter, 'all'>> = {
  'workspace-created': 'workspace', 'workspace-updated': 'workspace', 'workspace-deleted': 'workspace',
  'plan-proposed': 'workspace', 'plan-approved': 'workspace',
  'task-created': 'tasks', 'task-updated': 'tasks', 'task-moved': 'tasks', 'task-assigned': 'tasks', 'task-deleted': 'tasks',
  comment: 'comments', note: 'comments',
  'decision-requested': 'decisions', 'decision-answered': 'decisions', 'decision-withdrawn': 'decisions', 'approval-requested': 'decisions',
  'agent-started': 'agents', 'agent-stopped': 'agents', 'agent-exited': 'agents', 'agent-error': 'agents', 'agent-recovered': 'agents',
  commit: 'git', 'branch-changed': 'git',
}

export const ACTIVITY_ICON: Record<ActivityKind, string> = {
  'workspace-created': '▣', 'workspace-updated': '✎', 'workspace-deleted': '×', 'plan-proposed': '☰', 'plan-approved': '✓',
  'task-created': '+', 'task-updated': '✎', 'task-moved': '→', 'task-assigned': '@', 'task-deleted': '×',
  comment: '❝', note: '⚑',
  'decision-requested': '?', 'decision-answered': '✔', 'decision-withdrawn': '↶', 'approval-requested': '!',
  'agent-started': '▶', 'agent-stopped': '■', 'agent-exited': '⏻', 'agent-error': '⚠', 'agent-recovered': '✓',
  commit: '●', 'branch-changed': '⎇',
}

export function activityGroup(kind: ActivityKind): Exclude<ActivityFilter, 'all'> {
  return GROUP[kind] ?? 'workspace'
}

/** The workspace's events, newest first, of the chosen group. */
export function workspaceActivity(events: readonly ActivityEvent[], workspaceId: string, filter: ActivityFilter): ActivityEvent[] {
  return events
    .filter((e) => e.workspaceId === workspaceId && (filter === 'all' || activityGroup(e.kind) === filter))
    .sort((a, b) => b.at - a.at)
}

/** Memory notes by kind, in NOTE_KINDS order, newest first within each; empty kinds left out. */
export function notesByKind(notes: readonly WorkspaceNote[]): Array<{ kind: NoteKind; notes: WorkspaceNote[] }> {
  return NOTE_KINDS
    .map((kind) => ({ kind, notes: notes.filter((n) => n.kind === kind).sort((a, b) => b.at - a.at) }))
    .filter((g) => g.notes.length > 0)
}
