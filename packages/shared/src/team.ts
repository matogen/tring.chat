/**
 * Super-Orchestrator: feature workspaces, their Kanban tasks, and the agent
 * team working on them (docs/superpowers/specs/2026-12-14-super-orchestrator-design.md).
 *
 * Two kinds of facts live side by side and are never mixed:
 * - **Managed** facts (a task's column, its assignee, a comment) are written
 *   by someone — the user, the orchestrator agent or a tile's agent — and
 *   always carry who (`Actor`). The board is their source of truth.
 * - **Reported** facts (an agent's status, open cards, its model, git state)
 *   come from the running system: hooks, PTYs, transcripts, git. They are
 *   shown next to tasks but never move a task by themselves.
 */

import type { SessionStatus } from './status.ts'

export type TaskColumn = 'backlog' | 'in-progress' | 'review' | 'done' | 'blocked'
export const TASK_COLUMNS: readonly TaskColumn[] = ['backlog', 'in-progress', 'review', 'done', 'blocked']

export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent'
export const TASK_PRIORITIES: readonly TaskPriority[] = ['low', 'medium', 'high', 'urgent']

/** Suggested role labels; a task or agent may carry any other short label. */
export const TEAM_ROLES: readonly string[] = [
  'architect', 'researcher', 'developer', 'tester', 'code-reviewer', 'security-reviewer',
]

/** Who wrote a managed fact. `system` is tring itself (discovery, git watcher). */
export interface Actor {
  kind: 'user' | 'orchestrator' | 'agent' | 'system'
  /** agent: the tile's session. */
  sessionId?: string
  /** For display: "you", "orchestrator", the tile's name or "slot 3". */
  label: string
  /**
   * An orchestrator acting for the user inside one workspace (a Workspace
   * Orchestrator): its changes are news to the team lead, as the user's are,
   * and answers meant for it go to its own conversation.
   */
  scoped?: boolean
}

/**
 * A tile, found again after a restart by project + slot + Claude conversation
 * (as cards and ticket PRs are). `sessionId` is the live session, null while
 * the tile is closed.
 */
export interface TileRef {
  projectId: string
  slot: number
  sessionId: string | null
  claude: string | null
  name: string | null
}

/** What an agent last said about its own work on a task. Reported, not managed. */
export interface TaskReport {
  /** 0–100 when the agent gave one; null for a note only. */
  percent: number | null
  note: string
  by: Actor
  at: number
}

export interface TeamTask {
  id: string
  workspaceId: string
  /** Short and unique in the workspace: "T1", "T2"… */
  key: string
  title: string
  description: string
  column: TaskColumn
  /** Position within its column, ascending. */
  order: number
  priority: TaskPriority
  /** A role label (TEAM_ROLES or free text), or null. */
  role: string | null
  assignee: TileRef | null
  /** The roster seat holding it (RosterMember.id); it may have no tile yet. */
  member?: string | null
  /** Set when the task is in `blocked`: why, in words. */
  blockedReason: string | null
  report: TaskReport | null
  createdBy: Actor
  createdAt: number
  updatedAt: number
  /** First moved to in-progress. */
  startedAt: number | null
  /** Moved to done. */
  completedAt: number | null
}

export interface TeamComment {
  id: string
  workspaceId: string
  /** Null: on the workspace, not one task. */
  taskId: string | null
  author: Actor
  text: string
  /** Lower-cased names or roles mentioned with @ (`@tester`, `@slot-3`, `@orchestrator`, `@user`). */
  mentions: string[]
  at: number
}

export interface TeamDecision {
  id: string
  workspaceId: string
  taskId: string | null
  askedBy: Actor
  question: string
  /** Choices offered; the user may also answer in words. */
  options: string[]
  /** Why it matters, markdown. Untrusted text. */
  context: string
  status: 'open' | 'answered' | 'withdrawn'
  answer: string | null
  answeredAt: number | null
  /** The answer was typed into the asking agent's tile. */
  deliveredAt: number | null
  createdAt: number
}

export type NoteKind = 'requirement' | 'plan' | 'decision' | 'discovery' | 'handover' | 'note'
export const NOTE_KINDS: readonly NoteKind[] = ['requirement', 'plan', 'decision', 'discovery', 'handover', 'note']

/** Workspace memory: what agents should not have to find out again. */
export interface WorkspaceNote {
  id: string
  kind: NoteKind
  text: string
  by: Actor
  at: number
  taskId: string | null
}

export type ActivityKind =
  | 'workspace-created' | 'workspace-updated' | 'workspace-deleted' | 'plan-proposed' | 'plan-approved'
  | 'task-created' | 'task-updated' | 'task-moved' | 'task-assigned' | 'task-deleted'
  | 'comment' | 'note'
  | 'decision-requested' | 'decision-answered' | 'decision-withdrawn'
  | 'agent-started' | 'agent-stopped' | 'agent-exited' | 'agent-error' | 'agent-recovered'
  | 'approval-requested'
  | 'commit' | 'branch-changed'

export interface ActivityEvent {
  id: string
  workspaceId: string | null
  at: number
  kind: ActivityKind
  actor: Actor
  /** One line, for the feed. */
  text: string
  taskId?: string
  sessionId?: string
}

/**
 * Where a workspace came from:
 * - `derived`: tiles of one tab on one ticket key or one linked worktree, or a single tile, found by discovery.
 * - `ticket`: a multi-PR workflow ticket (read-only mirror of its tab).
 * - `team`: started by the orchestrator agent from a ticket (`start_workspace`).
 * - `manual`: created by the user.
 */
export type WorkspaceSource = 'derived' | 'ticket' | 'team' | 'manual'

export type WorkspacePhase = 'planning' | 'awaiting-approval' | 'active' | 'done' | 'archived'

export interface WorkspaceRepo {
  /** Repository name (its common git dir's folder). */
  repo: string
  /** The main checkout. */
  root: string
  branch: string | null
  /** The checkout agents work in, when it is a linked worktree. */
  worktree: string | null
  baseBranch: string | null
}

/** A workspace as stored (workspaces.json). Derived ones are stored once anything is attached to them. */
export interface Workspace {
  id: string
  name: string
  /** The tab it belongs to; null when that tab was closed. */
  projectId: string | null
  source: WorkspaceSource
  /**
   * derived: `<projectId>|#<ticket key>`, `<projectId>|<repo>|<branch>` (a linked worktree's) or
   * `<projectId>|@<slot>`, how discovery finds it again.
   */
  derivedKey: string | null
  ticketId: string | null
  /** The real ticket's key and text it was started from, when it has one. */
  ticketKey: string | null
  brief: string
  repos: WorkspaceRepo[]
  /** Tiles attached by hand or by assignment, beyond those discovery finds. */
  tiles: TileRef[]
  /** Discovered tiles the user took out of it. */
  detached: TileRef[]
  phase: WorkspacePhase
  /** Agents the orchestrator may run at once in it. */
  maxAgents: number
  /** Role label per tile, keyed `<projectId>:<slot>`. */
  roles: Record<string, string>
  createdBy: Actor
  createdAt: number
  updatedAt: number
  /** The number of the last task key handed out ("T<n>"), so a deleted task's key is never reused. */
  taskSeq?: number
  /** Named by someone: a derived workspace no longer follows its branch or tab name. */
  renamed?: boolean
  /** Its team's named members (a team workspace's); absent on one that has none yet. */
  roster?: RosterMember[]
  /**
   * The team lead (the orchestrator's background conversation) is woken for
   * this workspace's news. False: "Orchestrator manages this team" is off in
   * its header, and no wake is sent for it. Absent means on.
   */
  managed?: boolean
  /**
   * The tiles its orchestrator opened for it (assign_task): what deleting it
   * closes. Never a tile the user started or attached. Absent on a workspace
   * saved before it was recorded (Team.removal reads its team's own tab then).
   */
  spawned?: TileRef[]
}

/**
 * What deleting a workspace closes (Team.removal): the agent tiles it
 * started, and the tab started for it once nothing else is in it. Its git
 * worktrees and branches are never touched; its conversations are kept.
 */
export interface WorkspaceRemoval {
  tiles: Array<{
    /** Null: a tile of a tab not opened since the restart, which has no process. */
    sessionId: string | null
    projectId: string
    slot: number
    name: string | null
    /** Its Claude conversation, to resume later. */
    claude: string | null
    /** At work now: deleting needs the user to confirm stopping it. */
    busy: boolean
  }>
  /** The tab started for it, removed with it; null when it is the user's, or other tiles stay in it. */
  tab: { id: string; name: string } | null
  /** Tiles left in its tab that it did not start. */
  kept: number
}

/**
 * A named seat on a workspace's team: "Maya, developer". A seat, not a process:
 * no Claude Code runs for it until it is given a task, and then `tile` is the
 * one running it. It keeps its name across tasks and restarts.
 */
export interface RosterMember {
  /** Unique in its workspace: "m1", "m2"… */
  id: string
  /** A made-up personal name, unique in its workspace. */
  name: string
  role: string
  /** The tile running it now, or last; null before its first task. */
  tile: TileRef | null
}

/** What the running system says about one tile. Reported only. */
export interface AgentView {
  sessionId: string
  projectId: string
  projectName: string
  slot: number
  name: string | null
  /** A Claude Code conversation runs in it (SessionStart hook seen). */
  claude: boolean
  status: SessionStatus
  parked: boolean
  exitCode: number | null
  /** From its transcript's last assistant turn; null when unknown. */
  model: string | null
  role: string | null
  workspaceId: string | null
  /** Tasks assigned to it, any column. */
  taskIds: string[]
  repo: string | null
  branch: string | null
  cwd: string
  /** Last prompt, stop or output burst. */
  lastActivityAt: number
  /** What it waits on you for, from its open cards. */
  waiting: 'permission' | 'question' | 'reply' | 'decision' | null
  openCards: number
  /**
   * What is wrong with it that needs you, in words: its process exited with a
   * non-zero code, or its resume found no conversation. Null while it runs,
   * once it is resolved (it runs again, its tasks moved on) or dismissed, and
   * while the orchestrator still has the chance to restart it (team/errors.ts).
   */
  error: string | null
  /**
   * Its agent's last tool failure ("Bash failed: Exit code 1"), until its next
   * tool succeeds or prompt goes in. Activity, not the tile's state: an agent
   * whose command failed is still alive and still takes prompts.
   */
  note: string | null
  /** The roster seat it runs ("Maya"), when it runs one. */
  member?: string | null
}

export interface WorkspaceView extends Workspace {
  projectName: string | null
  /** Live tiles in it: discovered plus attached, minus detached. */
  sessionIds: string[]
  counts: Record<TaskColumn, number>
  activeAgents: number
  /** Open permission / question / decision cards of its agents. */
  approvals: number
  /** Its agents' errors that need you now (AgentView.error); resolved and dismissed ones are only Activity. */
  errors: number
  /**
   * Most urgent reported state of its agents. `waiting` (on you) only for an
   * open permission prompt, question, decision or plan approval; `review`: none
   * at work and tasks wait in review; `ready`: none at work, the backlog has
   * unassigned tasks; `stalled`: tasks are left, none at work and nothing
   * waits on you, for longer than a hand-over takes (team/stall.ts).
   */
  status: 'working' | 'waiting' | 'review' | 'ready' | 'stalled' | 'idle' | 'error' | 'empty'
  /** Why it is stalled, in one line; only while `status` is `stalled`. */
  stall?: string
  /** What deleting it closes. */
  removal?: WorkspaceRemoval
}

/** The whole board, broadcast as `team` on every change while the setting is on. */
export interface TeamState {
  enabled: boolean
  workspaces: WorkspaceView[]
  tasks: TeamTask[]
  comments: TeamComment[]
  decisions: TeamDecision[]
  notes: Record<string, WorkspaceNote[]>
  agents: AgentView[]
  /** Newest first, capped. */
  activity: ActivityEvent[]
}

export interface GitCommit { sha: string; subject: string; author: string; at: number }

/**
 * The task an agent is on now: of the in-progress tasks assigned to it, the
 * one moved or updated last. Null when it holds none in progress. One agent
 * works task after task, so its live state is this task's, not its others'.
 * Its tasks are its `taskIds` (matched by slot and conversation, so they
 * survive a respawn or restore that changed its session id), else those
 * assigned to its session id.
 */
export function currentTask(tasks: readonly TeamTask[], agent: Pick<AgentView, 'sessionId' | 'taskIds'>): TeamTask | null {
  let on: TeamTask | null = null
  for (const t of tasks) {
    if (t.column !== 'in-progress' || !holds(agent, t)) continue
    if (!on || t.updatedAt > on.updatedAt) on = t
  }
  return on
}

/** The agent holds this task: in its `taskIds`, or assigned to its session id. */
export function holds(agent: Pick<AgentView, 'sessionId' | 'taskIds'>, t: Pick<TeamTask, 'id' | 'assignee'>): boolean {
  return agent.taskIds.includes(t.id) || t.assignee?.sessionId === agent.sessionId
}

/** GET /api/team/workspaces/:id/git — read on demand, never broadcast. */
export interface WorkspaceGit {
  repos: Array<{
    repo: string
    root: string
    worktree: string | null
    branch: string | null
    baseBranch: string | null
    ahead: number | null
    behind: number | null
    commits: GitCommit[]
    uncommitted: Array<{ path: string; added: number; removed: number }>
    pr: { url: string; state: string } | null
    error: string | null
  }>
}

/** Everything the user changes on the board, as one client message `{type: 'team', op}`. */
export type TeamOp =
  | { op: 'createWorkspace'; name: string; projectId: string | null; brief?: string }
  | { op: 'updateWorkspace'; workspaceId: string; name?: string; brief?: string; phase?: WorkspacePhase; maxAgents?: number; managed?: boolean }
  /** Closes the agent tiles it started (WorkspaceRemoval); `busyOk`: the user confirmed stopping busy ones. */
  | { op: 'deleteWorkspace'; workspaceId: string; busyOk?: boolean }
  | { op: 'attachTile'; workspaceId: string; sessionId: string }
  | { op: 'detachTile'; workspaceId: string; sessionId: string }
  | { op: 'setRole'; workspaceId: string; sessionId: string; role: string | null }
  | { op: 'createTask'; workspaceId: string; title: string; description?: string; priority?: TaskPriority; role?: string | null; column?: TaskColumn }
  | { op: 'updateTask'; taskId: string; title?: string; description?: string; priority?: TaskPriority; role?: string | null; blockedReason?: string | null }
  | { op: 'moveTask'; taskId: string; column: TaskColumn; index: number; blockedReason?: string }
  /** `memberId`: the roster seat this tile now runs (the orchestrator's assign_task by member). */
  | { op: 'assignTask'; taskId: string; sessionId: string | null; memberId?: string }
  /** A roster seat takes the task: its tile if it runs one, else it waits for the orchestrator to start it. */
  | { op: 'assignMember'; taskId: string; memberId: string | null }
  | { op: 'addMember'; workspaceId: string; role: string; name?: string }
  | { op: 'updateMember'; workspaceId: string; memberId: string; name?: string; role?: string }
  | { op: 'removeMember'; workspaceId: string; memberId: string }
  | { op: 'deleteTask'; taskId: string }
  | { op: 'comment'; workspaceId: string; taskId: string | null; text: string }
  | { op: 'answerDecision'; decisionId: string; answer: string }
  | { op: 'addNote'; workspaceId: string; kind: NoteKind; text: string; taskId?: string | null }
  | { op: 'approvePlan'; workspaceId: string }
  /** Puts an agent's error away (team/errors.ts): kept in Activity, no longer a badge. */
  | { op: 'dismissError'; sessionId: string }
