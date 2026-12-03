import {
  clampAgents, STRATEGIES, STRATEGY_NAMES, strategyPhrase, type Strategy, type StrategyAdvice, type PlanInterface, type Finding, type FindingSeverity, type PlannedPr, type PrStatus, type StackPr, type Ticket,
  type FileLease, type PeerRequest, type TicketRepo, type WorkflowSettings,
} from '@tring/shared/workflow'
import { fits, matches, validatePlan } from './plan.ts'
import { isPrUrl } from './forge.ts'

/**
 * The stack engine: every rule of the multi-PR workflow, as a pure function.
 *
 *   step(ticket, event, env) -> { ticket, commands, notice }
 *
 * Events are what happened — a plan submitted, a coder's report, a review, a
 * card action, a branch head that moved, the clock. Commands are what should
 * happen next, for the tile layer to carry out: start a coder in a new
 * worktree, prompt it, start a fresh reviewer, close a tile. The engine runs
 * nothing, reads no git and touches no file, so every gate here is a plain
 * function of its inputs (and tested as one).
 *
 * The cards a ticket shows are derived from it (cardsFor), never stored: an
 * action is valid exactly when the cards the ticket shows now still offer it,
 * so a button pressed on a phone after the same thing was done on the desktop
 * is refused instead of acting twice.
 */

/* ---------- inputs ---------- */

/** What git said about a worktree when an agent reported, checked by the caller (pure git, no LLM). */
export interface GitCheck {
  head: string
  clean: boolean
  /** The branch checked out in the worktree ('' when detached); absent when the caller did not look. */
  branch?: string
  /** restacked only: whether the unit's own change differs (git patch-id). */
  diffChanged?: boolean
  /** restacked only: the commit it was rebased onto, as it was then. */
  base?: string
}

export interface ReviewFinding {
  severity: FindingSeverity
  file: string | null
  line: number | null
  summary: string
  /** A failing command and its output, or the changed line: what makes a high or medium finding hold. */
  proof?: string | null
  /** The problem was on the base already. */
  preExisting?: boolean
}

export type EngineEvent =
  | { type: 'start' }
  | { type: 'planSubmitted'; plan: unknown; addedRepos?: TicketRepo[] }
  /** value: a number for the agents slider; for approve, the strategy (`independent:combined` for the final PR). */
  | { type: 'action'; cardId: string; action: string; text?: string; value?: number | string }
  /**
   * The PR's worktree: made by tring, or `adopted`, one a coder made itself on
   * the PR's branch (tring could not), with `head` where its branch is now.
   */
  | { type: 'worktree'; pr: number; path: string; baseSha: string; head?: string; adopted?: boolean }
  /** A repo that had no remote has an origin now: its local-only lanes are pushed after all. */
  | { type: 'remoteAdded'; repo: string }
  | { type: 'report'; pr: number; kind: 'interface_ready' }
  | { type: 'report'; pr: number; kind: 'tests_passing' | 'restacked'; sha: string; evidence: string; git: GitCheck }
  | { type: 'report'; pr: number; kind: 'tests_failing'; evidence: string }
  /** The integration check of a repo: merged (tested next), conflicting, its result, or tring could not run it. */
  | { type: 'integration'; repo: string; result: IntegrationResult }
  /** byHand: tring could not open the PR, and url is the link for the user to open it. */
  | { type: 'report'; pr: number; kind: 'pushed'; url: string; byHand?: boolean }
  | { type: 'blocked'; pr: number; reason: string }
  | { type: 'resolveFinding'; pr: number; finding: string; outcome: 'fixed' | 'declined'; note: string }
  /** testsRan false: the reviewer could not run them (its tile, the environment): said, not held; the integration check runs them. */
  | { type: 'review'; pr: number; findings: ReviewFinding[]; testsPassed: boolean; testsRan?: boolean; evidence: string; range: { base: string; head: string } }
  /**
   * A PR asks the PR that owns files it needs (request_change). `files`: what a
   * lease would cover. `ownerAway`: the owner's agent is not at work (paused,
   * its tile closed or down), so tring lets the asker edit the files itself.
   */
  | { type: 'requestChange'; from: number; to: number; what: string; files?: string[]; ownerAway?: boolean }
  /** The owner's answer (answer_request): it made the change, lets the asker edit the files, or declines. */
  | { type: 'answerRequest'; pr: number; id: string; outcome: 'done' | 'lease' | 'decline'; note: string }
  /** A repo's running integration check has no agent (its tile at a bare shell, closed, or never made): it runs again from the start. */
  | { type: 'restartCheck'; repo: string; why: string }
  /** tring's edit gate refused a PR a file another PR owns. */
  | { type: 'editDenied'; pr: number; path: string; owner: number }
  /** The user lets a PR edit a file another PR owns (the orchestrator's ticket_action lease). */
  | { type: 'lease'; pr: number; path: string; why: string }
  | { type: 'amendInterface'; pr: number; name: string; contract: string; why: string }
  /** To a PR still building, a note; to one built and not yet pushed, a change the user asks for (its coder makes it, then it is reviewed again). */
  /**
   * The user's words for a PR. Without `pr`, routed by `repo` and `files` (and
   * PR keys, paths and repo names in the text). For a merged lane, or a done
   * ticket, it becomes a follow-up PR (followUp) and the ticket reopens.
   */
  | { type: 'tell'; pr?: number; text: string; repo?: string; files?: string[] }
  /** The planner's question to the user, before it plans (`ask_user`). */
  | { type: 'ask'; question: string; why: string; choices: Array<{ label: string; note?: string }>; recommended: number }
  /** A coder's own call where its brief is silent (`record_decision`). */
  | { type: 'decision'; pr: number; decision: string; why: string }
  | { type: 'headMoved'; pr: number; sha: string }
  /** A PR with a restack pending already sits on what it would be rebased onto (git merge-base): nothing to do. */
  | { type: 'onTop'; pr: number; base: string }
  /** Something about a repo's environment every agent there should know (record_quirk, or tring's own look at a worktree). */
  | { type: 'quirk'; repo: string; text: string; by: string; pr?: number }
  /** Push what is ready now, a lane (from `pr`) or every lane: the orchestrator's manual override. */
  | { type: 'pushNow'; pr?: number }
  /** Restack a PR now, whatever its restack card says (the orchestrator's ticket_action restack). */
  | { type: 'restackNow'; pr: number }
  /** units: the ones that would conflict with the moved base; head: the base's new head. */
  | { type: 'baseMoved'; repo: string; commits: number; conflict: boolean; units?: number[]; head?: string }
  /** A combined PR's feature branch is on origin now, or could not be pushed there. */
  | { type: 'combinedReady'; repo: string; error?: string }
  | { type: 'combinedOpened'; repo: string; url: string; byHand?: boolean }
  /** A single PR's assembled branch pushed (and its PR opened, the first time: url), or not (error). */
  | { type: 'combinedPushed'; repo: string; sha: string; url?: string; byHand?: boolean; error?: string }
  | { type: 'merged'; pr: number; into?: number | null }
  /** tring pushed a lane's branch (and opened or pointed its PR: url), or could not (error). */
  /** `local`: not pushed, as its repo has no remote; the lane is kept on its branch (localOnly). */
  | { type: 'lanePushed'; pr: number; sha: string; url?: string | null; byHand?: boolean; error?: string; local?: boolean }
  /** A lane pushed without a forge token got its PR after all (opened, or one already open for its branch). */
  | { type: 'prOpened'; pr: number; url: string; into: string }
  /** tring merged a lane's PR (into the PR below: its branch is at `head` now), or could not (error). */
  | { type: 'laneMerged'; pr: number; into: number | null; head?: string | null; error?: string }
  /** What the forge has of a PR's comments now (tring's own replies left out): the new ones are triaged. */
  | { type: 'prComments'; pr: number; comments: PrCommentIn[] }
  /** An agent answered a review comment: tring posted its reply (fixed, replied), or it asks the user. */
  | { type: 'commentAnswered'; pr: number; id: number; outcome: 'fixed' | 'replied' | 'ask'; text: string; commit?: string }
  | { type: 'tileClosed'; role: 'coder'; pr: number }
  | { type: 'activity'; pr: number }
  /**
   * tring restarted and reopened the ticket's agents: their stuck clocks start
   * again. `prs`, when given, are the only PRs whose agents came back (the
   * ticket's tab was gone and had to be made again: runner reopen).
   */
  | { type: 'resumed'; prs?: number[]; newTab?: boolean }
  | { type: 'tick' }

/** A comment on a PR as the forge has it. */
export interface PrCommentIn { id: number; author: string; text: string; file: string | null; line: number | null }

export type IntegrationResult =
  /** commits: a single PR's, one per unit, as assembled. */
  | { status: 'merged'; sha: string; base: string; worktree?: string; commits?: Array<{ unit: number; sha: string; verified: boolean }>; tree?: string }
  | { status: 'conflict'; units: number[]; files: string[] }
  | { status: 'passing' | 'failing'; sha: string; evidence: string }
  | { status: 'error'; why: string }

export interface EngineEnv {
  now: number
  settings: Pick<WorkflowSettings, 'requireFreshReview' | 'autoRestack' | 'integrationCheck' | 'defaultStrategy' | 'combinedPr'> & { autoMerge?: boolean; closeIdleAgents?: boolean }
  /**
   * The room tring's limits across tickets leave this one: the limits less what
   * the other tickets have at work (agents, integration checks). This ticket's
   * own work is taken off in schedule. Absent: no limit beyond the ticket's own.
   */
  global?: { agents: number; checks: number }
  /** Claude usage is past 90 %: no new agent starts. */
  quotaHigh: boolean
  repoIdForPath: (path: string) => string
  /** The branch for a PR, named like the repo's own; a default otherwise. */
  branchFor?: (t: Ticket, p: PlannedPr) => string
  /** The feature branch of a repo's combined PR, named like the repo's own. */
  combinedBranchFor?: (t: Ticket, repo: string) => string
  /**
   * How long a repo's tips must hold still, with nothing in flight, before its
   * integration check starts (Ticket.settling). 0 or absent: at once.
   */
  integrationSettleMs?: number
}

/* ---------- outputs ---------- */

/** One piece of work for a PR's coder: the tile layer opens (or reopens) its tile and prompts it. */
export type Job =
  | { kind: 'code' }
  | { kind: 'fix'; findings: Finding[] }
  /** Rebase onto `onto` from `from` (the old base), run its tests, report restacked; retarget its PR when `retarget`. */
  | { kind: 'restack'; onto: string; from: string; retarget: string | null }
  | { kind: 'push'; base: string }
  /** What the user asked to change after reviewing the built work. */
  | { kind: 'change'; text: string }
  /** A follow-up PR's first job: the change asked for after `of` merged, on a new branch off `base`. */
  | { kind: 'followUp'; text: string; of: number | null; base: string }

/** A message for an agent that is not a piece of work: delivered when it is next idle. */
export type Note =
  | { kind: 'revise'; text: string }
  | { kind: 'rejected'; why: string }
  | { kind: 'lowerMoved'; lower: number; from: string; to: string }
  | { kind: 'nudge' }
  | { kind: 'tell'; text: string }
  /** New review comments on `on`'s PR (`url`), to triage. */
  | { kind: 'reviewComments'; url: string; on: number; comments: PrCommentIn[]; merged: boolean }
  | { kind: 'changeRequest'; from: number; what: string; id?: string; files?: string[] }
  /** The answer to a PR's request_change, from the owner's agent or from tring while the owner was away. */
  | { kind: 'peerAnswer'; from: number; outcome: 'done' | 'leased' | 'declined'; files: string[]; note: string; by: 'owner' | 'tring' }
  /** The user let it edit files another PR owns. */
  | { kind: 'leased'; files: string[] }
  | { kind: 'interfaceChanged'; name: string; contract: string }
  | { kind: 'amendRejected'; name: string }
  /** The user answered the planner's question `n`; `closed`: and wants no more. */
  | { kind: 'answer'; n: number; question: string; answer: string; closed: boolean }

export type Command =
  | { do: 'startPlanner' }
  | { do: 'closePlanner' }
  | { do: 'notePlanner'; note: Note }
  /** Before a PR's first work: its worktree, branched from `from` as it is now. */
  | { do: 'createWorktree'; pr: number; repo: string; branch: string; from: string }
  | { do: 'work'; pr: number; job: Job; newTile: boolean }
  | { do: 'note'; pr: number; note: Note }
  /**
   * A fresh reviewer tile; `recheck` lists what the last round's coder fixed or declined.
   * `restack`: only what a rebase changed in a reviewed PR (git range-diff before..after).
   */
  | { do: 'review'; pr: number; round: number; range: { base: string; head: string }; recheck: Finding[];
    restack?: { before: { base: string; head: string }; after: { base: string; head: string } } }
  | { do: 'closeCoder'; pr: number }
  /** The coder's tile again, with a fresh conversation and its brief. */
  | { do: 'freshCoder'; pr: number }
  /** Merge `tips` (each unit's branch at its head) onto the repo's base and have an integrator test the result. */
  /** assemble: a single PR's units, in order, each its own change from..head and its commit message. */
  | { do: 'integrate'; repo: string; base: string; tips: Array<{ unit: number; branch: string; sha: string }>;
    assemble?: Array<{ unit: number; from: string; head: string; message: string }> }
  /** Push a single PR's assembled branch (replacing `expect` if it was pushed before) and open its PR the first time. */
  | { do: 'pushCombined'; repo: string; sha: string; expect: string | null }
  /**
   * tring pushes a lane's branch itself (never a coder): `sha` to origin's branch of
   * the same name, with --force-with-lease on what is there, then opens its PR into
   * `base`, or points the one it has there. Guarded in the runner (guard.ts).
   */
  | { do: 'pushLane'; pr: number; sha: string; base: string }
  /**
   * Merge a lane's PR into `target`: the branch of the PR below it (`into`), or
   * the ticket's feature branch (into null). The runner checks guard.ts first.
   */
  | { do: 'mergeLane'; pr: number; into: number | null; target: string }
  /** Push the combined PR's feature branch to origin, made from `from` on origin. */
  | { do: 'prepareCombined'; repo: string; from: string }
  /** Open the final PR: the combined PR's branch into its base. */
  | { do: 'openFinal'; repo: string }
  | { do: 'closeAll' }

export interface StepResult {
  ticket: Ticket
  commands: Command[]
  /** Why the event changed nothing, for whoever sent it. */
  notice: string | null
}

/** Busy with no hooks or reports for this long counts as stuck. */
export const STUCK_MS = 10 * 60_000
/** What the stuck check sets a PR's blocked flag to: tring's own, not an agent's `blocked`. */
export const STUCK_REASON = `no activity for ${Math.round(STUCK_MS / 60_000)} minutes`
/** Nudges tring sends a quiet agent itself, one per STUCK_MS, before it gives a coder a fresh agent. */
export const AUTO_NUDGES = 2
const isStuck = (reason: string | null): boolean => !!reason?.startsWith(STUCK_REASON)
/** How many trees that passed a repo's integration check are remembered. */
const PASSED_TREES = 10
/** Review rounds in a row that each bring new held findings before the PR counts as stuck. */
export const MAX_HELD_ROUNDS = 3
const HELD_REASON = `${MAX_HELD_ROUNDS} review rounds in a row brought new held findings`

/**
 * How the blocked flag starts when the PR's agent is not running and tring
 * could not bring it back (runner revive): a nudge would be typed into a bare
 * shell, so its card offers a fresh agent instead.
 */
export const NOT_RUNNING = 'agent not running'

export function notRunning(reason: string): boolean {
  return reason.startsWith(NOT_RUNNING)
}

/**
 * A PR whose agent has been quiet for STUCK_MS: tring deals with it, not the
 * user. Its coder is nudged, AUTO_NUDGES times for one piece of work, then
 * given a fresh agent with its brief; only if that is quiet too does a card
 * go up. A quiet reviewer is reminded by the runner, then carded.
 */
function selfHelp(t: Ticket, pr: StackPr, env: EngineEnv, out: Command[]): void {
  const at = `${pr.status}:${pr.work}:${pr.reviewing ? 'review' : 'code'}`
  const n = pr.selfHelp?.for === at ? pr.selfHelp.n : 0
  pr.selfHelp = { for: at, n: n + 1 }
  pr.lastActivity = env.now
  if (!pr.reviewing && n < AUTO_NUDGES) {
    log(t, env, pr.index, 'tring', `${STUCK_REASON}: nudged it`)
    out.push({ do: 'note', pr: pr.index, note: { kind: 'nudge' } })
    return
  }
  if (!pr.reviewing && n === AUTO_NUDGES && pr.worktree) {
    log(t, env, pr.index, 'tring', `${STUCK_REASON} after ${AUTO_NUDGES} nudges: started a fresh agent`)
    // A fix, restack or push is sent to the new agent again (schedule); coding is its brief.
    if (pr.work !== 'coding') pr.work = 'idle'
    out.push({ do: 'freshCoder', pr: pr.index })
    return
  }
  pr.flags.blocked = pr.reviewing ? STUCK_REASON : `${STUCK_REASON}, after tring nudged it ${AUTO_NUDGES} times and started a fresh agent`
  log(t, env, pr.index, 'tring', pr.flags.blocked)
}

/**
 * What tring does by itself rather than put on the ticket's card: restack the
 * lanes onto a base that moved, and resume a paused PR that has been given work.
 */
function housekeep(t: Ticket, env: EngineEnv): void {
  if (t.phase !== 'building' && t.phase !== 'integrating') return
  // A restack waiting on nobody: under Auto, tring does it. Put off with Later or
  // offered before Auto was on, it would otherwise keep "needs restack" for ever.
  if (env.settings.autoRestack === 'auto') {
    for (const pr of t.prs) {
      if (!pr.restack || pr.restack.approved || pr.status === 'merged') continue
      pr.restack = { ...pr.restack, approved: true, deferred: false }
      log(t, env, pr.index, 'tring', `restacking ${keyOf(t, pr.index)} onto what it sits on (restacks are automatic)`)
    }
  }
  // Later means later, not never: a restack put off is done once STALL_MS has passed (one put off before this rule, at once).
  for (const pr of t.prs) {
    const r = pr.restack
    if (!r || r.approved || !r.deferred || pr.status === 'merged' || env.now - (r.at ?? 0) < STALL_MS) continue
    pr.restack = { from: r.from, approved: true, deferred: false }
    log(t, env, pr.index, 'tring', `restacking ${keyOf(t, pr.index)}: it was put off with Later`)
  }
  for (const [repo, m] of Object.entries(t.baseMoved)) if (m.commits > 0) updateLanes(t, repo, env)
  for (const pr of t.prs) {
    if (!pr.paused) continue
    // Work handed to it since: findings routed to it, a restack, a change the user asked for.
    const why = fixRequestsFor(t, pr.index).length ? 'findings to fix' : pr.restack?.approved ? 'a restack' : pr.changes?.length ? 'a change to make' : null
    if (!why) continue
    pr.paused = false
    pr.lastActivity = env.now
    log(t, env, pr.index, 'tring', `resumed: it has ${why}`)
  }
}

/**
 * The base moved: each lane is restacked onto it at a safe point, nothing in
 * it at work, under review, paused or blocked, and the repo's integration check
 * not running. Its review stands where the change is the same, and the check
 * runs again on the new tips. A pushed lane stays as it is: rebasing it would
 * need a force-push, which waits for the user's push. Independent units: only
 * those that would conflict, when the fetch said which.
 */
function updateLanes(t: Ticket, repo: string, env: EngineEnv): void {
  const m = t.baseMoved[repo]!
  if (t.integration[repo]?.status === 'running') return
  // The roots the fetch found behind the base (and for independent units, those that would conflict).
  const roots = t.prs.filter((p) => plannedOf(t, p)?.repo === repo && parentOf(t, p) === null && p.status !== 'merged' &&
    p.worktree && !(m.units?.length && !m.units.includes(p.index)))
  // Each lane is handed its restack once. Only lanes still waiting for a safe point stay in
  // the record: one already rebased (or found already on top) is never sent round again.
  const pending: number[] = []
  for (const root of roots) {
    if ((m.head && root.baseSha === m.head) || root.restack?.approved) continue
    const lane = t.prs.filter((p) => { for (let q: StackPr | null = p; q; q = parentOf(t, q)) if (q === root) return true; return false })
    // A paused lane is restacked too: work handed to it resumes it (housekeep).
    if (lane.some((p) => p.work !== 'idle' || p.reviewing || p.flags.blocked)) { pending.push(root.index); continue }
    // Rebased from the base it was recorded on; without one the runner works it out (git merge-base).
    root.restack = { from: root.baseSha ?? '', approved: true, deferred: false }
    log(t, env, root.index, 'tring', `${repo}'s base moved (${m.commits} new): restacking ${keyOf(t, root.index)}${lane.length > 1 ? ' and the lane on it' : ''} onto it`)
  }
  t.baseMoved[repo] = pending.length ? { ...m, units: pending } : { commits: 0, conflict: false }
}

/** A paused PR is not stuck: a stall tring flagged on it goes (its card with it). */
function unstall(t: Ticket, pr: StackPr, env: EngineEnv): void {
  if (!isStuck(pr.flags.blocked)) return
  pr.flags.blocked = null
  log(t, env, pr.index, 'tring', 'paused: no longer watched for activity')
}

/** A blocked flag tring set itself (a stall), as opposed to the agent's own `blocked` (a question for the user). */
export function stalled(reason: string): boolean {
  return isStuck(reason) || reason === HELD_REASON || reason.startsWith('tring could not ') || notRunning(reason)
}

const RANK: Record<PrStatus, number> = {
  planned: 0, coding: 1, 'tests-passing': 2, 'in-review': 3, 'review-clean': 4, pushed: 5, merged: 6,
}
const atLeast = (pr: StackPr, s: PrStatus): boolean => RANK[pr.status] >= RANK[s]

/* ---------- the step ---------- */

export function step(ticket: Ticket, event: EngineEvent, env: EngineEnv): StepResult {
  const t = structuredClone(ticket)
  const out: Command[] = []
  const notice = apply(t, event, env, out)
  if (notice === null) {
    settle(t)
    housekeep(t, env)
    schedule(t, env, out)
    // What schedule started can move the phase back (a change to a built PR).
    settle(t)
    watch(t, env, out, event.type === 'tick')
  }
  return { ticket: notice === null ? t : ticket, commands: notice === null ? out : [], notice }
}

/** Mutates `t` for one event and adds commands; a string means "refused, nothing changed". */
function apply(t: Ticket, e: EngineEvent, env: EngineEnv, out: Command[]): string | null {
  // A done ticket still takes the user's words and its PRs' late review comments: they reopen it for a follow-up PR.
  if ((t.phase === 'abandoned' || t.phase === 'done') && e.type !== 'tick' && !(t.phase === 'done' && (e.type === 'tell' || e.type === 'prComments'))) {
    return e.type === 'action' && e.action === 'cleanup' ? 'clean up from its dialog' : `the ticket is ${t.phase}`
  }
  switch (e.type) {
    case 'start':
      if (t.phase !== 'planning' || t.plan) return 'the ticket has already started'
      log(t, env, null, 'tring', 'started the planner')
      out.push({ do: 'startPlanner' })
      return null

    case 'planSubmitted': {
      if (t.phase !== 'planning') return 'the plan is already submitted; wait for the user'
      const open = openQuestion(t)
      if (open) return `the user has not answered your question ${open.n} yet: end your turn and wait, the answer is typed to you`
      const repos = [...t.repos, ...(e.addedRepos ?? []).filter((r) => !t.repos.some((x) => x.id === r.id))]
      const r = validatePlan(e.plan, { repos, repoIdForPath: env.repoIdForPath })
      if (!r.ok) {
        // The planner hears these as submit_plan's own result, in the same turn
        // (runner.ts). Not queued for its tile as well: delivered once its turn
        // ends, which is after it has fixed them and the plan card is up, it
        // read as "your plan was not accepted" and sent it to re-plan.
        t.planErrors = r.errors
        log(t, env, null, 'planner', `submitted a plan with ${r.errors.length} problem(s)`)
        return null
      }
      t.repos = repos
      t.plan = { ...r.plan, version: (t.plan?.version ?? 0) + 1 }
      t.planErrors = []
      t.phase = 'awaiting-approval'
      // What the plan card pre-selects: the user's pick if they made one (and asked for a re-plan for it),
      // else the Settings default, or the planner's recommendation under Auto.
      if (!t.strategy) {
        t.strategy = env.settings.defaultStrategy === 'auto' ? t.plan.advice?.recommended ?? 'stacked' : env.settings.defaultStrategy
        t.combinedPr = env.settings.combinedPr
      }
      log(t, env, null, 'planner', `submitted plan v${t.plan.version}: ${t.plan.prs.length} PR(s)`)
      return null
    }

    case 'action':
      return act(t, e, env, out)

    case 'worktree': {
      const pr = prOf(t, e.pr)
      if (!pr) return `no PR ${e.pr}`
      pr.worktree = e.path
      pr.baseSha = e.baseSha
      pr.headSha = e.head ?? e.baseSha
      // What held it was the missing worktree: it is not missing now.
      if (pr.flags.blocked && /worktree/i.test(pr.flags.blocked)) pr.flags.blocked = null
      if (e.adopted) log(t, env, pr.index, 'tring', `took ${e.path} as its worktree: the coder made it on ${pr.branch}`)
      return null
    }

    case 'remoteAdded': {
      const lanes = t.prs.filter((p) => p.localOnly && repoOf(t, p)?.id === e.repo)
      if (!lanes.length) return 'unchanged'
      for (const p of lanes) { p.localOnly = false; p.pushAllowed = true }
      log(t, env, null, 'tring', `${e.repo} has a remote now: pushing its local-only lanes (${lanes.map((p) => keyOf(t, p.index)).join(', ')})`)
      return null
    }

    case 'report': return report(t, e, env, out)

    case 'blocked': {
      const pr = prOf(t, e.pr)
      if (!pr) return `no PR ${e.pr}`
      pr.flags.blocked = e.reason
      pr.work = 'idle'
      pr.lastActivity = env.now
      log(t, env, pr.index, 'coder', `blocked: ${e.reason}`)
      return null
    }

    case 'resolveFinding': {
      const owner = prOf(t, e.pr)
      const found = findFinding(t, e.finding)
      if (!owner || !found) return `no finding ${e.finding}`
      const { f, pr } = found
      if ((f.routedTo ?? pr.index) !== owner.index) return `finding ${e.finding} is for PR ${f.routedTo ?? pr.index}`
      if (f.resolution !== 'fix-requested') return `finding ${e.finding} was not sent for fixing`
      f.resolution = e.outcome === 'fixed' ? 'fixed' : { declined: e.note.trim() || 'no reason given' }
      owner.lastActivity = env.now
      log(t, env, owner.index, 'coder', `${e.outcome} ${f.id}: ${e.note}`)
      if (!fixRequestsFor(t, owner.index).length && owner.work === 'fixing') owner.work = 'idle'
      return null
    }

    case 'review': return review(t, e, env, out)

    case 'requestChange': return requestChange(t, e, env, out)
    case 'answerRequest': return answerRequest(t, e, env, out)

    case 'restartCheck': {
      const i = t.integration[e.repo]
      if (i?.status !== 'running') return `the ${e.repo} integration check is not running`
      // Waiting: schedule makes the merge again and opens a new integrator on it.
      i.status = 'waiting'
      log(t, env, null, 'tring', `${e.why}: running the ${e.repo} integration check again`)
      return null
    }

    case 'editDenied': {
      const pr = prOf(t, e.pr)
      if (!pr) return `no PR ${e.pr}`
      if (pr.denied?.[0]?.path === e.path || leased(t, e.pr, e.path)) return 'already noted'
      pr.denied = [{ path: e.path, owner: e.owner }, ...(pr.denied ?? []).filter((d) => d.path !== e.path)].slice(0, 5)
      return null
    }

    case 'lease': {
      const pr = prOf(t, e.pr)
      if (!pr) return `no PR ${e.pr}`
      const why = grant(t, e.pr, [e.path], 'user', e.why, env)
      if (why) return why
      unblockForLease(t, pr, env)
      out.push({ do: 'note', pr: e.pr, note: { kind: 'leased', files: [norm(e.path)] } })
      return null
    }

    case 'amendInterface': {
      const i = t.plan?.interfaces.find((x) => x.name === e.name)
      if (!i) return `no interface ${e.name}`
      if (i.owner !== e.pr) return `PR ${e.pr} does not own ${e.name}`
      t.amendments.push({ id: `${e.name}#${t.amendments.length + 1}`, pr: e.pr, name: e.name, contract: e.contract, why: e.why })
      log(t, env, e.pr, 'coder', `asks to change ${e.name}: ${e.why}`)
      return null
    }

    case 'tell': {
      const text = e.text.trim()
      if (!text) return 'say what to tell it'
      const pr = routeTell(t, e)
      if (typeof pr === 'string') return pr
      // Merged: its branch is finished, so the change goes on a follow-up PR off the base.
      if (pr.status === 'merged') return followUp(t, pr, text, env)
      if (changeable(pr)) {
        askChange(t, pr, text, env)
        return null
      }
      log(t, env, pr.index, 'user', `told: ${text}`)
      out.push({ do: 'note', pr: pr.index, note: { kind: 'tell', text } })
      leaseFromWords(t, pr, text, env, out)
      return null
    }

    case 'ask': {
      if (t.phase !== 'planning') return 'questions are asked before the plan is submitted'
      if (t.interviewClosed) return 'the user wants no more questions: decide the rest yourself, list it in the plan summary, and submit the plan'
      const open = openQuestion(t)
      if (open) return `question ${open.n} is still waiting for the user: one at a time; end your turn, the answer is typed to you`
      const question = e.question.trim()
      const choices = e.choices.map((c) => ({ label: c.label.trim(), ...(c.note?.trim() ? { note: c.note.trim() } : {}) })).filter((c) => c.label)
      if (!question) return 'give the question'
      if (choices.length < 2 || choices.length > LETTERS.length) return `give 2 to ${LETTERS.length} choices`
      if (!Number.isInteger(e.recommended) || e.recommended < 0 || e.recommended >= choices.length) return 'recommend one of the choices (its index, from 0)'
      const n = t.interview.length + 1
      t.interview.push({
        n, question, why: e.why.trim(), choices: choices.map((c, i) => ({ key: LETTERS[i]!, ...c })),
        recommended: LETTERS[e.recommended]!, answer: null,
      })
      log(t, env, null, 'planner', `asked: ${question}`)
      return null
    }

    case 'decision': {
      const pr = prOf(t, e.pr)
      if (!pr) return `no PR ${e.pr}`
      if (!e.decision.trim() || !e.why.trim()) return 'say what you decided and why'
      t.decisions.push({ pr: pr.index, decision: e.decision.trim(), why: e.why.trim(), at: env.now })
      pr.lastActivity = env.now
      log(t, env, pr.index, 'coder', `decided: ${e.decision.trim()} (${e.why.trim()})`)
      return null
    }

    case 'headMoved': {
      const pr = prOf(t, e.pr)
      if (!pr) return `no PR ${e.pr}`
      if (pr.headSha === e.sha) return 'unchanged'
      // A pushed PR changed outside a restack (a fix, a change): reviewed again before tring pushes it again.
      if (pr.status === 'pushed' && pr.work !== 'restacking' && pr.work !== 'pushing' && e.sha !== pr.pushedSha) {
        pr.status = 'coding'
        if (pr.work === 'idle') pr.work = 'coding'
        pr.review = null
        log(t, env, pr.index, 'tring', `its pushed branch moved to ${e.sha.slice(0, 8)}: it is tested and reviewed again before it is pushed again`)
      }
      // A change the user asked for carries on up the stack without asking again.
      moved(t, pr, e.sha, !!pr.changing, env, out)
      return null
    }

    case 'lanePushed': {
      const pr = prOf(t, e.pr)
      if (!pr || pr.work !== 'pushing') return 'no push was under way'
      pr.work = 'idle'
      pr.pushAllowed = false
      if (e.error) {
        pr.flags.blocked = `tring could not push ${pr.branch}: ${e.error}`
        log(t, env, pr.index, 'tring', pr.flags.blocked)
        return null
      }
      if (e.local) {
        // Nothing to push to: kept on its branch, not a question for the user.
        if (!pr.localOnly) log(t, env, pr.index, 'tring', `kept ${pr.branch} local: ${repoOf(t, pr)?.id ?? 'its repo'} has no remote. tring pushes it and opens its PR once it has one.`)
        pr.localOnly = true
        return null
      }
      pr.status = 'pushed'
      pr.pushedSha = e.sha
      pr.mergeFailed = null
      pr.flags.repush = false
      if (e.url) pr.prUrl = e.url
      // A reviewer (often an AI) comments within minutes of a PR or a push: read its comments for a while.
      pr.commentsSince = env.now
      log(t, env, pr.index, 'tring', `pushed ${pr.branch} (${e.sha.slice(0, 8)})${e.url ? (e.byHand ? `; open its PR: ${e.url}` : `: ${e.url}`) : ''}`)
      if (pr.coder) out.push({ do: 'closeCoder', pr: pr.index })
      return null
    }

    case 'prOpened': {
      const pr = prOf(t, e.pr)
      if (!pr || pr.status === 'merged') return `no PR ${e.pr} to open`
      if (pr.prUrl === e.url) return 'unchanged'
      pr.prUrl = e.url
      pr.commentsSince = env.now
      log(t, env, pr.index, 'tring', `its PR into \`${e.into}\`: ${e.url}`)
      return null
    }

    case 'laneMerged': {
      const pr = prOf(t, e.pr)
      if (!pr || pr.work !== 'merging') return 'no merge was under way'
      pr.work = 'idle'
      if (e.error) {
        pr.mergeFailed = e.error
        log(t, env, pr.index, 'tring', `could not merge ${keyOf(t, pr.index)}: ${e.error}`)
        return null
      }
      pr.status = 'merged'
      pr.mergedInto = e.into
      const below = e.into != null ? prOf(t, e.into) : undefined
      if (below && e.head) { below.headSha = e.head; below.pushedSha = e.head }
      log(t, env, pr.index, 'tring', `merged ${keyOf(t, pr.index)} into ${below ? keyOf(t, below.index) : t.combined[plannedOf(t, pr)?.repo ?? '']?.branch ?? 'its target'}`)
      if (pr.coder) out.push({ do: 'closeCoder', pr: pr.index })
      landed(t, out)
      return null
    }

    case 'onTop': {
      const pr = prOf(t, e.pr)
      if (!pr?.restack || pr.work === 'restacking') return 'no restack is waiting'
      pr.restack = null
      pr.baseSha = e.base
      log(t, env, pr.index, 'tring', `already on ${e.base.slice(0, 8)}: nothing to restack`)
      return null
    }

    case 'quirk': {
      const text = e.text.trim()
      if (!text) return 'say what the quirk is'
      if (!t.repos.some((r) => r.id === e.repo)) return `no repo ${e.repo}`
      const same = (x: string): string => x.toLowerCase().replace(/\s+/g, ' ')
      if ((t.quirks ?? []).some((q) => q.repo === e.repo && same(q.text) === same(text))) return 'already known'
      t.quirks = [...(t.quirks ?? []), { repo: e.repo, text, by: e.by, at: env.now }].slice(-40)
      log(t, env, e.pr ?? null, 'tring', `${e.repo} quirk (${e.by}): ${text}`)
      return null
    }

    case 'pushNow': {
      if (!t.prs.length) return 'nothing to push: no PR is built yet'
      const lanes = e.pr !== undefined ? [prOf(t, e.pr)].filter((x): x is StackPr => !!x) : t.prs.filter((p) => parentOf(t, p) === null)
      const want = lanes.flatMap((root) => lanePrs(t, root.index)).filter((p) => p.status !== 'merged' && (!atLeast(p, 'pushed') || p.flags.repush || p.headSha !== p.pushedSha))
      const ok = want.filter((p) => atLeast(p, 'review-clean') && !p.restack && !p.flags.blocked)
      if (!ok.length) {
        return want.length ? `nothing is ready to push: ${want.map((p) => `${keyOf(t, p.index)} is ${p.status}${p.restack ? ', needs restack' : ''}${p.flags.blocked ? ', blocked' : ''}`).join('; ')}`
          : 'everything is pushed already'
      }
      for (const p of ok) p.pushAllowed = true
      for (const c of Object.values(t.combined)) c.failed = null
      log(t, env, null, 'user', `push ${ok.map((p) => keyOf(t, p.index)).join(', ')}`)
      return null
    }

    case 'restackNow': {
      const pr = prOf(t, e.pr)
      if (!pr) return `no PR ${e.pr}`
      if (!pr.restack) return `${keyOf(t, e.pr)} has no restack waiting`
      if (pr.restack.approved && !pr.restack.deferred) return `${keyOf(t, e.pr)}'s restack is already on its way`
      pr.restack = { ...pr.restack, approved: true, deferred: false }
      log(t, env, pr.index, 'user', 'restack')
      return null
    }

    case 'baseMoved': {
      t.baseMoved[e.repo] = { commits: e.commits, conflict: e.conflict, ...(e.units?.length ? { units: e.units } : {}), ...(e.head ? { head: e.head } : {}) }
      // What was tested together no longer sits on the base as it is: test it again.
      const i = t.integration[e.repo]
      if (e.commits > 0 && i && i.status !== 'running' && !(e.head && i.base === e.head)) i.status = 'waiting'
      return null
    }

    case 'integration': return integration(t, e.repo, e.result, env)

    case 'combinedReady': {
      const c = t.combined[e.repo]
      if (!c || c.onOrigin !== 'pushing') return `no feature branch is being pushed for ${e.repo}`
      c.onOrigin = !e.error
      c.failed = e.error ?? null
      log(t, env, null, 'tring', e.error ? `could not push ${c.branch}: ${e.error}` : `pushed ${c.branch}, which the ${e.repo} PRs target`)
      if (e.error) for (const p of unitsIn(t, e.repo)) if (p.pushAllowed && p.work === 'idle') p.pushAllowed = false
      return null
    }

    case 'combinedPushed': {
      const c = t.combined[e.repo]
      if (!c || c.onOrigin !== 'pushing') return `no single PR is being pushed for ${e.repo}`
      if (e.error) {
        c.onOrigin = !!c.pushedSha
        c.failed = e.error
        log(t, env, null, 'tring', `could not push ${c.branch}: ${e.error}`)
        return null
      }
      c.onOrigin = true
      c.failed = null
      c.pushedSha = e.sha
      if (c.status === 'local') {
        c.status = 'pushed'
        c.prUrl = e.url ?? null
      }
      for (const p of t.prs.filter((x) => c.units.includes(x.index) && x.status !== 'merged')) {
        p.status = 'pushed'
        p.prUrl = c.prUrl
        p.pushAllowed = false
      }
      log(t, env, null, 'tring', e.byHand ? `pushed ${c.branch}; tring could not open its PR, so open it by hand: ${e.url}`
        : `pushed ${c.branch} (${e.sha.slice(0, 8)})${e.url ? `: ${e.url}` : ''}`)
      return null
    }

    case 'combinedOpened': {
      const c = t.combined[e.repo]
      if (!c || c.status !== 'local') return `no final PR to open for ${e.repo}`
      c.status = 'pushed'
      c.prUrl = e.url
      log(t, env, null, 'tring', e.byHand ? `tring could not open the final PR, so open it by hand: ${e.url}` : `opened the final PR: ${e.url}`)
      return null
    }

    case 'merged': {
      const pr = prOf(t, e.pr)
      if (!pr) return `no PR ${e.pr}`
      if (pr.status === 'merged') return 'already merged'
      pr.status = 'merged'
      pr.work = 'idle'
      if (e.into != null) pr.mergedInto = e.into
      // Merged: there is nothing of it left to rebase.
      pr.restack = null
      log(t, env, pr.index, e.into != null ? 'tring' : 'user', e.into != null ? `merged into ${keyOf(t, e.into)}` : 'merged')
      if (pr.coder) out.push({ do: 'closeCoder', pr: pr.index })
      // Comments its agent was still triaging: its tile closes, so a follow-up takes them on.
      const left = (t.comments ?? []).filter((c) => c.by === pr.index && c.status === 'open')
      if (left.length && pr.prUrl) {
        const by = triage(t, pr, pr.prUrl, left.map(({ id, author, text, file, line }) => ({ id, author, text, file, line })), env, out)
        for (const c of left) c.by = by
      }
      for (const c of childrenOf(t, pr.index)) {
        if (c.status === 'merged' || !c.worktree) continue
        c.restack = { from: pr.headSha ?? c.baseSha ?? '', approved: env.settings.autoRestack === 'auto', deferred: false }
      }
      landed(t, out)
      return null
    }

    case 'prComments': {
      const pr = prOf(t, e.pr)
      if (!pr?.prUrl) return `${keyOf(t, e.pr)} has no PR on the forge`
      const url = pr.prUrl
      const known = new Set((t.comments ?? []).filter((c) => c.url === url).map((c) => c.id))
      const fresh = e.comments.filter((c) => !known.has(c.id) && c.text.trim())
      if (!fresh.length) return 'unchanged'
      const by = triage(t, pr, url, fresh, env, out)
      t.comments = [...(t.comments ?? []), ...fresh.map((c) => ({ ...c, pr: pr.index, url, at: env.now, status: 'open' as const, by }))]
      log(t, env, pr.index, 'tring', `${fresh.length} new review comment(s) on its PR from ${[...new Set(fresh.map((c) => c.author))].join(', ')}: ` +
        `${by === pr.index ? 'its agent triages them' : `${keyOf(t, by)} triages them (it merged before they came)`}`)
      return null
    }

    case 'commentAnswered': {
      const c = (t.comments ?? []).find((x) => x.id === e.id && x.by === e.pr)
      if (!c) return `no review comment #${e.id} is ${keyOf(t, e.pr)}'s to answer`
      if (c.status !== 'open') return `review comment #${e.id} is ${c.status === 'asked' ? 'waiting for the user' : `already ${c.status}`}`
      const text = e.text.trim()
      if (!text) return 'say what you did, or what the user should decide'
      c.status = e.outcome === 'ask' ? 'asked' : e.outcome
      if (e.outcome === 'ask') c.question = text
      if (e.commit) c.commit = e.commit
      const who = prOf(t, e.pr)
      if (who) who.lastActivity = env.now
      log(t, env, c.pr, 'coder', e.outcome === 'ask' ? `asks the user about ${c.author}'s comment #${c.id}: ${text}`
        : `${e.outcome === 'fixed' ? `fixed ${c.author}'s comment #${c.id}${e.commit ? ` in ${e.commit.slice(0, 8)}` : ''}` : `replied to ${c.author}'s comment #${c.id}`}: ${text}`)
      return null
    }

    case 'tileClosed': {
      const pr = prOf(t, e.pr)
      if (!pr) return `no PR ${e.pr}`
      pr.coder = null
      // Its agent's work goes with its tile; a push or merge tring is making itself does not.
      if (pr.work !== 'idle' && pr.work !== 'pushing' && pr.work !== 'merging') pr.work = 'idle'
      return null
    }

    case 'activity': {
      const pr = prOf(t, e.pr)
      if (!pr) return `no PR ${e.pr}`
      pr.lastActivity = env.now
      return null
    }

    case 'resumed':
      // The time tring was down is not the agents': each was reopened (runner
      // resume) and is reminded where it was, which is what Nudge would do.
      // A stuck flag tring set goes with it; one an agent raised stays. A PR
      // whose agent did not come back keeps its clock, so the stuck card shows.
      if (e.newTab) log(t, env, null, 'tring', 'its tab was gone: opened a new one and brought its agents back')
      for (const pr of t.prs) {
        // A PR the user paused is theirs: no agent of it is reopened or watched.
        if (pr.paused) { unstall(t, pr, env); continue }
        if (pr.work === 'idle' && !pr.reviewing) continue
        if (e.prs && !e.prs.includes(pr.index)) continue
        pr.lastActivity = env.now
        if (isStuck(pr.flags.blocked)) {
          pr.flags.blocked = null
          log(t, env, pr.index, 'tring', 'restarted: reopened its agent')
        }
      }
      return null

    case 'tick':
      for (const pr of t.prs) {
        if (pr.paused) { unstall(t, pr, env); continue }
        const busy = pr.work !== 'idle' || pr.reviewing
        // Waiting on a peer is not stuck: an unanswered request is dealt with below.
        if (busy && !pr.flags.blocked && waitingOn(t, pr.index) === null && env.now - pr.lastActivity > STUCK_MS) selfHelp(t, pr, env, out)
      }
      if (env.settings.closeIdleAgents) closeIdle(t, env, out)
      // A request its owner has left unanswered as long: the owner is as good
      // as away, so tring lets the asker edit the files; with none named, it is stuck.
      for (const req of t.requests ?? []) {
        if (req.status !== 'open' || env.now - req.at <= STUCK_MS) continue
        const asker = prOf(t, req.from)
        if (req.files.length && !grant(t, req.from, req.files, 'tring', `${keyOf(t, req.to)} did not answer: ${req.what}`, env)) {
          req.status = 'leased'
          req.answer = `${keyOf(t, req.to)} did not answer, so tring let you edit them`
          if (asker) asker.lastActivity = env.now
          out.push({ do: 'note', pr: req.from, note: { kind: 'peerAnswer', from: req.to, outcome: 'leased', files: req.files, note: req.answer, by: 'tring' } })
        } else if (asker && !asker.flags.blocked) {
          req.status = 'declined'
          req.answer = 'no answer'
          asker.flags.blocked = `tring could not get an answer from ${keyOf(t, req.to)} to ${keyOf(t, req.from)}'s request (${req.what})`
          log(t, env, req.from, 'tring', asker.flags.blocked)
        }
      }
      return null
  }
}

function report(t: Ticket, e: Extract<EngineEvent, { type: 'report' }>, env: EngineEnv, out: Command[]): string | null {
  const pr = prOf(t, e.pr)
  if (!pr) return `no PR ${e.pr}`
  pr.lastActivity = env.now

  const verified = (r: { sha: string; git: GitCheck }): string | null => {
    if (r.git.branch !== undefined && r.git.branch !== pr.branch) {
      return `your worktree is on ${r.git.branch || 'a detached HEAD'}, not your branch ${pr.branch}: work only there (git switch ${pr.branch}, bringing your commits), then report again`
    }
    if (!r.git.clean) return 'the worktree has uncommitted changes: commit them, run the tests again and report on that commit'
    if (r.git.head !== r.sha) return `you reported on ${r.sha.slice(0, 8)}, but HEAD is ${r.git.head.slice(0, 8)}: run the tests on HEAD and report that`
    return null
  }
  const reject = (why: string): null => {
    out.push({ do: 'note', pr: pr.index, note: { kind: 'rejected', why } })
    log(t, env, pr.index, 'tring', `rejected a report: ${why}`)
    return null
  }

  switch (e.kind) {
    case 'interface_ready':
      pr.flags.interfaceReady = true
      log(t, env, pr.index, 'coder', 'interface ready')
      return null

    case 'tests_passing': {
      const why = verified(e)
      if (why) return reject(why)
      pr.headSha = e.git.head
      pr.flags.failing = false
      if (pr.work === 'coding') pr.work = 'idle'
      // A follow-up whose agent found nothing to change: no commits, so no PR; the ticket is done again.
      if (pr.followUp && pr.baseSha && e.git.head === pr.baseSha && pr.status !== 'pushed') {
        pr.status = 'merged'
        pr.work = 'idle'
        log(t, env, pr.index, 'coder', `nothing to change, so no PR: ${e.evidence}`)
        if (pr.coder) out.push({ do: 'closeCoder', pr: pr.index })
        landed(t, out)
        return null
      }
      if (pr.status === 'planned' || pr.status === 'coding') {
        pr.status = env.settings.requireFreshReview ? 'tests-passing' : 'review-clean'
      }
      log(t, env, pr.index, 'coder', `tests pass on ${e.sha.slice(0, 8)}: ${e.evidence}`)
      return null
    }

    case 'tests_failing':
      pr.flags.failing = true
      if (atLeast(pr, 'tests-passing') && pr.status !== 'pushed' && pr.status !== 'merged') {
        pr.status = 'coding'
        pr.work = 'coding'
        pr.review = null
      }
      log(t, env, pr.index, 'coder', `tests failing: ${e.evidence}`)
      return null

    case 'restacked': {
      if (!pr.restack) {
        // Said again (after a restart, a reminder): what it reports is already recorded.
        if (pr.headSha === e.git.head && pr.work !== 'restacking') return null
        return 'no restack was asked for'
      }
      const why = verified(e)
      if (why) return reject(why)
      const parent = parentOf(t, pr)
      const before = { base: pr.restack.from, head: pr.restack.head ?? pr.headSha ?? '' }
      // What it sits on now: the PR below's head, or the base commit it was rebased onto.
      pr.baseSha = parent ? parent.headSha : e.git.base ?? null
      pr.restack = null
      pr.work = 'idle'
      if (e.git.diffChanged && atLeast(pr, 'tests-passing') && pr.status !== 'merged') {
        // Its own change is different now, so its review no longer holds as it is. A PR
        // that was review-clean is looked at again only where the rebase changed it.
        const after = { base: pr.baseSha ?? '', head: e.git.head }
        const narrow = env.settings.requireFreshReview && (pr.status === 'review-clean' || pr.status === 'pushed') && !!pr.review &&
          !!before.base && !!before.head && !!after.base
        pr.status = env.settings.requireFreshReview ? 'tests-passing' : 'review-clean'
        if (narrow) pr.restackReview = { before, after }
        else pr.review = null
      }
      log(t, env, pr.index, 'coder', `restacked to ${e.git.head.slice(0, 8)}${e.git.diffChanged ? ' (its diff changed)' : ''}: ${e.evidence}`)
      if (pr.status === 'pushed' && pr.headSha !== e.git.head) pr.flags.repush = true
      if (pr.headSha !== e.git.head) moved(t, pr, e.git.head, true, env, out)
      return null
    }

    case 'pushed':
      if (pr.work !== 'pushing') return 'no push was asked for'
      pr.status = 'pushed'
      pr.prUrl = e.url
      pr.commentsSince = env.now
      pr.pushAllowed = false
      pr.work = 'idle'
      pr.flags.repush = false
      log(t, env, pr.index, 'coder', e.byHand ? `pushed; tring could not open its PR, so open its PR by hand: ${e.url}` : `pushed: ${e.url}`)
      out.push({ do: 'closeCoder', pr: pr.index })
      return null
  }
}

function review(t: Ticket, e: Extract<EngineEvent, { type: 'review' }>, env: EngineEnv, _out: Command[]): string | null {
  const pr = prOf(t, e.pr)
  if (!pr) return `no PR ${e.pr}`
  if (!pr.reviewing) return 'no review was asked for'
  pr.reviewing = false
  pr.lastActivity = env.now
  const round = (pr.review?.round ?? 0) + 1
  // What the last round's coder fixed or declined and this round did not raise again stands.
  const kept = (pr.review?.findings ?? []).map((f) => {
    const r = f.resolution
    return r === 'fixed' || (typeof r === 'object' && 'declined' in r) ? { ...f, resolution: 'verified' as const } : f
  })
  // A finding holds only when it is serious, shown, and new with this unit.
  const fresh: Finding[] = e.findings.map((f, n) => ({
    id: `${pr.index}.${round}.${n + 1}`,
    severity: f.severity,
    file: f.file,
    line: f.line,
    summary: f.summary,
    holds: (f.severity === 'high' || f.severity === 'medium') && !!f.proof?.trim() && !f.preExisting,
    resolution: 'open',
    routedTo: ownerOf(t, pr, f.file),
    proof: f.proof?.trim() || null,
    ...(f.preExisting ? { preExisting: true } : {}),
  }))
  for (const f of fresh.filter((x) => x.preExisting)) {
    t.followUps.push({ pr: pr.index, summary: `${f.file ? `${f.file}: ` : ''}${f.summary}` })
  }
  if (e.testsRan === false) {
    fresh.push({
      id: `${pr.index}.${round}.tests`, severity: 'low', file: null, line: null,
      summary: `The reviewer could not run the PR's tests (not a failure; the integration check runs them): ${e.evidence}`, holds: false, resolution: 'open', routedTo: null,
    })
  } else if (!e.testsPassed) {
    fresh.push({
      id: `${pr.index}.${round}.tests`, severity: 'high', file: null, line: null,
      summary: `The PR's tests fail when the reviewer runs them: ${e.evidence}`, holds: true, resolution: 'open', routedTo: null,
      proof: e.evidence,
    })
  }
  pr.review = { round, reviewer: null, range: e.range, findings: [...kept, ...fresh] }
  pr.restackReview = null
  const held = fresh.filter((f) => f.holds)
  pr.heldRounds = held.length ? pr.heldRounds + 1 : 0
  pr.status = held.length ? 'in-review' : 'review-clean'
  if (!held.length) pr.changing = false
  if (pr.heldRounds >= MAX_HELD_ROUNDS) {
    pr.flags.blocked = HELD_REASON
  }
  log(t, env, pr.index, 'reviewer', `round ${round}: ${held.length} held, ${fresh.length - held.length} advisory finding(s)`)
  return null
}

/** The integration check's progress, as the runner reports it. */
function integration(t: Ticket, repo: string, r: IntegrationResult, env: EngineEnv): string | null {
  const i = t.integration[repo]
  if (!i || i.status !== 'running') return `no integration check is running in ${repo}`
  switch (r.status) {
    case 'merged':
      i.sha = r.sha
      i.base = r.base
      i.tree = r.tree ?? null
      if (r.worktree) i.worktree = r.worktree
      if (r.commits && t.combined[repo]) t.combined[repo]!.commits = r.commits
      // The same code passed before (a restack that changed no file, a base that
      // came back): nothing to run. A single PR's unverified commits still are.
      if (r.tree && i.passed?.includes(r.tree) && (r.commits ?? []).every((c) => c.verified)) {
        i.status = 'passing'
        i.evidence = `the same tree (${r.tree.slice(0, 8)}) passed before: not run again`
        log(t, env, null, 'tring', `integration of ${repo}: ${i.evidence}`)
      }
      return null
    case 'conflict':
      i.status = 'conflict'
      i.conflict = { units: r.units, files: r.files }
      log(t, env, null, 'tring', `integration of ${repo}: ${r.units.map((u) => `${t.localKey}-${u}`).join(' and ')} conflict in ${r.files.join(', ')}`)
      return null
    case 'error':
      i.status = 'failing'
      i.evidence = `tring could not run it: ${r.why}`
      log(t, env, null, 'tring', `integration of ${repo}: ${i.evidence}`)
      return null
    case 'passing':
    case 'failing':
      if (r.sha !== i.sha) return `tring is checking ${i.sha?.slice(0, 8) ?? 'another merge'} in ${repo}, not ${r.sha.slice(0, 8)}`
      i.status = r.status
      i.evidence = r.evidence
      if (r.status === 'passing' && i.tree) i.passed = [...(i.passed ?? []).filter((x) => x !== i.tree), i.tree].slice(-PASSED_TREES)
      log(t, env, null, 'integrator', `${repo} ${r.status === 'passing' ? 'passes' : 'fails'} together on ${r.sha.slice(0, 8)}: ${r.evidence}`)
      return null
  }
}

/** A head moved: the PRs on it need a restack. `cascade`: it moved because the user's restack reached it. */
function moved(t: Ticket, pr: StackPr, sha: string, cascade: boolean, env: EngineEnv, out: Command[]): void {
  const from = pr.headSha
  pr.headSha = sha
  for (const c of childrenOf(t, pr.index)) {
    if (c.status === 'merged' || !c.worktree || !c.baseSha || c.baseSha === sha) continue
    const approved = cascade || env.settings.autoRestack === 'auto' || !!c.restack?.approved
    c.restack = { from: c.restack?.from ?? c.baseSha, approved, deferred: false }
    if (from) out.push({ do: 'note', pr: c.index, note: { kind: 'lowerMoved', lower: pr.index, from, to: sha } })
  }
}

/* ---------- card actions ---------- */

function act(t: Ticket, e: Extract<EngineEvent, { type: 'action' }>, env: EngineEnv, out: Command[]): string | null {
  const card = cardsFor(t).find((c) => c.id === e.cardId)
  const action = card?.actions.find((a) => a.id === e.action)
  if (!card || !action) return 'that card or button is no longer current'
  if (action.needsText && !e.text?.trim()) return `${action.label} needs a reason`
  const text = e.text?.trim() ?? ''
  const pr = card.prIndex !== undefined ? prOf(t, card.prIndex) : undefined
  const [verb, arg] = e.action.split(':') as [string, string | undefined]
  const argPr = arg !== undefined ? prOf(t, Number(arg)) : undefined

  switch (verb) {
    case 'approve': {
      if (card.kind === 'amendment') return amend(t, card.amendment!, true, env, out)
      const [picked, option] = String(e.value ?? t.strategy ?? t.plan?.advice?.recommended ?? 'stacked').split(':') as [string, string | undefined]
      if (!STRATEGIES.includes(picked as Strategy)) return `${picked} is not a strategy: independent, stacked or single`
      const strategy = picked as Strategy
      t.strategy = strategy
      t.combinedPr = strategy === 'independent' && option === 'combined'
      const misfit = fits(t.plan!, strategy)
      if (misfit.length) {
        // The user's pick stands; the plan is reshaped for it.
        t.phase = 'planning'
        const why = `The user chose ${strategyPhrase(strategy)}, which this plan does not fit: ${misfit.join(' ')} ` +
          'Re-plan for it (keep the advice\'s recommendation to one the new plan fits) and submit again.'
        log(t, env, null, 'user', `chose ${strategyPhrase(strategy)}: re-planning for it`)
        out.push({ do: 'notePlanner', note: { kind: 'revise', text: why } })
        return null
      }
      return approvePlan(t, env, out)
    }
    case 'reject':
      return amend(t, card.amendment!, false, env, out)
    case 'revise':
      t.phase = 'planning'
      log(t, env, null, 'user', `asked for changes to the plan: ${text}`)
      out.push({ do: 'notePlanner', note: { kind: 'revise', text } })
      return null
    case 'cancel':
      // Typed, not clicked: a ticket's agents and their work in progress go with it.
      if (text.toLowerCase() !== CANCEL_WORD) return `type "${CANCEL_WORD}" to cancel the ticket`
      t.phase = 'abandoned'
      log(t, env, null, 'user', 'cancelled the ticket')
      out.push({ do: 'closeAll' })
      return null
    case 'agents':
      if (typeof e.value !== 'number' || !Number.isFinite(e.value)) return 'say how many agents'
      t.maxAgents = clampAgents(e.value)
      log(t, env, null, 'user', `set agents to ${t.maxAgents}`)
      return null
    case 'fix': {
      const f = findFinding(t, card.findingId!)!.f
      f.resolution = 'fix-requested'
      log(t, env, pr!.index, 'user', `fix ${f.id}`)
      return null
    }
    case 'skip': {
      const f = findFinding(t, card.findingId!)!.f
      f.resolution = { skipped: text }
      log(t, env, pr!.index, 'user', `skipped ${f.id}: ${text}`)
      return null
    }
    case 'fix-all':
      for (const f of openHeld(pr!)) f.resolution = 'fix-requested'
      log(t, env, pr!.index, 'user', 'fix all held findings')
      return null
    case 'restack':
      pr!.restack!.approved = true
      log(t, env, pr!.index, 'user', 'restack')
      return null
    case 'later':
      pr!.restack!.deferred = true
      pr!.restack!.at = env.now
      log(t, env, pr!.index, 'user', `restack later: tring does it in ${Math.round(STALL_MS / 60_000)} minutes`)
      return null
    case 'pick':
    case 'other':
    case 'enough': {
      const q = t.interview.find((x) => x.n === card.question)!
      const choice = q.choices.find((c) => c.key === arg)
      if (verb === 'pick' && !choice) return `no choice ${arg}`
      q.answer = verb === 'pick' ? `${choice!.key}. ${choice!.label}` : verb === 'other' ? text : 'left to the planner'
      if (verb === 'enough') t.interviewClosed = true
      log(t, env, null, 'user', verb === 'enough' ? 'no more questions: the planner decides the rest' : `answered question ${q.n}: ${q.answer}`)
      out.push({ do: 'notePlanner', note: { kind: 'answer', n: q.n, question: q.question, answer: q.answer, closed: verb === 'enough' } })
      return null
    }
    case 'change': {
      // The PRs it names (CHV-2864-3), or the only one there is to change.
      const open = t.prs.filter(changeable)
      const named = [...text.matchAll(new RegExp(`\\b${t.localKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)\\b`, 'gi'))]
        .map((m) => Number(m[1])).filter((n, i, all) => all.indexOf(n) === i)
      const to = named.length ? open.filter((p) => named.includes(p.index)) : open.length === 1 ? open : []
      if (named.length && to.length < named.length) {
        const gone = named.filter((n) => !open.some((p) => p.index === n))
        return `${gone.map((n) => `${t.localKey}-${n}`).join(', ')} cannot take a change now (pushed, merged, or not in this ticket)`
      }
      if (!to.length) return `say which PR it is about, e.g. ${t.localKey}-${open[0]?.index ?? 1}, or ask the orchestrator to work it out`
      for (const p of to) askChange(t, p, text, env)
      return null
    }
    case 'answer':
      // Before the reason goes: a file it names may be what the answer lets it edit.
      leaseFromWords(t, pr!, text, env, out)
      pr!.flags.blocked = null
      pr!.lastActivity = env.now
      // Back at the coding it asked from, so tring watches it again (stuck
      // check, reminders). A fix or restack is sent again by schedule.
      if (pr!.status === 'coding' && pr!.work === 'idle') pr!.work = 'coding'
      log(t, env, pr!.index, 'user', `answered: ${text}`)
      out.push({ do: 'note', pr: pr!.index, note: { kind: 'tell', text } })
      return null
    case 'lease': {
      const file = e.action.slice('lease:'.length)
      const why = grant(t, pr!.index, [file], 'user', 'the user, on its card', env)
      if (why) return why
      unblockForLease(t, pr!, env)
      out.push({ do: 'note', pr: pr!.index, note: { kind: 'leased', files: [file] } })
      return null
    }
    case 'fresh':
      pr!.flags.blocked = null
      pr!.heldRounds = 0
      pr!.lastActivity = env.now
      // As with an answer: back at its coding, so tring watches the new agent.
      if (pr!.status === 'coding' && pr!.work === 'idle') pr!.work = 'coding'
      out.push({ do: 'freshCoder', pr: pr!.index })
      return null
    case 'pause':
      pr!.flags.blocked = null
      pr!.paused = true
      return null
    case 'resume':
      argPr!.paused = false
      argPr!.lastActivity = env.now
      return null
    case 'push-all':
    case 'push-stack': {
      // Every PR of the lane(s) that is not up yet, or was rebased since; schedule pushes them bottom up.
      const lanes = verb === 'push-all' ? lanesToPush(t) : [prOf(t, Number(arg))!]
      for (const root of lanes) for (const p of lanePrs(t, root.index)) if (!atLeast(p, 'pushed') || p.flags.repush) p.pushAllowed = true
      log(t, env, null, 'user', verb === 'push-all' ? 'push every PR' : `push the lane from ${t.localKey}-${arg}`)
      return null
    }
    case 'merged':
      return apply(t, { type: 'merged', pr: Number(arg) }, env, out)
    case 'route': {
      // The integration failure goes to one unit as a held finding to fix, and its fix is reviewed again.
      const i = t.integration[card.repo!]!
      const n = (argPr!.review?.findings.filter((f) => f.id.startsWith(`${argPr!.index}.i`)).length ?? 0) + 1
      const f: Finding = {
        id: `${argPr!.index}.i${n}`, severity: 'high', file: null, line: null,
        summary: `The ${card.repo} units fail when tested together: ${i.evidence ?? ''}`, holds: true,
        resolution: 'fix-requested', routedTo: null, proof: i.evidence,
      }
      argPr!.review = argPr!.review
        ? { ...argPr!.review, findings: [...argPr!.review.findings, f] }
        : { round: 0, reviewer: null, range: { base: argPr!.baseSha ?? '', head: argPr!.headSha ?? '' }, findings: [f] }
      if (env.settings.requireFreshReview && argPr!.status === 'review-clean') argPr!.status = 'in-review'
      i.status = 'waiting'
      log(t, env, argPr!.index, 'user', `fix the ${card.repo} integration failure`)
      return null
    }
    case 'stack-on': {
      // Two independent units meet in the same files: the later one is rebased onto the earlier and stacks on it.
      const [upper, lower] = e.action.split(':').slice(1).map(Number) as [number, number]
      const up = prOf(t, upper)!
      t.plan!.prs.find((p) => p.index === upper)!.below = lower
      t.plan!.version++
      if (up.worktree && up.baseSha) up.restack = { from: up.baseSha, approved: true, deferred: false }
      t.integration[card.repo!]!.status = 'waiting'
      t.integration[card.repo!]!.conflict = null
      log(t, env, upper, 'user', `stack ${t.localKey}-${upper} on ${t.localKey}-${lower}`)
      return null
    }
    case 'push-single': {
      const repo = arg!
      const c = t.combined[repo]!
      c.onOrigin = 'pushing'
      out.push({ do: 'pushCombined', repo, sha: t.integration[repo]!.sha!, expect: c.pushedSha ?? null })
      log(t, env, null, 'user', `push the ${repo} single PR`)
      return null
    }
    case 'rebase': {
      argPr!.restack = { from: argPr!.baseSha ?? '', approved: true, deferred: false }
      t.integration[card.repo!]!.status = 'waiting'
      t.integration[card.repo!]!.conflict = null
      log(t, env, argPr!.index, 'user', `rebase ${t.localKey}-${argPr!.index} onto ${repoOf(t, argPr!)?.baseBranch}`)
      return null
    }
    case 'open-final':
      t.combined[card.repo!]!.status = 'local'
      out.push({ do: 'openFinal', repo: card.repo! })
      log(t, env, null, 'user', `open the final PR for ${card.repo}`)
      return null
    case 'merged-final': {
      const c = t.combined[arg!]!
      c.status = 'merged'
      // A single PR is its units: they are merged with it.
      if (t.strategy === 'single') {
        for (const p of t.prs.filter((x) => c.units.includes(x.index))) {
          p.status = 'merged'
          p.work = 'idle'
          if (p.coder) out.push({ do: 'closeCoder', pr: p.index })
        }
      }
      log(t, env, null, 'user', `the final PR for ${arg} is merged`)
      landed(t, out)
      return null
    }
    case 'retry':
      t.integration[card.repo!]!.status = 'waiting'
      t.integration[card.repo!]!.conflict = null
      log(t, env, null, 'user', `run the ${card.repo} integration check again`)
      return null
    case 'comment-fix':
    case 'comment-reply':
    case 'comment-leave': {
      const c = (t.comments ?? []).find((x) => x.id === Number(arg) && x.status === 'asked')
      if (!c) return 'that comment is already answered'
      if (verb === 'comment-leave') {
        c.status = 'left'
        log(t, env, c.pr, 'user', `left ${c.author}'s comment #${c.id} as it is`)
        landed(t, out)
        return null
      }
      c.status = 'open'
      const what = verb === 'comment-fix'
        ? `The user says fix ${c.author}'s review comment #${c.id}. Make the change, commit, run the tests and report tests_passing, then ` +
          `answer it with reply_review_comment (id ${c.id}, outcome "fixed", the commit and what changed).`
        : `The user says answer ${c.author}'s review comment #${c.id} with: ${text}\nPost it with reply_review_comment (id ${c.id}, outcome "replied").`
      log(t, env, c.pr, 'user', verb === 'comment-fix' ? `fix ${c.author}'s comment #${c.id}` : `answer ${c.author}'s comment #${c.id}: ${text}`)
      const to = prOf(t, c.by)
      if (to && to.status !== 'merged') {
        to.lastActivity = env.now
        out.push({ do: 'note', pr: to.index, note: { kind: 'tell', text: what } })
        return null
      }
      // Its agent's PR merged since: a follow-up takes it on.
      const lane = prOf(t, c.pr)!
      c.by = triage(t, lane, c.url, [{ id: c.id, author: c.author, text: c.text, file: c.file, line: c.line }], env, out)
      out.push({ do: 'note', pr: c.by, note: { kind: 'tell', text: what } })
      return null
    }

    case 'accept': {
      const i = t.integration[card.repo!]!
      i.status = 'passing'
      i.evidence = `accepted by the user: ${text}`
      log(t, env, null, 'user', `accepted the ${card.repo} integration failure: ${text}`)
      return null
    }
    case 'update': {
      const repo = arg!
      // Independent units each sit on the base alone: only those that would conflict are rebased.
      const only = t.strategy === 'independent' ? t.baseMoved[repo]?.units : undefined
      for (const root of t.prs.filter((p) => plannedOf(t, p)?.repo === repo && parentOf(t, p) === null)) {
        if (root.status === 'merged' || !root.worktree || !root.baseSha) continue
        if (only?.length && !only.includes(root.index)) continue
        root.restack = { from: root.baseSha, approved: true, deferred: false }
      }
      t.baseMoved[repo] = { commits: 0, conflict: false }
      log(t, env, null, 'user', `update the lanes in ${repo} from their base`)
      return null
    }
  }
  return `unknown action ${e.action}`
}

function approvePlan(t: Ticket, env: EngineEnv, out: Command[]): string | null {
  const plan = t.plan!
  t.phase = 'building'
  t.strategy ??= 'stacked'
  // A single PR is assembled by the integration check, so it always runs.
  t.integrationCheck = env.settings.integrationCheck || t.strategy === 'single'
  t.integration = {}
  t.combined = {}
  if (t.combinedPr || t.strategy === 'single') {
    for (const repo of t.repos) {
      const units = assemblyOrder(plan.prs.filter((p) => p.repo === repo.id), plan.interfaces).map((p) => p.index)
      if (!units.length) continue
      t.combined[repo.id] = {
        branch: env.combinedBranchFor?.(t, repo.id) ?? `${t.branchKind ?? 'feature'}/${t.localKey}-${slug(t.title)}`, base: repo.baseBranch, units,
        commits: [], status: 'local', prUrl: null, onOrigin: false,
      }
    }
  }
  t.prs = plan.prs.map((p) => ({
    index: p.index,
    // A single PR's units never leave the machine (tring makes the PR's branch from them), but are named alike.
    branch: env.branchFor?.(t, p) ?? defaultBranch(t, p),
    worktree: null,
    status: 'planned',
    work: 'idle',
    reviewing: false,
    paused: false,
    restack: null,
    pushAllowed: false,
    lastActivity: env.now,
    heldRounds: 0,
    coder: null,
    coderConversation: null,
    flags: { needsRestack: false, baseFailing: false, blocked: null, interfaceReady: false, failing: false },
    baseSha: null,
    headSha: null,
    review: null,
    prUrl: null,
  }))
  log(t, env, null, 'user', `approved plan v${plan.version}`)
  out.push({ do: 'closePlanner' })
  return null
}

function amend(t: Ticket, id: string, yes: boolean, env: EngineEnv, out: Command[]): string | null {
  const a = t.amendments.find((x) => x.id === id)!
  t.amendments = t.amendments.filter((x) => x.id !== id)
  if (!yes) {
    out.push({ do: 'note', pr: a.pr, note: { kind: 'amendRejected', name: a.name } })
    log(t, env, a.pr, 'user', `kept ${a.name} as planned`)
    return null
  }
  const i = t.plan!.interfaces.find((x) => x.name === a.name)!
  i.contract = a.contract
  t.plan!.version++
  log(t, env, a.pr, 'user', `changed ${a.name}: ${a.contract}`)
  for (const user of t.plan!.prs.filter((p) => p.uses.includes(a.name))) {
    out.push({ do: 'note', pr: user.index, note: { kind: 'interfaceChanged', name: a.name, contract: a.contract } })
  }
  return null
}

/* ---------- after every event ---------- */

/** Derived flags, recomputed so they can never drift from what they are derived from. */
function settle(t: Ticket): void {
  const failing = new Set(t.prs.filter((p) => p.flags.failing).map((p) => p.index))
  for (const pr of t.prs) {
    // A merged lane is never restacked: a restack asked for just before it merged goes.
    if (pr.status === 'merged') pr.restack = null
    pr.flags.needsRestack = !!pr.restack
    pr.flags.baseFailing = upstream(t, pr.index).some((i) => failing.has(i))
    // Its findings went elsewhere (routed to another PR) or were settled: nothing left to fix.
    if (pr.work === 'fixing' && !fixRequestsFor(t, pr.index).length) pr.work = 'idle'
  }
  // A repo whose lanes have all merged has nothing left to test together: its check goes (unless one is running).
  for (const [repo, i] of Object.entries(t.integration)) {
    if (i.status !== 'running' && t.prs.length && !unitsIn(t, repo).length) delete t.integration[repo]
  }
  if (t.phase === 'building' && t.prs.length && t.prs.every((p) => atLeast(p, 'review-clean'))) t.phase = 'integrating'
  else if (t.phase === 'integrating' && t.prs.some((p) => !atLeast(p, 'review-clean'))) t.phase = 'building'
}

/**
 * Pushes a repo's lanes as soon as they are ready, without waiting for other
 * repos or a click: every unit review-clean and idle, the repo's integration
 * check passing on the heads as they are (when it runs), and no conflict with a
 * moved base. A pushed lane whose head has moved since (a restack, a reviewed
 * fix) goes up again. A single PR is pushed whole. Opening PRs and merging into
 * the base stay with the user.
 */
function autoPush(t: Ticket, env: EngineEnv, out: Command[]): void {
  for (const repo of t.repos) {
    const units = unitsIn(t, repo.id)
    if (!units.length) continue
    if (units.some((p) => !atLeast(p, 'review-clean') || p.work !== 'idle' || p.reviewing || p.restack || p.flags.blocked || p.changes?.length)) continue
    if (t.integrationCheck && !integrationPassing(t, repo.id)) continue
    if (t.baseMoved[repo.id]?.conflict) continue
    // A push that failed waits for the user's word (pushNow), not a retry on every step.
    if (t.combined[repo.id]?.failed) continue
    if (assembled(t, repo.id)) {
      const c = t.combined[repo.id]
      const i = t.integration[repo.id]
      if (!c || c.status === 'merged' || c.onOrigin === 'pushing' || !i?.sha || i.sha === c.pushedSha) continue
      c.onOrigin = 'pushing'
      out.push({ do: 'pushCombined', repo: repo.id, sha: i.sha, expect: c.pushedSha ?? null })
      log(t, env, null, 'tring', `pushing the ${repo.id} single PR: it is reviewed and tested together`)
      continue
    }
    const due = units.filter((p) => !p.pushAllowed && !p.localOnly && p.headSha && (!atLeast(p, 'pushed') || p.flags.repush || p.headSha !== (p.pushedSha ?? p.headSha)))
    if (!due.length) continue
    for (const p of due) p.pushAllowed = true
    log(t, env, null, 'tring', `pushing ${repo.id}: ${due.map((p) => keyOf(t, p.index)).join(', ')} (reviewed and tested together)`)
  }
}

/**
 * Merges a repo's stacked PRs into the lane below them, from the top of each
 * lane down, so nothing above has to be retargeted or restacked; and an
 * independent PR into the ticket's feature branch. Only once the whole repo is
 * pushed as it is, quiet, and passing together; one merge at a time per repo.
 * The bottom PR of each lane (into the base) and a final PR stay the user's.
 */
function autoMerge(t: Ticket, env: EngineEnv, out: Command[]): void {
  if (!env.settings.autoMerge || t.strategy === 'single') return
  for (const repo of t.repos) {
    const units = unitsIn(t, repo.id)
    if (!units.length || units.some((p) => p.work !== 'idle' || p.reviewing || p.restack || p.flags.blocked || p.pushAllowed)) continue
    if (t.integrationCheck && !integrationPassing(t, repo.id)) continue
    // A PR tring can follow on the forge, not a link to open one by hand.
    const up = (p: StackPr): boolean => p.status === 'pushed' && !!p.prUrl && isPrUrl(p.prUrl) && !!p.pushedSha && p.headSha === p.pushedSha && !p.mergeFailed
    const tops = [...units].sort((a, b) => depth(t, b) - depth(t, a))
    for (const p of tops) {
      if (p.followUp || !up(p) || childrenOf(t, p.index).some((c) => c.status !== 'merged')) continue
      const below = parentOf(t, p)
      const feature = t.combined[repo.id]
      let target: string | null = null
      if (below) target = up(below) ? below.branch : null
      else if (t.strategy === 'independent' && feature?.onOrigin === true && feature.status === 'local') target = feature.branch
      if (!target) continue
      p.work = 'merging'
      p.lastActivity = env.now
      out.push({ do: 'mergeLane', pr: p.index, into: below?.index ?? null, target })
      log(t, env, p.index, 'tring', `merging ${keyOf(t, p.index)} into \`${target}\` (pushed, reviewed and tested together)`)
      break
    }
  }
}

/** How long a reviewed PR's agent may sit idle before tring closes it (it comes back with --resume). */
export const IDLE_CLOSE_MS = 5 * 60_000

/**
 * Frees what a done PR's agent holds (Claude Code and the processes under it):
 * a reviewed PR whose agent has had nothing to do for IDLE_CLOSE_MS. Its
 * conversation is kept; work or a message for it reopens it with --resume.
 */
function closeIdle(t: Ticket, env: EngineEnv, out: Command[]): void {
  for (const p of t.prs) {
    if (!p.coder || p.work !== 'idle' || p.reviewing || p.restack || p.changes?.length || p.flags.blocked) continue
    if (p.status !== 'review-clean' && p.status !== 'pushed') continue
    if (fixRequestsFor(t, p.index).length || waitingOn(t, p.index) !== null) continue
    // An owner with a request to answer stays up to answer it; so does an agent triaging review comments.
    if (t.requests?.some((r) => r.to === p.index && r.status === 'open')) continue
    if (t.comments?.some((c) => c.by === p.index && c.status === 'open')) continue
    if (env.now - p.lastActivity < IDLE_CLOSE_MS) continue
    out.push({ do: 'closeCoder', pr: p.index })
    log(t, env, p.index, 'tring', `closed its idle agent to free memory; it is resumed when it has work`)
  }
}

/** How long a ticket may sit with nothing at work, queued or waiting on the user before the watchdog acts. */
export const STALL_MS = 3 * 60_000

/**
 * The watchdog. A ticket that is not done, not waiting on the user, and has
 * nothing at work or about to start for STALL_MS is moved on by tring: it works
 * out the next step from the state and starts it. Only when it cannot does it
 * say why, on one card (cardsFor, 'stalled'). Never silence.
 */
function watch(t: Ticket, env: EngineEnv, out: Command[], ticking: boolean): void {
  if (t.phase !== 'building' && t.phase !== 'integrating') { if (t.stall) t.stall = null; return }
  const moving = working(t) > 0 || Object.keys(t.settling ?? {}).length > 0 || out.some((c) => c.do !== 'note') ||
    !!(t.queued?.prs.length || t.queued?.repos.length)
  const userHasIt = cardsFor(t).some((c) => c.kind !== 'feature' && c.kind !== 'stalled')
  if (moving || userHasIt) { if (t.stall) t.stall = null; return }
  t.stall ??= { since: env.now }
  // Once it has said why, any change (a resume, an answer) is looked at again at once.
  if ((!ticking && !t.stall.reasons) || env.now - t.stall.since < STALL_MS) return
  const acted = unstick(t, env, out)
  if (acted.length) {
    for (const a of acted) log(t, env, null, 'tring', `watchdog: ${a}`)
    t.stall = null
    housekeep(t, env)
    schedule(t, env, out)
    settle(t)
    return
  }
  const reasons = stallReasons(t, env)
  if (reasons.join('\n') !== (t.stall.reasons ?? []).join('\n')) log(t, env, null, 'tring', `watchdog: stalled: ${reasons.join(' ')}`)
  t.stall = { since: t.stall.since, reasons }
}

/** What the watchdog can do itself to move a quiet ticket on: each thing done, in words. */
function unstick(t: Ticket, env: EngineEnv, out: Command[]): string[] {
  const done: string[] = []
  for (const p of t.prs) {
    if (p.paused || p.flags.blocked || p.status === 'merged' || p.work !== 'idle' || p.reviewing) continue
    const key = keyOf(t, p.index)
    // Coding with no agent at work on it: start its agent on it again.
    if (p.status === 'coding' && waitingOn(t, p.index) === null && !p.restack && (env.global?.agents ?? 1) > 0) {
      p.work = 'coding'
      p.lastActivity = env.now
      out.push({ do: 'work', pr: p.index, job: { kind: 'code' }, newTile: !p.coder })
      done.push(`${key} was coding with no agent at work: started its agent on it again`)
    }
    // Waiting for a review that is no longer required.
    if (p.status === 'tests-passing' && !env.settings.requireFreshReview) {
      p.status = 'review-clean'
      done.push(`${key} passed its tests and reviews are off: marked it review-clean`)
    }
    // A restack nobody will approve (Offer mode, put off with Later): tring does it.
    if (p.restack && !p.restack.approved) {
      p.restack = { ...p.restack, approved: true, deferred: false }
      done.push(`${key} had a restack nobody approved: restacking it`)
    }
  }
  // A base move recorded for a repo with no lane left to rebase.
  for (const [repo, m] of Object.entries(t.baseMoved)) {
    if (m.commits > 0 && !unitsIn(t, repo).some((p) => !atLeast(p, 'pushed') && p.worktree)) {
      t.baseMoved[repo] = { commits: 0, conflict: false }
      done.push(`${repo}'s base move had no lane left to rebase: cleared it`)
    }
  }
  return done
}

/** Why a quiet ticket cannot move on by itself, in words the user can act on. */
function stallReasons(t: Ticket, env: EngineEnv): string[] {
  const out: string[] = []
  if (env.quotaHigh) out.push('Claude usage is past 90 %: tring starts no new agent until it drops.')
  for (const p of t.prs) {
    const key = keyOf(t, p.index)
    if (p.paused && !atLeast(p, 'review-clean')) out.push(`${key} is paused at ${p.status}: resume it to carry on.`)
    else if (p.paused && p.restack) out.push(`${key} is paused with a restack waiting: resume it so it can be rebased.`)
    const parent = parentOf(t, p)
    if (p.restack?.approved && parent && (parent.paused || parent.flags.blocked)) {
      out.push(`${key} waits to be restacked onto ${keyOf(t, parent.index)}, which is ${parent.paused ? 'paused' : 'blocked'}.`)
    }
    const peer = waitingOn(t, p.index)
    if (peer !== null) out.push(`${key} waits on ${keyOf(t, peer)} to answer its request.`)
  }
  for (const repo of t.repos) {
    const units = unitsIn(t, repo.id)
    if (!units.length || !t.integrationCheck || integrationPassing(t, repo.id)) continue
    if (units.some((p) => !atLeast(p, 'review-clean'))) continue
    if ((t.baseMoved[repo.id]?.commits ?? 0) > 0) out.push(`${repo.id}'s lanes wait to be rebased onto its moved base before they are tested together.`)
  }
  if (!out.length) {
    out.push('tring found nothing it can start, and no reason it knows of. Its PRs: ' +
      t.prs.map((p) => `${keyOf(t, p.index)} ${p.status}${p.paused ? ' (paused)' : ''}`).join(', ') + '.')
  }
  return out
}

/** How many of this ticket's agents are working now. */
export function working(t: Ticket): number {
  return t.prs.filter((p) => p.work !== 'idle').length + t.prs.filter((p) => p.reviewing).length +
    Object.values(t.integration).filter((i) => i.status === 'running').length
}

/**
 * Starts what may start, within the ticket's agents and the quota: reviews
 * first (finished work is not held up), then restacks, fixes, lane checks and
 * pushes, then new coders — lowest in the stack first throughout.
 */
function schedule(t: Ticket, env: EngineEnv, out: Command[]): void {
  if (t.phase !== 'building' && t.phase !== 'integrating') return
  let room = t.maxAgents - working(t)
  // env.global is the room the other tickets leave; this one's own work is taken off as it is now.
  let agents = (env.global?.agents ?? Infinity) - working(t)
  let checks = (env.global?.checks ?? Infinity) - Object.values(t.integration).filter((i) => i.status === 'running').length
  const order = [...t.prs].sort((a, b) => depth(t, a) - depth(t, b) || a.index - b.index)
  const ready = (p: StackPr): boolean => !p.paused && !p.flags.blocked && p.status !== 'merged'
  const waits = { prs: new Set<number>(), repos: new Set<string>() }
  const take = (newTile: boolean, p?: StackPr): boolean => {
    if (room <= 0 || agents <= 0 || (newTile && env.quotaHigh)) { if (p) waits.prs.add(p.index); return false }
    room--
    agents--
    return true
  }
  const work = (p: StackPr, w: StackPr['work'], job: Job): void => {
    p.work = w
    p.lastActivity = env.now
    out.push({ do: 'work', pr: p.index, job, newTile: !p.coder })
  }

  // Reviews: a first review, or a re-check once every held finding is settled.
  for (const p of order) {
    if (!ready(p) || p.reviewing || p.work !== 'idle' || p.flags.baseFailing || !env.settings.requireFreshReview) continue
    const first = p.status === 'tests-passing'
    const recheck = p.status === 'in-review' && !!p.review && openHeld(p).length === 0 && !fixRequestsFor(t, p.index).length &&
      !routedOpen(t, p.index)
    if (!first && !recheck) continue
    const toCheck = p.review?.findings.filter((f) => f.resolution === 'fixed' || (typeof f.resolution === 'object' && 'declined' in f.resolution)) ?? []
    if (recheck && !toCheck.length) {
      // Every held finding was skipped by the user: nothing left to check.
      p.status = 'review-clean'
      continue
    }
    if (!take(true, p)) continue
    p.reviewing = true
    p.status = 'in-review'
    p.lastActivity = env.now
    out.push({
      do: 'review', pr: p.index, round: (p.review?.round ?? 0) + 1,
      range: { base: p.baseSha ?? '', head: p.headSha ?? '' }, recheck: toCheck,
      ...(first && p.restackReview ? { restack: p.restackReview } : {}),
    })
  }

  // Restacks, lowest first, never above one still waiting on its own.
  for (const p of order) {
    if (!ready(p) || p.work !== 'idle' || p.reviewing || !p.restack?.approved) continue
    const parent = parentOf(t, p)
    // Not onto a PR whose agent is still moving its head (coding, fixing, a
    // change): one restack once it is done, not one per commit.
    if (parent && (parent.restack || parent.work !== 'idle')) continue
    if (!take(!p.coder, p)) continue
    const repo = repoOf(t, p)!
    const onto = parent ? parent.branch : `origin/${repo.baseBranch}`
    const retarget = parent ? null : (p.prUrl ? repo.baseBranch : null)
    // Its head as it is now: the head watcher moves headSha to the rebased commit before the agent reports.
    if (p.headSha) p.restack = { ...p.restack, head: p.headSha }
    work(p, 'restacking', { kind: 'restack', onto, from: p.restack.from, retarget })
  }

  // Changes the user asked for once the work was built: coded, then tested and reviewed again.
  for (const p of order) {
    if (!ready(p) || p.work !== 'idle' || p.reviewing || p.restack || !p.changes?.length) continue
    if (!take(!p.coder, p)) continue
    const text = p.changes.join('\n\n')
    p.changes = []
    p.status = 'coding'
    p.review = null
    p.heldRounds = 0
    p.changing = true
    work(p, 'coding', { kind: 'change', text })
  }

  // Fixes the user asked for, including findings routed to this PR from another.
  for (const p of order) {
    if (!ready(p) || p.work !== 'idle' || p.reviewing) continue
    const fixes = fixRequestsFor(t, p.index).filter((f) => f.resolution === 'fix-requested')
    if (!fixes.length) continue
    if (!take(!p.coder, p)) continue
    work(p, 'fixing', { kind: 'fix', findings: fixes })
  }

  // A repo whose units are all review-clean is tested together: its base with every tip merged in.
  if (t.integrationCheck) {
    for (const repo of t.repos) {
      const units = unitsIn(t, repo.id)
      // A paused unit that is review-clean is done: it needs no agent to be tested with the rest.
      if (!units.length || units.some((p) => !!p.flags.blocked || !atLeast(p, 'review-clean') || p.reviewing || p.work !== 'idle' || p.restack)) continue
      // Its base moved and its lanes are still to be rebased onto it: test once they are.
      if ((t.baseMoved[repo.id]?.commits ?? 0) > 0) continue
      const tips = tipsOf(t, repo.id)
      if (!tips) continue
      const i = t.integration[repo.id]
      if (i && i.status !== 'waiting' && sameTips(i.tips, tips)) continue
      if (i?.status === 'running') continue
      // Settled: the same tips, nothing in flight, for a while.
      const settle = env.integrationSettleMs ?? 0
      if (settle > 0) {
        const s = t.settling?.[repo.id]
        if (!s || !sameTips(s.tips, tips)) { t.settling = { ...t.settling, [repo.id]: { tips, since: env.now } }; continue }
        if (env.now - s.since < settle) continue
      }
      if (checks <= 0 || !take(true)) { waits.repos.add(repo.id); continue }
      checks--
      if (t.settling?.[repo.id]) { const { [repo.id]: _, ...rest } = t.settling; t.settling = rest }
      t.integration[repo.id] = {
        status: 'running', base: null, tips, sha: null, conflict: null, evidence: null, worktree: i?.worktree ?? null,
        ...(i?.passed?.length ? { passed: i.passed } : {}),
      }
      out.push({
        do: 'integrate', repo: repo.id,
        // A final PR's feature branch holds the units merged into it so far: the rest are tested on it.
        base: t.strategy === 'independent' && t.combined[repo.id]?.onOrigin === true && t.combined[repo.id]!.status === 'local' &&
          units.some((p) => !p.followUp) ? t.combined[repo.id]!.branch : repo.baseBranch,
        tips: Object.entries(tips).map(([u, sha]) => ({ unit: Number(u), branch: prOf(t, Number(u))!.branch, sha })),
        ...(assembled(t, repo.id) ? { assemble: assembly(t, repo.id) } : {}),
      })
    }
  }

  autoPush(t, env, out)
  autoMerge(t, env, out)

  // Pushes, bottom up, by tring itself. A final PR's feature branch goes to origin first.
  for (const p of order) {
    if (!ready(p) || !p.pushAllowed || p.work !== 'idle' || !pushable(t, p)) continue
    const combined = p.followUp ? undefined : t.combined[repoOf(t, p)!.id]
    if (combined && combined.onOrigin !== true) {
      if (combined.onOrigin === false) {
        combined.onOrigin = 'pushing'
        out.push({ do: 'prepareCombined', repo: repoOf(t, p)!.id, from: combined.base })
      }
      continue
    }
    if (!p.headSha) continue
    // No agent: tring pushes the branch itself.
    p.work = 'pushing'
    p.lastActivity = env.now
    out.push({ do: 'pushLane', pr: p.index, sha: p.headSha, base: pushBase(t, p) })
  }

  // New coders, once what they wait on has its interface.
  for (const p of order) {
    if (!ready(p) || p.status !== 'planned' || p.work !== 'idle') continue
    if (!waitsOn(t, p.index).every((i) => interfaceAvailable(prOf(t, i)!))) continue
    if (!take(true, p)) continue
    const parent = parentOf(t, p)
    p.status = 'coding'
    if (!p.worktree) {
      out.push({
        do: 'createWorktree', pr: p.index, repo: repoOf(t, p)!.id, branch: p.branch,
        from: parent ? parent.branch : `origin/${repoOf(t, p)!.baseBranch}`,
      })
    }
    work(p, 'coding', p.followUp
      ? { kind: 'followUp', text: p.followUp.text, of: p.followUp.of, base: repoOf(t, p)!.baseBranch }
      : { kind: 'code' })
  }
  t.queued = waits.prs.size || waits.repos.size ? { prs: [...waits.prs].sort((a, b) => a - b), repos: [...waits.repos] } : null
}

/* ---------- cards ---------- */

export interface CardAction {
  id: string
  label: string
  primary?: boolean
  needsText?: boolean
  needsValue?: { min: number; max: number; value: number }
  /** An override of what tring does by itself (update lanes, mark merged, resume): kept out of sight in the card's Manual menu. */
  manual?: boolean
  /** Not undone by a click: `warning` says what happens, and only typing `word` (sent as its text) confirms. */
  confirm?: { word: string; warning: string }
  /** The plan card's strategy picker: the choice goes with Approve as its value. */
  choices?: Array<{ value: Strategy; label: string; recommended?: boolean; note: string; misfit: string | null }>
  selected?: Strategy
  option?: { id: string; label: string; for: Strategy; checked: boolean }
}

export interface CardSpec {
  id: string
  kind: 'plan' | 'finding' | 'review' | 'restack' | 'blocked' | 'push' | 'amendment' | 'feature' | 'integration' | 'ask' | 'built' | 'stalled' | 'pushed' | 'comment'
  prIndex?: number
  /** An ask card's planning question (InterviewQuestion.n). */
  question?: number
  /** An integration card's repo. */
  repo?: string
  findingId?: string
  amendment?: string
  title: string
  body: string
  actions: CardAction[]
}

/** Every card the ticket shows now, feature card first. */
export function cardsFor(t: Ticket): CardSpec[] {
  const cards: CardSpec[] = [featureCard(t)]
  if (t.phase === 'abandoned' || t.phase === 'done') return cards
  const agents = (): CardAction => ({ id: 'agents', label: 'Agents', needsValue: { min: 4, max: 16, value: t.maxAgents } })

  // The planner's open question: one card, its own buttons, one choice each.
  const q = t.phase === 'planning' ? openQuestion(t) : undefined
  if (q) {
    cards.push({
      id: `${t.id}:ask:${q.n}`, kind: 'ask', question: q.n,
      title: `${t.localKey} planning, question ${q.n}: ${q.question}`,
      body: [
        q.question,
        ...(q.why ? ['', q.why] : []),
        '',
        ...q.choices.map((c) => `**${c.key}.** ${c.label}${c.key === q.recommended ? ' (recommended)' : ''}${c.note ? `: ${c.note}` : ''}`),
      ].join('\n'),
      actions: [
        ...q.choices.map((c): CardAction => ({ id: `pick:${c.key}`, label: `${c.key}. ${c.label}`, ...(c.key === q.recommended ? { primary: true } : {}) })),
        { id: 'other', label: 'Other answer…', needsText: true },
        { id: 'enough', label: 'Enough questions: plan it' },
      ],
    })
  }

  if (built(t)) {
    cards.push({
      id: `${t.id}:built:${t.prs.map((p) => `${p.index}.${(p.headSha ?? '').slice(0, 7)}`).join('-')}`, kind: 'built',
      title: `${t.localKey} is ready to push: look it over`, body: builtBody(t),
      actions: [{ id: 'change', label: 'Change…', needsText: true, primary: true }, ...pushActions(t)],
    })
  }

  const up = t.prs.filter((p) => p.status === 'pushed')
  if (up.length && !t.prs.some((p) => p.work === 'pushing')) {
    cards.push({
      id: `${t.id}:pushed:${up.map((p) => `${p.index}.${(p.pushedSha ?? p.headSha ?? '').slice(0, 7)}`).join('-')}`, kind: 'pushed',
      title: `${t.localKey}: ${up.length} branch(es) pushed, waiting for review and merge`,
      body: pushedBody(t, up),
      actions: [{ id: 'change', label: 'Change…', needsText: true }],
    })
  }

  if (t.stall?.reasons?.length) {
    const paused = t.prs.filter((p) => p.paused)
    cards.push({
      id: `${t.id}:stalled:${t.stall.since}`, kind: 'stalled',
      title: `${t.localKey} is stalled: tring cannot move it on by itself`,
      body: ['Nothing is at work and nothing is waiting on you, and tring found no next step it can take:', '',
        ...t.stall.reasons.map((r) => `- ${r}`)].join('\n'),
      actions: paused.map((p, n): CardAction => ({ id: `resume:${p.index}`, label: `Resume ${keyOf(t, p.index)}`, ...(n === 0 ? { primary: true } : {}) })),
    })
  }

  if (t.phase === 'awaiting-approval' && t.plan) {
    cards.push({
      id: `${t.id}:plan:v${t.plan.version}`, kind: 'plan', title: `Plan for ${t.localKey}: ${t.plan.prs.length} PR(s)`,
      body: planBody(t),
      actions: [
        {
          id: 'approve', label: 'Approve plan', primary: true,
          choices: STRATEGIES.map((s) => ({
            value: s, label: STRATEGY_NAMES[s], ...(s === t.plan!.advice?.recommended ? { recommended: true } : {}),
            note: t.plan!.advice?.means[s] ?? '', misfit: fits(t.plan!, s).join(' ') || null,
          })),
          selected: t.strategy ?? t.plan.advice?.recommended ?? 'stacked',
          option: { id: 'combined', label: 'Final combined PR', for: 'independent', checked: t.combinedPr },
        },
        { id: 'revise', label: 'Change…', needsText: true },
        cancelAction(t),
        agents(),
      ],
    })
  }

  for (const a of t.amendments) {
    cards.push({
      id: `${t.id}:amend:${a.id}`, kind: 'amendment', prIndex: a.pr, amendment: a.id,
      title: `${t.localKey}-${a.pr} wants to change ${a.name}`, body: `${a.why}\n\nNew contract: ${a.contract}`,
      actions: [{ id: 'approve', label: 'Change it', primary: true }, { id: 'reject', label: 'Keep the plan' }],
    })
  }

  for (const pr of t.prs) {
    const key = `${t.localKey}-${pr.index}`
    const title = plannedOf(t, pr)?.title ?? ''
    if (pr.flags.blocked) {
      // The agent's own `blocked` is a question for the user, answered into its
      // conversation; tring's (no activity, review rounds, a failed step) is a stall.
      const asked = !stalled(pr.flags.blocked)
      // No agent to answer or nudge: only a fresh one can carry on.
      const down = notRunning(pr.flags.blocked)
      cards.push({
        id: `${t.id}:blocked:${pr.index}`, kind: 'blocked', prIndex: pr.index,
        title: asked ? `${key} ${title} needs you` : down ? `${key} ${title}: agent not running` : `${key} ${title} is stuck`,
        body: pr.flags.blocked,
        actions: down
          ? [{ id: 'fresh', label: 'Fresh context', primary: true }, { id: 'pause', label: 'Pause PR' }]
          : [
            { id: 'answer', label: 'Answer…', needsText: true, ...(asked ? { primary: true } : {}) },
            // A file another PR owns that it needs: the user lets it edit it.
            ...leaseable(t, pr).map((f) => ({ id: `lease:${f}`, label: `Let ${key} edit ${f}` })),
            // No Nudge: tring nudges a quiet agent itself (selfHelp).
            { id: 'fresh', label: 'Fresh context', ...(asked ? {} : { primary: true }) }, { id: 'pause', label: 'Pause PR' },
          ],
      })
    }
    if (pr.restack && !pr.restack.approved && !pr.restack.deferred) {
      const parent = parentOf(t, pr)
      cards.push({
        id: `${t.id}:restack:${pr.index}`, kind: 'restack', prIndex: pr.index, title: `Restack ${key} ${title}`,
        body: parent ? `${t.localKey}-${parent.index} moved. Rebase this PR and the ones above it onto it, bottom up?`
          : `What it sat on was merged. Rebase it onto ${repoOf(t, pr)?.baseBranch}?`,
        actions: [{ id: 'restack', label: 'Restack now', primary: true }, { id: 'later', label: 'Later' }],
      })
    }
    const held = openHeld(pr)
    if (pr.review && held.length) {
      cards.push({
        id: `${t.id}:review:${pr.index}:r${pr.review.round}`, kind: 'review', prIndex: pr.index,
        title: `Review of ${key}: ${held.length} finding(s) hold it`, body: `Round ${pr.review.round}. Fix or skip each one.`,
        actions: [{ id: 'fix-all', label: 'Fix all held', primary: true }],
      })
      for (const f of held) {
        cards.push({
          id: `${t.id}:finding:${f.id}`, kind: 'finding', prIndex: pr.index, findingId: f.id,
          title: `${key} [${f.severity}] ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : ''}`.trim(),
          body: f.summary + (f.proof && !f.summary.includes(f.proof) ? `\n\nProof: ${f.proof}` : '') +
            (f.routedTo !== null ? `\n\n(${t.localKey}-${f.routedTo} owns that file: it will fix it.)` : ''),
          actions: [{ id: 'fix', label: 'Fix', primary: true }, { id: 'skip', label: 'Skip with reason…', needsText: true }],
        })
      }
    }
  }
  for (const [repo, c] of Object.entries(t.combined)) {
    const all = t.prs.filter((p) => c.units.includes(p.index))
    if (t.strategy === 'independent' && c.status === 'local' && c.onOrigin === true && all.length && all.every((p) => p.status === 'merged')) {
      cards.push({
        id: `${t.id}:final:${repo}`, kind: 'push', repo, title: `Open the final PR for ${repo}`,
        body: `Every unit is merged into ${c.branch}. Opening the final PR takes it into ${c.base}.`,
        actions: [{ id: 'open-final', label: 'Open final PR', primary: true }],
      })
    }
  }
  for (const c of (t.comments ?? []).filter((x) => x.status === 'asked')) {
    cards.push({
      id: `${t.id}:comment:${c.id}`, kind: 'comment', prIndex: c.pr,
      title: `${keyOf(t, c.pr)}: ${c.author}'s review comment needs your call`,
      body: [
        `${c.author}${c.file ? ` on ${c.file}${c.line ? `:${c.line}` : ''}` : ''} (${c.url}):`, '',
        ...c.text.split('\n').map((l) => `> ${l}`), '',
        `${keyOf(t, c.by)}'s agent asks: ${c.question ?? ''}`,
      ].join('\n'),
      actions: [
        { id: `comment-fix:${c.id}`, label: 'Fix it', primary: true },
        { id: `comment-reply:${c.id}`, label: 'Reply…', needsText: true },
        { id: `comment-leave:${c.id}`, label: 'Leave it' },
      ],
    })
  }
  for (const [repo, i] of Object.entries(t.integration)) {
    const units = unitsIn(t, repo)
    if (i.status === 'failing') {
      cards.push({
        id: `${t.id}:integration:${repo}:${(i.sha ?? 'none').slice(0, 12)}`, kind: 'integration', repo,
        title: `${repo}: the units fail together`,
        body: `${i.evidence ?? ''}\n\nEach passes on its own; together they do not. Send it to the unit that should fix it, ` +
          'run the check again, or accept it with a reason.',
        actions: [
          ...units.map((p, n) => ({ id: `route:${p.index}`, label: `${t.localKey}-${p.index} fixes it`, ...(n === 0 ? { primary: true } : {}) })),
          { id: 'retry', label: 'Run it again' },
          { id: 'accept', label: 'Accept with reason…', needsText: true },
        ],
      })
    }
    if (i.status === 'conflict' && i.conflict) {
      const who = i.conflict.units.map((u) => `${t.localKey}-${u}`).join(' and ')
      cards.push({
        id: `${t.id}:conflict:${repo}:${i.conflict.units.join('-')}`, kind: 'integration', repo,
        title: `${repo}: ${who} conflict`,
        body: `Merged together, ${who} conflict in ${i.conflict.files.join(', ')}. One unit should own those files: ` +
          'tell the other one (or its owner) what to change, then run the check again.',
        actions: [
          ...conflictActions(t, i.conflict.units),
          { id: 'retry', label: 'Run it again', ...(conflictActions(t, i.conflict.units).length ? {} : { primary: true }) },
        ],
      })
    }
  }
  return cards
}

const CANCEL_WORD = 'cancel'

/** Cancel ticket, with what it does, confirmed by typing "cancel". */
function cancelAction(t: Ticket): CardAction {
  return { id: 'cancel', label: 'Cancel ticket', confirm: { word: CANCEL_WORD, warning: cancelWarning(t) } }
}

/** What cancelling the ticket does now, for its confirmation. */
export function cancelWarning(t: Ticket): string {
  const pushed = t.prs.filter((p) => p.status === 'pushed' || p.status === 'merged').map((p) => keyOf(t, p.index))
  const finals = Object.entries(t.combined).filter(([, c]) => c.status !== 'local').map(([repo]) => `${repo}'s ${t.strategy === 'single' ? 'PR' : 'final PR'}`)
  const kept = t.prs.filter((p) => p.worktree).length
  return [
    `Cancelling ${t.localKey} stops its agents and closes their tiles; work they have not committed stays in their worktrees.`,
    kept ? `Its ${kept} worktree(s) and branches stay on this machine: Clean up… offers to remove them afterwards, only where nothing would be lost.` : 'No worktrees or branches were made yet.',
    pushed.length || finals.length
      ? `What was pushed stays on the remote, PRs open: ${[...pushed, ...finals].join(', ')}.`
      : 'Nothing of it was pushed.',
    `It cannot be undone. Type "${CANCEL_WORD}" and press Enter to cancel it; anything else, or Escape, keeps it.`,
  ].join('\n')
}

function featureCard(t: Ticket): CardSpec {
  const actions: CardAction[] = []
  // Finished or cancelled: what is left is tidying up, chosen in a dialog (never automatic).
  if (t.phase === 'done' || t.phase === 'abandoned') actions.push({ id: 'cleanup', label: 'Clean up…' })
  if (t.phase !== 'done' && t.phase !== 'abandoned') {
    // tring does these itself (housekeep, and the runner's merge watch): they are
    // only overrides now, in the card's Manual menu, not decisions on its face.
    const manual = { manual: true }
    actions.push({ id: 'agents', label: 'Agents', needsValue: { min: 4, max: 16, value: t.maxAgents }, ...manual })
    for (const p of t.prs) {
      if (p.status === 'pushed' && t.strategy !== 'single') actions.push({ id: `merged:${p.index}`, label: `Mark ${t.localKey}-${p.index} merged`, ...manual })
    }
    for (const [repo, c] of Object.entries(t.combined)) {
      if (c.status === 'pushed') actions.push({ id: `merged-final:${repo}`, label: `Mark the ${repo} final PR merged`, ...manual })
    }
    for (const p of t.prs) {
      if (p.paused) actions.push({ id: `resume:${p.index}`, label: `Resume ${t.localKey}-${p.index}`, ...manual })
    }
    for (const [repo, m] of Object.entries(t.baseMoved)) {
      // Not while the update already asked for waits on its PRs: the base still
      // reads as moved until they are rebased, and a second press does nothing more.
      const roots = t.prs.filter((p) => plannedOf(t, p)?.repo === repo && parentOf(t, p) === null && p.status !== 'merged' && p.worktree && p.baseSha)
      if (m.commits > 0 && roots.some((p) => !p.restack?.approved)) actions.push({ id: `update:${repo}`, label: `Update ${repo} lanes now (${m.commits} new on base)`, ...manual })
    }
    actions.push(cancelAction(t))
  }
  const c = checklist(t)
  const asking = t.phase === 'planning' ? openQuestion(t) : undefined
  const body = [
    `${t.phase} · ${Math.round(progress(t) * 100)} %`,
    ...(asking ? [`The planner's question ${asking.n} is waiting for you.`] : []),
    ...(built(t) ? ['Ready to push: every lane is reviewed and tested together. Look it over, and say what to change.'] : []),
    ...followUpLines(t),
    ...(t.stall?.reasons?.length ? ['Stalled: its card says why.'] : []),
    ...Object.entries(c).map(([k, v]) => `${v === true ? '✅' : v === false ? '⬜' : '❔'} ${k}`),
    ...t.prs.map((p) => `- ${t.localKey}-${p.index} ${plannedOf(t, p)?.title ?? ''}: ${p.status}${p.flags.needsRestack ? ' ⟳' : ''}` +
      `${p.flags.blocked ? ' ⚠' : ''}${p.paused ? ' ⏸' : ''}${commentSummary(t, p.index) ? ` · ${commentSummary(t, p.index)}` : ''}`),
    ...(t.followUps.length
      ? ['', 'Follow-ups (already on the base; nothing holds for them):', ...t.followUps.map((f) => `- ${t.localKey}-${f.pr}: ${f.summary}`)]
      : []),
  ].join('\n')
  return { id: `${t.id}:feature`, kind: 'feature', title: `${t.localKey} ${t.title}`, body, actions }
}

/** The feature card's lines for follow-up PRs still open: what each is for, where it goes and how far it is. */
function followUpLines(t: Ticket): string[] {
  const open = t.prs.filter((p) => p.followUp && p.status !== 'merged')
  if (!open.length) return []
  return [
    `Follow-up (reopened after it was done): ${open.length} PR(s), each on its own branch into its base; merging them is yours.`,
    ...open.map((p) => `- ${keyOf(t, p.index)} \`${p.branch}\` into \`${pushBase(t, p)}\`${p.followUp!.of !== null ? ` (after ${keyOf(t, p.followUp!.of)})` : ''}: ` +
      `${p.status}${p.prUrl ? ` · ${p.prUrl}` : ''} — ${p.followUp!.text.replace(/\s+/g, ' ').slice(0, 120)}`),
  ]
}

function planBody(t: Ticket): string {
  const p = t.plan!
  const added = p.addRepos.map((r) => `- ➕ ${r.path}: ${r.why}`)
  const answered = t.interview.filter((q) => q.answer !== null)
  return [
    p.summary,
    ...(answered.length ? ['', 'Decided with you while planning:', ...answered.map((q) => `- ${q.question} → ${q.answer}`)] : []),
    '',
    `Repos: ${t.repos.map((r) => `${r.id} (${r.baseBranch})`).join(', ')}`,
    ...added,
    '',
    ...p.prs.map((x) => `**${t.localKey}-${x.index} ${x.title}** (${x.repo}${x.below !== null ? `, on ${t.localKey}-${x.below}` : ''})\n` +
      `${x.scope}\nOwns: ${x.owns.join(', ')}\nTests: ${x.tests.run.join('; ')}${x.uses.length ? `\nUses: ${x.uses.join(', ')}` : ''}`),
    ...(p.interfaces.length ? ['', 'Interfaces:', ...p.interfaces.map((i) => `- ${i.name} (${t.localKey}-${i.owner}): ${i.contract}`)] : []),
    ...adviceLines(p.advice),
  ].join('\n')
}

/** The planner's recommendation and its reasons, for the plan card and the ticket file. */
export function adviceLines(a: StrategyAdvice | undefined): string[] {
  if (!a) return []
  return [
    '',
    `**Recommended: ${strategyPhrase(a.recommended)}**`,
    ...a.factors.map((f) => `- ${f.factor}: ${f.note}${f.favours ? ` (→ ${strategyPhrase(f.favours)})` : ''}`),
    '',
    ...STRATEGIES.map((s) => `${STRATEGY_NAMES[s]}: ${a.means[s]}`),
  ]
}

/** The feature card's done checklist: true, false, or null when tring cannot know yet. */
export function checklist(t: Ticket): Record<string, boolean | null> {
  const all = (f: (p: StackPr) => boolean): boolean => t.prs.length > 0 && t.prs.every(f)
  const docs = t.plan?.docs
  return {
    'tests written': all((p) => atLeast(p, 'tests-passing')),
    'tests passing': all((p) => atLeast(p, 'tests-passing') && !p.flags.failing),
    'review clean': all((p) => atLeast(p, 'review-clean')),
    'docs updated': !docs ? false : 'none' in docs ? true : docs.files.every((f) => {
      const owner = t.plan!.prs.find((p) => p.repo === f.repo && p.owns.some((g) => matches(g, f.path)))
      const pr = owner && prOf(t, owner.index)
      return !!pr && atLeast(pr, 'review-clean')
    }),
    ...(t.integrationCheck ? { 'tested together': integrated(t) } : {}),
    'CI green': ci(t),
  }
}

/** Every repo's units pass together on their heads; false when one fails or conflicts. */
function integrated(t: Ticket): boolean | null {
  const repos = t.repos.filter((r) => unitsIn(t, r.id).length)
  if (repos.some((r) => ['failing', 'conflict'].includes(t.integration[r.id]?.status ?? ''))) return false
  return repos.length > 0 && repos.every((r) => integrationPassing(t, r.id)) ? true : null
}

/** Green when every pushed PR's CI is; red when any is; unknown until the forge says. */
function ci(t: Ticket): boolean | null {
  // The open PRs: a merged one has landed, whatever its last build said. Unknown while the forge cannot say.
  const open = t.prs.filter((p) => p.status !== 'merged')
  if (!t.prs.length || !t.prs.some((p) => atLeast(p, 'pushed'))) return null
  if (!open.length) return true
  if (open.some((p) => p.status !== 'pushed')) return open.some((p) => t.ci?.[p.index] === 'red') ? false : null
  const states = open.map((p) => t.ci?.[p.index])
  if (states.some((s) => s === 'red')) return false
  return states.every((s) => s === 'green') ? true : null
}

/** 0..1: how far along the stack is, each PR counted by its status. */
export function progress(t: Ticket): number {
  if (!t.prs.length) return 0
  return t.prs.reduce((n, p) => n + RANK[p.status], 0) / (t.prs.length * RANK.merged)
}

/* ---------- the shape of the stack ---------- */

export const prOf = (t: Ticket, i: number): StackPr | undefined => t.prs.find((p) => p.index === i)
const plannedOf = (t: Ticket, p: StackPr): PlannedPr | undefined => t.plan?.prs.find((x) => x.index === p.index)
const repoOf = (t: Ticket, p: StackPr): TicketRepo | undefined => t.repos.find((r) => r.id === plannedOf(t, p)?.repo)

/** The PR it sits on now: its `below`, unless that is merged (then the base branch: null). */
export function parentOf(t: Ticket, p: StackPr): StackPr | null {
  const below = plannedOf(t, p)?.below
  let parent = below != null ? prOf(t, below) : undefined
  // Merged into the PR below it: what sat on it sits on that one now.
  for (let n = 0; parent && parent.status === 'merged' && parent.mergedInto != null && n < t.prs.length; n++) parent = prOf(t, parent.mergedInto)
  return parent && parent.status !== 'merged' ? parent : null
}

export const childrenOf = (t: Ticket, i: number): StackPr[] =>
  t.prs.filter((p) => plannedOf(t, p)?.below === i || (p.status !== 'merged' && plannedOf(t, p)?.below != null && parentOf(t, p)?.index === i && plannedOf(t, p)?.below !== i))

/** What a PR waits on before it may start: the PR below it and the owners of the interfaces it uses. */
function waitsOn(t: Ticket, i: number): number[] {
  const p = t.plan?.prs.find((x) => x.index === i)
  if (!p) return []
  const owners = p.uses.map((u) => t.plan!.interfaces.find((x) => x.name === u)?.owner).filter((o): o is number => o !== undefined && o !== i)
  return [...new Set([...(p.below !== null ? [p.below] : []), ...owners])]
}

/** Everything a PR waits on, transitively. */
function upstream(t: Ticket, i: number, seen = new Set<number>()): number[] {
  for (const w of waitsOn(t, i)) {
    if (seen.has(w)) continue
    seen.add(w)
    upstream(t, w, seen)
  }
  return [...seen]
}

const interfaceAvailable = (p: StackPr): boolean => p.flags.interfaceReady || atLeast(p, 'tests-passing')

function depth(t: Ticket, p: StackPr): number {
  let d = 0
  for (let at = parentOf(t, p); at; at = parentOf(t, at)) d++
  return d
}

/**
 * The PRs of a lane: from `from` down to its root, and with `whole` false up
 * through every PR above it as well. With `whole`, `from` is a lane's top.
 */
function lanePrs(t: Ticket, from: number, whole = false): StackPr[] {
  const start = prOf(t, from)
  if (!start) return []
  if (whole) {
    const out: StackPr[] = []
    for (let at: StackPr | null = start; at; at = parentOf(t, at)) out.unshift(at)
    return out
  }
  const out: StackPr[] = []
  const walk = (p: StackPr): void => {
    out.push(p)
    for (const c of childrenOf(t, p.index)) walk(c)
  }
  walk(start)
  return out
}

/** The tops of every lane through `p`. */
function leavesOver(t: Ticket, p: StackPr): StackPr[] {
  const kids = childrenOf(t, p.index).filter((c) => c.status !== 'merged')
  return kids.length ? kids.flatMap((c) => leavesOver(t, c)) : [p]
}

/**
 * Reviewed (or pushed and since restacked), its repo's integration check
 * passing on the heads as they are, what it sits on pushed, and no conflict
 * with a moved base.
 */
function pushable(t: Ticket, p: StackPr): boolean {
  // A single PR is pushed whole, by tring, never a unit at a time (a follow-up after it is a lane of its own).
  if (t.strategy === 'single' && !p.followUp) return false
  if (p.restack || p.flags.blocked || p.localOnly) return false
  if (p.status === 'pushed' && !p.flags.repush) return false
  if (p.status !== 'review-clean' && p.status !== 'pushed') return false
  const repo = plannedOf(t, p)?.repo
  if (!repo) return false
  if (t.integrationCheck && !integrationPassing(t, repo)) return false
  const parent = parentOf(t, p)
  if (parent && !atLeast(parent, 'pushed')) return false
  return !t.baseMoved[repo]?.conflict
}

/**
 * What a conflict card offers beyond running it again: for independent units
 * or a single PR's, stack the later of two on the earlier; for a single PR's
 * unit that clashes with the base alone, rebase it onto the base.
 */
function conflictActions(t: Ticket, units: number[]): CardAction[] {
  if (t.strategy !== 'independent' && t.strategy !== 'single') return []
  if (units.length === 2) {
    return [{ id: `stack-on:${units[1]}:${units[0]}`, label: `Stack ${t.localKey}-${units[1]} on ${t.localKey}-${units[0]}`, primary: true }]
  }
  const only = units.length === 1 ? prOf(t, units[0]!) : undefined
  if (t.strategy === 'single' && only && !parentOf(t, only)) {
    return [{ id: `rebase:${only.index}`, label: `Rebase ${t.localKey}-${only.index} onto ${repoOf(t, only)?.baseBranch}`, primary: true }]
  }
  return []
}

/** Where a unit's PR goes: the unit below it, else the final PR's feature branch, else the base. */
export function pushBase(t: Ticket, p: StackPr): string {
  const parent = parentOf(t, p)
  if (parent) return parent.branch
  const repo = repoOf(t, p)!
  // A follow-up goes straight into the base: the feature branch's PR is long merged.
  if (p.followUp) return repo.baseBranch
  return t.combined[repo.id]?.branch ?? repo.baseBranch
}

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F']

/** The planner's question still waiting for the user, if any. */
export const openQuestion = (t: Ticket): Ticket['interview'][number] | undefined => t.interview.find((q) => q.answer === null)

/** A PR the user's review can still change: coded and tested, not yet pushed. */
const changeable = (p: StackPr): boolean => atLeast(p, 'tests-passing') && p.status !== 'merged'

/** The user's change for a built PR: made by its coder once it is free (schedule). */
function askChange(t: Ticket, p: StackPr, text: string, env: EngineEnv): void {
  p.changes = [...(p.changes ?? []), text]
  log(t, env, p.index, 'user', `asked for a change: ${text}`)
}

/**
 * The ticket is built and waits on the user's look before anything leaves
 * the machine: every PR reviewed and quiet, every repo passing together
 * where the check runs, nothing changing, and something still to push.
 */
export function built(t: Ticket): boolean {
  if (t.phase !== 'integrating' || !t.prs.length) return false
  if (t.prs.some((p) => p.work !== 'idle' || p.reviewing || p.restack || p.changes?.length || p.flags.blocked)) return false
  if (t.integrationCheck && t.repos.some((r) => unitsIn(t, r.id).length && !integrationPassing(t, r.id))) return false
  // A lane that conflicts with its moved base cannot go up: Update its lanes first (feature card).
  if (Object.values(t.baseMoved).some((m) => m.conflict)) return false
  return pushActions(t).length > 0
}

/** The lanes with something still to push: each one's bottom PR. */
function lanesToPush(t: Ticket): StackPr[] {
  return t.prs.filter((p) => parentOf(t, p) === null && p.status !== 'merged' &&
    lanePrs(t, p.index).some((x) => x.status !== 'merged' && (!atLeast(x, 'pushed') || x.flags.repush)))
}

/**
 * The built card's pushes, the only way anything of the ticket leaves the
 * machine: every lane at once, or one lane, or each repo's single PR.
 */
function pushActions(t: Ticket): CardAction[] {
  if (t.strategy === 'single') {
    return Object.entries(t.combined)
      .filter(([repo, c]) => c.status !== 'merged' && c.onOrigin !== 'pushing' && integrationPassing(t, repo) && t.integration[repo]!.sha !== c.pushedSha)
      .map(([repo, c]) => ({ id: `push-single:${repo}`, label: c.pushedSha ? `Push the ${repo} update` : `Push & open the ${repo} PR` }))
  }
  const lanes = lanesToPush(t)
  if (!lanes.length) return []
  return [
    { id: 'push-all', label: lanes.length > 1 ? 'Push all & open PRs' : 'Push & open PRs' },
    ...(lanes.length > 1 ? lanes.map((p): CardAction => ({ id: `push-stack:${p.index}`, label: `Push the lane from ${t.localKey}-${p.index}` })) : []),
  ]
}

/** Where each PR goes when pushed: its branch, its repo, and what its PR targets. */
function pushLines(t: Ticket): string[] {
  if (t.strategy === 'single') {
    return Object.entries(t.combined).filter(([, c]) => c.status !== 'merged').map(([repo, c]) =>
      `- ${repo}: \`${c.branch}\` into \`${c.base}\`, one commit per unit${c.pushedSha ? ' (replaces what tring pushed before)' : ''}`)
  }
  return t.prs.filter((p) => p.status !== 'merged' && (!atLeast(p, 'pushed') || p.flags.repush)).map((p) => {
    const below = parentOf(t, p)
    return `- ${t.localKey}-${p.index}: \`${p.branch}\` (${repoOf(t, p)?.id ?? '?'}) into \`${pushBase(t, p)}\`${below ? ` (${t.localKey}-${below.index})` : ''}` +
      (p.flags.repush ? `, rebased: updates ${p.prUrl ?? 'its PR'} with --force-with-lease` : '')
  })
}

/** What the pushed card shows: where each branch went and its PR, and the agents' own calls to check. */
function pushedBody(t: Ticket, up: StackPr[]): string {
  const decided = t.decisions.filter((d) => prOf(t, d.pr) && !atLeast(prOf(t, d.pr)!, 'merged'))
  return [
    'tring pushed these once each repo\'s lanes were reviewed and tested together. Merging into the base is yours (or your team\'s) on the forge; ' +
      `to change something, say what (naming the PR, e.g. ${keyOf(t, up[0]!.index)}): it is coded, reviewed, tested and pushed again.`,
    '',
    ...up.map((p) => `- ${keyOf(t, p.index)} \`${p.branch}\` into \`${pushBase(t, p)}\`${p.prUrl ? `: ${p.prUrl}` : ''}`),
    ...(decided.length ? ['', '**Decided by the agents while building (check these):**', ...decided.map((d) => `- ${keyOf(t, d.pr)}: ${d.decision} (${d.why})`)] : []),
  ].join('\n')
}

/** What the built card shows: what each PR does, and the calls the agents made that the user should check. */
function builtBody(t: Ticket): string {
  const decided = t.decisions.filter((d) => prOf(t, d.pr) && !atLeast(prOf(t, d.pr)!, 'merged'))
  return [
    `Every PR is reviewed${t.integrationCheck ? ' and passes together' : ''}. Nothing is pushed until you say. ` +
      'Look it over, then say what to change (name the PR, e.g. ' + `${t.localKey}-${t.prs[0]!.index}), or push it from here.`,
    '',
    ...t.prs.map((p) => {
      const x = plannedOf(t, p)
      return `**${t.localKey}-${p.index} ${x?.title ?? ''}** (${x?.repo ?? '?'}, ${p.branch}${p.headSha ? ` at ${p.headSha.slice(0, 8)}` : ''}): ${x?.scope ?? ''}`
    }),
    ...(decided.length
      ? ['', '**Decided by the agents while building (check these):**', ...decided.map((d) => `- ${t.localKey}-${d.pr}: ${d.decision} (${d.why})`)]
      : ['', 'The agents made no calls of their own beyond the plan.']),
    ...(t.followUps.length ? ['', 'Follow-ups (already on the base):', ...t.followUps.map((f) => `- ${t.localKey}-${f.pr}: ${f.summary}`)] : []),
    '', '**Pushing sends each branch to origin and opens a draft PR, lowest first:**', ...pushLines(t),
  ].join('\n')
}

/** Every unit merged, and every final PR: the ticket is done. */
function landed(t: Ticket, out: Command[]): void {
  if (!t.prs.every((p) => p.status === 'merged')) return
  // A review comment waiting for the user's call keeps it open: its card says what.
  if (t.comments?.some((c) => c.status === 'asked')) return
  if (Object.values(t.combined).some((c) => c.status !== 'merged')) return
  t.phase = 'done'
  out.push({ do: 'closeAll' })
}

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'ticket'

/** Units in the order their commits go: each after the one it sits on and the ones whose interfaces it uses. */
function assemblyOrder(prs: PlannedPr[], interfaces: PlanInterface[]): PlannedPr[] {
  const out: PlannedPr[] = []
  const left = [...prs].sort((a, b) => a.index - b.index)
  while (left.length) {
    const next = left.find((p) => !left.some((q) => q !== p && (p.below === q.index || waitsOnPlanned(prs, interfaces, p).includes(q.index)))) ?? left[0]!
    out.push(next)
    left.splice(left.indexOf(next), 1)
  }
  return out
}

/** Within one repo: the units whose interfaces `p` uses (the plan has no circles). */
const waitsOnPlanned = (prs: PlannedPr[], interfaces: PlanInterface[], p: PlannedPr): number[] =>
  p.uses.map((u) => interfaces.find((i) => i.name === u)?.owner)
    .filter((o): o is number => o !== undefined && o !== p.index && prs.some((q) => q.index === o))

/** A single PR's commits, for the runner to make: each unit's own change on what it sits on, titled with the unit. */
function assembly(t: Ticket, repo: string): Array<{ unit: number; from: string; head: string; message: string }> {
  return (t.combined[repo]?.units ?? []).map((i) => prOf(t, i)!).filter((p) => p.status !== 'merged').map((p) => {
    const planned = plannedOf(t, p)!
    return { unit: p.index, from: p.baseSha ?? '', head: p.headSha ?? '', message: `${planned.title}\n\n${planned.scope}\n\n${t.localKey}-${p.index}` }
  })
}

/** A single PR's repo with units of it still to land: they go as one assembled PR. Follow-ups after it go as lanes. */
const assembled = (t: Ticket, repo: string): boolean =>
  t.strategy === 'single' && (t.combined[repo]?.units ?? []).some((i) => prOf(t, i) && prOf(t, i)!.status !== 'merged')

/** A repo's units still to land. */
const unitsIn = (t: Ticket, repo: string): StackPr[] =>
  t.prs.filter((p) => p.status !== 'merged' && plannedOf(t, p)?.repo === repo)

/**
 * What a repo's integration check merges: every unit nothing unmerged sits
 * on (each lane's top; for independent units, every unit), at its head.
 * Null while one has no head yet.
 */
function tipsOf(t: Ticket, repo: string): Record<number, string> | null {
  const tips: Record<number, string> = {}
  // A single PR is made of every unit, in order.
  const single = assembled(t, repo)
  const units = single ? (t.combined[repo]?.units ?? []).map((i) => prOf(t, i)!).filter((p) => p.status !== 'merged') : unitsIn(t, repo)
  for (const p of units) {
    // A lane's top carries what is below it; a PR that has moved on since (a PR on it merged into it) is a tip too.
    const kids = single ? [] : childrenOf(t, p.index).filter((c) => c.status !== 'merged')
    if (kids.length && kids.every((c) => c.baseSha === p.headSha)) continue
    if (!p.headSha) return null
    tips[p.index] = p.headSha
  }
  return tips
}

const sameTips = (a: Record<number, string>, b: Record<number, string>): boolean =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[Number(k)] === v)

/** The repo's units passed together, on the heads they have now. */
function integrationPassing(t: Ticket, repo: string): boolean {
  const i = t.integration[repo]
  const tips = tipsOf(t, repo)
  return !!i && i.status === 'passing' && !!tips && sameTips(i.tips, tips)
}

/** The PR that owns `file`, when it is not `pr` itself: findings there go to it. */
function ownerOf(t: Ticket, pr: StackPr, file: string | null): number | null {
  if (!file || !t.plan) return null
  const me = plannedOf(t, pr)
  if (!me || me.owns.some((g) => matches(g, file))) return null
  const other = t.plan.prs.find((x) => x.repo === me.repo && x.index !== me.index && x.owns.some((g) => matches(g, file)))
  return other?.index ?? null
}

const openHeld = (p: StackPr): Finding[] => (p.review?.findings ?? []).filter((f) => f.holds && f.resolution === 'open')

/** Findings sent for fixing that this PR is to fix: its own, and those routed to it. */
function fixRequestsFor(t: Ticket, i: number): Finding[] {
  return t.prs.flatMap((p) => (p.review?.findings ?? [])
    .filter((f) => f.resolution === 'fix-requested' && (f.routedTo ?? p.index) === i))
}

/** Whether a finding of `i`'s is still with another PR to fix. */
function routedOpen(t: Ticket, i: number): boolean {
  return (prOf(t, i)?.review?.findings ?? []).some((f) => f.routedTo !== null && f.resolution === 'fix-requested')
}

function findFinding(t: Ticket, id: string): { f: Finding; pr: StackPr } | undefined {
  for (const pr of t.prs) {
    const f = pr.review?.findings.find((x) => x.id === id)
    if (f) return { f, pr }
  }
  return undefined
}

function defaultBranch(t: Ticket, p: PlannedPr): string {
  // Short: on Windows a branch is a folder name in every worktree path git and its tools build.
  const slug = p.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24).replace(/^-+|-+$/g, '') || 'pr'
  return `${t.branchKind ?? 'feature'}/${t.localKey}-${p.index}-${slug}`
}

/* ---------- reviewers' comments on the ticket's PRs ---------- */

/**
 * Hands new review comments on `pr`'s PR to an agent to triage: its own while
 * it is open; once it has merged, the lane's open follow-up, or a new one (which
 * reopens a done ticket). Returns the PR whose agent has them.
 */
function triage(t: Ticket, pr: StackPr, url: string, comments: PrCommentIn[], env: EngineEnv, out: Command[]): number {
  let by = pr.index
  if (pr.status === 'merged') {
    const open = t.prs.filter((p) => p.followUp && p.status !== 'merged' && p.followUp.of === pr.index).pop()
    if (open) by = open.index
    else {
      followUp(t, pr, `Triage the review comments on ${keyOf(t, pr.index)}'s PR that came after it merged\n\n` +
        'They are in the message before this one: fix the real issues here, answer each with reply_review_comment.', env)
      by = t.prs.at(-1)!.index
    }
  }
  const to = prOf(t, by)!
  to.lastActivity = env.now
  out.push({ do: 'note', pr: by, note: { kind: 'reviewComments', url, on: pr.index, comments, merged: pr.status === 'merged' } })
  return by
}

/** A PR's review comments in a few words, for its lane: "2 review comments: 1 fixed, 1 replied". */
export function commentSummary(t: Ticket, index: number): string | null {
  const cs = (t.comments ?? []).filter((c) => c.pr === index)
  if (!cs.length) return null
  const n = (st: string): number => cs.filter((c) => c.status === st).length
  const parts = [[n('fixed'), 'fixed'], [n('replied'), 'replied'], [n('asked'), 'waiting on you'], [n('open'), 'being triaged'], [n('left'), 'left as is']]
    .filter(([k]) => (k as number) > 0).map(([k, w]) => `${k} ${w}`)
  return `${cs.length} review comment${cs.length === 1 ? '' : 's'}: ${parts.join(', ')}`
}

/* ---------- follow-ups: the user's words after a lane (or the ticket) is done ---------- */

/** Paths in the user's words: tokens with a slash or a file extension. */
function pathsIn(text: string): string[] {
  return [...text.matchAll(/[\w@.\-/\\]+/g)].map((m) => m[0].replace(/^[./\\]+|[.,;:]+$/g, ''))
    .filter((w) => (w.includes('/') || w.includes('\\') || /\.[a-z]{1,5}$/i.test(w)) && !/^https?:/i.test(w))
    .map(norm)
}

/**
 * Which PR the user's words are for: `pr`; else a PR key in the text; else the
 * lane owning the files named (or the paths in the text); else the repo named
 * (or the only one) and its newest lane. A merged lane with an open follow-up
 * routes to that follow-up. A string: why it could not tell.
 */
function routeTell(t: Ticket, e: { pr?: number; text: string; repo?: string; files?: string[] }): StackPr | string {
  const lanes = t.prs.filter((p) => !p.followUp)
  const openFollowUp = (repo: string | undefined, of?: number): StackPr | undefined => t.prs.filter((p) =>
    p.followUp && p.status !== 'merged' && plannedOf(t, p)?.repo === repo && (of === undefined || p.followUp.of === of)).pop()
  const settle = (p: StackPr): StackPr => p.status === 'merged' && !p.followUp ? openFollowUp(plannedOf(t, p)?.repo, p.index) ?? p : p
  if (e.pr !== undefined) {
    const p = prOf(t, e.pr)
    return p ? settle(p) : `no PR ${e.pr}; its PRs: ${t.prs.map((x) => x.index).join(', ') || 'none yet'}`
  }
  const key = t.localKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const named = [...e.text.matchAll(new RegExp(`\\b${key}-(\\d+)\\b`, 'g'))]
    .map((m) => prOf(t, Number(m[1]))).filter((p): p is StackPr => !!p)
  if (named.length) return settle(named[0]!)
  const repo = e.repo !== undefined ? t.repos.find((r) => r.id === e.repo)?.id
    : t.repos.length === 1 ? t.repos[0]!.id
    : t.repos.find((r) => e.text.toLowerCase().includes(r.id.toLowerCase()))?.id
  if (e.repo !== undefined && !repo) return `no repo ${e.repo} in ${t.localKey}; its repos: ${t.repos.map((r) => r.id).join(', ')}`
  const files = [...(e.files ?? []).map(norm), ...pathsIn(e.text)]
  if (files.length && t.plan) {
    const score = (p: StackPr): number => {
      const x = plannedOf(t, p)
      return !x || (repo && x.repo !== repo) ? 0 : files.filter((f) => x.owns.some((g) => matches(g, f))).length
    }
    const best = [...lanes].sort((a, b) => score(b) - score(a) || b.index - a.index)[0]
    if (best && score(best) > 0) return settle(best)
  }
  if (repo) {
    const open = openFollowUp(repo)
    if (open) return open
    const inRepo = lanes.filter((p) => plannedOf(t, p)?.repo === repo)
    // Still in flight: the one not merged; else the newest lane, whose agent knows the most of it.
    const pick = inRepo.find((p) => p.status !== 'merged') ?? [...inRepo].sort((a, b) => b.index - a.index)[0]
    if (pick) return settle(pick)
  }
  return `say which PR (pr) or repo (repo) this is for: ${t.repos.map((r) => `${r.id} (${lanes.filter((p) => plannedOf(t, p)?.repo === r.id).map((p) => keyOf(t, p.index)).join(', ') || 'no PRs'})`).join('; ')}`
}

/**
 * A change for a merged lane: a follow-up PR in its repo, on a new branch off
 * the base (bugfix/<KEY>-<short>), coded by the lane's own agent resumed in a
 * new worktree, reviewed, tested together, pushed by tring and opened as a PR
 * into the base, whose merging stays the user's. A done ticket reopens for it,
 * and is done again once it merges.
 */
function followUp(t: Ticket, lane: StackPr, text: string, env: EngineEnv): string | null {
  const planned = plannedOf(t, lane)
  if (!planned || !t.plan) return `${keyOf(t, lane.index)} is not in the plan`
  const index = Math.max(...t.prs.map((p) => p.index), ...t.plan.prs.map((p) => p.index)) + 1
  const short = slug(text.split('\n')[0]!).slice(0, 32).replace(/-+$/, '') || 'follow-up'
  const taken = new Set(t.prs.map((p) => p.branch))
  const branch = [`bugfix/${t.localKey}-${short}`, `bugfix/${t.localKey}-${index}-${short}`].find((b) => !taken.has(b))!
  const title = `Follow-up: ${text.split('\n')[0]!.replace(/\s+/g, ' ').trim().slice(0, 70)}`
  t.plan.prs.push({
    index, repo: planned.repo, below: null, title, scope: text,
    // After the ticket, the change may touch any file of its repo: there is no other PR left to own them.
    owns: ['**'], uses: [], tests: { add: [], run: [...planned.tests.run] },
    acceptance: [`What the user asked after ${keyOf(t, lane.index)} merged is done: ${text.replace(/\s+/g, ' ').slice(0, 200)}`],
  })
  t.prs.push({
    index, branch, worktree: null, status: 'planned', work: 'idle', reviewing: false, paused: false, restack: null,
    pushAllowed: false, lastActivity: env.now, heldRounds: 0, coder: null,
    // The lane's agent, resumed: it keeps the ticket's context.
    coderConversation: lane.coderConversation ?? lane.coder?.claudeId ?? null,
    flags: { needsRestack: false, baseFailing: false, blocked: null, interfaceReady: false, failing: false },
    baseSha: null, headSha: null, review: null, prUrl: null,
    followUp: { of: lane.index, text, at: env.now },
  })
  if (t.phase === 'done') {
    t.phase = 'building'
    log(t, env, null, 'tring', 'reopened for a follow-up after it was done')
  } else if (t.phase === 'integrating') t.phase = 'building'
  log(t, env, index, 'user', `follow-up after ${keyOf(t, lane.index)} merged: ${text}`)
  log(t, env, index, 'tring', `${keyOf(t, index)} on \`${branch}\` off origin/${t.repos.find((r) => r.id === planned.repo)?.baseBranch ?? 'its base'}, into it once reviewed and tested`)
  return null
}

function log(t: Ticket, env: EngineEnv, pr: number | null, who: Ticket['log'][number]['who'], text: string): void {
  t.log.push({ at: env.now, pr, who, text })
}

/* ---------- files one PR needs from another ---------- */

/** A repo-relative path as the plan writes it: forward slashes, no leading ./ */
const norm = (p: string): string => p.trim().replace(/\\/g, '/').replace(/^\.\//, '')
const keyOf = (t: Ticket, n: number): string => `${t.localKey}-${n}`

/** The PR that owns a file in the plan. */
function planOwner(t: Ticket, repo: string | undefined, file: string): number | undefined {
  return t.plan?.prs.find((x) => x.repo === repo && x.owns.some((g) => matches(g, file)))?.index
}

/** PR `to` may edit `file` beyond what it owns. */
export function leased(t: Ticket, to: number, file: string): boolean {
  return !!t.leases?.some((l) => l.to === to && l.path === norm(file))
}

/** The PR this one asked for a change and waits on: its own peer, not the user. */
export function waitingOn(t: Ticket, index: number): number | null {
  return t.requests?.find((r) => r.from === index && r.status === 'open')?.to ?? null
}

/** Lets PR `to` edit `files`, each kept by its owner too. A reason it cannot, or null. */
function grant(t: Ticket, to: number, files: string[], by: FileLease['by'], why: string, env: EngineEnv): string | null {
  const pr = prOf(t, to)
  const repo = pr && plannedOf(t, pr)?.repo
  if (!pr || !repo) return `no PR ${to}`
  t.leases ??= []
  for (const file of files.map(norm)) {
    const owner = planOwner(t, repo, file)
    if (owner === to || leased(t, to, file)) continue
    // A file no PR owns is the user's to give.
    if (owner === undefined && by !== 'user') return `${file} is not owned by any PR`
    t.leases.push({ repo, path: file, to, owner: owner ?? 0, by, why, at: env.now })
    log(t, env, to, by === 'owner' ? 'coder' : by, `may edit ${file} (${owner ? `${keyOf(t, owner)}'s` : 'no PR\'s'}): leased by ${by === 'owner' ? 'its owner' : by}`)
  }
  pr.denied = pr.denied?.filter((d) => !leased(t, to, d.path))
  return null
}

/**
 * A PR's ask of the PR that owns files it needs. The owner's agent answers
 * (answer_request). While it is not at work (paused, its tile closed or down)
 * tring lets the asker edit the files itself, rather than leave it waiting or
 * ask the user. Waiting on a peer is no card: its lane says so (waitingOn).
 */
function requestChange(t: Ticket, e: Extract<EngineEvent, { type: 'requestChange' }>, env: EngineEnv, out: Command[]): string | null {
  const from = prOf(t, e.from)
  const to = prOf(t, e.to)
  if (!from || !to) return 'no such PR'
  if (e.from === e.to) return 'that is your own PR: edit its files yourself'
  const files = [...new Set((e.files ?? []).map(norm).filter(Boolean))]
  const repo = plannedOf(t, from)?.repo
  const foreign = files.filter((f) => planOwner(t, repo, f) !== e.to)
  if (foreign.length) return `${foreign.join(', ')}: not ${keyOf(t, e.to)}'s; ask the PR that owns each file`
  const away = e.ownerAway || to.paused
  if (away && !files.length) return `${keyOf(t, e.to)}'s agent is not at work: name the files you need (files), and tring lets you edit them`
  t.requests ??= []
  const req: PeerRequest = { id: `r${t.requests.length + 1}`, from: e.from, to: e.to, what: e.what.trim(), files, at: env.now, status: 'open' }
  t.requests.push(req)
  if (away) {
    const why = grant(t, e.from, files, 'tring', `${keyOf(t, e.to)} was not at work: ${req.what}`, env)
    if (why) { t.requests.pop(); return why }
    req.status = 'leased'
    req.answer = `${keyOf(t, e.to)}'s agent was not at work, so tring let you edit them`
    return null
  }
  log(t, env, e.to, 'coder', `${keyOf(t, e.from)} asks (${req.id}): ${req.what}`)
  out.push({ do: 'note', pr: e.to, note: { kind: 'changeRequest', from: e.from, what: req.what, id: req.id, files } })
  return null
}

/** The owner's answer to a request. Declining is the peers disagreeing: only then is it the user's. */
function answerRequest(t: Ticket, e: Extract<EngineEvent, { type: 'answerRequest' }>, env: EngineEnv, out: Command[]): string | null {
  const req = t.requests?.find((r) => r.id === e.id)
  if (!req) return `no request ${e.id}`
  if (req.to !== e.pr) return `request ${e.id} is to ${keyOf(t, req.to)}, not to you`
  if (req.status !== 'open') return `request ${e.id} was already answered (${req.status})`
  const note = e.note.trim()
  if (e.outcome === 'lease') {
    if (!req.files.length) return `request ${e.id} names no files: make the change yourself (done), or decline`
    const why = grant(t, req.from, req.files, 'owner', note || req.what, env)
    if (why) return why
  }
  req.status = e.outcome === 'lease' ? 'leased' : e.outcome === 'done' ? 'done' : 'declined'
  req.answer = note
  log(t, env, req.to, 'coder', `answered ${req.id} from ${keyOf(t, req.from)}: ${req.status}${note ? `: ${note}` : ''}`)
  const asker = prOf(t, req.from)
  if (asker) {
    asker.lastActivity = env.now
    if (req.status === 'declined') {
      asker.flags.blocked = `${keyOf(t, req.to)} declined ${keyOf(t, req.from)}'s request (${req.what}): ${note || 'no reason given'}`
      asker.work = 'idle'
    }
  }
  out.push({ do: 'note', pr: req.from, note: { kind: 'peerAnswer', from: req.to, outcome: req.status, files: req.files, note, by: 'owner' } })
  return null
}

/** Files another PR owns that a PR was refused or asked for, and may not edit yet: what its card offers to let it. */
function leaseable(t: Ticket, pr: StackPr): string[] {
  const asked = (t.requests ?? []).filter((r) => r.from === pr.index && r.status !== 'done' && r.status !== 'leased').flatMap((r) => r.files)
  // And what its own blocked reason names that another PR owns ("app.ts belongs to CHV-2864-3").
  const repo = plannedOf(t, pr)?.repo
  const named = [...(pr.flags.blocked ?? '').matchAll(/[\w./-]+\.[A-Za-z]\w*/g)].map((m) => norm(m[0]).replace(/\.$/, ''))
    .filter((f) => { const o = planOwner(t, repo, f); return o !== undefined && o !== pr.index })
  return [...new Set([...(pr.denied ?? []).map((d) => d.path), ...asked, ...named])].filter((f) => !leased(t, pr.index, f)).slice(0, 3)
}

const NEGATED = /\b(not|no|never|don'?t|doesn'?t|shouldn'?t|mustn'?t|can'?t|cannot|won'?t)\b/i

/**
 * The user's words to a PR (a card's answer, a tell) that let it edit a file
 * it was refused or asked for: naming the file, and saying nothing against
 * it. tring leases the file then, so its edit gate stops refusing what the
 * user has already decided.
 */
function leaseFromWords(t: Ticket, pr: StackPr, text: string, env: EngineEnv, out: Command[]): void {
  if (NEGATED.test(text)) return
  const lower = text.toLowerCase()
  const files = leaseable(t, pr).filter((f) => lower.includes(f.toLowerCase()) || lower.includes(f.split('/').pop()!.toLowerCase()))
  if (!files.length || grant(t, pr.index, files, 'user', `the user: ${text}`, env)) return
  out.push({ do: 'note', pr: pr.index, note: { kind: 'leased', files } })
}

/** A lease the user gave ends a PR's wait on it: back at its coding, watched again. */
function unblockForLease(t: Ticket, pr: StackPr, env: EngineEnv): void {
  if (pr.flags.blocked && !notRunning(pr.flags.blocked)) pr.flags.blocked = null
  pr.lastActivity = env.now
  if (pr.status === 'coding' && pr.work === 'idle') pr.work = 'coding'
}
