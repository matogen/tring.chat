/**
 * The multi-PR workflow: one ticket, one tab, small reviewed units of work
 * landed as independent PRs, a stack, or one PR of ordered commits
 * (docs/superpowers/specs/2026-11-25-multi-pr-workflow-design.md,
 * 2026-11-25-adaptive-strategies-design.md).
 */

/** How a ticket's units land: a PR each off the base, a PR each on the one below, or one PR of a commit each. */
export type Strategy = 'independent' | 'stacked' | 'single'
export const STRATEGIES: readonly Strategy[] = ['independent', 'stacked', 'single']
export const STRATEGY_NAMES: Readonly<Record<Strategy, string>> = { independent: 'Independent PRs', stacked: 'Stacked PRs', single: 'Single PR' }
/** The name mid-sentence: independent PRs, stacked PRs, a single PR. */
export const strategyPhrase = (s: Strategy): string => s === 'single' ? 'a single PR' : STRATEGY_NAMES[s].replace(/^\w/, (c) => c.toLowerCase())

/** Claude Code's --effort levels. */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

/** The agents a ticket runs, each started on its own model and effort. */
export type AgentRole = 'planner' | 'coder' | 'reviewer' | 'integrator'
export const AGENT_ROLES: readonly AgentRole[] = ['planner', 'coder', 'reviewer', 'integrator']

/** A role's model and effort; null for either is Claude Code's own default. */
export interface RoleModel { model: string | null; effort: Effort | null }

/**
 * A model name as `claude --model` takes it: an alias (opus, sonnet…) or a
 * full name (claude-opus-5-5, opus[1m]). It is typed into a shell, so nothing
 * else gets through: no spaces, quotes or shell characters.
 */
export const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._\-[\]]{0,79}$/

/** Settings → Workflow. Daemon-side, since the orchestrator and the stack engine read it. */
export interface WorkflowSettings {
  /** The switch. Off, nothing of the workflow runs or shows. */
  multiPr: boolean
  /** A fresh reviewer tile reviews every PR before it may push. */
  requireFreshReview: boolean
  /** When a lower PR moves: offer to restack the PRs above it, or do it. */
  autoRestack: 'offer' | 'auto'
  /** How many agents a new ticket may run at once; each ticket can change its own. */
  maxAgents: number
  /** Later: a soft cap on changed lines per PR. */
  maxPrLines: number | null
  /** Later: coders write failing tests before code. */
  testFirst: boolean
  /** Each repo's units merged onto its base and tested together before anything is pushed. */
  integrationCheck: boolean
  /** Which strategy the plan card pre-selects; 'auto' is the planner's pick. The user still chooses every time. */
  defaultStrategy: 'auto' | Strategy
  /** Independent PRs land through a feature branch and one final PR into the base. */
  combinedPr: boolean
  /** Each agent role's model and effort. */
  models: Record<AgentRole, RoleModel>
  /**
   * tring merges a stacked PR into the lane below it (and an independent PR into
   * the ticket's feature branch) once it is pushed, reviewed and tested together:
   * only ever into the ticket's own branches, never develop, main or release.
   */
  autoMerge: boolean
  /** Agents at work at once across every ticket (coders, reviewers, integrators); the rest wait, "queued". */
  maxActiveAgents: number
  /** Integration checks (full test runs) at once across every ticket; one while memory is low. */
  maxChecks: number
  /** A PR's agent that has been idle a while once its PR is reviewed is closed, and resumed (--resume) when it has work. */
  closeIdleAgents: boolean
  /** Child processes left behind by a ticket tile whose shell or agent has exited are killed (the process tree). */
  reapOrphans: boolean
  /** Minutes an idle Claude Code tile (not a ticket's) waits before it is parked to free memory; 0 never. */
  parkIdleMinutes: number
  /** Minutes an idle Claude Code tile on a tab nobody has open waits before it is parked; 0 never. */
  parkAwayMinutes: number
  /** Tiles whose Claude Code is brought back at once (on opening a tab, after a restart); the rest wait their turn. */
  wakeAtOnce: number
  /**
   * Before Claude Code starts in a tile tring opens (create_session, assign_task, a resume, a worktree it made),
   * its folder is marked trusted in ~/.claude.json, so Claude Code's "trust this folder?" prompt never stops it.
   * Off, only a worktree of a repository already trusted is (claude-trust.ts).
   */
  autoTrustTiles: boolean
  /** Super-Orchestrator: the Orchestrator becomes a command centre of projects, feature workspaces, task boards and the agent team (team.ts). */
  superOrchestrator: boolean
  /**
   * A Super-Orchestrator team agent finishing a turn leaves you a card too. Off (the default), the end
   * of its turn goes to the orchestrator and the workspace's activity only (team.ts).
   */
  notifyTeamFinished: boolean
  /**
   * The roles a new team workspace's roster starts with, comma-separated, a
   * role once per member: "developer, developer, code-reviewer, tester".
   */
  teamRoster: string
}

/** What a team starts with when the setting says nothing usable. */
export const DEFAULT_TEAM_ROSTER = 'developer, developer, code-reviewer, tester'
/** The most members a roster setting can name. */
export const MAX_ROSTER = 12

/** The roles in a roster setting, in order; empty when it names none. */
export function rosterRoles(text: string): string[] {
  return String(text ?? '').split(/[,\n]/).map((r) => r.trim().toLowerCase().replace(/\s+/g, '-')).filter((r) => /^[a-z][a-z0-9-]{0,39}$/.test(r)).slice(0, MAX_ROSTER)
}

export const MIN_ACTIVE = 1
export const MAX_ACTIVE = 32
export const MIN_CHECKS = 1
export const MAX_CHECKS = 8
export const MAX_PARK_MINUTES = 240
export const MIN_WAKE = 1
export const MAX_WAKE = 8

export const MIN_AGENTS = 4
export const MAX_AGENTS = 16

const DEFAULT_MODELS = (): Record<AgentRole, RoleModel> =>
  Object.fromEntries(AGENT_ROLES.map((r) => [r, { model: null, effort: null }])) as Record<AgentRole, RoleModel>

export const DEFAULT_WORKFLOW: Readonly<WorkflowSettings> = Object.freeze({
  multiPr: false,
  requireFreshReview: true,
  autoRestack: 'auto',
  maxAgents: MIN_AGENTS,
  maxPrLines: null,
  testFirst: false,
  integrationCheck: true,
  defaultStrategy: 'auto',
  combinedPr: false,
  models: DEFAULT_MODELS(),
  autoMerge: true,
  maxActiveAgents: 8,
  maxChecks: 2,
  closeIdleAgents: true,
  reapOrphans: true,
  parkIdleMinutes: 30,
  parkAwayMinutes: 10,
  wakeAtOnce: 2,
  autoTrustTiles: true,
  superOrchestrator: false,
  notifyTeamFinished: false,
  teamRoster: DEFAULT_TEAM_ROSTER,
})

/** Whole agents, within the slider's range. */
export function clampAgents(n: number): number {
  return Math.min(MAX_AGENTS, Math.max(MIN_AGENTS, Math.round(n)))
}

/**
 * `patch` applied over `base`, field by field: a value of the wrong kind
 * leaves that field as it was, and keys that are not settings are dropped.
 * Used for a POST from the browser and for a file read back from disk alike.
 */
export function mergeWorkflow(base: WorkflowSettings, patch: unknown): WorkflowSettings {
  const p = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch as Record<string, unknown> : {}
  const bool = (k: 'multiPr' | 'requireFreshReview' | 'testFirst' | 'integrationCheck' | 'combinedPr' | 'autoMerge' | 'closeIdleAgents' | 'reapOrphans' | 'superOrchestrator' | 'notifyTeamFinished'): boolean =>
    typeof p[k] === 'boolean' ? p[k] as boolean : base[k]
  const lines = p['maxPrLines']
  return {
    multiPr: bool('multiPr'),
    requireFreshReview: bool('requireFreshReview'),
    autoRestack: p['autoRestack'] === 'offer' || p['autoRestack'] === 'auto' ? p['autoRestack'] : base.autoRestack,
    maxAgents: typeof p['maxAgents'] === 'number' && Number.isFinite(p['maxAgents'])
      ? clampAgents(p['maxAgents'])
      : base.maxAgents,
    maxPrLines: lines === null ? null
      : typeof lines === 'number' && Number.isFinite(lines) && lines > 0 ? Math.round(lines)
      : base.maxPrLines,
    testFirst: bool('testFirst'),
    integrationCheck: bool('integrationCheck'),
    defaultStrategy: p['defaultStrategy'] === 'auto' || STRATEGIES.includes(p['defaultStrategy'] as Strategy)
      ? p['defaultStrategy'] as WorkflowSettings['defaultStrategy']
      : base.defaultStrategy,
    combinedPr: bool('combinedPr'),
    models: mergeModels(base.models ?? DEFAULT_MODELS(), p['models']),
    autoMerge: typeof p['autoMerge'] === 'boolean' ? p['autoMerge'] : base.autoMerge ?? true,
    maxActiveAgents: whole(p['maxActiveAgents'], MIN_ACTIVE, MAX_ACTIVE, base.maxActiveAgents ?? DEFAULT_WORKFLOW.maxActiveAgents),
    maxChecks: whole(p['maxChecks'], MIN_CHECKS, MAX_CHECKS, base.maxChecks ?? DEFAULT_WORKFLOW.maxChecks),
    closeIdleAgents: typeof p['closeIdleAgents'] === 'boolean' ? p['closeIdleAgents'] : base.closeIdleAgents ?? true,
    reapOrphans: typeof p['reapOrphans'] === 'boolean' ? p['reapOrphans'] : base.reapOrphans ?? true,
    parkIdleMinutes: whole(p['parkIdleMinutes'], 0, MAX_PARK_MINUTES, base.parkIdleMinutes ?? DEFAULT_WORKFLOW.parkIdleMinutes),
    parkAwayMinutes: whole(p['parkAwayMinutes'], 0, MAX_PARK_MINUTES, base.parkAwayMinutes ?? DEFAULT_WORKFLOW.parkAwayMinutes),
    wakeAtOnce: whole(p['wakeAtOnce'], MIN_WAKE, MAX_WAKE, base.wakeAtOnce ?? DEFAULT_WORKFLOW.wakeAtOnce),
    autoTrustTiles: typeof p['autoTrustTiles'] === 'boolean' ? p['autoTrustTiles'] : base.autoTrustTiles ?? true,
    superOrchestrator: typeof p['superOrchestrator'] === 'boolean' ? p['superOrchestrator'] : base.superOrchestrator ?? false,
    notifyTeamFinished: typeof p['notifyTeamFinished'] === 'boolean' ? p['notifyTeamFinished'] : base.notifyTeamFinished ?? false,
    // Kept as typed when it names at least one role; else what it was.
    teamRoster: typeof p['teamRoster'] === 'string' && rosterRoles(p['teamRoster']).length ? p['teamRoster'].trim().slice(0, 400)
      : base.teamRoster ?? DEFAULT_TEAM_ROSTER,
  }
}

/** A whole number in [min, max], or `was` when it is not a number. */
function whole(v: unknown, min: number, max: number, was: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : was
}

/** Role by role, field by field: a model that is not a model name, or an unknown effort, counts as unset. */
function mergeModels(base: Record<AgentRole, RoleModel>, patch: unknown): Record<AgentRole, RoleModel> {
  const p = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch as Record<string, unknown> : {}
  const out = {} as Record<AgentRole, RoleModel>
  for (const role of AGENT_ROLES) {
    const was = base[role] ?? { model: null, effort: null }
    const r = p[role] && typeof p[role] === 'object' ? p[role] as Record<string, unknown> : {}
    const model = !('model' in r) ? was.model
      : typeof r['model'] === 'string' && MODEL_NAME.test(r['model']) ? r['model'] : null
    const effort = !('effort' in r) ? was.effort
      : EFFORTS.includes(r['effort'] as Effort) ? r['effort'] as Effort : null
    out[role] = { model, effort }
  }
  return out
}

/* ---------- tickets, plans and stacks ---------- */

/** A repository a ticket works in: a local clone, never a remote. */
export interface TicketRepo {
  /** Short and unique within the ticket: the repository's name, e.g. "cypherview.telemetry.store". */
  id: string
  /** The clone's main checkout. */
  root: string
  /** What a PR with `below: null` branches from, e.g. develop. */
  baseBranch: string
}

export interface PlannedPr {
  /** Unique across the ticket; also the n in its local ticket's key, `<KEY>-n`. */
  index: number
  /** A TicketRepo id. */
  repo: string
  /** The PR it branches from (same repo only), or null for the repo's base branch. */
  below: number | null
  title: string
  scope: string
  /** Globs in its repo, relative to the repo root; no other PR of that repo may cover the same file. */
  owns: string[]
  /** Interface names it codes against, possibly owned in another repo. */
  uses: string[]
  tests: { add: string[]; run: string[] }
  acceptance: string[]
}

export interface PlanInterface {
  name: string
  /** The PR that provides it. */
  owner: number
  /** What users of it code against, in words or signatures. */
  contract: string
}

/** A file more than one PR needs: only `owner` edits it; the others ask it to (request_change). */
export interface SharedFile {
  repo: string
  path: string
  owner: number
  why: string
}

export interface Plan {
  /** Bumps on every revision and amendment. */
  version: number
  summary: string
  prs: PlannedPr[]
  shared: SharedFile[]
  interfaces: PlanInterface[]
  /** Repo ids, when the change must ship in an order; null when it need not. */
  deployOrder: string[] | null
  /** Repositories the planner needs beyond the ones the ticket started with. */
  addRepos: Array<{ path: string; base: string | null; why: string }>
  /** The docs the ticket should change, or why it changes none. */
  docs: { files: Array<{ repo: string; path: string }> } | { none: string }
  /** The planner's recommended strategy and why. Absent only on plans made before strategies. */
  advice?: StrategyAdvice
}

/** What the planner weighs to recommend a strategy. */
export type StrategyFactor = 'coupling' | 'overlap' | 'size' | 'repos' | 'review' | 'shipping'
export const STRATEGY_FACTORS: readonly StrategyFactor[] = ['coupling', 'overlap', 'size', 'repos', 'review', 'shipping']

export interface StrategyAdvice {
  recommended: Strategy
  /** One line per factor, and the strategy it points to, if any. */
  factors: Array<{ factor: StrategyFactor; note: string; favours: Strategy | null }>
  /** What each strategy would mean for this ticket, for the plan card's picker. */
  means: Record<Strategy, string>
}

/** What a screen needs of a ticket for its tab badge and stack rail (state message). */
export interface TicketView {
  id: string
  localKey: string
  title: string
  projectId: string | null
  phase: TicketPhase
  /** PRs reviewed or further, of all. */
  done: number
  total: number
  /** How its units land; null until the plan is approved (or picked on the plan card). */
  strategy: Strategy | null
  /** Ready to push: every lane reviewed and tested together, waiting only to go up. */
  ready?: boolean
  /** One row per repo, its PRs bottom up. */
  repos: Array<{
    id: string
    baseBranch: string
    /** Its integration check, once one has run; `slot`: its integration check's tile, while it is open. */
    integration: { status: Integration['status']; sha: string | null; slot?: number | null; queued?: boolean } | null
    /** Its single PR, or independent PRs' final PR. */
    combined: { branch: string; status: CombinedPr['status']; prUrl: string | null; commits: Array<{ unit: number; verified: boolean }> } | null
    prs: Array<{
      index: number
      key: string
      title: string
      status: PrStatus
      /** What it sits on: another PR's key, or the base branch. */
      on: string
      branch: string
      prUrl: string | null
      work: PrWork
      reviewing: boolean
      queued: boolean
      needsRestack: boolean
      blocked: string | null
      paused: boolean
      /** The coder's tile, when it is open. */
      slot: number | null
      /** Its reviewer's tile, while it is being reviewed. */
      reviewSlot?: number | null
      /** The PR it asked for a change and waits on (request_change), e.g. "CHV-1-3"; not the user. */
      waitingOn?: string | null
      /** A follow-up PR, made after the ticket (or its lane) was done. */
      followUp?: boolean
      /** Kept on its branch: its repo has no remote (StackPr.localOnly). */
      localOnly?: boolean
      /** Its PR's review comments, e.g. "2 review comments: 1 fixed, 1 replied". */
      comments?: string | null
    }>
  }>
}

export const MIN_PRS = 1
export const MAX_PRS = 16

export type PrStatus = 'planned' | 'coding' | 'tests-passing' | 'in-review' | 'review-clean' | 'pushed' | 'merged'

export type FindingSeverity = 'high' | 'medium' | 'low' | 'nit'

export type FindingResolution =
  | 'open' | 'fix-requested' | 'fixed' | 'verified'
  /** The user's call, with a reason. */
  | { skipped: string }
  /** The coder's call after looking: not really an issue, with a reason. */
  | { declined: string }

export interface Finding {
  id: string
  severity: FindingSeverity
  file: string | null
  line: number | null
  summary: string
  /** High and medium findings hold the PR; low and nit are advisory. */
  holds: boolean
  resolution: FindingResolution
  /** The file belongs to another PR: that PR fixes it, and both are held until it does. */
  routedTo: number | null
  /** How the reviewer showed it: a failing command and its output, or the changed line. A high or medium finding holds only with one. */
  proof?: string | null
  /** Already on the base before this unit: never holds; listed as a follow-up. */
  preExisting?: boolean
}

/** Where a tile is, in terms that survive a restart (as card-store.ts keeps them). */
export interface TileAt {
  projectId: string
  slot: number
  claudeId: string | null
}

export interface Review {
  round: number
  reviewer: TileAt | null
  range: { base: string; head: string }
  findings: Finding[]
}

/** What a PR's coder is doing for the engine right now; anything but idle and queued is an agent at work. */
export type PrWork = 'idle' | 'coding' | 'fixing' | 'restacking' | 'pushing' | 'merging'

export interface StackPr {
  index: number
  branch: string
  worktree: string | null
  status: PrStatus
  work: PrWork
  /** A fresh reviewer is reviewing it now. */
  reviewing: boolean
  /** Held by the user: nothing new is started for it. */
  paused: boolean
  /** The PR below moved: rebase onto its new head from `from` (its old head) once approved. */
  /** `at`: when it was put off (Later); tring does it itself STALL_MS after. */
  /** `head`: its head when the rebase was sent, to tell whether its own change came out the same. */
  restack: { from: string; approved: boolean; deferred: boolean; at?: number; head?: string } | null
  /** The user clicked Push: its push hook lets one push through. */
  pushAllowed: boolean
  /** The last hook or report from its agents, for spotting a stuck one. */
  lastActivity: number
  /** Review rounds in a row that each brought new held findings. */
  heldRounds: number
  coder: TileAt | null
  /** Kept after the coder's tile closes, for `claude --resume`. */
  coderConversation: string | null
  flags: {
    needsRestack: boolean
    baseFailing: boolean
    blocked: string | null
    interfaceReady: boolean
    /** Its own tests are red. Everything waiting on it gets baseFailing. */
    failing: boolean
    /** Pushed, then restacked: the rebased branch waits for the user's push. */
    repush?: boolean
  }
  /** The head of `below` (or of the base branch) this PR sits on. */
  baseSha: string | null
  headSha: string | null
  review: Review | null
  prUrl: string | null
  /** Changes the user asked for after reviewing the built work, waiting for its coder (schedule). */
  changes?: string[]
  /** Making such a change: a head it moves restacks what sits on it without asking, until it is review-clean again. */
  changing?: boolean
  /** What tring did by itself about its quiet agent, for one piece of work (`for`): nudges, then a fresh agent (engine tick). */
  selfHelp?: { for: string; n: number }
  /** Files another PR owns that its edits were refused, latest first: its card offers to let it edit them. */
  denied?: Array<{ path: string; owner: number }>
  /**
   * Rebased after a clean review, and its own change differs (patch-id): the
   * next review looks only at what the rebase changed (git range-diff), not the
   * whole PR again. `before` is what was reviewed, `after` what it is now.
   */
  restackReview?: { before: { base: string; head: string }; after: { base: string; head: string } } | null
  /** What tring last pushed of its branch: a head that differs is pushed again once it is reviewed. */
  pushedSha?: string | null
  /** Merged into the branch of the PR below it (a stacked PR), not into the base: the PRs on it sit on that one now. */
  mergedInto?: number | null
  /** tring could not merge its PR, why: not tried again until it is pushed again. */
  mergeFailed?: string | null
  /**
   * A follow-up PR: a change asked for after the lane it is about (`of`) merged,
   * on its own branch off the base (bugfix/<KEY>-<short>), into the base. Not
   * Ticket.followUps, which lists problems found already on the base.
   */
  followUp?: { of: number | null; text: string; at: number } | null
  /** When it was last pushed (or its PR opened): its PR's comments are read for a while after (runner readComments). */
  commentsSince?: number | null
  /**
   * Its repo has no remote: the lane is committed on its branch and kept
   * there, never pushed and with no PR, until the repo has an origin.
   */
  localOnly?: boolean
}

/**
 * A comment a reviewer (often an AI reviewer) left on one of the ticket's PRs,
 * and what became of it. Kept for the ticket's life: a comment id here is never
 * triaged again, across restarts too.
 */
export interface ReviewComment {
  /** The forge's id for it. */
  id: number
  /** The PR (lane) it was left on, and that PR's URL, where the reply goes. */
  pr: number
  url: string
  author: string
  text: string
  file: string | null
  line: number | null
  /** When tring first saw it. */
  at: number
  /**
   * open: an agent is triaging it; fixed / replied: answered on the PR; asked:
   * the agent could not call it, so it waits for the user (a card); left: the user said leave it.
   */
  status: 'open' | 'fixed' | 'replied' | 'asked' | 'left'
  /** The PR whose agent triages it: its own, or a follow-up once it merged. */
  by: number
  /** The agent's question for the user, while asked. */
  question?: string
  /** The commit that fixed it. */
  commit?: string
}

/**
 * Leave for a PR to edit a file another PR owns, the owner keeping it too: the
 * owner granted it (answer_request), tring did while the owner was not at work,
 * or the user did. Whole files: an edit's lines are not tracked.
 */
export interface FileLease {
  repo: string
  /** Repo-relative, forward slashes. */
  path: string
  /** The PR that may edit it now. */
  to: number
  /** The PR that owns it in the plan. */
  owner: number
  by: 'owner' | 'tring' | 'user'
  why: string
  at: number
}

/** A PR's ask of the PR that owns files it needs (request_change), answered by that PR's agent. */
export interface PeerRequest {
  /** r1, r2, … */
  id: string
  from: number
  to: number
  what: string
  /** The files it is about, repo-relative: what a lease would cover. */
  files: string[]
  at: number
  /** open until the owner answers: it made the change (done), let the asker edit the files (leased), or declined. */
  status: 'open' | 'done' | 'leased' | 'declined'
  answer?: string
}

/**
 * A question the planner put to the user before planning (`ask_user`), one
 * at a time: the questions belong there, so the build need not ask any.
 */
export interface InterviewQuestion {
  /** 1, 2, … in the order asked. */
  n: number
  question: string
  /** Why it matters for the plan. */
  why: string
  /** Lettered A, B, C… */
  choices: Array<{ key: string; label: string; note?: string }>
  /** The key of the choice the planner recommends. */
  recommended: string
  /** What the user picked or wrote; null while it is open. */
  answer: string | null
}

/** A call a coder made itself where the brief was silent (`record_decision`), for the user to check after the build. */
export interface BuildDecision {
  pr: number
  decision: string
  why: string
  at: number
}

export type TicketPhase = 'planning' | 'awaiting-approval' | 'building' | 'integrating' | 'done' | 'abandoned'

/** One line of a local ticket's work log: an agent's report or a person's card action. */
export interface WorkLogEntry {
  at: number
  /** The PR it is about; null for the ticket as a whole. */
  pr: number | null
  who: 'planner' | 'coder' | 'reviewer' | 'integrator' | 'user' | 'tring'
  text: string
}

export interface Ticket {
  id: string
  /** The tracker's key, e.g. "CHV-3193"; null for a ticket started from an idea. */
  key: string | null
  /** What its local tickets are keyed from: `key`, or a minted TRING-<n>. */
  localKey: string
  title: string
  text: string
  /** Where the text came from: "goby", "pasted"… Informational; tring knows no tracker. */
  source: string
  repos: TicketRepo[]
  /** The ticket tab. */
  projectId: string | null
  phase: TicketPhase
  plan: Plan | null
  /** One per planned PR once the plan is approved; empty before. */
  prs: StackPr[]
  /** This ticket's agents slider. */
  maxAgents: number
  log: WorkLogEntry[]
  createdAt: number
  /**
   * Cards the user dismissed from the orchestrator, by card id, with what
   * each said then (cardFingerprint). Only the inbox leaves them out: the
   * ticket, its tab and ticket_status are as they were. A card that says
   * something new (a new event) shows again.
   */
  dismissed?: Record<string, string>
  /** Interface changes a lower PR asked for, waiting for the user. */
  amendments: Array<{ id: string; pr: number; name: string; contract: string; why: string }>
  /** How far each repo's base branch moved on its remote since the lanes were based on it. */
  /**
   * `units`: the lanes (by root) still to be rebased onto it, each dropped once it is
   * handed its restack; `head`: the base commit it moved to.
   */
  baseMoved: Record<string, { commits: number; conflict: boolean; units?: number[]; head?: string }>
  /** The planner's last errors, while it is revising. */
  planErrors: string[]
  /** Cleaned up: kept for the record (Recent tickets), no longer on any card. */
  archived?: boolean
  /** Each pushed PR's CI, where the forge says (GitHub through gh). */
  ci?: Record<number, 'green' | 'red' | 'pending'>
  /** How its units land, chosen by the user on the plan card; null until the plan is approved. */
  strategy: Strategy | null
  /** Independent PRs through a feature branch and one final PR. */
  combinedPr: boolean
  /** Whether pushes wait for the integration check: Settings at the time the plan was approved. */
  integrationCheck: boolean
  /** Each repo's integration check, by repo id. */
  integration: Record<string, Integration>
  /** One PR per repo made of the units' commits (single), or independent's final PR, by repo id. */
  combined: Record<string, CombinedPr>
  /** Problems a review found that were already on the base: listed, never holding a PR. */
  followUps: Array<{ pr: number; summary: string }>
  /** The planner's questions to the user and their answers, in order. */
  interview: InterviewQuestion[]
  /** The user said "enough questions": the planner decides the rest. */
  interviewClosed?: boolean
  /** The coders' own calls during the build, shown on the built card for the user to check. */
  decisions: BuildDecision[]
  /** What its branches are named under: feature/, bugfix/ or hotfix/. Never the base branch. Absent: feature. */
  branchKind?: BranchKind
  /** Files a PR may edit beyond the ones it owns. */
  leases?: FileLease[]
  /** The PRs' asks of each other (request_change), in order. */
  requests?: PeerRequest[]
  /**
   * Per repo: the tips its integration check would test, and since when they
   * have held still with nothing in flight. The check starts once they have
   * for a while (EngineEnv.integrationSettleMs), so a burst of restacks is
   * tested once, at the end.
   */
  settling?: Record<string, { tips: Record<number, string>; since: number }>
  /**
   * The watchdog (engine watch): since when nothing has been at work, queued or
   * waiting on the user; once it found no next step it can take, why, for the
   * one card that says so.
   */
  stall?: { since: number; reasons?: string[] } | null
  /** What agents (or tring) found out about a repo's environment, for every agent after them (each PR's handoff). */
  quirks?: Array<{ repo: string; text: string; by: string; at: number }>
  /** What would start now but waits for room (the ticket's agents, or tring's limits across tickets): shown "queued". */
  queued?: { prs: number[]; repos: string[] } | null
  /** Reviewers' comments on its PRs, each triaged once. */
  comments?: ReviewComment[]
}

export const BRANCH_KINDS = ['feature', 'bugfix', 'hotfix'] as const
export type BranchKind = typeof BRANCH_KINDS[number]

/** A repo's units merged onto its base and tested together. */
export interface Integration {
  status: 'waiting' | 'conflict' | 'running' | 'passing' | 'failing'
  /** The base commit it used. */
  base: string | null
  /** Unit -> the head it used. */
  tips: Record<number, string>
  /** The merge (or assembled head) that was tested. */
  sha: string | null
  /** Its tree (`git rev-parse <sha>^{tree}`): what a result is really about, whatever the merge commits are called. */
  tree?: string | null
  /** Trees that passed before, latest last: the same tree again passes without a run. */
  passed?: string[]
  /** tring's own checkout of it, detached: offered by Clean up. */
  worktree?: string | null
  conflict: { units: number[]; files: string[] } | null
  evidence: string | null
}

/** The one PR several units land in. */
export interface CombinedPr {
  branch: string
  base: string
  units: number[]
  /** In order: each unit's commit, verified when its tree is the one its unit was reviewed and tested on. */
  commits: Array<{ unit: number; sha: string; verified: boolean }>
  status: 'local' | 'pushed' | 'merged'
  /** Its branch exists on origin (independent PRs target it); while being pushed there, 'pushing'. */
  onOrigin: boolean | 'pushing'
  /** A single PR: the assembled head last pushed, which the next push replaces only if it is still there. */
  pushedSha?: string | null
  /** tring's last push of it failed, why: it is not tried again by itself until the user says push. */
  failed?: string | null
  prUrl: string | null
}
