import { randomBytes } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { InboxItem, ProjectInfo, SessionStatus } from '@tring/shared/protocol'
import { BRANCH_KINDS, EFFORTS, MODEL_NAME, type BranchKind, type RoleModel, type StackPr, type Ticket, type TicketRepo, type TicketView, type WorkflowSettings } from '@tring/shared/workflow'
import { Forge, isPrUrl, REPLY_PREFIX } from './forge.ts'
import { writeAtomic } from '../card-store.ts'
import type { GateDecision } from '../hook-route.ts'
import { secretEquals } from '../security.ts'
import { TAB_NAME_MAX, ToolError, type ToolDef, type WorkflowTools } from '../orchestrator-tools.ts'
import { cleanPrompt, typePrompt } from '../type-prompt.ts'
import { coderBrief, integratorBrief, jobText, noteText, plannerBrief, reminderText, repoTests, reviewerBrief, setHandoffPaths } from './briefs.ts'
import { detectQuirks, renderHandoff } from './handoff.ts'
import { lowMemory, testConcurrencyHint, type Memory } from './memory.ts'
import type { Reaper } from './reaper.ts'
import { existsSync, readFileSync } from 'node:fs'
import { built, commentSummary, working, cancelWarning, cardsFor, checklist, leased, NOT_RUNNING, openQuestion, prOf, pushBase, step, waitingOn, type Command, type EngineEnv, type EngineEvent, type IntegrationResult, type ReviewFinding } from './engine.ts'
import { HeadWatcher, type StackGit } from './git.ts'
import { matches } from './plan.ts'
import { mergeRefusal, pushRefusal } from './guard.ts'
import { toolsFor, type Role } from './stack-tools.ts'
import { localKeyOf, renderTicket, safeName, type TicketStore } from './tickets.ts'

/**
 * Runs the multi-PR workflow: carries out what the stack engine says against
 * real tiles and git, and feeds it what happens — agents' tool calls, hooks,
 * branch heads, the clock.
 *
 * Every event for a ticket goes through one promise chain, so a report and a
 * card click never interleave. Tiles are known by project and slot, which a
 * restart keeps (session ids it does not), with their tokens in tiles.json.
 */

/** The slice of a Session the runner uses. */
export interface RunnerSession {
  id: string
  projectId: string
  slot: number
  claude: { id: string; cwd: string } | null
  /** The command the tile was opened with; kept, not re-run, when it is restored. */
  command?: string | null
  tracker: { status: SessionStatus }
  write(data: string): void
  prompted(): void
  /** Claude Code is running in the tile now (Session.agentUp): only then is anything typed into it. */
  agentUp(): boolean
  /** The tile is at its shell's prompt (Session.atShellPrompt): a command typed now runs. */
  atShellPrompt(): boolean
  /** Its shell's process id, for reaping what it leaves behind (reaper.ts). */
  pid?: number | null
}

export interface RunnerDeps {
  store: TicketStore
  settings: { get(): WorkflowSettings }
  git: StackGit
  pm: {
    list(): ProjectInfo[]
    createProject(name: string, root: string, activate: boolean): string
    create(projectId: string, spec: { cwd: string; command: string; name: string; claudeArgs: string }): RunnerSession | null
    findSession(id: string): RunnerSession | undefined
    kill(sessionId: string): void
    deleteProject(id: string): void
    /** Spawns a restored tab's tiles without switching the view (ProjectManager.ensure). */
    ensure?(projectId: string): unknown
  }
  inbox: { list(): InboxItem[] }
  /** Claude usage is past the quota guard. */
  quotaHigh: () => boolean
  /** Where each tile's settings, MCP config and token go. */
  tileDir: string
  url: string
  /** The MCP relay (mcp-cli.ts / tring-mcp.js) and the Node that runs it. */
  mcpScript: string | null
  node: string
  /** The hook command Claude Code runs; tring-hook, from the daemon's PATH. */
  hookCommand?: string
  now?: () => number
  /** Typing into a tile; replaced in tests. */
  type?: (s: RunnerSession, text: string) => void
  /** The tickets changed: cards and the stack view are redrawn. */
  onChange?: () => void
  /** Opens and retargets PRs, and reads their merges and CI: gh on GitHub, the REST API on Bitbucket. */
  forge?: Pick<Forge, 'pr' | 'open' | 'retarget'> & Partial<Pick<Forge, 'merge' | 'mainBranch' | 'comments' | 'reply'>>
  /** How long a repo's lanes must hold still before its integration check runs; INTEGRATION_SETTLE_MS by default. */
  integrationSettleMs?: number
  /** Kills what ticket tiles leave behind (Settings reapOrphans); none in tests. */
  reaper?: Reaper | null
  /** Reads the machine's free memory, for the limits and the integrators' hint; none in tests. */
  memory?: (() => Promise<Memory>) | null
}

/** One thing Clean up… can remove, ticked when it is safe. */
export interface CleanupItem {
  id: string
  kind: 'tab' | 'worktree' | 'branch'
  label: string
  safe: boolean
  why: string
}

interface TileRecord {
  token: string
  ticketId: string
  role: Role
  /** The PR, for a coder or reviewer. */
  pr: number | null
  /** The repo, for an integrator. */
  repo?: string
  projectId: string
  slot: number
  /** A reviewer's range, for its submit_review. */
  range?: { base: string; head: string }
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const SHELL_TOOLS = new Set(['Bash', 'PowerShell'])
/** `git push`, with git's own options before it (-C dir, -c k=v, --git-dir=…): not a commit message that says "push". */
const GIT_PUSH = String.raw`\bgit((?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--[\w-]+(?:=\S+)?))*)\s+push\b`
const PUSH = new RegExp(GIT_PUSH)
/** tring opens and retargets PRs itself (open_pr), with its own token. */
const PR_EDIT = /\bgh\s+pr\s+(create|edit|ready)\b|\bapi\.bitbucket\.org\b/
const MERGE = /\bgh\s+pr\s+merge\b|\bgit\b[^;&|\n]*\bmerge\b[^;&|\n]*\borigin\b/
/**
 * What a ticket's agent is told when it reaches for AskUserQuestion. Nobody
 * watches its tile, and its questions are not the orchestrator's: it settles
 * what it can, and a coder raises the rest on the ticket's card (`blocked`).
 */
const NOBODY = 'Nobody is watching this tile: tring runs it, and the user sees only what tring raises on the ticket\'s cards.'
const ASK_INSTEAD: Record<Role, string> = {
  coder: `${NOBODY} The user's questions were asked while planning, and they look over the built work at the end. ` +
    'Make the most reasonable choice consistent with your brief and the plan, call `record_decision` with what you ' +
    'chose and why, and carry on.',
  planner: `${NOBODY} Ask with \`ask_user\` instead: one question, why it matters, its choices and the one you ` +
    'recommend. It goes on the ticket\'s card, and the answer is typed back to you.',
  reviewer: `${NOBODY} Decide from the evidence: what you cannot settle, raise as a finding with \`submit_review\`.`,
  integrator: `${NOBODY} Decide from the evidence, and report with \`report_integration\`.`,
}
const READY_SETTLE_MS = 1500
/** How often a PR whose worktree could not be had is tried again, by itself. */
const WORKTREE_RETRY_MS = 5 * 60_000
/** Notes a closed agent is brought back for: they ask it to answer or to act. */
const WAKE = new Set(['tell', 'changeRequest', 'peerAnswer', 'leased', 'interfaceChanged', 'amendRejected', 'reviewComments'])
/** How often tring looks for what ticket tiles left behind, and reads free memory. */
const REAP_MS = 60_000
/** Activity is recorded at most this often per PR: hooks fire on every tool call. */
const ACTIVITY_EVERY_MS = 60_000
const BASE_FETCH_MS = 10 * 60_000
/** An agent idle this long while tring still waits on its report is reminded (remind). */
export const UNREPORTED_MS = 90_000
/** After a restart, how long a reopened agent is given to settle before it is told where it was. */
const RESUMED_SETTLE_MS = 5000
/** How long a tile at its shell's prompt is left before Claude Code is run in it again: a reopened one may still be starting. */
const PROMPT_SETTLE_MS = 5000
/** How long a relaunched Claude Code is given to come up (its first hook) before tring tries again. */
const RELAUNCH_MS = 30_000
/** Relaunches of one tile's Claude Code before its PR's card says the agent is not running. */
const MAX_RELAUNCHES = 2
/** How long an agent may stay down, with tring unable to relaunch it, before its PR's card says so. */
const DOWN_MS = 2 * 60_000
/** Reminders per piece of work; after that the stuck check (engine, STUCK_MS) puts a card up. */
const MAX_REMINDERS = 2
/** The phases in which a ticket's agents are at work. */
const AT_WORK = new Set(['planning', 'building', 'integrating'])
const FORGE_MS = 2 * 60_000
/** How often tring looks whether a PR's comments are due a read (readComments sets each PR's own pace). */
const COMMENTS_MS = 30_000
/** How long after a PR is pushed (or opened) its comments are read: reviewers, AI ones above all, answer within it. */
export const COMMENT_WINDOW_MS = 3 * 60 * 60_000
/** PR statuses in order, for a ticket's percentage. */
const RANKS = ['planned', 'coding', 'tests-passing', 'in-review', 'review-clean', 'pushed', 'merged']
/**
 * How long a repo's tips must hold still, nothing restacking, coding or under
 * review there, before its integration check runs: a burst of restacks is
 * tested once, at the end, not once per restack.
 */
export const INTEGRATION_SETTLE_MS = 60_000

export class WorkflowRunner implements WorkflowTools {
  private tiles: TileRecord[] = []
  private readonly chains = new Map<string, Promise<unknown>>()
  /** Messages for a tile, by `ticket:role:pr`, typed in when its agent is idle. */
  private readonly queues = new Map<string, string[]>()
  private readonly idleSince = new Map<string, number>()
  /** When tring last tried to give a PR with none a worktree (worktrees), by `ticket:pr`. */
  private readonly worktreeTries = new Map<string, number>()
  private readonly lastActivity = new Map<string, number>()
  /** Tiles read back from tiles.json at startup: reopened by a restart, and not yet told so. */
  private restarted = new Set<string>()
  /** Per tile: since when it has been idle owing a report, and the reminders sent for what it owes. */
  private readonly quietSince = new Map<string, number>()
  private readonly reminders = new Map<string, { owes: string; sent: number; spell: number }>()
  /** Per tile whose agent is down while it has work: since when, and its relaunches (revive). */
  private readonly down = new Map<string, { since: number; tries: number; at: number; told: boolean }>()
  /** Integration checks being made now (integrate), by tile key: no integrator yet, and none missing. */
  private readonly checking = new Set<string>()
  /** Since when a running check has had no integrator tile (orphanChecks). */
  private readonly orphanSince = new Map<string, number>()
  /** Tickets whose lost tab is being made again (recover). */
  private readonly recovering = new Set<string>()
  /** The restart's resume, which the first pump waits for. */
  private resuming: Promise<void> = Promise.resolve()
  private readonly watcher: HeadWatcher
  private timer: NodeJS.Timeout | null = null
  private lastTick = 0
  private lastFetch = 0
  private lastForge = 0
  private lastComments = 0
  /** When each PR's comments were last read, by ticket, PR and push: in memory, so a restart reads each once at once. */
  private readonly commentReads = new Map<string, number>()
  /** Free memory as last read (memory.ts), and when; the reaper's last look. */
  private mem: Memory | null = null
  private lastMem = 0
  private lastReap = 0
  /** Each repo's base head as last told to the engine, by `ticket:repo`: a fetch that finds it unchanged says nothing. */
  private readonly baseHeads = new Map<string, string>()
  private readonly forge: Pick<Forge, 'pr' | 'open' | 'retarget'> & Partial<Pick<Forge, 'merge' | 'mainBranch' | 'comments' | 'reply'>>

  constructor(private readonly d: RunnerDeps) {
    this.forge = d.forge ?? new Forge()
    setHandoffPaths((t, n) => this.d.store.handoffPath(t, n))
    this.watcher = new HeadWatcher(d.git, (key, sha) => {
      const [ticketId, pr] = key.split(':')
      void this.run(ticketId!, { type: 'headMoved', pr: Number(pr), sha })
    })
  }

  private get now(): number { return (this.d.now ?? Date.now)() }
  private get tilesFile(): string { return path.join(this.d.tileDir, 'tiles.json') }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.tilesFile, 'utf8')) as { tiles?: TileRecord[] }
      this.tiles = (raw.tiles ?? []).filter((t) => typeof t?.token === 'string' && typeof t.ticketId === 'string')
    } catch {
      this.tiles = []
    }
    this.restarted = new Set(this.tiles.map((r) => this.key(r.ticketId, r.role, r.pr, r.repo)))
    this.rewatch()
  }

  start(): void {
    this.stop()
    this.resuming = this.resume().catch((err) => { console.warn('tring: resuming tickets after the restart:', err) })
    this.timer = setInterval(() => { void this.pump() }, 2000)
    this.timer.unref?.()
    this.watcher.start(5000)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.watcher.stop()
  }

  enabled(): boolean {
    return this.d.settings.get().multiPr
  }

  /* ---------- events, one ticket at a time ---------- */

  /** An event for a ticket, after the ones before it. Resolves to the engine's notice, or null. */
  run(ticketId: string, e: EngineEvent): Promise<string | null> {
    const next = (this.chains.get(ticketId) ?? Promise.resolve()).then(() => this.apply(ticketId, e))
    this.chains.set(ticketId, next.catch(() => {}))
    return next
  }

  private env(ticketId?: string): EngineEnv {
    const s = this.d.settings.get()
    return {
      now: this.now,
      settings: {
        requireFreshReview: s.requireFreshReview, autoRestack: s.autoRestack, integrationCheck: s.integrationCheck,
        defaultStrategy: s.defaultStrategy, combinedPr: s.combinedPr, autoMerge: s.autoMerge ?? true, closeIdleAgents: s.closeIdleAgents ?? true,
      },
      quotaHigh: this.d.quotaHigh(),
      repoIdForPath: (p) => path.basename(p),
      integrationSettleMs: this.d.integrationSettleMs ?? INTEGRATION_SETTLE_MS,
      global: this.globalRoom(s, ticketId),
      // Branches are the engine's own names: <kind>/<KEY>-<n>-<slug>, never a repo's base.
    }
  }

  /**
   * What may still start across every ticket: Settings' limits less what is at
   * work now. While memory is low, one integration check at a time.
   */
  private globalRoom(s: WorkflowSettings, except?: string): { agents: number; checks: number } {
    // The ticket being stepped counts its own work itself (engine schedule), as it is after the event.
    const active = this.d.store.list().filter((t) => AT_WORK.has(t.phase) && t.id !== except)
    const agents = active.reduce((n, t) => n + working(t), 0)
    const checks = active.reduce((n, t) => n + Object.values(t.integration).filter((i) => i.status === 'running').length, 0)
    const maxChecks = lowMemory(this.mem) ? 1 : s.maxChecks ?? 2
    return { agents: (s.maxActiveAgents ?? 8) - agents, checks: maxChecks - checks }
  }

  /** Not chained: for the runner's own follow-ups inside a step it is already running. */
  private async apply(ticketId: string, e: EngineEvent): Promise<string | null> {
    const t = this.d.store.get(ticketId)
    if (!t) return `no ticket ${ticketId}`
    const r = step(t, e, this.env(ticketId))
    if (r.notice) return r.notice
    await this.d.store.update(ticketId, (x) => Object.assign(x, r.ticket))
    await this.exec(ticketId, r.commands)
    this.rewatch()
    this.d.onChange?.()
    // Room freed here: a ticket waiting on tring's limits is looked at again now, not at the next tick.
    if (working(r.ticket) < working(t)) {
      for (const other of this.d.store.list()) {
        if (other.id !== ticketId && (other.queued?.prs.length || other.queued?.repos.length)) void this.run(other.id, { type: 'tick' })
      }
    }
    return null
  }

  private async exec(ticketId: string, commands: Command[]): Promise<void> {
    for (const c of commands) {
      const t = this.d.store.get(ticketId)
      if (!t) return
      try {
        await this.one(t, c)
      } catch (err) {
        const pr = 'pr' in c ? c.pr : null
        if (pr !== null) await this.apply(ticketId, { type: 'blocked', pr, reason: `tring could not ${c.do}: ${(err as Error).message}` })
      }
    }
  }

  private async one(t: Ticket, c: Command): Promise<void> {
    switch (c.do) {
      case 'startPlanner': {
        const root = t.repos[0]!.root
        await this.spawn(t, 'planner', null, root, null)
        this.queue(t.id, 'planner', null, plannerBrief(t, this.d.settings.get().defaultStrategy))
        return
      }
      case 'closePlanner': return this.close(t.id, 'planner', null)
      case 'notePlanner': return this.queue(t.id, 'planner', null, noteText(t, c.note))
      case 'createWorktree': {
        await this.ensureWorktree(t, c.pr, c.from)
        return
      }
      case 'work': {
        const pr = prOf(this.d.store.get(t.id)!, c.pr)!
        let job = c.job
        // A restack whose old base tring never recorded: from where the branch meets what it goes onto,
        // never the new base itself (which would be `git rebase --onto X X`).
        if (job.kind === 'restack' && !/^[0-9a-f]{40,64}$/.test(job.from) && pr.worktree) {
          const from = await this.d.git.mergeBase(pr.worktree, `refs/heads/${pr.branch}`, job.onto)
          if (from) {
            job = { ...job, from }
            await this.d.store.update(t.id, (x) => { const p = prOf(x, c.pr); if (p?.restack) p.restack.from = from })
          }
        }
        // Its worktree first: never a coder in someone else's checkout. One that could not
        // be made has blocked the PR already (createWorktree, just before): not again.
        if (!this.hasWorktree(pr)) {
          if (pr.flags.blocked) return
          await this.ensureWorktree(t, c.pr)
        }
        const open = this.recordFor(t.id, 'coder', c.pr)
        if (!open) {
          const fresh = this.d.store.get(t.id)!
          await this.spawn(fresh, 'coder', c.pr, prOf(fresh, c.pr)!.worktree!, pr.coderConversation)
          if (!pr.coderConversation) this.queue(t.id, 'coder', c.pr, coderBrief(fresh, prOf(fresh, c.pr)!))
        }
        this.queue(t.id, 'coder', c.pr, jobText(t, pr, job))
        return
      }
      case 'note': {
        this.queue(t.id, 'coder', c.pr, noteText(t, c.note))
        // A closed tile gets it when it next opens, ahead of the work it opens for; a message that wants
        // an answer or an act brings a closed (idle, reviewed) agent back in its own conversation.
        const pr = prOf(this.d.store.get(t.id)!, c.pr)
        if (WAKE.has(c.note.kind) && pr?.worktree && !pr.paused && pr.status !== 'merged' && !this.recordFor(t.id, 'coder', c.pr)) {
          const fresh = this.d.store.get(t.id)!
          await this.spawn(fresh, 'coder', c.pr, pr.worktree, pr.coderConversation)
          if (!pr.coderConversation) this.queue(t.id, 'coder', c.pr, coderBrief(fresh, prOf(fresh, c.pr)!))
        }
        return
      }
      case 'review': {
        const pr = prOf(t, c.pr)!
        await this.spawn(t, 'reviewer', c.pr, pr.worktree!, null, c.range)
        this.queue(t.id, 'reviewer', c.pr, reviewerBrief(t, pr, c.round, c.range, c.recheck, c.restack))
        return
      }
      case 'closeCoder': {
        await this.close(t.id, 'coder', c.pr)
        await this.apply(t.id, { type: 'tileClosed', role: 'coder', pr: c.pr })
        return
      }
      case 'freshCoder': {
        await this.close(t.id, 'coder', c.pr)
        // Fresh is a fresh start at everything: a worktree it never got is tried again too.
        await this.ensureWorktree(t, c.pr)
        await this.d.store.update(t.id, (x) => { const p = prOf(x, c.pr); if (p) p.coderConversation = null })
        const fresh = this.d.store.get(t.id)!
        const pr = prOf(fresh, c.pr)!
        await this.spawn(fresh, 'coder', c.pr, pr.worktree!, null)
        this.queue(t.id, 'coder', c.pr, `${coderBrief(fresh, pr)}\n\nYou are taking over from an agent that got stuck. ` +
          `Read your handoff first (${this.d.store.handoffPath(fresh, c.pr)}): where the work is, what is done and what is next. Carry on from there.`)
        return
      }
      case 'integrate': return this.integrate(t, c.repo, c.base, c.tips, c.assemble)
      case 'pushLane': return this.pushLane(t, c.pr, c.sha, c.base)
      case 'mergeLane': return this.mergeLane(t, c.pr, c.into, c.target)
      case 'pushCombined': {
        const repo = t.repos.find((x) => x.id === c.repo)!
        const combined = t.combined[c.repo]!
        const err = await this.d.git.pushBranch(repo.root, c.sha, combined.branch, c.expect)
        if (err) {
          await this.apply(t.id, { type: 'combinedPushed', repo: c.repo, sha: c.sha, error: err })
          return
        }
        if (combined.status !== 'local') {
          await this.apply(t.id, { type: 'combinedPushed', repo: c.repo, sha: c.sha })
          return
        }
        const origin = await this.d.git.originUrl(repo.root)
        const body = [t.plan?.summary ?? '', '', `One commit per unit of ${t.localKey}, each reviewed on its own and tested together:`,
          ...combined.units.map((u) => `- ${localKeyOf(t, u)} ${t.plan?.prs.find((x) => x.index === u)?.title ?? ''}`)].join('\n')
        const opened = origin
          ? await this.forge.open({ origin, head: combined.branch, base: combined.base, title: `${t.localKey} ${t.title}`, body })
          : { error: `${repo.id} has no origin remote` }
        await this.apply(t.id, {
          type: 'combinedPushed', repo: c.repo, sha: c.sha,
          ...('url' in opened ? { url: opened.url } : { url: opened.link ?? (origin ?? repo.root), byHand: true }),
        })
        return
      }
      case 'prepareCombined': {
        const repo = t.repos.find((x) => x.id === c.repo)!
        const err = await this.d.git.pushBranch(repo.root, `origin/${c.from}`, t.combined[c.repo]!.branch)
        await this.apply(t.id, { type: 'combinedReady', repo: c.repo, ...(err ? { error: err } : {}) })
        return
      }
      case 'openFinal': {
        const repo = t.repos.find((x) => x.id === c.repo)!
        const combined = t.combined[c.repo]!
        const origin = await this.d.git.originUrl(repo.root)
        const units = t.prs.filter((p) => combined.units.includes(p.index))
        const body = [t.plan?.summary ?? '', '', `The ${units.length} PR(s) of ${t.localKey} in ${repo.id}, merged into ${combined.branch}:`,
          ...units.map((p) => `- ${localKeyOf(t, p.index)} ${t.plan?.prs.find((x) => x.index === p.index)?.title ?? ''}${p.prUrl ? ` (${p.prUrl})` : ''}`)].join('\n')
        const opened = origin
          ? await this.forge.open({ origin, head: combined.branch, base: combined.base, title: `${t.localKey} ${t.title}`, body })
          : { error: `${repo.id} has no origin remote` }
        const url = 'url' in opened ? opened.url : opened.link ?? (origin ?? repo.root)
        await this.apply(t.id, { type: 'combinedOpened', repo: c.repo, url, ...('url' in opened ? {} : { byHand: true }) })
        return
      }
      case 'closeAll':
        for (const r of this.tiles.filter((x) => x.ticketId === t.id)) await this.close(t.id, r.role, r.pr, r.repo)
        return
    }
  }

  /**
   * A repo's integration check: tring merges the tips onto the base (no
   * branch moves), then a fresh read-only integrator tile tests the merge.
   */
  private async integrate(t: Ticket, repoId: string, base: string, tips: Array<{ unit: number; branch: string; sha: string }>,
    assemble?: Array<{ unit: number; from: string; head: string; message: string }>): Promise<void> {
    const repo = t.repos.find((x) => x.id === repoId)!
    const report = (result: IntegrationResult): Promise<string | null> => this.apply(t.id, { type: 'integration', repo: repoId, result })
    const k = this.key(t.id, 'integrator', null, repoId)
    this.checking.add(k)
    try {
      const name = `tring-${safeName(t.localKey)}-${safeName(repoId)}-integration`
      // A single PR is assembled, a commit per unit; otherwise the tips are merged. Either way at the heads the engine recorded.
      const made = assemble
        ? await this.d.git.assemble(repo.root, { base, name, units: assemble })
        : await this.d.git.integrate(repo.root, { base, tips: tips.map((x) => ({ unit: x.unit, branch: x.sha })), name })
      if ('conflict' in made) {
        await report({ status: 'conflict', ...made.conflict })
        return
      }
      const commits = 'commits' in made ? made.commits as Array<{ unit: number; sha: string; verified: boolean }> : undefined
      const tree = await this.d.git.treeOf(repo.root, made.sha)
      if (await report({ status: 'merged', sha: made.sha, base: made.base, worktree: made.worktree, ...(commits ? { commits } : {}), ...(tree ? { tree } : {}) })) return
      // A tree that passed before passes again without an integrator (engine).
      if (this.d.store.get(t.id)?.integration[repoId]?.status !== 'running') return
      await this.close(t.id, 'integrator', null, repoId)
      const fresh = this.d.store.get(t.id)!
      await this.spawn(fresh, 'integrator', null, made.worktree, null, undefined, repoId)
      this.queue(t.id, 'integrator', null, integratorBrief(fresh, repoId, made.sha) +
        (lowMemory(this.mem) && this.mem ? `\n\n${testConcurrencyHint(this.mem)}` : ''), repoId)
    } catch (err) {
      await report({ status: 'error', why: (err as Error).message })
    } finally {
      this.checking.delete(k)
    }
  }

  /**
   * tring pushes a lane's branch itself: only a branch the ticket made, never a
   * main line (guard.ts, checked here and again in git), over what origin has of
   * it with --force-with-lease (a rebased lane), never --force. Then its PR: the
   * one it has is pointed at `base`, else one is opened, else the link to open
   * it by hand.
   */
  private hasWorktree(pr: StackPr): boolean {
    return !!pr.worktree
  }

  /** What a PR's branch is made from: the branch of the PR it sits on, or its repo's base on origin. */
  private baseFor(t: Ticket, pr: StackPr): string {
    const below = t.plan?.prs.find((x) => x.index === pr.index)?.below ?? null
    const parent = below !== null && !pr.followUp ? prOf(t, below) : undefined
    return parent ? parent.branch : `origin/${this.repoOf(t, pr)!.baseBranch}`
  }

  /**
   * The PR's own worktree, had before any coder runs (a coder never starts
   * without one): the one it has; one its coder made itself on its branch,
   * when tring could not, taken after adoptable's checks; or a new one from
   * `from` (createWorktree sorts out a missing origin base and Windows' path
   * limit itself). Throws only when all of that fails.
   */
  private async ensureWorktree(t: Ticket, index: number, from?: string): Promise<string> {
    const pr = prOf(t, index)!
    if (pr.worktree) return pr.worktree
    const repo = this.repoOf(t, pr)!
    const key = localKeyOf(t, index)
    const base = from ?? this.baseFor(t, pr)
    const found = await this.d.git.adoptable(repo.root, pr.branch, base)
    if (!('error' in found)) {
      await this.apply(t.id, { type: 'worktree', pr: index, path: found.path, baseSha: found.baseSha, head: found.head, adopted: true })
      this.tellWorktree(t.id, index, found.path)
      return found.path
    }
    // A follow-up starts from the base as it is on origin now, the merged lanes included.
    if (pr.followUp && base.startsWith('origin/')) await this.d.git.fetchBase(repo.root, base.slice('origin/'.length), base).catch(() => null)
    let made: Awaited<ReturnType<StackGit['createWorktree']>>
    try {
      made = await this.d.git.createWorktree(repo.root, { branch: pr.branch, from: base, name: key })
    } catch (err) {
      throw new Error(`no worktree for ${key}, after trying long paths, a short folder and the local base: ${(err as Error).message}`)
    }
    await this.apply(t.id, { type: 'worktree', pr: index, path: made.path, baseSha: made.baseSha })
    if (made.from && made.from !== base) {
      await this.d.store.update(t.id, (x) => { x.log.push({ at: this.now, pr: index, who: 'tring', text: `made ${pr.branch} from the local ${made.from}: ${base} is not there (no remote, or never pushed)` }) })
    }
    for (const text of lookAtWorktree(repo.root, made.path)) await this.apply(t.id, { type: 'quirk', repo: repo.id, text, by: 'tring', pr: index })
    this.tellWorktree(t.id, index, made.path)
    return made.path
  }

  /** A coder already running without its worktree (it was started before one existed) is told where it is. */
  private tellWorktree(ticketId: string, index: number, worktree: string): void {
    if (!this.recordFor(ticketId, 'coder', index)) return
    const branch = prOf(this.d.store.get(ticketId)!, index)?.branch ?? ''
    this.queue(ticketId, 'coder', index, `Your worktree is ${worktree}, on ${branch}. tring has it registered now, so edits there are allowed. ` +
      'Work only there: run every command in it (cd there first), never in another checkout.')
  }

  /**
   * Every tick: a PR being coded with no worktree gets one, adopted or made,
   * tried again every few minutes; its coder, held for want of one, starts
   * then. Only what still fails reaches the user, on its card, with git's words.
   */
  private async worktrees(t: Ticket): Promise<void> {
    for (const p of t.prs) {
      if (p.worktree || p.paused || p.status !== 'coding') continue
      if (p.flags.blocked && !/worktree/i.test(p.flags.blocked)) continue
      const k = `${t.id}:${p.index}`
      const last = this.worktreeTries.get(k)
      if (last !== undefined && this.now - last < WORKTREE_RETRY_MS) continue
      this.worktreeTries.set(k, this.now)
      try {
        await this.ensureWorktree(this.d.store.get(t.id)!, p.index)
        this.worktreeTries.delete(k)
        if (!this.recordFor(t.id, 'coder', p.index)) await this.one(this.d.store.get(t.id)!, { do: 'work', pr: p.index, job: { kind: 'code' }, newTile: true })
      } catch (err) {
        const reason = `tring could not make its worktree: ${(err as Error).message}`
        if (prOf(this.d.store.get(t.id)!, p.index)?.flags.blocked !== reason) await this.apply(t.id, { type: 'blocked', pr: p.index, reason })
      }
    }
  }

  /** A repo whose lanes were kept local for want of a remote: once it has one, they are pushed. */
  private async remotes(t: Ticket): Promise<void> {
    const ids = new Set(t.prs.filter((p) => p.localOnly).map((p) => this.repoOf(t, p)?.id).filter((x): x is string => !!x))
    for (const id of ids) {
      const repo = t.repos.find((r) => r.id === id)!
      if (await this.d.git.originUrl(repo.root)) await this.apply(t.id, { type: 'remoteAdded', repo: id })
    }
  }

  private async pushLane(t: Ticket, index: number, sha: string, base: string): Promise<void> {
    const pr = prOf(t, index)!
    const repo = this.repoOf(t, pr)!
    const done = (r: { url?: string | null; byHand?: boolean; error?: string; local?: boolean }): Promise<string | null> =>
      this.apply(t.id, { type: 'lanePushed', pr: index, sha, ...r })
    const refused = pushRefusal(t, repo.id, pr.branch, await this.d.git.defaultBranch(repo.root))
    if (refused) { await done({ error: refused }); return }
    // Nowhere to push to: the lane stays on its branch (localOnly), and goes up once the repo has a remote.
    if (!await this.d.git.originUrl(repo.root)) { await done({ local: true }); return }
    const there = await this.d.git.remoteHead(repo.root, pr.branch)
    if (there === undefined) { await done({ error: 'could not ask origin what it has of the branch' }); return }
    // Over a rebase of what tring pushed itself, yes; over commits someone else put there (a merge on the forge), never.
    if (there && pr.pushedSha && there !== pr.pushedSha && !await this.d.git.contains(repo.root, sha, there)) {
      await done({ error: `origin's ${pr.branch} has commits tring did not push (${there.slice(0, 8)}): fetch them into the lane first` })
      return
    }
    if (there !== sha) {
      const err = await this.d.git.pushBranch(repo.root, sha, pr.branch, there)
      if (err) { await done({ error: err }); return }
    }
    const key = localKeyOf(t, index)
    if (pr.prUrl && isPrUrl(pr.prUrl)) {
      const err = await this.forge.retarget(pr.prUrl, base)
      if (err) await this.d.store.update(t.id, (x) => { x.log.push({ at: this.now, pr: index, who: 'tring', text: `could not point ${pr.prUrl} at ${base}: ${err}` }) })
      await done({ url: pr.prUrl })
      return
    }
    if (pr.prUrl) { await done({ url: pr.prUrl, byHand: true }); return }
    const origin = await this.d.git.originUrl(repo.root)
    const planned = t.plan?.prs.find((x) => x.index === index)
    const opened = origin
      ? await this.forge.open({ origin, head: pr.branch, base, title: `${t.key ?? t.localKey}: ${planned?.title ?? key}`, body: prBody(t, pr) })
      : { error: `${repo.id} has no origin remote` }
    await done('url' in opened ? { url: opened.url } : { url: opened.link ?? null, byHand: true })
  }

  /**
   * Merges a lane's PR on the forge, only into a branch the ticket made (guard.ts,
   * against the PR's own target as the forge says it), then brings the lane below
   * up to what origin has now, so nothing tring pushes later drops the merge.
   */
  private async mergeLane(t: Ticket, index: number, into: number | null, target: string): Promise<void> {
    const pr = prOf(t, index)!
    const repo = this.repoOf(t, pr)!
    const done = (r: { head?: string | null; error?: string }): Promise<string | null> => this.apply(t.id, { type: 'laneMerged', pr: index, into, ...r })
    if (!pr.prUrl || !isPrUrl(pr.prUrl) || !this.forge.merge) { await done({ error: 'its PR is not one tring can merge (opened by hand, or no forge token)' }); return }
    const st = await this.forge.pr(pr.prUrl)
    if (!st) { await done({ error: 'the forge did not say what the PR targets' }); return }
    const dest = st.into ?? target
    const origin = await this.d.git.originUrl(repo.root)
    const main = (origin && this.forge.mainBranch ? await this.forge.mainBranch(origin) : null) ?? await this.d.git.defaultBranch(repo.root)
    const refused = mergeRefusal(t, repo.id, dest, main) ?? (dest !== target ? `its PR targets ${dest}, not ${target}` : null)
    if (refused) { await done({ error: refused }); return }
    if (st.state !== 'merged') {
      const err = await this.forge.merge(pr.prUrl, `Merge ${localKeyOf(t, index)} into ${target}`)
      if (err) { await done({ error: err }); return }
    }
    let head: string | null = null
    const below = into !== null ? prOf(t, into) : undefined
    if (below) {
      await this.d.git.fetchBase(repo.root, target, `origin/${target}`)
      const there = await this.d.git.resolve(repo.root, `origin/${target}`)
      if (there && below.worktree) {
        const err = await this.d.git.fastForward(below.worktree, there)
        if (err) await this.d.store.update(t.id, (x) => { x.log.push({ at: this.now, pr: into, who: 'tring', text: `could not bring ${below.branch} up to origin after the merge: ${err}` }) })
        else head = there
      }
    }
    await done({ head })
  }

  /* ---------- tiles ---------- */

  private key(ticketId: string, role: Role, pr: number | null, repo?: string): string {
    return `${ticketId}:${role}:${pr ?? 0}${repo ? `:${repo}` : ''}`
  }

  private recordFor(ticketId: string, role: Role, pr: number | null, repo?: string): TileRecord | undefined {
    return this.tiles.find((r) => r.ticketId === ticketId && r.role === role && r.pr === pr && (r.repo ?? null) === (repo ?? null))
  }

  private sessionOf(r: TileRecord): RunnerSession | undefined {
    const info = this.d.pm.list().find((p) => p.id === r.projectId)?.sessions.find((s) => s.slot === r.slot)
    return info ? this.d.pm.findSession(info.id) : undefined
  }

  /** The tile a session is, if it is one of the workflow's. */
  private recordOfSession(sessionId: string): TileRecord | undefined {
    const s = this.d.pm.findSession(sessionId)
    return s ? this.tiles.find((r) => r.projectId === s.projectId && r.slot === s.slot) : undefined
  }

  private async spawn(t: Ticket, role: Role, pr: number | null, cwd: string, resume: string | null, range?: { base: string; head: string }, repo?: string): Promise<void> {
    if (!t.projectId) throw new Error('the ticket has no tab')
    if (!this.d.mcpScript) throw new Error('the tring MCP relay is missing from this install')
    // A coder without its own worktree would work in whatever the tab opens in, another PR's checkout.
    if (role === 'coder' && !cwd) throw new Error(`${localKeyOf(t, pr!)} has no worktree: its coder is not started without one`)
    const token = randomBytes(24).toString('hex')
    const dir = path.join(this.d.tileDir, t.id, `${role}-${repo ? safeName(repo) : pr ?? 0}`)
    await mkdir(dir, { recursive: true })
    const tokenFile = path.join(dir, '.token')
    await writeAtomic(tokenFile, `${token}\n`)
    const script = this.d.mcpScript
    const nodeArgs = script.endsWith('.ts') ? ['--experimental-strip-types', '--no-warnings'] : []
    await writeAtomic(path.join(dir, 'mcp.json'), JSON.stringify({
      mcpServers: {
        'tring-stack': {
          type: 'stdio', command: this.d.node,
          args: [...nodeArgs, script, '--url', this.d.url, '--api', 'stack', '--token-file', tokenFile],
        },
      },
    }, null, 2) + '\n')
    await writeAtomic(path.join(dir, 'settings.json'), JSON.stringify(tileSettings(t, role, pr, this.d.hookCommand ?? 'tring-hook', repo), null, 2) + '\n')
    // --strict-mcp-config: only tring-stack, none of the user's global MCP servers (a process each, per agent).
    const claudeArgs = `--permission-mode auto --strict-mcp-config${modelFlags(this.d.settings.get().models?.[role])} --settings ${quoted(path.join(dir, 'settings.json'))} --mcp-config ${quoted(path.join(dir, 'mcp.json'))}`
    const name = role === 'planner' ? `${t.localKey} planner` : role === 'coder' ? localKeyOf(t, pr!)
      : role === 'integrator' ? `${t.localKey} ${repo} integration` : `${localKeyOf(t, pr!)} review`
    const s = this.d.pm.create(t.projectId, {
      cwd, name, claudeArgs, command: `claude ${claudeArgs}${resume ? ` --resume ${resume}` : ''}`,
    })
    if (!s) throw new Error('no free slot in the ticket tab')
    // One tile per role and PR (and repo, for an integrator): a respawn replaces the record.
    this.tiles = this.tiles.filter((r) => !(r.ticketId === t.id && r.role === role && r.pr === pr && (r.repo ?? null) === (repo ?? null)))
    this.tiles.push({ token, ticketId: t.id, role, pr, ...(repo ? { repo } : {}), projectId: s.projectId, slot: s.slot, ...(range ? { range } : {}) })
    this.down.delete(this.key(t.id, role, pr, repo))
    await this.saveTiles()
    if (role === 'coder' && pr !== null) {
      await this.d.store.update(t.id, (x) => { const p = prOf(x, pr); if (p) p.coder = { projectId: s.projectId, slot: s.slot, claudeId: null } })
    }
  }

  private async close(ticketId: string, role: Role, pr: number | null, repo?: string): Promise<void> {
    const r = this.recordFor(ticketId, role, pr, repo)
    if (!r) return
    const s = this.sessionOf(r)
    if (role === 'coder' && pr !== null && s?.claude) {
      const id = s.claude.id
      await this.d.store.update(ticketId, (x) => { const p = prOf(x, pr); if (p) p.coderConversation = id })
    }
    if (s && this.d.reaper && this.d.settings.get().reapOrphans !== false) {
      const all = this.tiles.map((x) => { const y = this.sessionOf(x); return { key: this.key(x.ticketId, x.role, x.pr, x.repo), pid: y?.pid ?? null, agentUp: !!y?.agentUp() } })
      await this.d.reaper.scan(all).catch(() => [])
    }
    if (s) this.d.pm.kill(s.id)
    this.tiles = this.tiles.filter((x) => x !== r)
    this.queues.delete(this.key(ticketId, role, pr, repo))
    this.down.delete(this.key(ticketId, role, pr, repo))
    await this.saveTiles()
  }

  private saveTiles(): Promise<void> {
    return writeAtomic(this.tilesFile, JSON.stringify({ tiles: this.tiles }, null, 2) + '\n')
  }

  private queue(ticketId: string, role: Role, pr: number | null, text: string, repo?: string): void {
    const k = this.key(ticketId, role, pr, repo)
    this.queues.set(k, [...(this.queues.get(k) ?? []), text])
  }

  /**
   * After a restart, the tabs of tickets still at work are opened, so their
   * agents' conversations come back: a restored tab is otherwise asleep until
   * someone views it (ProjectManager), and its agents with it.
   */
  private async resume(): Promise<void> {
    const working = this.d.store.list().filter((t) => AT_WORK.has(t.phase) && this.tiles.some((r) => r.ticketId === t.id))
    for (const t of working) {
      if (!this.tabOf(t)) { await this.recover(t); continue }
      this.d.pm.ensure?.(t.projectId!)
      // Quirks of worktrees made before tring looked for them (handoff).
      for (const p of t.prs.filter((x) => x.worktree && x.status !== 'merged')) {
        const repo = this.repoOf(t, p)
        if (repo) for (const text of lookAtWorktree(repo.root, p.worktree!)) void this.run(t.id, { type: 'quirk', repo: repo.id, text, by: 'tring', pr: p.index })
      }
      // Before the first tick: the time tring was down must not count as theirs.
      void this.run(t.id, { type: 'resumed' })
    }
  }

  private tabOf(t: Ticket): ProjectInfo | undefined {
    return t.projectId ? this.d.pm.list().find((p) => p.id === t.projectId) : undefined
  }

  /** A ticket at work whose tab is gone, brought back once at a time (reopen). */
  private async recover(t: Ticket): Promise<void> {
    if (this.recovering.has(t.id)) return
    this.recovering.add(t.id)
    try {
      await this.reopen(t)
      const back = [...new Set(this.tiles.filter((r) => r.ticketId === t.id && r.pr !== null).map((r) => r.pr!))]
      await this.run(t.id, { type: 'resumed', prs: back, newTab: true })
    } finally {
      this.recovering.delete(t.id)
    }
  }

  /**
   * Makes a new tab for a ticket whose tab is gone, and brings its agents back
   * into it. projects.json can lose a tab (two daemons writing it), and a tab
   * is otherwise made only when the ticket starts: without this a restart has
   * nothing to reopen, the agents stay dead, and the card still says coding.
   * A coder comes back in its own conversation where tring recorded it, else
   * fresh with its brief; a planner, fresh. A reviewer or integrator is not
   * recorded well enough to bring back, so it is dropped and its PR is left
   * to the stuck check.
   */
  private async reopen(t: Ticket): Promise<void> {
    const root = t.repos[0]?.root
    if (!root) return
    const name = ticketTabName(t.localKey, t.title, this.d.pm.list().map((p) => p.name))
    const projectId = this.d.pm.createProject(name, root, false)
    await this.d.store.update(t.id, (x) => { x.projectId = projectId })
    const lost = this.tiles.filter((r) => r.ticketId === t.id)
    this.tiles = this.tiles.filter((r) => r.ticketId !== t.id)
    await this.saveTiles()
    for (const r of lost) {
      const k = this.key(r.ticketId, r.role, r.pr, r.repo)
      const fresh = this.d.store.get(t.id)!
      try {
        if (r.role === 'planner' && fresh.phase === 'planning') {
          await this.spawn(fresh, 'planner', null, root, null)
          this.queue(t.id, 'planner', null, plannerBrief(fresh, this.d.settings.get().defaultStrategy))
          this.restarted.delete(k)
        } else if (r.role === 'coder' && r.pr !== null) {
          const p = prOf(fresh, r.pr)
          // Paused by the user: it comes back when they resume it.
          if (!p || p.paused) continue
          const worktree = await this.ensureWorktree(fresh, r.pr)
          const conversation = p.coderConversation ?? p.coder?.claudeId ?? null
          await this.spawn(this.d.store.get(t.id)!, 'coder', r.pr, worktree, conversation)
          if (!conversation) {
            this.queue(t.id, 'coder', r.pr, `${coderBrief(fresh, p)}\n\nYou are taking over from an agent whose tile was lost. ` +
              `Read your handoff first (${this.d.store.handoffPath(fresh, r.pr)}): where the work is, what is done and what is next. Carry on from there.`)
            this.restarted.delete(k)
          }
        }
      } catch (err) {
        if (r.pr !== null) await this.apply(t.id, { type: 'blocked', pr: r.pr, reason: `${NOT_RUNNING}: tring could not bring it back (${(err as Error).message})` })
      }
    }
  }

  /**
   * A PR's coder is not at work to answer a peer's request: the PR is paused,
   * or no Claude Code is running in a tile of its (closed after its review,
   * down after a restart).
   */
  private away(t: Ticket, pr: number): boolean {
    const p = prOf(t, pr)
    if (!p || p.paused) return true
    const r = this.recordFor(t.id, 'coder', pr)
    const s = r && this.sessionOf(r)
    return !s || !s.agentUp()
  }

  /** What a tile's agent owes tring, if anything: what it is doing and the tool that reports it. */
  private owed(t: Ticket, r: TileRecord): { what: string; tool: string } | null {
    if (!AT_WORK.has(t.phase)) return null
    // Waiting on the user's answer to its question is not owing anything.
    if (r.role === 'planner') return t.phase === 'planning' && !openQuestion(t) ? { what: `planning ${t.localKey}`, tool: '`submit_plan`' } : null
    if (r.role === 'integrator') {
      return r.repo && t.integration[r.repo]?.status === 'running'
        ? { what: `checking ${r.repo}'s PRs of ${t.localKey} together`, tool: '`report_integration`' } : null
    }
    const p = r.pr !== null ? prOf(t, r.pr) : undefined
    // Waiting on a peer's answer (request_change) is not owing tring anything either.
    if (!p || p.paused || p.flags.blocked || (r.role === 'coder' && waitingOn(t, p.index) !== null)) return null
    const key = localKeyOf(t, p.index)
    if (r.role === 'reviewer') return p.reviewing ? { what: `reviewing ${key}`, tool: '`submit_review`' } : null
    switch (p.work) {
      case 'coding': return { what: `coding ${key}`, tool: '`report`' }
      case 'fixing': return { what: `fixing the review findings on ${key}`, tool: '`resolve_finding` for each finding, then `report`' }
      case 'restacking': return { what: `restacking ${key}`, tool: '`report` (kind "restacked")' }
      case 'pushing': return { what: `pushing ${key}`, tool: '`open_pr`' }
      default: return null
    }
  }

  /**
   * Prompts an agent that is idle while tring still waits on it. A turn can
   * end without the report (it wrote the doc and stopped, or finished and
   * never called the tool), and after a restart every agent is idle in a
   * reopened conversation that nobody typed into. Each is told once per quiet
   * spell, at most MAX_REMINDERS times for one piece of work; past that the
   * stuck check puts a card up. A tile whose Claude Code is not running is
   * brought back first (revive).
   */
  remind(): void {
    const waiting = new Set(this.d.inbox.list().filter((i) => i.kind !== 'reply').map((i) => i.sessionId))
    for (const r of this.tiles) {
      const k = this.key(r.ticketId, r.role, r.pr, r.repo)
      const t = this.d.store.get(r.ticketId)
      if (!t) continue
      const owes = this.owed(t, r)
      const queued = !!this.queues.get(k)?.length
      const s = owes || queued ? this.sessionOf(r) : undefined
      // Not just a closed tile: the whole tab is gone, and the agent with it.
      if (owes && !s && !this.tabOf(t)) { void this.recover(t); continue }
      if (!s) { this.quietSince.delete(k); this.down.delete(k); continue }
      if (!s.agentUp()) { this.quietSince.delete(k); this.revive(t, r, s, k); continue }
      this.down.delete(k)
      if (!owes || queued || s.tracker.status === 'busy' || waiting.has(s.id)) { this.quietSince.delete(k); continue }
      const since = this.quietSince.get(k) ?? this.now
      this.quietSince.set(k, since)
      const restarted = this.restarted.has(k)
      if (this.now - since < (restarted ? RESUMED_SETTLE_MS : UNREPORTED_MS)) continue
      const seen = this.reminders.get(k)
      const sent = seen?.owes === owes.what ? seen.sent : 0
      if (seen?.spell === since || sent >= MAX_REMINDERS) continue
      this.reminders.set(k, { owes: owes.what, sent: sent + 1, spell: since })
      this.restarted.delete(k)
      this.queue(r.ticketId, r.role, r.pr, reminderText(owes.what, owes.tool, restarted, r.role === 'coder' && r.pr !== null ? this.d.store.handoffPath(t, r.pr) : undefined), r.repo)
    }
  }

  /**
   * A tile with something for its agent, where Claude Code is not running: a
   * restart reopened the tile but not its conversation, or Claude crashed back
   * to the shell. Nothing is typed into it meanwhile (deliver): at the shell's
   * prompt, Claude Code is run again in its conversation, up to
   * MAX_RELAUNCHES times. When that fails, the tile has closed, or it never
   * shows a prompt to type at, the PR's card says the agent is not running
   * and offers a fresh one, not a nudge.
   */
  private revive(t: Ticket, r: TileRecord, s: RunnerSession, k: string): void {
    // A paused PR's agent is left as it is until the user resumes it.
    if (r.pr !== null && prOf(t, r.pr)?.paused) { this.down.delete(k); return }
    const d = this.down.get(k) ?? { since: this.now, tries: 0, at: 0, told: false }
    this.down.set(k, d)
    if (d.told) return
    const exited = s.tracker.status === 'exited'
    const command = exited ? null : this.relaunchCommand(t, r, s)
    const settle = d.tries ? RELAUNCH_MS : PROMPT_SETTLE_MS
    if (command && d.tries < MAX_RELAUNCHES && s.tracker.status !== 'busy' && s.atShellPrompt() &&
      this.now - Math.max(d.since, d.at) >= settle) {
      d.tries++
      d.at = this.now
      s.write(`${command}\r`)
      return
    }
    const failed = d.tries >= MAX_RELAUNCHES && this.now - d.at >= RELAUNCH_MS
    // An integrator or planner with no conversation to resume starts afresh at once, at its prompt.
    const fresh = r.pr === null && !command && s.atShellPrompt() && this.now - d.since >= PROMPT_SETTLE_MS
    if (!exited && !failed && !fresh && this.now - d.since < DOWN_MS) return
    d.told = true
    const why = exited ? 'its tile has closed'
      : d.tries ? `Claude Code did not come back in its tile (slot ${r.slot}) after ${d.tries} relaunch${d.tries > 1 ? 'es' : ''}`
        : `Claude Code is not running in its tile (slot ${r.slot}), and tring could not start it there`
    if (r.pr !== null) { void this.run(t.id, { type: 'blocked', pr: r.pr, reason: `${NOT_RUNNING}: ${why}. Start a fresh agent on it.` }); return }
    // No card for the user: an integration check or a plan is tring's to start again.
    void this.restart(t, r, why).catch((err) => { console.warn(`tring: ${t.localKey} ${r.role}: could not start it again: ${(err as Error).message}`) })
  }

  /**
   * An integrator or planner whose agent will not come back, started again
   * from the beginning: the check (a new merge and a new integrator), or a new
   * planner with its brief and the interview so far.
   */
  private async restart(t: Ticket, r: TileRecord, why: string): Promise<void> {
    if (r.role === 'integrator' && r.repo) {
      await this.close(t.id, 'integrator', null, r.repo)
      await this.run(t.id, { type: 'restartCheck', repo: r.repo, why: `its integrator was not running (${why})` })
      return
    }
    if (r.role === 'planner' && t.phase === 'planning') {
      await this.close(t.id, 'planner', null)
      const fresh = this.d.store.get(t.id)!
      await this.spawn(fresh, 'planner', null, fresh.repos[0]!.root, null)
      this.queue(t.id, 'planner', null, plannerBrief(fresh, this.d.settings.get().defaultStrategy))
    }
  }

  /**
   * A repo's check marked running with no integrator tile at all, and none
   * being made (integrate): a restart in the middle of making it, a tile
   * closed by hand. It runs again rather than wait for an agent that is gone.
   */
  private async orphanChecks(): Promise<void> {
    for (const t of this.d.store.list().filter((x) => x.phase === 'building' || x.phase === 'integrating')) {
      for (const [repo, i] of Object.entries(t.integration)) {
        const k = this.key(t.id, 'integrator', null, repo)
        if (i.status !== 'running' || this.checking.has(k) || this.recordFor(t.id, 'integrator', null, repo)) { this.orphanSince.delete(k); continue }
        const since = this.orphanSince.get(k) ?? this.now
        this.orphanSince.set(k, since)
        if (this.now - since < PROMPT_SETTLE_MS) continue
        this.orphanSince.delete(k)
        await this.run(t.id, { type: 'restartCheck', repo, why: 'it had no integrator' })
      }
    }
  }

  /** What runs the tile's Claude Code again in its conversation; null when tring does not know the conversation. */
  private relaunchCommand(t: Ticket, r: TileRecord, s: RunnerSession): string | null {
    const base = (s.command ?? '').replace(/\s+--resume\s+\S+/g, '').trim()
    if (!base.startsWith('claude ')) return null
    const p = r.role === 'coder' && r.pr !== null ? prOf(t, r.pr) : undefined
    const conversation = s.claude?.id ?? p?.coderConversation ?? null
    return conversation ? `${base} --resume ${conversation}` : null
  }

  /** Types queued messages into tiles whose agents are running, idle and not holding a prompt. */
  async deliver(): Promise<void> {
    const waiting = new Set(this.d.inbox.list().filter((i) => i.kind !== 'reply').map((i) => i.sessionId))
    for (const r of this.tiles) {
      const k = this.key(r.ticketId, r.role, r.pr, r.repo)
      const q = this.queues.get(k)
      const s = this.sessionOf(r)
      if (!s) continue
      if (r.role === 'coder' && r.pr !== null && s.claude) {
        const t = this.d.store.get(r.ticketId)
        const p = t && prOf(t, r.pr)
        if (p && p.coder && p.coder.claudeId !== s.claude.id) {
          const id = s.claude.id
          await this.d.store.update(r.ticketId, (x) => { const y = prOf(x, r.pr!); if (y?.coder) { y.coder.claudeId = id; y.coderConversation = id } })
        }
      }
      if (!q?.length) continue
      // Never into a bare shell: a tile whose Claude is not running is revived first (remind).
      const idle = s.agentUp() && s.tracker.status !== 'busy' && !waiting.has(s.id)
      if (!idle) { this.idleSince.delete(s.id); continue }
      const since = this.idleSince.get(s.id) ?? this.now
      this.idleSince.set(s.id, since)
      if (this.now - since < READY_SETTLE_MS) continue
      const text = cleanPrompt(q.join('\n\n---\n\n'))
      this.queues.delete(k)
      this.idleSince.delete(s.id)
      s.prompted()
      ;(this.d.type ?? typePrompt)(s, text)
    }
  }

  private rewatch(): void {
    const list = this.d.store.list().flatMap((t) => t.prs
      .filter((p) => p.worktree && p.status !== 'merged')
      .map((p) => ({ key: `${t.id}:${p.index}`, repo: this.repoOf(t, p)!.root, branch: p.branch })))
    this.watcher.watch(list)
  }

  private repoOf(t: Ticket, p: StackPr): TicketRepo | undefined {
    const repo = t.plan?.prs.find((x) => x.index === p.index)?.repo
    return t.repos.find((r) => r.id === repo)
  }

  /**
   * Kills what ticket tiles left behind (reaper.ts): only processes seen under
   * one of the workflow's own tiles, once its shell is gone or its agent down.
   */
  private async reap(): Promise<void> {
    const reaper = this.d.reaper
    if (!reaper || this.d.settings.get().reapOrphans === false) return
    const tiles = this.tiles.map((r) => {
      const s = this.sessionOf(r)
      return { key: this.key(r.ticketId, r.role, r.pr, r.repo), pid: s?.pid ?? null, agentUp: !!s?.agentUp() }
    })
    if (!reaper.busy(tiles)) return
    const killed = await reaper.scan(tiles).catch((err: Error) => { console.warn('tring: looking for leftover processes:', err.message); return [] })
    if (killed.length) console.warn(`tring: ended ${killed.length} process(es) left behind by ticket tiles: ${killed.join(', ')}`)
  }

  /** The runner's clock: deliveries every pump, the engine's tick every 30 s, base fetches every 10 min. */
  async pump(): Promise<void> {
    await this.resuming
    if (this.now - this.lastMem >= REAP_MS && this.d.memory) {
      this.lastMem = this.now
      this.mem = await this.d.memory().catch(() => this.mem)
    }
    if (this.now - this.lastReap >= REAP_MS) {
      this.lastReap = this.now
      await this.reap()
    }
    for (const r of this.tiles) {
      const s = this.sessionOf(r)
      if (s?.tracker.status === 'busy' && s.agentUp()) this.alive(r)
    }
    this.remind()
    await this.orphanChecks()
    await this.deliver()
    const active = this.d.store.list().filter((t) => t.phase === 'building' || t.phase === 'integrating')
    if (this.now - this.lastTick >= 30_000) {
      this.lastTick = this.now
      for (const t of active) await this.onTop(t)
      for (const t of active) await this.worktrees(t)
      for (const t of active) await this.remotes(t)
      for (const t of this.d.store.list().filter((x) => x.phase === 'building' || x.phase === 'integrating')) await this.run(t.id, { type: 'tick' })
    } else {
      // A repo whose lanes have held still long enough starts its check now, not at the next tick.
      const settle = this.d.integrationSettleMs ?? INTEGRATION_SETTLE_MS
      for (const t of active) {
        if (Object.values(t.settling ?? {}).some((s) => this.now - s.since >= settle)) await this.run(t.id, { type: 'tick' })
      }
    }
    if (this.now - this.lastFetch >= BASE_FETCH_MS) {
      this.lastFetch = this.now
      for (const t of active) await this.fetchBases(t)
    }
    if (this.now - this.lastForge >= FORGE_MS) {
      this.lastForge = this.now
      for (const t of active) await this.readForge(t)
    }
    if (this.now - this.lastComments >= COMMENTS_MS) {
      this.lastComments = this.now
      // A done ticket too: a comment that comes after its PR merged reopens it for a follow-up.
      for (const t of this.d.store.list().filter((x) => !x.archived && (x.phase === 'building' || x.phase === 'integrating' || x.phase === 'done'))) {
        await this.readComments(t)
      }
    }
  }

  /**
   * Each pushed PR: merged yet, and its CI. Where the forge cannot say (no
   * token, a PR opened by hand), git does: merged once its branch is in the
   * base on origin. A squash merge is then left to Mark merged.
   */
  async readForge(t: Ticket): Promise<void> {
    await this.backfillPrs(t)
    // A single PR's units are followed through the one PR they are in.
    for (const p of t.prs.filter((x) => x.status === 'pushed' && (t.strategy !== 'single' || x.followUp))) {
      const st = p.prUrl && isPrUrl(p.prUrl) ? await this.forge.pr(p.prUrl) : null
      if (!st) {
        const repo = this.repoOf(t, p)
        // Merged into what its PR targets: a final PR's feature branch, or the base.
        const into = repo ? pushBase(t, p) : ''
        if (repo && await this.d.git.landed(repo.root, p.branch, into)) await this.run(t.id, { type: 'merged', pr: p.index })
        continue
      }
      // What the forge says now, unknown included: an old red must not stand once it cannot be read.
      if ((this.d.store.get(t.id)?.ci?.[p.index] ?? null) !== st.ci) {
        const ci = st.ci
        await this.d.store.update(t.id, (x) => {
          const next = { ...(x.ci ?? {}) }
          if (ci) next[p.index] = ci
          else delete next[p.index]
          x.ci = next
        })
        this.d.onChange?.()
      }
      if (st.state === 'merged') {
        // Into another of the ticket's lanes (a stacked PR merged on the forge): what sat on it sits on that one now.
        const below = st.into ? t.prs.find((x) => x.branch === st.into && x.index !== p.index) : undefined
        await this.run(t.id, { type: 'merged', pr: p.index, ...(below ? { into: below.index } : {}) })
      }
    }
    for (const [repoId, c] of Object.entries(this.d.store.get(t.id)?.combined ?? {})) {
      if (c.status !== 'pushed') continue
      const repo = t.repos.find((x) => x.id === repoId)
      const st = c.prUrl && isPrUrl(c.prUrl) ? await this.forge.pr(c.prUrl) : null
      if (st?.ci && t.strategy === 'single') {
        const ci = st.ci
        await this.d.store.update(t.id, (x) => { x.ci = { ...(x.ci ?? {}), ...Object.fromEntries(c.units.map((u) => [u, ci])) } })
        this.d.onChange?.()
      }
      const merged = st ? st.state === 'merged' : !!repo && await this.d.git.landed(repo.root, c.branch, c.base)
      if (!merged) continue
      const feature = cardsFor(this.d.store.get(t.id)!).find((x) => x.kind === 'feature')!
      await this.run(t.id, { type: 'action', cardId: feature.id, action: `merged-final:${repoId}` })
    }
  }

  /**
   * Reviewers' comments on each PR, for COMMENT_WINDOW_MS after it was pushed or
   * opened: every minute at first (an AI reviewer answers within minutes), then
   * less, a quarter of the time since, at most every 15 minutes. New ones go to
   * the engine to be triaged; tring's own replies are left out.
   */
  async readComments(t: Ticket): Promise<void> {
    if (!this.forge.comments) return
    for (const p of t.prs) {
      if (!p.prUrl || !isPrUrl(p.prUrl) || !p.commentsSince) continue
      const age = this.now - p.commentsSince
      if (age > COMMENT_WINDOW_MS) continue
      const key = `${t.id}:${p.index}:${p.commentsSince}`
      const last = this.commentReads.get(key)
      if (last !== undefined && this.now - last < Math.min(15 * 60_000, Math.max(60_000, age / 4))) continue
      this.commentReads.set(key, this.now)
      const all = await this.forge.comments(p.prUrl).catch(() => null)
      const theirs = (all ?? []).filter((c) => !c.text.trimStart().startsWith(REPLY_PREFIX.trim()))
      if (theirs.length) await this.run(t.id, { type: 'prComments', pr: p.index, comments: theirs })
    }
  }

  /**
   * Lanes pushed while tring could not open PRs (no forge token then) hold only a
   * link to open one by hand. Once it can, each gets its PR: the one already open
   * for its branch, or a new one, into what it sits on (pushBase: the lane below,
   * the ticket's feature branch, or the base). Opening is not merging: a PR into
   * the base is still the user's to merge.
   */
  async backfillPrs(t: Ticket): Promise<void> {
    for (const p of t.prs) {
      if ((t.strategy === 'single' && !p.followUp) || p.status === 'merged' || !p.prUrl || isPrUrl(p.prUrl) || p.work !== 'idle') continue
      const repo = this.repoOf(t, p)
      if (!repo) continue
      // Only a branch that is on origin has anything to open a PR from.
      if (!await this.d.git.remoteHead(repo.root, p.branch)) continue
      const origin = await this.d.git.originUrl(repo.root)
      if (!origin) continue
      const fresh = this.d.store.get(t.id) ?? t
      const into = pushBase(fresh, prOf(fresh, p.index) ?? p)
      const planned = t.plan?.prs.find((x) => x.index === p.index)
      const opened = await this.forge.open({
        origin, head: p.branch, base: into, title: `${t.key ?? t.localKey}: ${planned?.title ?? localKeyOf(t, p.index)}`, body: prBody(fresh, p),
      })
      if ('url' in opened && isPrUrl(opened.url)) await this.run(t.id, { type: 'prOpened', pr: p.index, url: opened.url, into })
    }
  }

  /* ---------- Clean up… ---------- */

  /**
   * What Clean up… could remove for a finished or cancelled ticket, each
   * ticked only when nothing would be lost: a clean worktree, a branch merged
   * into its base. Nothing is ticked for a cancelled ticket.
   */
  async cleanupPlan(ticketId: string): Promise<CleanupItem[]> {
    const t = this.d.store.get(ticketId)
    if (!t) throw new ToolError(`no ticket ${ticketId}`)
    const done = t.phase === 'done'
    const items: CleanupItem[] = []
    const project = t.projectId ? this.d.pm.list().find((p) => p.id === t.projectId) : undefined
    if (project) {
      const busy = project.sessions.some((s) => s.status === 'busy')
      items.push({
        id: 'tab', kind: 'tab', label: `The tab "${project.name}" and its ${project.sessions.length} tile(s)`,
        safe: done && !busy, why: busy ? 'a tile in it is still working' : done ? 'the ticket is done' : 'the ticket was cancelled',
      })
    }
    for (const p of t.prs) {
      const repo = this.repoOf(t, p)!
      if (p.worktree) {
        const st = await this.d.git.check(p.worktree).catch(() => ({ head: '', clean: false }))
        items.push({
          id: `worktree:${p.index}`, kind: 'worktree', label: p.worktree,
          safe: done && st.clean, why: st.clean ? 'no uncommitted changes' : 'it has uncommitted changes',
        })
      }
      const merged = p.status === 'merged' && await this.d.git.isMerged(repo.root, p.branch, repo.baseBranch)
      items.push({
        id: `branch:${p.index}`, kind: 'branch', label: `${p.branch} (${repo.id})`,
        safe: done && merged,
        why: merged ? `merged into ${repo.baseBranch}` : p.status === 'merged'
          ? `its PR was merged, but not as a merge into ${repo.baseBranch} (a squash?): git branch -d would refuse it; delete it yourself if you are sure`
          : 'not merged',
      })
    }
    for (const [repoId, i] of Object.entries(t.integration)) {
      if (!i.worktree) continue
      items.push({
        id: `integration:${repoId}`, kind: 'worktree', label: `${i.worktree} (integration check)`,
        safe: done, why: 'tring\'s own checkout of the integration merge, on no branch',
      })
    }
    return items
  }

  /** Removes what the user ticked, safely (never forced), then keeps the ticket only for the record. */
  async cleanup(ticketId: string, ids: string[]): Promise<Array<{ id: string; error: string | null }>> {
    const t = this.d.store.get(ticketId)
    if (!t) throw new ToolError(`no ticket ${ticketId}`)
    const want = new Set(ids)
    const out: Array<{ id: string; error: string | null }> = []
    for (const r of this.tiles.filter((x) => x.ticketId === t.id)) if (want.has('tab')) await this.close(t.id, r.role, r.pr, r.repo)
    // Worktrees before branches: git will not delete a branch checked out somewhere.
    for (const p of t.prs) {
      const repo = this.repoOf(t, p)!
      if (want.has(`worktree:${p.index}`) && p.worktree) {
        out.push({ id: `worktree:${p.index}`, error: await this.d.git.removeWorktree(repo.root, p.worktree) })
      }
    }
    for (const [repoId, i] of Object.entries(t.integration)) {
      const repo = t.repos.find((x) => x.id === repoId)
      if (want.has(`integration:${repoId}`) && i.worktree && repo) {
        out.push({ id: `integration:${repoId}`, error: await this.d.git.removeWorktree(repo.root, i.worktree) })
      }
    }
    for (const p of t.prs) {
      const repo = this.repoOf(t, p)!
      if (want.has(`branch:${p.index}`)) out.push({ id: `branch:${p.index}`, error: await this.d.git.deleteBranch(repo.root, p.branch, repo.baseBranch) })
    }
    if (want.has('tab') && t.projectId) {
      this.d.pm.deleteProject(t.projectId)
      out.push({ id: 'tab', error: null })
    }
    await this.d.store.update(t.id, (x) => { x.archived = true; if (want.has('tab')) x.projectId = null })
    this.rewatch()
    this.d.onChange?.()
    return out
  }

  /** What every screen needs for a ticket's tab badge and stack rail. */
  ticketViews(): TicketView[] {
    return this.d.store.list().filter((t) => !t.archived).map((t) => ({
      id: t.id, localKey: t.localKey, title: t.title, projectId: t.projectId, phase: t.phase,
      done: t.prs.filter((p) => ['review-clean', 'pushed', 'merged'].includes(p.status)).length,
      total: t.prs.length,
      strategy: t.strategy,
      ready: built(t),
      repos: t.repos.map((repo) => ({
        id: repo.id,
        baseBranch: repo.baseBranch,
        integration: t.integration[repo.id]
          ? { status: t.integration[repo.id]!.status, sha: t.integration[repo.id]!.sha, slot: this.recordFor(t.id, 'integrator', null, repo.id)?.slot ?? null,
            ...(t.queued?.repos.includes(repo.id) ? { queued: true } : {}) }
          : t.queued?.repos.includes(repo.id) ? { status: 'waiting', sha: null, slot: null, queued: true } : null,
        combined: t.combined[repo.id] ? {
          branch: t.combined[repo.id]!.branch, status: t.combined[repo.id]!.status, prUrl: t.combined[repo.id]!.prUrl,
          commits: t.combined[repo.id]!.commits.map((c) => ({ unit: c.unit, verified: c.verified })),
        } : null,
        prs: (t.plan?.prs ?? []).filter((x) => x.repo === repo.id).map((x) => {
          const p = prOf(t, x.index)
          return {
            index: x.index, key: localKeyOf(t, x.index), title: x.title,
            status: p?.status ?? 'planned',
            on: x.below !== null ? localKeyOf(t, x.below) : repo.baseBranch,
            branch: p?.branch ?? '', prUrl: p?.prUrl ?? null, work: p?.work ?? 'idle', reviewing: !!p?.reviewing,
            queued: !!p && ((p.status === 'planned' && t.phase === 'building') || !!t.queued?.prs.includes(p.index)),
            needsRestack: !!p?.flags.needsRestack, blocked: p?.flags.blocked ?? null, paused: !!p?.paused,
            // The tiles open now, so a tap on the PR opens one that is there.
            slot: this.recordFor(t.id, 'coder', x.index)?.slot ?? null,
            reviewSlot: this.recordFor(t.id, 'reviewer', x.index)?.slot ?? null,
            waitingOn: ((n) => n === null ? null : localKeyOf(t, n))(waitingOn(t, x.index)),
            ...(p?.followUp ? { followUp: true } : {}),
            ...(p?.localOnly ? { localOnly: true } : {}),
            comments: commentSummary(t, x.index),
          }
        }),
      })),
    }))
  }

  /**
   * Fetches each repo's base and asks, lane by lane, how far its root branch is
   * behind origin/<base>: never the local base branch, and never what tring once
   * recorded the lane was built on (an agent may have rebased it since). Only a
   * change from what the engine was last told is sent.
   */
  private async fetchBases(t: Ticket): Promise<void> {
    for (const repo of t.repos) {
      const roots = t.prs.filter((p) => t.plan?.prs.find((x) => x.index === p.index && x.repo === repo.id && x.below === null) &&
        p.worktree && p.status !== 'merged')
      if (!roots.length) continue
      // A final PR's feature branch moves as units merge into it: keep origin's copy current.
      const combined = t.combined[repo.id]
      if (combined?.onOrigin === true) await this.d.git.fetchBase(repo.root, combined.branch, roots[0]!.baseSha ?? `origin/${combined.branch}`)
      const r = await this.d.git.fetchBase(repo.root, repo.baseBranch, `origin/${repo.baseBranch}`)
      if (r.error) continue
      const behind: number[] = []
      let commits = 0
      for (const p of roots) {
        const n = await this.d.git.behind(repo.root, p.branch, repo.baseBranch)
        if (!n) continue
        behind.push(p.index)
        commits = Math.max(commits, n)
      }
      const was = t.baseMoved[repo.id]?.commits ?? 0
      const seen = `${t.id}:${repo.id}`
      // Nothing behind: say so once, if the engine still thinks the base moved.
      if (!commits) {
        if (was > 0) await this.run(t.id, { type: 'baseMoved', repo: repo.id, commits: 0, conflict: false })
        if (r.head) this.baseHeads.set(seen, r.head)
        continue
      }
      // Unchanged since the last fetch said so: the engine knows already.
      if (r.head && this.baseHeads.get(seen) === r.head && was > 0) continue
      if (r.head && this.baseHeads.get(seen) === r.head && !behind.some((i) => !['pushed', 'merged'].includes(prOf(t, i)!.status))) continue
      if (r.head) this.baseHeads.set(seen, r.head)
      const tops = t.prs.filter((p) => t.plan?.prs.find((x) => x.index === p.index && x.repo === repo.id) &&
        !t.plan.prs.some((x) => x.below === p.index))
      const clashing: number[] = []
      for (const top of tops) if (await this.d.git.conflicts(repo.root, top.branch, `origin/${repo.baseBranch}`)) clashing.push(top.index)
      // Independent units sit on the base alone: only those that would conflict need rebasing.
      const units = t.strategy === 'independent' && clashing.length ? behind.filter((i) => clashing.includes(i)) : behind
      await this.run(t.id, { type: 'baseMoved', repo: repo.id, commits, conflict: clashing.length > 0, units, ...(r.head ? { head: r.head } : {}) })
    }
  }

  /**
   * A PR with a restack pending whose branch already has what it would be
   * rebased onto: the flag goes, rather than wait on a rebase that would do
   * nothing (or on nobody at all).
   */
  private async onTop(t: Ticket): Promise<void> {
    for (const p of t.prs) {
      if (!p.restack || p.work === 'restacking' || p.status === 'merged' || !p.worktree) continue
      const repo = this.repoOf(t, p)
      if (!repo) continue
      const below = t.plan?.prs.find((x) => x.index === p.index)?.below
      const lower = below != null ? prOf(t, below) : undefined
      const onto = lower && lower.status !== 'merged' ? lower.branch : `origin/${repo.baseBranch}`
      const sha = await this.d.git.resolve(repo.root, onto)
      if (sha && await this.d.git.contains(repo.root, `refs/heads/${p.branch}`, sha)) await this.run(t.id, { type: 'onTop', pr: p.index, base: sha })
    }
  }

  /* ---------- hooks ---------- */

  /**
   * Any hook from a workflow tile: its agent is alive. A coder whose context was
   * just compacted (SessionStart, source compact) is pointed at its handoff.
   */
  onHook(sessionId: string, event?: string, source?: string): void {
    const r = this.recordOfSession(sessionId)
    if (!r) return
    this.alive(r)
    if (event === 'SessionStart' && source === 'compact' && r.role === 'coder' && r.pr !== null) {
      const t = this.d.store.get(r.ticketId)
      if (t) this.queue(r.ticketId, 'coder', r.pr, `Your context was just compacted. Read your handoff (${this.d.store.handoffPath(t, r.pr)}) for where the work is, what is done and what is next, and carry on from there; do not re-explore what it records.`)
    }
  }

  /** Its agent is at work: hooks, or a tile still printing (a long test run sends no hooks). Recorded at most once a minute. */
  private alive(r: TileRecord): void {
    if (r.pr === null) return
    const k = this.key(r.ticketId, r.role, r.pr)
    if (this.now - (this.lastActivity.get(k) ?? 0) < ACTIVITY_EVERY_MS) return
    this.lastActivity.set(k, this.now)
    void this.run(r.ticketId, { type: 'activity', pr: r.pr })
  }

  /** The workflow's say on a tool call in one of its tiles (hook-route.ts). */
  gate(sessionId: string, tool: string, input: Record<string, unknown>): GateDecision | null {
    const r = this.recordOfSession(sessionId)
    if (!r) return null
    const t = this.d.store.get(r.ticketId)
    if (!t) return null
    if (tool === 'AskUserQuestion') return { decision: 'deny', reason: ASK_INSTEAD[r.role] }
    if (EDIT_TOOLS.has(tool)) {
      if (r.role !== 'coder' || r.pr === null) return { decision: 'deny', reason: `This ${r.role} tile is read-only: it does not edit files.` }
      return this.editGate(t, r.pr, String(input['file_path'] ?? input['notebook_path'] ?? input['path'] ?? ''))
    }
    if (SHELL_TOOLS.has(tool)) {
      const cmd = String(input['command'] ?? '')
      if (MERGE.test(cmd) && /\bgh\s+pr\s+merge\b/.test(cmd)) return { decision: 'deny', reason: 'tring never merges: the user merges on the forge.' }
      if (PR_EDIT.test(cmd)) return { decision: 'deny', reason: 'tring pushes your branch and opens and retargets its PR itself: never do it yourself.' }
      const pr = r.pr !== null ? prOf(t, r.pr) : undefined
      if (r.role === 'coder' && pr) {
        const away = leavesBranch(cmd, pr.branch, this.repoOf(t, pr)?.baseBranch ?? 'develop')
        if (away) return { decision: 'deny', reason: away }
      }
      if (!PUSH.test(cmd)) return null
      if (r.role !== 'coder' || !pr) return { decision: 'deny', reason: `A ${r.role} never pushes.` }
      // tring pushes every lane itself once it is reviewed and tested together (pushLane): a coder never does.
      return { decision: 'deny', reason: 'tring pushes your branch itself once it is reviewed and its repo passes the integration check: never push. Commit, and carry on.' }
    }
    return null
  }

  private editGate(t: Ticket, index: number, file: string): GateDecision {
    const pr = prOf(t, index)
    const planned = t.plan?.prs.find((x) => x.index === index)
    if (!planned) return { decision: 'deny', reason: 'Your PR is not in the plan.' }
    if (!pr?.worktree) {
      return { decision: 'deny', reason: `Your PR has no worktree yet: tring makes it, and tells you where. If you made one yourself on ${pr?.branch ?? 'your branch'}, ` +
        'call `use_worktree` with its path. Never edit in another checkout.' }
    }
    if (pr.reviewing) return { decision: 'deny', reason: 'Your PR is being reviewed: wait for the review before changing anything.' }
    const abs = path.resolve(pr.worktree, file)
    const rel = path.relative(pr.worktree, abs).replace(/\\/g, '/')
    if (!file || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { decision: 'deny', reason: `${file} is outside your worktree (${pr.worktree}). Work only there.` }
    }
    if (planned.owns.some((g) => matches(g, rel))) return { decision: 'allow', reason: `${rel} is owned by ${localKeyOf(t, index)}.` }
    if (leased(t, index, rel)) return { decision: 'allow', reason: `${localKeyOf(t, index)} may edit ${rel} too (leased).` }
    const owner = t.plan!.prs.find((x) => x.repo === planned.repo && x.index !== index && x.owns.some((g) => matches(g, rel)))
    // Kept on the PR, so its card can offer the user to let it edit the file.
    if (owner) void this.run(t.id, { type: 'editDenied', pr: index, path: rel, owner: owner.index })
    return {
      decision: 'deny',
      reason: owner
        ? `${rel} belongs to ${localKeyOf(t, owner.index)}. Ask it, not the user: call request_change with to_pr ${owner.index}, ` +
          `files ["${rel}"] and the change you need. Its agent makes it or lets you edit the file, and the answer is typed to you.`
        : `${rel} is not owned by any PR in the plan. If your PR needs it, call blocked and say so; the user decides.`,
    }
  }

  /* ---------- the tiles' tools (tring-stack) ---------- */

  authorize(token: string | null): TileRecord | null {
    if (!token) return null
    return this.tiles.find((r) => secretEquals(r.token, token)) ?? null
  }

  tools(who: unknown): ToolDef[] {
    return toolsFor((who as TileRecord).role)
  }

  async call(who: unknown, name: string, args: Record<string, unknown>): Promise<string> {
    const r = who as TileRecord
    const t = this.d.store.get(r.ticketId)
    if (!t) throw new ToolError('this ticket is gone')
    if (!toolsFor(r.role).some((x) => x.name === name)) throw new ToolError(`a ${r.role} has no ${name}`)
    const say = (notice: string | null, ok: string): string => {
      if (notice) throw new ToolError(notice)
      return ok
    }
    const str = (k: string): string => (typeof args[k] === 'string' ? (args[k] as string).trim() : '')
    switch (name) {
      case 'stack_brief': {
        const pr = r.pr !== null ? prOf(t, r.pr) : undefined
        const brief = r.role === 'planner' ? plannerBrief(t, this.d.settings.get().defaultStrategy) : pr && r.role === 'coder' ? coderBrief(t, pr)
          : r.role === 'integrator' ? integratorBrief(t, r.repo ?? '', t.integration[r.repo ?? '']?.sha ?? '(no merge yet)')
          : pr ? reviewerBrief(t, pr, (pr.review?.round ?? 0) + 1, r.range ?? { base: pr.baseSha ?? '', head: pr.headSha ?? '' }, []) : ''
        const docs = renderTicket(t)
        const local = r.pr !== null ? [...docs.entries()].find(([n]) => n.endsWith(`-${r.pr}.md`) && !n.endsWith('.handoff.md'))?.[1] : [...docs.values()][0]
        const handoff = r.pr !== null && pr && r.role === 'coder' ? `${renderHandoff(t, pr)}\n---\n\n` : ''
        return `${handoff}${brief}\n\n---\n\n${local ?? ''}`
      }
      case 'stack_status': return this.stackStatus(t)
      case 'report_integration': {
        const repo = r.repo ?? ''
        const i = t.integration[repo]
        if (!i || i.status !== 'running' || !i.sha) throw new ToolError(`tring is not running an integration check in ${repo} now`)
        const sha = str('sha')
        if (sha !== i.sha && !(sha.length >= 7 && i.sha.startsWith(sha))) {
          throw new ToolError(`tring is checking ${i.sha.slice(0, 8)} in ${repo}: run the tests on that merge and report it`)
        }
        const evidence = str('evidence')
        if (!evidence) throw new ToolError('give the commands you ran and their summary lines as evidence')
        const failures = (Array.isArray(args['failures']) ? args['failures'] : []).filter((f) => f && typeof f === 'object')
          .map((f: Record<string, unknown>) => `- ${String(f['test'] ?? '').trim()}${typeof f['unit'] === 'number' ? ` (${localKeyOf(t, f['unit'])})` : ''}`)
        const passed = args['passed'] === true
        const notice = await this.run(t.id, {
          type: 'integration', repo,
          result: { status: passed ? 'passing' : 'failing', sha: i.sha, evidence: [evidence, ...(passed ? [] : failures)].join('\n') },
        })
        if (notice) throw new ToolError(notice)
        setTimeout(() => { void this.close(t.id, 'integrator', null, repo) }, 3000).unref?.()
        return 'Recorded. Thank you; this tile closes now.'
      }
      case 'submit_plan': {
        const plan = args['plan']
        const added: TicketRepo[] = []
        const raw = plan && typeof plan === 'object' ? (plan as { addRepos?: unknown }).addRepos : null
        for (const a of Array.isArray(raw) ? raw : []) {
          const p = typeof a?.path === 'string' ? a.path.trim() : ''
          if (!p) continue
          if (!await this.d.git.isRepo(p)) throw new ToolError(`${p} is not a git repository; fix addRepos and submit again`)
          const id = path.basename(p)
          added.push({ id, root: p, baseBranch: typeof a.base === 'string' && a.base.trim() ? a.base.trim() : await this.d.git.baseBranch(p) })
        }
        const notice = await this.run(t.id, { type: 'planSubmitted', plan, addedRepos: added })
        const now = this.d.store.get(t.id)!
        if (notice) throw new ToolError(notice)
        if (now.phase !== 'awaiting-approval') throw new ToolError(`The plan was not accepted:\n${now.planErrors.map((e) => `- ${e}`).join('\n')}`)
        return 'Submitted. The user approves it on a card; you will hear back if they want changes.'
      }
      case 'report': return this.report(t, r, args)
      case 'open_pr': return this.openPr(t, r, args)
      case 'resolve_finding':
        return say(await this.run(t.id, {
          type: 'resolveFinding', pr: r.pr!, finding: str('id'),
          outcome: str('outcome') === 'declined' ? 'declined' : 'fixed', note: str('note'),
        }), 'Recorded.')
      case 'request_change': {
        const to = Number(args['to_pr'])
        const files = (Array.isArray(args['files']) ? args['files'] : []).filter((f): f is string => typeof f === 'string')
        const notice = await this.run(t.id, { type: 'requestChange', from: r.pr!, to, what: str('what'), files, ownerAway: this.away(t, to) })
        if (notice) throw new ToolError(notice)
        const req = this.d.store.get(t.id)!.requests!.at(-1)!
        return req.status === 'leased'
          ? `${localKeyOf(t, to)}'s agent is not at work, so tring lets you edit ${req.files.join(', ')} now. Make your change there, keeping clear of its lines.`
          : `Asked ${localKeyOf(t, to)} (${req.id}). Carry on with the rest of your work; its answer is typed to you.`
      }
      case 'answer_request': {
        const outcome = str('outcome')
        if (outcome !== 'done' && outcome !== 'lease' && outcome !== 'decline') throw new ToolError('outcome is done, lease or decline')
        return say(await this.run(t.id, { type: 'answerRequest', pr: r.pr!, id: str('id'), outcome, note: str('note') }),
          outcome === 'decline' ? 'Declined: the user decides.' : 'Answered; it has been told.')
      }
      case 'amend_interface':
        return say(await this.run(t.id, { type: 'amendInterface', pr: r.pr!, name: str('name'), contract: str('contract'), why: str('why') }),
          'Asked the user. Keep to the current contract until you hear back.')
      case 'blocked':
        return say(await this.run(t.id, { type: 'blocked', pr: r.pr!, reason: str('reason') || 'no reason given' }), 'The user has been told.')
      case 'record_quirk': {
        const repo = r.repo ?? (r.pr !== null ? t.plan?.prs.find((x) => x.index === r.pr)?.repo : undefined)
        if (!repo) throw new ToolError('this tile has no repo')
        const notice = await this.run(t.id, { type: 'quirk', repo, text: str('quirk'), by: r.role, ...(r.pr !== null ? { pr: r.pr } : {}) })
        if (notice && notice !== 'already known') throw new ToolError(notice)
        return notice === 'already known' ? 'Already known; thank you.' : 'Recorded: every agent in this repo sees it in its handoff from now on.'
      }
      case 'reply_review_comment': {
        const id = Number(args['id'])
        const outcome = str('outcome')
        const text = str('text')
        if (outcome !== 'fixed' && outcome !== 'replied' && outcome !== 'ask_user') throw new ToolError('outcome is fixed, replied or ask_user')
        if (!text) throw new ToolError(outcome === 'ask_user' ? 'text: the question for the user' : outcome === 'fixed' ? 'text: what changed' : 'text: why nothing changes')
        const mine = (t.comments ?? []).filter((x) => x.by === r.pr && x.status === 'open')
        const c = (t.comments ?? []).find((x) => x.id === id && x.by === r.pr)
        if (!c) throw new ToolError(`no review comment #${args['id']} is yours to answer${mine.length ? `; yours: ${mine.map((x) => `#${x.id}`).join(', ')}` : ''}`)
        if (c.status !== 'open') throw new ToolError(`#${id} is ${c.status === 'asked' ? 'waiting for the user' : `already ${c.status}`}`)
        const pr = prOf(t, r.pr!)!
        const commit = str('commit')
        if (outcome === 'fixed') {
          if (!/^[0-9a-f]{7,64}$/i.test(commit)) throw new ToolError('fixed needs commit: the sha of the commit that fixes it')
          if (pr.worktree && !await this.d.git.contains(pr.worktree, 'HEAD', commit)) throw new ToolError(`${commit} is not on your branch ${pr.branch}: commit the fix there first`)
        }
        if (outcome !== 'ask_user') {
          if (!this.forge.reply) throw new ToolError('tring cannot post on this forge')
          const where = pr.index !== c.pr ? ` on ${pr.branch} (follow-up PR ${localKeyOf(t, pr.index)})` : ''
          const up = !!pr.pushedSha && pr.pushedSha.startsWith(commit.toLowerCase())
          const body = outcome === 'fixed'
            ? `${REPLY_PREFIX}Fixed in ${commit.slice(0, 8)}${where}${up ? '' : ', pushed once it is reviewed and tested'}. ${text}`
            : `${REPLY_PREFIX}${text}`
          const err = await this.forge.reply(c.url, c.id, body, c.file !== null)
          if (err) throw new ToolError(`tring could not post the reply: ${err}. Try again in a while.`)
        }
        return say(await this.run(t.id, { type: 'commentAnswered', pr: r.pr!, id, outcome: outcome === 'ask_user' ? 'ask' : outcome, text, ...(commit ? { commit } : {}) }),
          outcome === 'ask_user' ? 'Asked the user on the ticket\'s card; their answer is typed to you. Carry on with the rest.' : `Posted on the PR (${c.url}).`)
      }
      case 'use_worktree': {
        const pr = r.pr !== null ? prOf(t, r.pr) : undefined
        if (r.role !== 'coder' || !pr) throw new ToolError('only a PR\'s coder has a worktree')
        const at = str('path')
        if (!at) throw new ToolError('give path: the worktree you made for your PR')
        if (pr.worktree) {
          return path.resolve(pr.worktree) === path.resolve(at) ? `tring has it already: ${pr.worktree}. Work there.`
            : `Your worktree is ${pr.worktree}, registered by tring: work there, not in ${at}.`
        }
        const found = await this.d.git.adoptable(this.repoOf(t, pr)!.root, pr.branch, this.baseFor(t, pr), at)
        if ('error' in found) throw new ToolError(`tring cannot take it as your worktree: ${found.error}. It must be a worktree of your PR's repo, on ${pr.branch}.`)
        return say(await this.run(t.id, { type: 'worktree', pr: pr.index, path: found.path, baseSha: found.baseSha, head: found.head, adopted: true }),
          `tring took ${found.path} as your worktree: edits there are allowed now. Work only there.`)
      }
      case 'record_decision':
        return say(await this.run(t.id, { type: 'decision', pr: r.pr!, decision: str('decision'), why: str('why') }),
          'Recorded for the user to check when they look over the built work. Carry on.')
      case 'ask_user': {
        const choices = (Array.isArray(args['choices']) ? args['choices'] : []).filter((c) => c && typeof c === 'object')
          .map((c: Record<string, unknown>) => ({ label: String(c['label'] ?? ''), ...(typeof c['note'] === 'string' ? { note: c['note'] } : {}) }))
        const notice = await this.run(t.id, {
          type: 'ask', question: str('question'), why: str('why'), choices,
          recommended: typeof args['recommended'] === 'number' ? args['recommended'] : -1,
        })
        if (notice) throw new ToolError(notice)
        return `Asked (question ${this.d.store.get(t.id)!.interview.length}): it is on the ticket's card. End your turn now; the answer is typed to you.`
      }
      case 'submit_review': {
        const findings: ReviewFinding[] = (Array.isArray(args['findings']) ? args['findings'] : []).map((f: Record<string, unknown>) => ({
          severity: (['high', 'medium', 'low', 'nit'].includes(String(f['severity'])) ? f['severity'] : 'medium') as ReviewFinding['severity'],
          file: typeof f['file'] === 'string' ? f['file'] : null,
          line: typeof f['line'] === 'number' ? f['line'] : null,
          summary: String(f['summary'] ?? ''),
          proof: typeof f['proof'] === 'string' && f['proof'].trim() ? f['proof'].trim() : null,
          preExisting: f['pre_existing'] === true,
        }))
        const pr = prOf(t, r.pr!)!
        const notice = await this.run(t.id, {
          type: 'review', pr: r.pr!, findings, testsPassed: args['tests_passed'] === true, ...(args['tests_ran'] === false ? { testsRan: false } : {}), evidence: str('evidence'),
          range: r.range ?? { base: pr.baseSha ?? '', head: pr.headSha ?? '' },
        })
        if (notice) throw new ToolError(notice)
        // After the answer reaches the reviewer: its tile closes.
        setTimeout(() => { void this.close(t.id, 'reviewer', r.pr) }, 3000).unref?.()
        return 'Review recorded. Thank you; this tile closes now.'
      }
    }
    throw new ToolError(`unknown tool ${name}`)
  }

  private async report(t: Ticket, r: TileRecord, args: Record<string, unknown>): Promise<string> {
    const kind = String(args['kind'] ?? '')
    const pr = prOf(t, r.pr!)
    if (!pr) throw new ToolError('your PR is not in the stack')
    const evidence = typeof args['evidence'] === 'string' ? args['evidence'] : ''
    const sha = typeof args['sha'] === 'string' ? args['sha'].trim() : ''
    let e: EngineEvent
    switch (kind) {
      case 'interface_ready': e = { type: 'report', pr: pr.index, kind }; break
      case 'tests_failing': e = { type: 'report', pr: pr.index, kind, evidence }; break
      case 'tests_passing': case 'restacked': {
        if (!sha) throw new ToolError('give the sha of the commit the tests ran on')
        if (!evidence.trim()) throw new ToolError('give the test commands and their summary lines as evidence')
        const git = await this.d.git.check(pr.worktree!)
        // Said to the agent at once; the engine checks the same again.
        if (typeof git.branch === 'string' && git.branch !== pr.branch) {
          throw new ToolError(`your worktree is on ${git.branch || 'a detached HEAD'}, not your branch ${pr.branch}: work only there (git switch ${pr.branch}, bringing your commits), then report again`)
        }
        if (!git.clean) throw new ToolError('the worktree has uncommitted changes: commit them, run the tests again and report on that commit')
        if (git.head !== sha) throw new ToolError(`you reported on ${sha.slice(0, 8)}, but HEAD is ${git.head.slice(0, 8)}: run the tests on HEAD and report that`)
        let diffChanged: boolean | undefined
        const before = pr.restack?.head ?? pr.headSha
        if (kind === 'restacked' && pr.restack && before) {
          const parent = t.plan?.prs.find((x) => x.index === pr.index)?.below
          const parentPr = parent != null ? prOf(t, parent) : undefined
          const onto = parentPr && parentPr.status !== 'merged' ? parentPr.branch : `origin/${this.repoOf(t, pr)!.baseBranch}`
          diffChanged = await this.d.git.diffChanged(pr.worktree!, { base: pr.restack.from, head: before }, { base: onto, head: git.head })
        }
        let base: string | null = null
        if (kind === 'restacked' && pr.restack) {
          const below = t.plan?.prs.find((x) => x.index === pr.index)?.below
          const lower = below != null ? prOf(t, below) : undefined
          base = await this.d.git.resolve(pr.worktree!, lower && lower.status !== 'merged' ? lower.branch : `origin/${this.repoOf(t, pr)!.baseBranch}`)
        }
        e = { type: 'report', pr: pr.index, kind, sha, evidence, git: { ...git, ...(diffChanged !== undefined ? { diffChanged } : {}), ...(base ? { base } : {}) } }
        break
      }
      default: throw new ToolError(`unknown report kind ${kind}`)
    }
    const notice = await this.run(t.id, e)
    if (notice) throw new ToolError(notice)
    const now = prOf(this.d.store.get(t.id)!, pr.index)!
    return `Recorded. ${localKeyOf(t, pr.index)} is ${now.status}${now.work !== 'idle' ? ` (${now.work})` : ''}.`
  }

  /**
   * After the coder's push: tring opens its draft PR against the branch below
   * (or points the one it has there, after a restack). Without a way to open
   * it, the push is recorded with the link for the user to open it by hand.
   */
  private async openPr(t: Ticket, r: TileRecord, args: Record<string, unknown>): Promise<string> {
    const pr = prOf(t, r.pr!)
    if (!pr) throw new ToolError('your PR is not in the stack')
    if (pr.work !== 'pushing') throw new ToolError('tring has not asked you to push; carry on, it tells you when')
    const repo = this.repoOf(t, pr)!
    const base = pushBase(t, pr)
    const key = localKeyOf(t, pr.index)
    let url: string
    let byHand = false
    let said: string
    if (pr.prUrl && isPrUrl(pr.prUrl)) {
      url = pr.prUrl
      const err = await this.forge.retarget(url, base)
      said = err ? `tring could not point ${url} at ${base} (${err}); the user is told to.` : `${url} now targets ${base}.`
      if (err) {
        const prUrl = url
        await this.d.store.update(t.id, (x) => { x.log.push({ at: this.now, pr: pr.index, who: 'tring', text: `could not retarget ${prUrl} to ${base}: ${err}; change its target on the forge` }) })
      }
    } else if (pr.prUrl) {
      // Opened by hand before: tring does not know that PR, only the link.
      url = pr.prUrl
      byHand = true
      said = `The user opened this PR by hand; if it targets anything but ${base}, they change it.`
    } else {
      const origin = await this.d.git.originUrl(repo.root)
      const opened = origin
        ? await this.forge.open({ origin, head: pr.branch, base, title: String(args['title'] ?? '').trim() || key, body: String(args['body'] ?? '') })
        : { error: `${repo.id} has no origin remote` }
      if ('url' in opened) {
        url = opened.url
        said = `Draft PR opened: ${url}`
      } else {
        url = opened.link ?? (origin ?? repo.root).replace(/\/\/[^@/]+@/, '//')
        byHand = true
        said = `tring could not open the PR (${opened.error}), so the user opens it by hand from ${url}.`
      }
    }
    const notice = await this.run(t.id, { type: 'report', pr: pr.index, kind: 'pushed', url, ...(byHand ? { byHand } : {}) })
    if (notice) throw new ToolError(notice)
    return `Recorded: ${key} is pushed. ${said}`
  }

  private stackStatus(t: Ticket): string {
    return t.prs.map((p) => {
      const planned = t.plan?.prs.find((x) => x.index === p.index)
      return `${localKeyOf(t, p.index)} ${planned?.title} — ${p.status}; ${planned?.repo} ${p.branch}; owns ${planned?.owns.join(', ')}` +
        `${p.flags.needsRestack ? '; needs restack' : ''}${p.flags.blocked ? `; blocked: ${p.flags.blocked}` : ''}`
    }).join('\n') || 'The plan is not approved yet.'
  }

  /* ---------- the orchestrator's ticket tools ---------- */

  /** Whether a session is one of a ticket's tiles, whose turns the runner drives. */
  drives(sessionId: string): boolean {
    return this.recordOfSession(sessionId) !== undefined
  }

  ticketOf(sessionId: string): string | null {
    const r = this.recordOfSession(sessionId)
    return r ? this.d.store.get(r.ticketId)?.localKey ?? null : null
  }

  projectOf(ref: string): string | null {
    const want = ref.trim().toLowerCase()
    const t = this.d.store.list().find((x) => x.projectId && (x.localKey.toLowerCase() === want || x.key?.toLowerCase() === want) &&
      x.phase !== 'done' && x.phase !== 'abandoned') ??
      this.d.store.list().find((x) => x.projectId && (x.localKey.toLowerCase() === want || x.key?.toLowerCase() === want))
    return t?.projectId ?? null
  }

  private find(ref: string): Ticket {
    const want = ref.trim().toLowerCase()
    const all = this.d.store.list()
    const t = all.find((x) => x.localKey.toLowerCase() === want || x.key?.toLowerCase() === want) ??
      all.find((x) => x.title.toLowerCase() === want) ?? all.find((x) => x.id === ref)
    if (!t) throw new ToolError(`no ticket ${ref}; tickets: ${all.map((x) => x.localKey).join(', ') || 'none'}`)
    return t
  }

  async startTicket(args: Record<string, unknown>): Promise<string> {
    const s = (k: string): string => (typeof args[k] === 'string' ? (args[k] as string).trim() : '')
    const title = s('title')
    const text = s('text')
    if (!title || !text) throw new ToolError('a ticket needs a title and its text; look it up, or ask the user to paste it')
    const rawRepos = Array.isArray(args['repos']) ? args['repos'] as Array<Record<string, unknown>> : []
    if (!rawRepos.length) throw new ToolError('name at least one local repository the ticket touches')
    const repos: TicketRepo[] = []
    for (const r of rawRepos) {
      const root = typeof r['path'] === 'string' ? path.resolve(r['path']) : ''
      if (!root || !await this.d.git.isRepo(root)) throw new ToolError(`${r['path']} is not a git repository; ask the user for the path`)
      const id = path.basename(root)
      if (repos.some((x) => x.id === id)) continue
      repos.push({ id, root, baseBranch: typeof r['base'] === 'string' && r['base'].trim() ? r['base'].trim() : await this.d.git.baseBranch(root) })
    }
    const key = s('key') || null
    if (key && this.d.store.list().some((x) => x.key === key && x.phase !== 'done' && x.phase !== 'abandoned')) {
      throw new ToolError(`${key} already has a ticket tab; see ticket_status`)
    }
    const kind = s('branch_kind') || 'feature'
    if (!(BRANCH_KINDS as readonly string[]).includes(kind)) throw new ToolError(`branch_kind is one of ${BRANCH_KINDS.join(', ')}`)
    const t = await this.d.store.create({ key, title, text, source: s('source') || 'pasted', repos, maxAgents: this.d.settings.get().maxAgents })
    const name = ticketTabName(t.localKey, title, this.d.pm.list().map((p) => p.name))
    const projectId = this.d.pm.createProject(name, repos[0]!.root, false)
    await this.d.store.update(t.id, (x) => { x.projectId = projectId; x.branchKind = kind as BranchKind })
    const notice = await this.run(t.id, { type: 'start' })
    if (notice) throw new ToolError(notice)
    // The tab's name exactly as list_sessions shows it, so the refs said here work.
    return `Opened the tab "${name}" with a planner agent in slot 1 ("${name}/1"; "${t.localKey}/1" works too). ` +
      `Repos: ${repos.map((r) => `${r.id} on ${r.baseBranch}`).join(', ')}. The plan comes to the user as a card to approve; ` +
      'nothing is coded before that. Follow it with ticket_status.'
  }

  listTickets(): string {
    const all = this.d.store.list()
    if (!all.length) return 'No tickets yet. Start one with start_ticket.'
    return all.map((t) => {
      const waiting = cardsFor(t).filter((c) => c.kind !== 'feature').length
      const prs = t.prs.map((p) => `${p.index} ${p.status}${p.flags.blocked ? ' (blocked)' : ''}`).join(', ')
      return `${t.localKey} ${t.title} — ${t.phase}${prs ? `; PRs: ${prs}` : ''}${waiting ? `; ${waiting} card(s) waiting on the user` : ''}`
    }).join('\n')
  }

  /**
   * One ticket for the orchestrator. By default a compact summary it can read
   * whole (a 16-PR ticket in full ran to 90k characters): its phase, one line per
   * PR, the checks, the checklist, what waits on the user and the last log lines.
   * `pr`: one PR in full (its findings, decisions and log); `detail: 'full'`: everything.
   */
  ticketStatus(ref: string, opts: { detail?: 'summary' | 'full'; pr?: number } = {}): string {
    const t = this.find(ref)
    if (opts.pr !== undefined) return this.prStatus(t, opts.pr)
    if (opts.detail !== 'full') return this.ticketSummary(t)
    const lines = [
      `${t.localKey} ${t.title} — ${t.phase}; agents ${t.maxAgents}; repos ${t.repos.map((r) => `${r.id} (${r.root}, on ${r.baseBranch})`).join(', ')}`,
      ...(t.planErrors.length ? ['The planner is fixing:', ...t.planErrors.map((e) => `- ${e}`)] : []),
      ...t.interview.map((q) => `Planning question ${q.n}: ${q.question} — ${q.answer ?? `waiting for the user (${q.choices.map((c) => `${c.key}. ${c.label}`).join('; ')}; recommended ${q.recommended})`}`),
      ...(t.plan ? [`Plan v${t.plan.version}: ${t.plan.summary}`] : []),
      ...t.decisions.map((d) => `Decided while building, ${localKeyOf(t, d.pr)}: ${d.decision} (${d.why})`),
      ...(cardsFor(t).some((c) => c.kind === 'built') ? ['Ready to push: every lane is reviewed and tested together; waiting for the user to look it over (ticket_action change, or tell with pr) or push.'] : []),
      ...(t.stall?.reasons?.length ? ['Stalled (the watchdog found no next step):', ...t.stall.reasons.map((r) => `- ${r}`)] : []),
      ...t.prs.map((p) => {
        const findings = (p.review?.findings ?? []).map((f) =>
          `    ${f.id} [${f.severity}${f.holds ? ', holds' : ''}] ${f.summary} — ${typeof f.resolution === 'string' ? f.resolution : JSON.stringify(f.resolution)}`)
        return [`- ${localKeyOf(t, p.index)} ${t.plan?.prs.find((x) => x.index === p.index)?.title}: ${p.status}${p.work !== 'idle' ? ` (${p.work})` : ''}` +
          `${p.reviewing ? ' (being reviewed)' : ''}; ${p.branch}${p.worktree ? ` at ${p.worktree}` : ''}${p.prUrl ? `; ${p.prUrl}` : ''}` +
          `${p.flags.needsRestack ? '; needs restack' : ''}${p.flags.baseFailing ? '; a lower PR is failing' : ''}${p.flags.blocked ? `; blocked: ${p.flags.blocked}` : ''}${p.paused ? '; paused' : ''}`,
        ...findings].join('\n')
      }),
      ...Object.entries(t.integration).map(([repo, i]) => `Integration check, ${repo}: ${i.status}${i.sha ? ` on ${i.sha.slice(0, 8)}` : ''}` +
        `${i.conflict ? ` (${i.conflict.units.map((u) => localKeyOf(t, u)).join(' and ')} conflict in ${i.conflict.files.join(', ')})` : ''}` +
        `${i.evidence && i.status !== 'passing' ? `: ${i.evidence.split('\n')[0]}` : ''}`),
      `Checklist: ${Object.entries(checklist(t)).map(([k, v]) => `${k} ${v === true ? 'yes' : v === false ? 'no' : 'unknown'}`).join(', ')}`,
      'Waiting on the user:',
      ...cardsFor(t).filter((c) => c.kind !== 'feature').map((c) => `- ${c.title} [${c.actions.map((a) => a.id).join(', ')}]`),
      'Recent log:',
      ...t.log.slice(-12).map((e) => `- ${e.pr !== null ? `${localKeyOf(t, e.pr)} ` : ''}${e.who}: ${e.text}`),
    ]
    return lines.join('\n')
  }

  private ticketSummary(t: Ticket): string {
    const cut = (x: string, n: number): string => { const one = x.replace(/\s+/g, ' ').trim(); return one.length > n ? `${one.slice(0, n - 1)}…` : one }
    const cards = cardsFor(t).filter((c) => c.kind !== 'feature')
    const pct = t.prs.length ? Math.round(t.prs.reduce((n, p) => n + RANKS.indexOf(p.status), 0) / (t.prs.length * (RANKS.length - 1)) * 100) : 0
    const lines = [
      `${t.localKey} ${t.title} — ${t.phase} · ${pct} %${t.strategy ? ` · ${t.strategy}` : ''} · agents ${t.maxAgents}`,
      ...(t.phase === 'planning' && t.planErrors.length ? [`The planner is fixing ${t.planErrors.length} plan problem(s).`] : []),
      ...(built(t) ? ['Ready to push: every lane is reviewed and tested together.'] : []),
      ...(t.stall?.reasons?.length ? [`Stalled: ${cut(t.stall.reasons.join(' '), 300)}`] : []),
      ...(t.prs.length ? ['PRs (n title — status · head · flags · findings open/held · PR):'] : []),
      ...t.prs.map((p) => {
        const f = p.review?.findings ?? []
        const open = f.filter((x) => x.resolution === 'open' || x.resolution === 'fix-requested')
        const flags = [
          p.work !== 'idle' && p.work, p.reviewing && 'reviewing', p.flags.needsRestack && 'needs restack', p.paused && 'paused',
          p.flags.failing && 'failing', p.flags.baseFailing && 'base failing', p.flags.blocked && `blocked: ${cut(p.flags.blocked, 80)}`,
          waitingOn(t, p.index) !== null && `waits on ${localKeyOf(t, waitingOn(t, p.index)!)}`,
          p.followUp && 'follow-up', commentSummary(t, p.index),
        ].filter(Boolean).join(', ')
        const title = cut(t.plan?.prs.find((x) => x.index === p.index)?.title ?? '', 48)
        return `${p.index} ${title} — ${p.status} · ${(p.headSha ?? '-').slice(0, 8)}${flags ? ` · ${flags}` : ''}` +
          ` · ${open.length}/${open.filter((x) => x.holds).length}${p.prUrl ? ` · ${p.prUrl}` : ''}`
      }),
      ...Object.entries(t.integration).map(([repo, i]) => `Check ${repo}: ${i.status}${i.sha ? ` on ${i.sha.slice(0, 8)}` : ''}` +
        `${i.conflict ? ` (${i.conflict.units.map((u) => localKeyOf(t, u)).join(' and ')} conflict)` : ''}${i.evidence && i.status !== 'passing' ? `: ${cut(i.evidence, 160)}` : ''}`),
      `Checklist: ${Object.entries(checklist(t)).map(([k, v]) => `${k} ${v === true ? 'yes' : v === false ? 'no' : '?'}`).join(', ')}`,
      ...(cards.length ? ['Waiting on the user:', ...cards.map((c) => `- ${cut(c.title, 120)} [${c.actions.map((a) => a.id).join(', ')}]`)] : ['Nothing waits on the user.']),
      'Last log:',
      ...t.log.slice(-10).map((e) => `- ${e.pr !== null ? `${localKeyOf(t, e.pr)} ` : ''}${e.who}: ${cut(e.text, 200)}`),
      `One PR in full: ticket_status with pr (e.g. pr ${t.prs[0]?.index ?? 1}); everything: detail "full".`,
    ]
    return lines.join('\n')
  }

  /** One PR in full: what it is, where it stands, its findings, the calls made on it and its log. */
  private prStatus(t: Ticket, index: number): string {
    const p = prOf(t, index)
    if (!p) throw new ToolError(`${t.localKey} has no PR ${index}; its PRs: ${t.prs.map((x) => x.index).join(', ') || 'none yet'}`)
    const planned = t.plan?.prs.find((x) => x.index === index)
    const below = planned?.below != null ? localKeyOf(t, planned.below) : t.repos.find((r) => r.id === planned?.repo)?.baseBranch
    const findings = p.review?.findings ?? []
    return [
      `${localKeyOf(t, index)} ${planned?.title ?? ''} — ${p.status}${p.work !== 'idle' ? ` (${p.work})` : ''}${p.reviewing ? ' (being reviewed)' : ''}${p.paused ? ' (paused)' : ''}`,
      `Repo ${planned?.repo ?? '?'} · branch ${p.branch} · on ${below ?? '?'} · base ${(p.baseSha ?? '-').slice(0, 8)} · head ${(p.headSha ?? '-').slice(0, 8)}${p.pushedSha ? ` · pushed ${p.pushedSha.slice(0, 8)}` : ''}`,
      ...(p.worktree ? [`Worktree: ${p.worktree}`] : []),
      ...(p.prUrl ? [`PR: ${p.prUrl}`] : []),
      ...(p.flags.blocked ? [`Blocked: ${p.flags.blocked}`] : []),
      ...(p.restack ? [`Restack: from ${p.restack.from.slice(0, 8) || '(where it meets its base)'}, ${p.restack.approved ? 'on its way' : p.restack.deferred ? 'put off' : 'waiting for the user'}`] : []),
      ...(planned ? [`Scope: ${planned.scope}`, `Owns: ${planned.owns.join(', ')}`, `Tests: ${planned.tests.run.join('; ')}`] : []),
      ...(findings.length ? [`Findings (review round ${p.review!.round}):`, ...findings.map((f) =>
        `- ${f.id} [${f.severity}${f.holds ? ', holds' : ''}]${f.file ? ` ${f.file}${f.line ? `:${f.line}` : ''}` : ''} ${f.summary} — ${typeof f.resolution === 'string' ? f.resolution : JSON.stringify(f.resolution)}`)] : ['No findings.']),
      ...t.decisions.filter((d) => d.pr === index).map((d) => `Decided: ${d.decision} (${d.why})`),
      ...((t.comments ?? []).some((c) => c.pr === index) ? [`Review comments: ${commentSummary(t, index)}`, ...(t.comments ?? []).filter((c) => c.pr === index).map((c) =>
        `- #${c.id} ${c.author}${c.file ? ` ${c.file}${c.line ? `:${c.line}` : ''}` : ''}: ${c.text.replace(/\s+/g, ' ').slice(0, 160)} — ${c.status}` +
        `${c.by !== index ? ` (by ${localKeyOf(t, c.by)})` : ''}${c.commit ? ` in ${c.commit.slice(0, 8)}` : ''}${c.question ? `; asks: ${c.question}` : ''}`)] : []),
      'Log:',
      ...t.log.filter((e) => e.pr === index).slice(-40).map((e) => `- ${new Date(e.at).toISOString().slice(0, 16).replace('T', ' ')} ${e.who}: ${e.text}`),
    ].join('\n')
  }

  async ticketAction(args: Record<string, unknown>): Promise<string> {
    const t = this.find(String(args['ticket'] ?? ''))
    const action = String(args['action'] ?? '')
    const pr = typeof args['pr'] === 'number' ? args['pr'] : undefined
    // Cancel is typed, not just said: the orchestrator must have the user's own "cancel".
    if (action === 'cancel' && String(args['confirm'] ?? '').trim().toLowerCase() !== 'cancel') {
      throw new ToolError(`Cancelling is not undone. Tell the user what it does, and call again with confirm "cancel" only once they have said so:\n${cancelWarning(t)}`)
    }
    const text = action === 'cancel' ? 'cancel' : typeof args['text'] === 'string' ? args['text'] : undefined
    // approve: the strategy the user chose (and a final PR, for independent), as the plan card's picker sends it.
    const value = typeof args['value'] === 'number' ? args['value']
      : action === 'approve' && typeof args['strategy'] === 'string' ? `${args['strategy']}${args['combined'] === true ? ':combined' : ''}`
      : undefined
    // The user lets a PR edit a file another PR owns: tring's gate stops refusing it.
    if (action === 'lease') {
      const file = typeof args['file'] === 'string' ? args['file'].trim() : ''
      if (pr === undefined || !file) throw new ToolError('lease needs pr and file (repo-relative, e.g. app.ts)')
      const notice = await this.run(t.id, { type: 'lease', pr, path: file, why: text || 'the user, through the orchestrator' })
      if (notice) throw new ToolError(notice)
      return `${localKeyOf(t, pr)} may edit ${file} now, alongside its owner; it has been told.`
    }
    // A restack waiting without a card (put off with Later): restack it now all the same.
    if (action === 'restack' && pr !== undefined && !cardsFor(t).some((c) => c.kind === 'restack' && c.prIndex === pr)) {
      const notice = await this.run(t.id, { type: 'restackNow', pr })
      if (notice) throw new ToolError(notice)
      return `Restacking ${localKeyOf(t, pr)} now.`
    }
    // Retry on a check still marked running: its agent is gone or stuck, so it runs again from the start.
    if (action === 'retry' && typeof args['repo'] === 'string' && t.integration[args['repo']]?.status === 'running') {
      const repo = args['repo']
      await this.close(t.id, 'integrator', null, repo)
      const notice = await this.run(t.id, { type: 'restartCheck', repo, why: 'the user asked' })
      if (notice) throw new ToolError(notice)
      return `Running the ${repo} integration check again: a new merge and a new integrator.`
    }
    if (action === 'tell') {
      if (!text) throw new ToolError('tell needs text (and pr, or repo and files, to say which PR it is for)')
      const repo = typeof args['repo'] === 'string' ? args['repo'] : undefined
      const files = Array.isArray(args['files']) ? args['files'].filter((f): f is string => typeof f === 'string') : undefined
      const before = new Set(t.prs.map((p) => p.index))
      const wasDone = t.phase === 'done'
      const notice = await this.run(t.id, { type: 'tell', ...(pr !== undefined ? { pr } : {}), text, ...(repo ? { repo } : {}), ...(files?.length ? { files } : {}) })
      if (notice) throw new ToolError(notice)
      const now = this.d.store.get(t.id)!
      // A merged lane (or a done ticket): a follow-up PR on a branch of its own off the base.
      const made = now.prs.find((p) => !before.has(p.index) && p.followUp)
      if (made) {
        const repoOfIt = now.plan?.prs.find((x) => x.index === made.index)?.repo ?? '?'
        const base = now.repos.find((r) => r.id === repoOfIt)?.baseBranch ?? 'its base'
        return `${wasDone ? `Reopened ${now.localKey} for a follow-up, in its own tab. ` : ''}${localKeyOf(now, made.index)} is a follow-up PR in ${repoOfIt}` +
          `${made.followUp!.of !== null ? ` after ${localKeyOf(now, made.followUp!.of)}` : ''}: branch ${made.branch} off origin/${base}, in its own worktree. ` +
          `${made.coderConversation ? 'Its lane\'s agent is resumed for it, with the ticket\'s context. ' : ''}It is coded, reviewed and tested, then tring ` +
          `pushes it and opens its PR into ${base}; merging it is the user's. The ticket is done again once it merges.`
      }
      // Which PR it went to: the one the log names last.
      const to = [...now.log].reverse().find((l) => l.who === 'user' && l.pr !== null && (l.text === `asked for a change: ${text.trim()}` || l.text === `told: ${text.trim()}`))
      if (!to) return 'Passed on.'
      return to.text.startsWith('asked for a change')
        ? `Queued as a change to ${localKeyOf(now, to.pr!)}: its coder makes it, then it is tested, reviewed and restacked again.`
        : `Passed to ${localKeyOf(now, to.pr!)}; it gets it when it is next idle.`
    }
    // A planning question: the choice's letter, or the user's own words.
    if (action === 'answer' && pr === undefined) {
      const ask = cardsFor(t).find((c) => c.kind === 'ask')
      if (!ask || !text) throw new ToolError(ask ? 'answer needs text: a choice\'s letter, or the user\'s own answer' : 'no question is waiting; see ticket_status')
      const letter = text.trim().toUpperCase().replace(/[.)]$/, '')
      const id = ask.actions.some((a) => a.id === `pick:${letter}`) ? `pick:${letter}` : 'other'
      const notice = await this.run(t.id, { type: 'action', cardId: ask.id, action: id, ...(id === 'other' ? { text } : {}) })
      if (notice) throw new ToolError(notice)
      return `Answered; the planner gets it now.`
    }
    const cards = cardsFor(t)
    const byKind = (kind: string): typeof cards[number] | undefined =>
      cards.find((c) => c.kind === kind && (pr === undefined || c.prIndex === pr))
    // The ticket's one card for the built work: not any PR's.
    const built = cards.find((c) => c.kind === 'built')
    // Pushing is the built card's: every lane, or the lane a PR starts (with one lane, that is every lane).
    const push = (): [typeof cards[number] | undefined, string] => {
      const lane = built?.actions.some((a) => a.id === `push-stack:${pr}`)
      const one = built && !built.actions.some((a) => a.id.startsWith('push-stack:'))
      return [built && (pr === undefined || lane || one) ? built : undefined, pr !== undefined && lane ? `push-stack:${pr}` : 'push-all']
    }
    const pick: Record<string, () => [typeof cards[number] | undefined, string]> = {
      approve: () => [byKind('plan') ?? byKind('amendment'), 'approve'],
      revise: () => [byKind('plan'), 'revise'],
      cancel: () => [byKind('feature'), 'cancel'],
      agents: () => [byKind('plan') ?? cards[0], 'agents'],
      restack: () => [byKind('restack'), 'restack'],
      fix: () => [cards.find((c) => c.findingId === args['finding']), 'fix'],
      skip: () => [cards.find((c) => c.findingId === args['finding']), 'skip'],
      'fix-all': () => [byKind('review'), 'fix-all'],
      push,
      'push-stack': push,
      'open-final': () => [cards.find((c) => c.id.includes(':final:') && c.repo === args['repo']), 'open-final'],
      'push-single': () => [built, `push-single:${args['repo']}`],
      'merged-final': () => [cards[0], `merged-final:${args['repo']}`],
      merged: () => [cards[0], `merged:${pr}`],
      resume: () => [cards[0], `resume:${pr}`],
      answer: () => [byKind('blocked'), 'answer'],
      change: () => [built ?? cards.find((c) => c.kind === 'pushed'), 'change'],
      enough: () => [byKind('ask'), 'enough'],
      fresh: () => [byKind('blocked'), 'fresh'],
      pause: () => [byKind('blocked'), 'pause'],
      route: () => [cards.find((c) => c.kind === 'integration' && c.actions.some((a) => a.id === `route:${pr}`)), `route:${pr}`],
      retry: () => [cards.find((c) => c.kind === 'integration' && c.repo === args['repo']), 'retry'],
      accept: () => [cards.find((c) => c.kind === 'integration' && c.repo === args['repo']), 'accept'],
      // A review comment the agent asked the user about: fix it, answer it (text), or leave it.
      ...Object.fromEntries(['comment-fix', 'comment-reply', 'comment-leave'].map((a) => [a, (): [typeof cards[number] | undefined, string] =>
        [cards.find((c) => c.kind === 'comment' && c.id.endsWith(`:comment:${args['comment']}`)), `${a}:${args['comment']}`]])),
    }
    // Push as a manual override: tring pushes what is ready even without a built card.
    if ((action === 'push' || action === 'push-stack') && !built) {
      const notice = await this.run(t.id, { type: 'pushNow', ...(pr !== undefined ? { pr } : {}) })
      if (notice) throw new ToolError(notice)
      return `Pushing ${pr !== undefined ? `the lane from ${localKeyOf(t, pr)}` : 'every lane that is ready'} of ${t.localKey}.`
    }
    const chosen = pick[action]?.()
    if (!chosen) throw new ToolError(`unknown action ${action}`)
    const [card, id] = chosen
    if (!card) throw new ToolError(`nothing to ${action}${pr !== undefined ? ` for ${localKeyOf(t, pr)}` : ''} right now; see ticket_status`)
    const notice = await this.run(t.id, { type: 'action', cardId: card.id, action: id, ...(text ? { text } : {}), ...(value !== undefined ? { value } : {}) })
    if (notice) throw new ToolError(notice)
    return `Done: ${action}${pr !== undefined ? ` ${localKeyOf(t, pr)}` : ''} on ${t.localKey}.`
  }

/** Every ticket's cards, as inbox items (Inbox.syncWorkflow keeps the inbox to these), less the ones the user dismissed. */
  cardItems(): InboxItem[] {
    return this.d.store.list().filter((t) => !t.archived).flatMap((t) => cardsFor(t)
      .filter((c) => t.dismissed?.[c.id] !== cardFingerprint(c)).map((c): InboxItem => ({
      id: c.id,
      sessionId: '',
      kind: c.kind === 'feature' ? 'feature' : 'workflow',
      createdAt: 0,
      ticketId: t.id,
      title: c.title,
      message: c.body,
      actions: c.actions,
      ...(c.prIndex !== undefined ? { prIndex: c.prIndex } : {}),
    })))
  }

  /**
   * The user dismissed a ticket's card from the orchestrator: it is left out
   * of the inbox from now on, across restarts (tickets.json), until it says
   * something new. Nothing is approved, answered, skipped or cancelled: the
   * engine never hears of it, and the ticket stays exactly where it was.
   */
  async dismiss(ticketId: string, cardId: string): Promise<string | null> {
    const t = this.d.store.get(ticketId)
    const card = t && cardsFor(t).find((c) => c.id === cardId)
    if (!t || !card) return 'that card is gone already'
    const live = new Set(cardsFor(t).map((c) => c.id))
    await this.d.store.update(ticketId, (x) => {
      // Only cards that are still there: one that went away for good is not remembered.
      x.dismissed = { ...Object.fromEntries(Object.entries(x.dismissed ?? {}).filter(([id]) => live.has(id))), [cardId]: cardFingerprint(card) }
    })
    this.d.onChange?.()
    return null
  }

  /** A card button pressed in the inbox. */
  act(ticketId: string, cardId: string, action: string, text?: string, value?: number | string): Promise<string | null> {
    return this.run(ticketId, { type: 'action', cardId, action, ...(text ? { text } : {}), ...(value !== undefined ? { value } : {}) })
  }
}

/**
 * Why a shell command's `git push` is not just a push of `branch` to origin,
 * or null when every push in it is. Run from the worktree (no -C), to origin,
 * of HEAD or the branch itself; --force-with-lease is how a rebased branch
 * goes up, never a bare --force, and nothing that pushes more than it.
 */
export function ownBranchPush(command: string, branch: string): string | null {
  const PUSHES = new RegExp(`${GIT_PUSH}([^;&|\\n]*)`, 'g')
  const ALLOWED = new Set(['-u', '--set-upstream', '-q', '--quiet', '-v', '--verbose', '--force-with-lease', '--no-verify', '--progress'])
  const words = (s: string): string[] => (s.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ''))
  let any = false
  for (const m of command.matchAll(PUSHES)) {
    any = true
    if (/(^|\s)(-C|--git-dir|--work-tree)\b/.test(m[1]!)) return 'Push from your worktree, without -C or --git-dir.'
    const args = words(m[2]!)
    const flags = args.filter((a) => a.startsWith('-'))
    const bad = flags.find((f) => !ALLOWED.has(f) && !f.startsWith('--force-with-lease='))
    if (bad) return `${bad} is not allowed here.`
    const [remote, ...refs] = args.filter((a) => !a.startsWith('-'))
    if (remote !== undefined && remote !== 'origin') return `Push to origin, not ${remote}.`
    // A bare push goes where the branch tracks, which for a branch made from origin/develop can be develop.
    if (!refs.length) return 'Name what you push: a bare git push goes where your branch tracks, which may be the base branch.'
    const mine = (r: string): boolean => {
      const [src, dst] = r.includes(':') ? r.split(':') as [string, string] : [r, r === 'HEAD' ? branch : r]
      return (src === 'HEAD' || src === branch) && (dst === branch || dst === `refs/heads/${branch}`)
    }
    const other = refs.find((r) => !mine(r))
    if (other !== undefined) return `${other} is not your branch.`
  }
  return any ? null : 'That is not a git push this gate can read.'
}

/**
 * Why a shell command would take a coder off its own branch, or null. It
 * never creates or switches to another branch, and never checks out the
 * base or another of the main lines (develop, main, master, origin/…).
 * A file checkout (`git checkout -- f`, `git checkout <sha> -- f`) is fine,
 * and so is anything this cannot read as a branch.
 */
export function leavesBranch(command: string, branch: string, base: string): string | null {
  const MOVES = /\bgit((?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--[\w-]+(?:=\S+)?))*)\s+(switch|checkout)\b([^;&|\n]*)/g
  const MAIN = new Set(['develop', 'main', 'master', base])
  const stay = `Stay on your branch, ${branch}: never develop, main or another branch, and no new branches.`
  for (const m of command.matchAll(MOVES)) {
    const args = (m[3]!.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ''))
    if (m[2] === 'checkout' && args.includes('--')) continue
    if (args.some((a) => ['-b', '-B', '-c', '-C', '--create', '--force-create', '--orphan', '--detach', '-d'].includes(a))) return stay
    const target = args.find((a) => !a.startsWith('-'))
    if (target === undefined || target === branch) continue
    if (m[2] === 'switch' || MAIN.has(target) || /^(origin|upstream)\/|^refs\//.test(target)) return stay
  }
  return null
}

/** A path for any shell's command line: double quotes, refused if it holds what a shell would expand. */
function quoted(p: string): string {
  if (/["`$%]/.test(p)) throw new Error(`cannot hand ${p} to a shell safely; move tring's config directory`)
  return `"${p}"`
}

/**
 * A tile's own `--settings`: tring's hook on edits and shell commands (the
 * ownership and push gates), the plan's approved test commands allowed, and
 * for a planner or reviewer no editing at all.
 */
/**
 * --model and --effort for a role, as Settings give them. The model was
 * checked against MODEL_NAME when it was saved and is checked again here,
 * since it is typed into a shell.
 */
export function modelFlags(m: RoleModel | undefined): string {
  if (!m) return ''
  const model = m.model && MODEL_NAME.test(m.model) ? ` --model ${m.model}` : ''
  const effort = m.effort && EFFORTS.includes(m.effort) ? ` --effort ${m.effort}` : ''
  return model + effort
}

export function tileSettings(t: Ticket, role: Role, pr: number | null, hook: string, repo?: string): Record<string, unknown> {
  const planned = pr !== null ? t.plan?.prs.find((x) => x.index === pr) : undefined
  const commands = role === 'planner' ? [] : role === 'integrator' ? repoTests(t, repo ?? '') : planned?.tests.run ?? []
  // A coder commits as it goes and may push its own branch: allowed outright,
  // so Claude Code's auto mode does not refuse them. tring's PreToolUse hook
  // runs first, and still refuses a push that is not of its own branch.
  const git = role === 'coder' ? ['Bash(git add:*)', 'Bash(git commit:*)'] : []
  const allow = [...commands.map((c) => `Bash(${c})`), ...git]
  return {
    permissions: {
      allow,
      ...(role === 'coder' ? {} : { deny: ['Edit', 'Write', 'NotebookEdit'] }),
    },
    hooks: {
      PreToolUse: [{
        matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell',
        hooks: [{ type: 'command', command: `${hook} PreToolUse`, timeout: 15 }],
      }],
    },
  }
}

/**
 * A ticket tab's name: "<local key> <title>", cut to TAB_NAME_MAX at a word,
 * never ending in a space, an open bracket or punctuation, and with no "/"
 * (a tile's ref is "<project>/<slot>"). A name another tab has gets " 2",
 * " 3"…, since tabs are found by name. "CHV-2864 Implement Device Driver
 * Monitoring (System…)" is "CHV-2864 Implement Device Driver Monitoring".
 */
export function ticketTabName(localKey: string, title: string, taken: string[]): string {
  const full = `${localKey} ${title}`.replace(/\//g, '-').replace(/\s+/g, ' ').trim()
  const tidy = (s: string): string => s.replace(/[\s([{\-–—:;,.]+$/u, '')
  const cut = (max: number): string => {
    if (full.length <= max) return full
    // Whole characters only: an emoji cut in half is not a name.
    let head = ''
    for (const ch of full) { if (head.length + ch.length > max) break; head += ch }
    const atWord = head.lastIndexOf(' ', max)
    return tidy(atWord > localKey.length ? head.slice(0, atWord) : head) || localKey
  }
  const used = new Set(taken.map((n) => n.trim().toLowerCase()))
  let name = cut(TAB_NAME_MAX)
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${cut(TAB_NAME_MAX - String(n).length - 1)} ${n}`
  return name
}

/** A lane's PR description: its scope, what was decided, its tests and its review, and who wrote it. */
export function prBody(t: Ticket, pr: StackPr): string {
  const p = t.plan?.prs.find((x) => x.index === pr.index)
  const findings = (pr.review?.findings ?? []).filter((f) => !f.holds || f.resolution !== 'open')
  const decided = t.decisions.filter((d) => d.pr === pr.index)
  const below = p?.below != null ? t.prs.find((x) => x.index === p.below) : undefined
  return [
    p?.scope ?? '',
    '',
    `Part of ${t.key ?? t.localKey} ${t.title} (${localKeyOf(t, pr.index)}).${below ? ` Stacked on ${localKeyOf(t, below.index)} (\`${below.branch}\`).` : ''}`,
    ...(p?.acceptance.length ? ['', '## Acceptance criteria', '', ...p.acceptance.map((a) => `- ${a}`)] : []),
    ...(decided.length ? ['', '## Decisions made while building', '', ...decided.map((d) => `- ${d.decision} (${d.why})`)] : []),
    ...(p ? ['', '## Tests', '', ...p.tests.add.map((f) => `- Added \`${f}\``), ...p.tests.run.map((c) => `- Passes \`${c}\``)] : []),
    ...(findings.length ? ['', `## Review (round ${pr.review!.round})`, '', ...findings.map((f) => `- [${f.severity}] ${f.summary}${typeof f.resolution === 'string' ? ` (${f.resolution})` : ''}`)] : []),
    '', '🤖 Generated with [Claude Code](https://claude.com/claude-code)',
  ].join('\n')
}

/** tring's look at a new worktree: the quirks handoff.ts can tell from its files. */
function lookAtWorktree(root: string, worktree: string): string[] {
  let scripts: Record<string, string> | null = null
  try {
    const pkg = JSON.parse(readFileSync(path.join(worktree, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }
    scripts = Object.fromEntries(Object.entries(pkg.scripts ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string'))
  } catch {
    scripts = null
  }
  return detectQuirks({
    platform: process.platform, scripts, root,
    worktreeHasModules: existsSync(path.join(worktree, 'node_modules')), rootHasModules: existsSync(path.join(root, 'node_modules')),
  })
}

/** What a card says, so a dismissed one shows again when it says something else (Ticket.dismissed). */
export function cardFingerprint(c: { title: string; body: string; actions: ReadonlyArray<{ id: string }> }): string {
  const text = JSON.stringify([c.title, c.body, c.actions.map((a) => a.id)])
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0
  return h.toString(36)
}
