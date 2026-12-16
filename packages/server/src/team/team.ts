import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { InboxAction, InboxItem, ProjectInfo, SessionInfo } from '@tring/shared/protocol'
import type { Actor, AgentView, TeamState, TileRef, Workspace, WorkspaceGit, WorkspaceRemoval, WorkspaceView } from '@tring/shared/team'
import { rosterRoles } from '@tring/shared/workflow'
import { asksUser, handBackDelay } from '../hand-back.ts'
import type { HookPayload, Timers } from '../inbox.ts'
import { agentViews, transcriptModel, type AgentInput } from './agents.ts'
import { apply as applyOp, MENTION, onUnfinishedWork, type ApplyResult, type BoardOp, type BoardState } from './board.ts'
import { discover, summarize, type Found, type TicketInput, type TilePlace } from './discover.ts'
import { teamPlace, workspaceGit, type GitTarget } from './git.ts'
import { EDIT_TOOLS, readTranscript, transcriptOpening } from '../transcript.ts'
import { ErrorWatch, type ErrorLine, type ErrorTick } from './errors.ts'
import { STALL_CARD, STALL_CHECK_MS, stallOf, StallWatch, type Stall } from './stall.ts'
import { findMember, memberLabel, memberBusy } from './roster.ts'
import type { TeamStore } from './store.ts'

/**
 * The Super-Orchestrator service: the board (store.ts) plus everything the
 * running system reports about it, as one TeamState.
 *
 * Recomputed shortly after anything it reads changes — tabs, a tile's
 * status, the inbox, a ticket, git, the board — and broadcast only while
 * Settings → Workflow → Super-Orchestrator is on. Off means off: no state but
 * a single `enabled: false` when it is switched off, every op refused, no
 * cards, no git reads.
 */

/**
 * Something to type into a tile, the orchestrator agent or the team lead when
 * it is next idle. The team's news goes to the lead (`lead`), the
 * orchestrator's background conversation, never into the user's own.
 */
export interface Delivery {
  to: { kind: 'tile'; sessionId: string | null; tile: TileRef | null } | { kind: 'orchestrator' } | { kind: 'lead' }
  text: string
  /** `prompt`: what became of a prompt send_prompt only queued (orchestrator-tools.ts notify). */
  why: 'mention' | 'assignment' | 'decision' | 'plan' | 'wake' | 'prompt'
  workspaceId: string
  taskId: string | null
  /** A decision's answer: Team.delivered(decisionId) once it is typed. */
  decisionId?: string
  /** A newer delivery with the same key takes the place of one still queued (an agent's latest news, not all of it). */
  replaces?: string
}

/**
 * Where deliveries go. deliver.ts queues them per tile and types each when
 * the tile is free (US-005); until then they go nowhere.
 */
export interface DeliveryQueue {
  enqueue(d: Delivery): void
}

export const noDelivery: DeliveryQueue = { enqueue() {} }

/** The slice of a Session the service reads. */
export interface TeamSession {
  id: string
  projectId: string
  slot: number
  name: string | null
  claude: { id: string } | null
  agentCwd: string | null
  cwd: string
  promptedAt: number
  stoppedAt: number
  lastError?: string | null
  transcript: string | null
  info(): SessionInfo
}

export interface TeamDeps {
  store: TeamStore
  settings(): { superOrchestrator: boolean; maxAgents: number; notifyTeamFinished?: boolean; teamRoster?: string }
  projects(): ProjectInfo[]
  session(id: string): TeamSession | undefined
  inbox: { list(): InboxItem[]; syncTeam(items: InboxItem[], announce?: boolean): void }
  tickets(): TicketInput[]
  broadcast(state: TeamState): void
  deliver?: DeliveryQueue
  /** The team lead is on, so a team agent's news has someone to go to; absent, it is. */
  orchestratorUp?(): boolean
  /**
   * The team lead, for when it is not up: why, in words for the user (null
   * while it is up), and turning it on (and the orchestrator agent it follows):
   * resolves to why it could not, or null.
   */
  lead?: { down(): string | null; start(): Promise<string | null> }
  /** The user's own orchestrator conversation is taking prompts: where a plan approval goes while the lead is down. */
  agentUp?(): boolean
  /**
   * Starts a task of an approved plan as assign_task would (team/orchestrate.ts
   * TeamFlow.startTask): a tile in the workspace's worktree with its role brief.
   * Resolves to what was done; rejects with why it could not.
   */
  startTask?(workspaceId: string, taskKey: string): Promise<string>
  place?(dir: string): Promise<TilePlace | null>
  model?(transcript: string): Promise<string | null>
  /** A conversation's first prompt and title, for its ticket key. */
  opening?(transcript: string): Promise<{ title: string | null; prompt: string | null } | null>
  /** The files a conversation has edited, for the worktree its agent really works in. */
  edits?(transcript: string): Promise<string[]>
  now?(): number
  newId?(): string
  timers?: Timers
  debounceMs?: number
  /** How often every tile's git place is read again. */
  gitMs?: number
  /** The stall watchdog's timing (stall.ts); its defaults otherwise. */
  stall?: { debounceMs?: number; escalateMs?: number; rewakeMs?: readonly number[]; graceMs?: number; checkMs?: number }
  /** How long the orchestrator has with an exited agent before the user is shown it (errors.ts). */
  errors?: { graceMs?: number }
  /** How long a workspace's news is gathered before it goes as one wake (WAKE_MS). */
  wakeMs?: number
  /** The tiles a tab not opened since the restart will reopen (ProjectManager.asleep): no process, no session yet. */
  asleep?(projectId: string): Array<{ slot: number; name: string | null; claude?: { id: string } | null }>
  /** Closes what deleting a workspace closes (team/remove.ts). Absent: nothing is closed. */
  close?(removal: WorkspaceRemoval): Promise<void>
}

const realTimers: Timers = {
  set: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t },
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
}

/** Every refusal while Settings → Workflow → Super-Orchestrator is off. */
export const TEAM_OFF = 'The Super-Orchestrator is off (Settings → Workflow).'
const USER: Actor = { kind: 'user', label: 'you' }
const SYSTEM: Actor = { kind: 'system', label: 'tring' }
/** Comments and activity sent to screens; team.json keeps more. */
const SENT_COMMENTS = 500
const SENT_ACTIVITY = 500

/** A workspace's news is gathered this long, then goes as one wake with the board as it is then. */
export const WAKE_MS = 30_000
/** The newest events a wake lists; older ones in the same window are dropped. */
const MAX_WAKE_EVENTS = 6

/** Ops that change nothing a wake is about: the orchestrator's taking them is no reason to forget news. */
const QUIET_OPS: ReadonlySet<string> = new Set(['logActivity', 'comment', 'addNote', 'requestDecision', 'markDelivered', 'noteClaude', 'spawnedTile'])

/** What the orchestrator acts on in a workspace, to tell news from a turn that changed nothing. */
interface BoardSig {
  /** Each task's key and column, and whether it waits unassigned in the backlog. */
  tasks: string
  /** Under the agent limit with unassigned backlog: a place to fill. */
  free: boolean
  /** Agents whose error needs someone. */
  errors: string
}

export const DECISION_CARD = 'team-decision:'
export const PLAN_CARD = 'team-plan:'
/** An approved plan that no one is there to assign, said at once rather than when the stall watch notices. */
export const LEAD_OFF_CARD = 'team-lead-off:'
/** A team whose every task is done, said once as a card. */
export const DONE_CARD = 'team-done:'
const LEAD: Actor = { kind: 'orchestrator', label: 'team lead' }

export class Team {
  private timer: unknown = null
  private gitTimer: ReturnType<typeof setInterval> | null = null
  private stallTimer: ReturnType<typeof setInterval> | null = null
  private readonly stallWatch: StallWatch
  private readonly errorWatch: ErrorWatch
  /** What the last look at agents' errors left to log, once the state is out. */
  private errorLines: ErrorLine[] = []
  /** Stalled workspaces whose stall is the user's card now, with what it says. */
  private stallCards = new Map<string, { name: string; stall: Stall }>()
  private current: TeamState | null = null
  private sent: string | null = null
  private wasOn = false
  private synced = false
  /** Something changed since `current` was computed. */
  private stale = true
  private found: Found[] = []
  private agents: AgentView[] = []
  private readonly places = new Map<string, TilePlace | null>()
  private readonly looking = new Set<string>()
  private readonly branches = new Map<string, string | null>()
  private readonly models = new Map<string, string | null>()
  private readonly openings = new Map<string, { title: string | null; prompt: string | null } | null>()
  /**
   * Per tile: how many files its agent has edited in each folder, from its
   * Edit/Write hooks, seeded once from its transcript (`seeded`). Hooks, not
   * the transcript every refresh: a busy agent's transcript is megabytes.
   */
  private readonly edited = new Map<string, Map<string, number>>()
  private readonly seeded = new Set<string>()
  private readonly now: () => number
  private readonly newId: () => string
  private readonly timers: Timers
  private readonly deliver: DeliveryQueue
  /** Wakes gathering their window, per workspace: what happened, newest last. */
  private readonly waking = new Map<string, { events: string[]; taskId: string | null; actionable: boolean; timer: unknown }>()
  /** Per workspace, the board as the orchestrator last heard of it. */
  private readonly heard = new Map<string, BoardSig>()
  /** The workspace whose news was last typed into the team lead: where its reply goes. */
  private leadOn: string | null = null
  /** Workspaces seen with unfinished tasks in this run, and those since all done (their card, until dismissed). */
  private readonly unfinished = new Set<string>()
  private readonly doneCards = new Map<string, { name: string; total: number; at: number }>()
  /** Members whose task went done, waiting for their agent to be idle to take their next planned task: "<workspace id>\n<member id>". */
  private readonly handoffs = new Set<string>()
  /** Approved plans with no team lead to assign them, by workspace: until it is on, the work moves, or the card is put away. */
  private readonly leadOffCards = new Map<string, { name: string; at: number }>()

  constructor(private readonly d: TeamDeps) {
    this.now = d.now ?? Date.now
    this.newId = d.newId ?? randomUUID
    this.timers = d.timers ?? realTimers
    this.deliver = d.deliver ?? noDelivery
    this.stallWatch = new StallWatch(d.stall ?? {})
    this.errorWatch = new ErrorWatch(d.errors ?? {})
  }

  get enabled(): boolean {
    return this.d.settings().superOrchestrator
  }

  /** Reads every tile's git place every `gitMs` while on. */
  start(): void {
    this.gitTimer ??= setInterval(() => { void this.refreshGit() }, this.d.gitMs ?? 10_000)
    this.gitTimer.unref?.()
    // A stall is time passing with nothing changing, so the watch also looks on a clock.
    this.stallTimer ??= setInterval(() => this.changed(), this.d.stall?.checkMs ?? STALL_CHECK_MS)
    this.stallTimer.unref?.()
    this.changed()
  }

  stop(): void {
    if (this.gitTimer) clearInterval(this.gitTimer)
    this.gitTimer = null
    if (this.stallTimer) clearInterval(this.stallTimer)
    this.stallTimer = null
    if (this.timer !== null) this.timers.clear(this.timer)
    this.timer = null
    for (const p of this.waking.values()) this.timers.clear(p.timer)
    this.waking.clear()
  }

  /** Something it reads changed: recomputed and broadcast shortly, once per burst. */
  changed(): void {
    this.stale = true
    if (this.timer !== null) return
    this.timer = this.timers.set(() => { this.timer = null; this.publish() }, this.d.debounceMs ?? 100)
  }

  /** The state as it stands now (a screen that just connected, a tool); null while off. */
  state(): TeamState | null {
    if (!this.enabled) return null
    return this.current && !this.stale ? this.current : this.compute()
  }

  /** The board as stored (for the team tools). */
  board(): BoardState {
    return this.d.store.get()
  }

  /** A user's op from a screen, or a tool's. Refused while off. */
  apply(op: BoardOp, actor: Actor): { error?: string; id?: string } {
    const r = this.run(op, actor)
    return r.error ? { error: r.error } : r.id ? { id: r.id } : {}
  }

  /** As apply, with the new state and its events. `deliver: false` queues nothing (the caller types it itself). */
  run(op: BoardOp, actor: Actor, opts: { deliver?: boolean } = {}): ApplyResult {
    const board = this.d.store.get()
    if (!this.enabled) return { state: board, events: [], error: TEAM_OFF }
    if (op.op === 'dismissError') return this.dismissError(op.sessionId, actor)
    const outsider = this.outsider(op, actor)
    if (outsider) return { state: board, events: [], error: outsider }
    const removal = op.op === 'deleteWorkspace' ? this.removal(op.workspaceId) : null
    const busy = removal?.tiles.filter((t) => t.busy) ?? []
    if (op.op === 'deleteWorkspace' && busy.length && op.busyOk !== true) {
      const names = busy.map((t) => t.name ?? `slot ${t.slot}`).join(', ')
      return { state: board, events: [], error: `${names} ${busy.length === 1 ? 'is' : 'are'} still at work: confirm stopping ${busy.length === 1 ? 'it' : 'them'} to delete the workspace` }
    }
    const found = new Map(this.found.map((f) => [f.workspace.id, f.workspace]))
    const r = applyOp(board, op, actor, this.now(), this.newId, {
      tile: (id) => this.tileOf(id),
      discovered: (id) => found.get(id) ?? null,
      maxAgents: this.d.settings().maxAgents,
      rosterRoles: rosterRoles(this.d.settings().teamRoster ?? ''),
      gone: (tile) => this.gone(tile),
      member: (workspaceId, sessionId) => this.memberOf(workspaceId, sessionId),
    })
    if (r.error) return r
    this.d.store.set(r.state)
    if (removal) this.removed(removal, actor)
    // Its own change is not news to it: a turn that ends on it wakes no one.
    if (actor.kind === 'orchestrator' && !QUIET_OPS.has(op.op)) {
      for (const id of new Set(r.events.map((e) => e.workspaceId))) if (id && !this.waking.has(id)) this.heard.set(id, this.boardSig(id))
    }
    if (opts.deliver !== false) this.afterApply(op, r, actor)
    this.changed()
    return r
  }

  /** A button on a decision or plan card (`action` message). Resolves to why nothing happened, or null. */
  async act(itemId: string, actionId: string, text?: string): Promise<string | null> {
    if (!this.enabled) return TEAM_OFF
    if (itemId.startsWith(DECISION_CARD)) {
      const id = itemId.slice(DECISION_CARD.length)
      const x = this.d.store.get().decisions.find((y) => y.id === id)
      if (!x || x.status !== 'open') return 'that decision is settled already'
      const option = /^option:(\d+)$/.exec(actionId)
      const answer = option ? x.options[Number(option[1])] : actionId === 'answer' ? text?.trim() : undefined
      if (!answer) return actionId === 'answer' ? 'write an answer first' : 'unknown choice'
      return this.run({ op: 'answerDecision', decisionId: x.id, answer }, USER).error ?? null
    }
    if (itemId.startsWith(PLAN_CARD)) {
      const workspaceId = itemId.slice(PLAN_CARD.length)
      if (actionId === 'approve') return this.run({ op: 'approvePlan', workspaceId }, USER).error ?? null
      if (actionId === 'change') {
        const want = text?.trim()
        if (!want) return 'say what to change first'
        const w = this.d.store.get().workspaces.find((x) => x.id === workspaceId)
        if (!w || w.phase !== 'awaiting-approval') return 'that plan is not waiting for approval'
        const err = this.run({ op: 'updateWorkspace', workspaceId, phase: 'planning' }, USER).error ??
          this.run({ op: 'comment', workspaceId, taskId: null, text: `@orchestrator Change the plan: ${want}` }, USER).error
        return err ?? null
      }
      return 'unknown action'
    }
    if (itemId.startsWith(LEAD_OFF_CARD)) {
      const id = itemId.slice(LEAD_OFF_CARD.length)
      if (actionId === 'lead-on') return this.turnOnLead(id)
      if (actionId !== 'dismiss') return 'unknown action'
      if (this.leadOffCards.delete(id)) this.changed()
      return null
    }
    if (itemId.startsWith(DONE_CARD)) {
      if (actionId !== 'dismiss') return 'unknown action'
      if (this.doneCards.delete(itemId.slice(DONE_CARD.length))) this.changed()
      return null
    }
    if (itemId.startsWith(STALL_CARD)) {
      if (actionId === 'lead-on') return this.turnOnLead(itemId.slice(STALL_CARD.length))
      if (actionId !== 'dismiss') return 'unknown action'
      if (this.stallWatch.dismiss(itemId.slice(STALL_CARD.length))) this.changed()
      return null
    }
    return 'not a Super-Orchestrator card'
  }

  /** deliver.ts typed a decision's answer into the asking tile. */
  delivered(decisionId: string): void {
    this.run({ op: 'markDelivered', decisionId }, SYSTEM)
  }

  /** deliver.ts typed this into its target: the team lead's next reply is about this workspace. */
  typed(d: Delivery): void {
    if (d.to.kind === 'lead' && d.workspaceId) this.leadOn = d.workspaceId
  }

  /**
   * The team lead ended a turn: its first line goes into the Activity of the
   * workspace it was last told about, the team's own lane. Nothing of it
   * reaches the user's conversation.
   */
  leadSaid(text: string): void {
    const w = this.leadOn
    const first = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean)
    if (!w || !first || !this.enabled) return
    this.run({ op: 'logActivity', workspaceId: w, kind: 'note', text: `team lead: ${cut(first, 300)}` }, LEAD)
  }

  /**
   * Every hook event from a tile: a `git commit` it ran becomes activity in
   * its workspace, and anything that may have moved it in git (a session
   * starting, a checkout) has its place read again.
   */
  onHook(sessionId: string, event: string, payload?: HookPayload): void {
    if (!this.enabled) return
    const s = this.d.session(sessionId)
    if (!s) return
    const command = payload?.tool_name === 'Bash' && typeof payload.tool_input?.['command'] === 'string'
      ? payload.tool_input['command'] as string : ''
    if (event === 'PostToolUse' && /\bgit\b[^;&|\n]*\scommit\b/.test(command)) {
      const msg = /\s-m\s+(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(command)
      const subject = (msg?.[1] ?? msg?.[2] ?? msg?.[3] ?? '').split('\n')[0]!.trim()
      const workspaceId = this.workspaceOf(sessionId)
      if (workspaceId) {
        const actor = this.agentActor(s)
        this.run({
          op: 'logActivity', workspaceId, kind: 'commit', sessionId,
          text: `${actor.label} committed${subject ? `: ${subject}` : ''}`,
        }, actor)
      }
    }
    if (event === 'SessionStart' || (event === 'PostToolUse' && /\bgit\b/.test(command))) void this.lookup(s.agentCwd ?? s.cwd, true)
    // Its conversation, now known, is how its seat and tasks know it after a resume in place (roster.ts memberOfTile).
    const conv = event === 'SessionStart' ? payload?.session_id : undefined
    if (conv && this.d.store.get().workspaces.some((w) => w.roster?.some((m) => m.tile?.sessionId === sessionId && !m.tile.claude) ||
      w.spawned?.some((t) => t.sessionId === sessionId && t.claude !== conv))) {
      this.run({ op: 'noteClaude', sessionId, claude: conv }, SYSTEM)
    }
    if (event === 'Stop') this.finished(s, payload ?? {})
    if (event === 'PostToolUse' && EDIT_TOOLS.has(payload?.tool_name ?? '')) {
      const f = payload?.tool_input?.['file_path'] ?? payload?.tool_input?.['notebook_path']
      if (typeof f === 'string') this.countEdits(sessionId, [f])
    }
    this.changed()
  }

  /**
   * A team agent's turn ends with routine news, not a question for you: the
   * end of its turn goes to the orchestrator and the workspace's activity, and
   * no "finished" card is left in your inbox (hook-route.ts). Unless you asked
   * for those cards, or there is no orchestrator to take it.
   */
  teamAgent(sessionId: string): boolean {
    if (!this.enabled || this.d.settings().notifyTeamFinished === true || !this.orchestratorUp()) return false
    return this.member(sessionId) !== null
  }

  /** A tile with a role or a task in a workspace: one of a team's agents, with its workspace. */
  private member(sessionId: string): { agent: AgentView; workspaceId: string } | null {
    if (!this.current || this.stale) this.compute()
    const a = this.agents.find((x) => x.sessionId === sessionId)
    return a?.workspaceId && (a.role || a.taskIds.length) ? { agent: a, workspaceId: a.workspaceId } : null
  }

  private orchestratorUp(): boolean {
    return this.d.orchestratorUp?.() ?? true
  }

  /** A team agent's Stop that hands back (not one paused on its own background work): activity, and the orchestrator woken. */
  private finished(s: TeamSession, payload: HookPayload): void {
    const said = payload.last_assistant_message?.trim() ?? ''
    if (!said || handBackDelay(payload, said) === null) return
    const m = this.member(s.id)
    if (!m) return
    const actor = this.agentActor(s)
    const tasks = this.d.store.get().tasks.filter((t) => m.agent.taskIds.includes(t.id))
    const on = tasks.length ? ` on ${tasks.map((t) => `${t.key} (${t.column})`).join(', ')}` : ''
    const first = said.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? ''
    this.run({ op: 'logActivity', workspaceId: m.workspaceId, kind: 'agent-stopped', sessionId: s.id, text: `${actor.label} finished a turn${on}: ${cut(first, 200)}` }, actor)
    const asks = asksUser(said)
    // A turn is news only when it moved the board or ends asking something: acknowledgements are not.
    this.wake(m.workspaceId, tasks[0]?.id ?? null,
      `${actor.label} finished a turn${on}.${asks ? ' It ends with a question: answer it with a comment, or request_decision if only the user can.' : ''} It said: "${cut(said.replace(/\s+/g, ' '), 600)}"`,
      asks)
  }

  /**
   * What deleting a workspace closes: the agent tiles it started and, when
   * nothing else is left in it, the tab started for it. Null for no such
   * workspace or while off.
   */
  removal(workspaceId: string): WorkspaceRemoval | null {
    if (!this.enabled) return null
    if (!this.current || this.stale) this.compute()
    return this.current?.workspaces.find((w) => w.id === workspaceId)?.removal ?? null
  }

  /**
   * A workspace was deleted: its tiles are closed and its tab removed
   * (team/remove.ts), and each conversation is said in the Activity, so the
   * user can resume it. Worktrees and branches stay as they are.
   */
  private removed(removal: WorkspaceRemoval, actor: Actor): void {
    if (!this.d.close || (!removal.tiles.length && !removal.tab)) return
    const n = removal.tiles.length
    const tiles = removal.tiles.map((t) => `${t.name ?? `slot ${t.slot}`}${t.claude ? ` (conversation ${t.claude})` : ''}`)
    const text = [
      n ? `closed ${n} agent tile${n === 1 ? '' : 's'}: ${tiles.join(', ')}` : '',
      removal.tab ? `removed its tab ${removal.tab.name}` : removal.kept ? `its tab stays: ${removal.kept} other tile${removal.kept === 1 ? '' : 's'} in it` : '',
      removal.tiles.some((t) => t.claude) ? 'resume one with claude --resume <conversation>; worktrees and branches are untouched' : 'worktrees and branches are untouched',
    ].filter(Boolean).join('; ')
    this.run({ op: 'logActivity', workspaceId: null, kind: 'agent-stopped', text }, actor)
    void this.d.close(removal).catch((err: Error) => console.warn('tring: closing a deleted workspace\'s tiles:', err.message))
  }

  /** The tiles deleting `w` closes, and whether its tab goes with them. */
  private removalOf(w: Workspace, projects: ProjectInfo[]): WorkspaceRemoval {
    // Discovery's and a ticket's: every tile in them is one the user (or the workflow) started.
    if (w.source === 'derived' || w.source === 'ticket') return { tiles: [], tab: null, kept: 0 }
    // Saved before `spawned` was: its team's seats and assignees in the tab started for it.
    const refs = w.spawned ?? (w.source === 'team'
      ? [...(w.roster ?? []).map((m) => m.tile), ...this.d.store.get().tasks.filter((t) => t.workspaceId === w.id).map((t) => t.assignee)]
        .filter((t): t is TileRef => !!t && t.projectId === w.projectId)
      : [])
    const tiles: WorkspaceRemoval['tiles'] = []
    for (const p of projects) {
      for (const i of p.sessions) {
        const claude = this.d.session(i.id)?.claude?.id ?? null
        if (!refs.some((r) => r.projectId === p.id && r.slot === i.slot && (r.sessionId === i.id || (!!r.claude && r.claude === claude)))) continue
        tiles.push({ sessionId: i.id, projectId: p.id, slot: i.slot, name: i.name, claude, busy: i.status === 'busy' })
      }
      // A tab not opened since the restart: its tiles are records, known by their conversation.
      for (const a of this.d.asleep?.(p.id) ?? []) {
        const claude = a.claude?.id ?? null
        if (claude && refs.some((r) => r.projectId === p.id && r.slot === a.slot && r.claude === claude)) {
          tiles.push({ sessionId: null, projectId: p.id, slot: a.slot, name: a.name, claude, busy: false })
        }
      }
    }
    const tab = w.projectId ? projects.find((p) => p.id === w.projectId) : undefined
    const mine = (slot: number): boolean => tiles.some((t) => t.projectId === tab?.id && t.slot === slot)
    const kept = tab ? [...tab.sessions, ...this.d.asleep?.(tab.id) ?? []].filter((x) => !mine(x.slot)).length : 0
    // Only a team's tab was started for it; a manual workspace's is the user's.
    return { tiles, tab: tab && w.source === 'team' && kept === 0 ? { id: tab.id, name: tab.name } : null, kept }
  }

  /** The orchestrator is up and this workspace is left to it ("Orchestrator manages this team"). */
  private manages(workspaceId: string | null): boolean {
    if (!this.orchestratorUp()) return false
    return !workspaceId || this.d.store.get().workspaces.find((w) => w.id === workspaceId)?.managed !== false
  }

  /** The plan's first task started by tring (afterApply), after the op that approved it; what became of it goes to Activity. */
  private startFirst(workspaceId: string, key: string, title: string): void {
    this.startPlanned(workspaceId, key, `plan approved: tring started ${key} ${title}.`, `plan approved, but tring could not start ${key} ${title}`)
  }

  private startPlanned(workspaceId: string, key: string, done: string, failed: string): void {
    const note = (text: string): void => { this.run({ op: 'logActivity', workspaceId, kind: 'note', text }, SYSTEM, { deliver: false }) }
    void Promise.resolve()
      .then(() => this.d.startTask!(workspaceId, key))
      .then((r) => note(`${done} ${r}`), (err: Error) => note(`${failed}: ${err.message}`))
  }

  /**
   * A member whose task went done takes the next task the plan named them for,
   * in plan order, in their own tile (assign_task with `member`): as soon as
   * their agent is idle, never into a turn. Not while they are on another task
   * in progress, nor in a team the user took off the orchestrator.
   */
  private handOver(): void {
    if (!this.d.startTask) return
    for (const key of [...this.handoffs]) {
      const [workspaceId, memberId] = key.split('\n') as [string, string]
      const board = this.d.store.get()
      const w = board.workspaces.find((x) => x.id === workspaceId)
      const m = w?.roster?.find((x) => x.id === memberId)
      if (!w || !m || w.phase !== 'active' || w.managed === false) { this.handoffs.delete(key); continue }
      const mine = board.tasks.filter((t) => t.workspaceId === workspaceId && t.member === memberId)
      const next = mine.filter((t) => t.column === 'backlog' && !t.assignee).sort((a, b) => a.order - b.order)[0]
      const agent = this.agents.find((a) => a.member === m.name && a.workspaceId === workspaceId && a.status !== 'exited')
      const busy = memberBusy(mine, memberId, m.name, null, agent?.status ?? null)
      // Mid-turn (it moved its task to done in this very turn): looked at again when its tile next changes.
      if (busy && !mine.some((t) => t.column === 'in-progress')) continue
      this.handoffs.delete(key)
      if (busy || !next) continue
      this.startPlanned(workspaceId, next.key, `${m.name} finished their task: tring gave them ${next.key} ${next.title}.`,
        `${m.name} finished their task, but tring could not give them ${next.key} ${next.title}`)
    }
  }

  /** Why no one manages a workspace's team now, in words for the user. */
  private leadWhy(workspaceId: string): string {
    if (this.d.store.get().workspaces.find((w) => w.id === workspaceId)?.managed === false) {
      return '"Orchestrator manages this team" is off for this workspace, so the team lead leaves it to you.'
    }
    return this.d.lead?.down() ?? 'The team lead is off.'
  }

  /**
   * "Turn on team lead" on a stall or plan card: the workspace is left to the
   * orchestrator again, the lead (and the orchestrator agent it follows) is
   * started, and its first turn is this board.
   */
  private async turnOnLead(workspaceId: string): Promise<string | null> {
    const w = this.d.store.get().workspaces.find((x) => x.id === workspaceId)
    if (!w) return 'that workspace is gone'
    if (w.managed === false) {
      const err = this.run({ op: 'updateWorkspace', workspaceId, managed: true }, USER).error
      if (err) return err
    }
    if (!this.orchestratorUp()) {
      if (!this.d.lead) return 'tring has no team lead to start here'
      const err = await this.d.lead.start()
      if (err && !this.orchestratorUp()) return err
    }
    this.leadOffCards.delete(workspaceId)
    this.stallWatch.dismiss(workspaceId)
    this.heard.set(workspaceId, this.boardSig(workspaceId))
    this.deliver.enqueue({
      to: { kind: 'lead' }, why: 'wake', workspaceId, taskId: null, replaces: `plan:${workspaceId}`,
      text: `[tring team] ${w.name}: the user turned the team lead on for this workspace. ${this.boardLine(workspaceId, w.maxAgents)} ` +
        'Assign the next backlog tasks while under the limit, in dependency order, and hand review tasks to the code-reviewer.',
    })
    this.changed()
    return null
  }

  /** The board in one line, as a wake says it. */
  private boardLine(workspaceId: string, maxAgents: number): string {
    const tasks = this.d.store.get().tasks.filter((t) => t.workspaceId === workspaceId).sort((a, b) => a.order - b.order)
    const keys = (xs: typeof tasks): string => xs.length ? xs.map((t) => t.key).join(', ') : 'none'
    return `In review: ${keys(tasks.filter((t) => t.column === 'review'))}. ` +
      `Unassigned backlog: ${keys(tasks.filter((t) => t.column === 'backlog' && !t.assignee))}. Agents: ${this.liveAgents(workspaceId)} of ${maxAgents}.`
  }

  /**
   * The orchestrator, told what happened in a workspace and what is left, so it
   * assigns the next task and hands review to the code-reviewer without the
   * user prodding it. A workspace's news is gathered for `wakeMs` and goes as
   * one wake with the board as it is then. `actionable: false` (a turn ending)
   * goes only if the board changed since the orchestrator last heard of it.
   */
  private wake(workspaceId: string, taskId: string | null, event: string, actionable = true): void {
    if (!this.manages(workspaceId)) return
    const p = this.waking.get(workspaceId)
    if (p) {
      p.events = [...p.events.filter((e) => e !== event), event].slice(-MAX_WAKE_EVENTS)
      p.taskId = taskId ?? p.taskId
      p.actionable ||= actionable
      return
    }
    this.waking.set(workspaceId, { events: [event], taskId, actionable, timer: this.timers.set(() => this.sendWake(workspaceId), this.d.wakeMs ?? WAKE_MS) })
  }

  private sendWake(workspaceId: string): void {
    if (this.enabled && (!this.current || this.stale)) this.compute()
    const p = this.waking.get(workspaceId)
    this.waking.delete(workspaceId)
    if (!p || !this.enabled || !this.manages(workspaceId)) return
    const board = this.d.store.get()
    const w = this.found.find((f) => f.workspace.id === workspaceId)?.workspace ?? board.workspaces.find((x) => x.id === workspaceId)
    if (!w) return
    const now = this.boardSig(workspaceId)
    const before = this.heard.get(workspaceId)
    this.heard.set(workspaceId, now)
    const news = !before || now.tasks !== before.tasks || now.errors !== before.errors || (now.free && !before.free)
    if (!p.actionable && !news) return
    const text = [
      `[tring team] ${w.name}: ${p.events.join(' ')}`,
      this.boardLine(workspaceId, w.maxAgents),
      'Hand review tasks to the code-reviewer, assign the next backlog task while under the limit, and request_decision only for what only the user can decide. If nothing needs doing, do nothing.',
    ].join(' ')
    this.deliver.enqueue({ to: { kind: 'lead' }, why: 'wake', workspaceId, taskId: p.taskId, text, replaces: `wake:${workspaceId}` })
  }

  /** The limit's rule (orchestrate.ts liveAgents): an agent whose every task is done frees its place. */
  private liveAgents(workspaceId: string): number {
    const tasks = this.d.store.get().tasks
    return this.agents.filter((a) => a.workspaceId === workspaceId && a.claude && a.status !== 'exited' &&
      onUnfinishedWork(tasks.filter((t) => a.taskIds.includes(t.id)))).length
  }

  private boardSig(workspaceId: string): BoardSig {
    const board = this.d.store.get()
    const max = (this.found.find((f) => f.workspace.id === workspaceId)?.workspace ?? board.workspaces.find((x) => x.id === workspaceId))?.maxAgents ?? 0
    const tasks = board.tasks.filter((t) => t.workspaceId === workspaceId).sort((a, b) => a.key.localeCompare(b.key))
    const backlog = tasks.some((t) => t.column === 'backlog' && !t.assignee)
    return {
      tasks: JSON.stringify(tasks.map((t) => [t.key, t.column, t.column === 'backlog' && !t.assignee])),
      free: backlog && this.liveAgents(workspaceId) < max,
      errors: this.agents.filter((a) => a.workspaceId === workspaceId && a.error).map((a) => a.sessionId).sort().join(','),
    }
  }

  /** GET /api/team/workspaces/:id/git; null for no such workspace or while off. */
  async git(workspaceId: string): Promise<WorkspaceGit | null> {
    if (!this.enabled) return null
    if (!this.current || this.stale) this.compute()
    const f = this.found.find((x) => x.workspace.id === workspaceId)
    if (!f) return null
    const targets = new Map<string, GitTarget>()
    const ticket = f.workspace.ticketId ? this.d.tickets().find((t) => t.id === f.workspace.ticketId) : undefined
    const prOf = (repo: string): GitTarget['pr'] => {
      const r = ticket?.repos.find((x) => x.repo === repo)
      return r?.prUrl ? { url: r.prUrl, state: r.prState ?? 'open' } : null
    }
    for (const r of f.workspace.repos) targets.set(r.worktree ?? r.root, { ...r, pr: prOf(r.repo) })
    // Its tiles' own checkouts, which a manual workspace names nowhere else.
    for (const id of f.sessionIds) {
      const s = this.d.session(id)
      const p = s ? this.places.get(s.agentCwd ?? s.cwd) : null
      if (!p) continue
      const at = p.worktree ?? p.root
      if (![...targets.values()].some((t) => (t.worktree ?? t.root) === at)) {
        targets.set(at, { repo: p.repo, root: p.root, branch: p.branch, worktree: p.worktree, baseBranch: p.defaultBranch, pr: prOf(p.repo) })
      }
    }
    return workspaceGit([...targets.values()])
  }

  private publish(): void {
    const on = this.enabled
    if (!on) {
      this.current = null
      this.d.inbox.syncTeam([])
      // Once, so screens that showed the board put it away.
      if (this.wasOn) this.d.broadcast(disabled())
      this.wasOn = false
      this.sent = null
      return
    }
    this.wasOn = true
    const state = this.compute()
    this.handOver()
    // Where a turn that changes nothing is measured from, until a wake goes.
    for (const v of state.workspaces) if (!this.heard.has(v.id)) this.heard.set(v.id, this.boardSig(v.id))
    this.logErrors()
    const text = JSON.stringify(state)
    if (text === this.sent) return
    this.sent = text
    this.d.broadcast(state)
  }

  private compute(): TeamState {
    const board = this.d.store.get()
    const projects = this.d.projects()
    const live: TeamSession[] = []
    const discoverProjects = projects.map((p) => ({
      id: p.id,
      name: p.name,
      sessions: p.sessions.map((i) => {
        const s = this.d.session(i.id)
        if (s) live.push(s)
        const dir = s?.agentCwd ?? i.cwd
        if (!this.places.has(dir)) void this.lookup(dir, false)
        if (s?.transcript && !this.openings.has(s.transcript)) void this.readOpening(s.transcript)
        if (s?.transcript && !this.seeded.has(`${s.id}|${s.transcript}`)) void this.seedEdits(s.id, s.transcript)
        return {
          id: i.id, slot: i.slot, name: i.name, claude: s?.claude?.id ?? null, place: this.places.get(dir) ?? null,
          opening: s?.transcript ? this.openings.get(s.transcript) ?? null : null,
          workedIn: s ? this.workedIn(s.id) : null,
        }
      }),
    }))
    const settings = this.d.settings()
    const inUse = new Set([
      ...board.tasks.map((t) => t.workspaceId), ...board.comments.map((c) => c.workspaceId), ...board.decisions.map((x) => x.workspaceId),
      ...Object.keys(board.notes).filter((k) => board.notes[k]!.length),
    ])
    this.found = discover({
      projects: discoverProjects, tickets: this.d.tickets(), stored: board.workspaces, inUse, now: this.now(), maxAgents: settings.maxAgents,
    })
    const workspaceOf = new Map<string, Workspace>()
    for (const f of this.found) for (const id of f.sessionIds) if (!workspaceOf.has(id)) workspaceOf.set(id, f.workspace)
    const names = new Map(projects.map((p) => [p.id, p.name]))
    const inputs: AgentInput[] = live.map((s) => {
      const place = this.places.get(s.agentCwd ?? s.cwd) ?? null
      if (s.transcript && !this.models.has(s.transcript)) void this.readModel(s.transcript)
      return {
        info: s.info(), projectName: names.get(s.projectId) ?? '', claude: !!s.claude, claudeId: s.claude?.id ?? null,
        promptedAt: s.promptedAt, stoppedAt: s.stoppedAt, lastError: s.lastError ?? null,
        cwd: s.agentCwd ?? s.cwd, repo: place?.repo ?? null, branch: place?.branch ?? null,
        model: s.transcript ? this.models.get(s.transcript) ?? null : null,
      }
    })
    const items = this.d.inbox.list()
    const claudeIds = new Map(inputs.map((x) => [x.info.id, x.claudeId]))
    this.agents = this.watchErrors(agentViews(inputs, items, { workspaceOf, tasks: board.tasks, decisions: board.decisions }), board, claudeIds)
    const workspaces = this.watchStalls(summarize(this.found, board.tasks, board.decisions, this.agents), board)
      .map((v) => ({ ...v, removal: this.removalOf(v, projects) }))
    // Not announced the first time: those cards buzzed a phone before a restart.
    this.d.inbox.syncTeam(this.cards(board), this.synced)
    this.synced = true
    const comments = new Map<string, number>()
    const sentComments = board.comments.slice().reverse().filter((c) => {
      const n = comments.get(c.workspaceId) ?? 0
      comments.set(c.workspaceId, n + 1)
      return n < SENT_COMMENTS
    }).reverse()
    this.stale = false
    this.current = {
      enabled: true,
      workspaces,
      tasks: board.tasks,
      comments: sentComments,
      decisions: board.decisions,
      notes: board.notes,
      agents: this.agents,
      activity: board.activity.slice(0, SENT_ACTIVITY),
    }
    return this.current
  }

  /**
   * Each agent's error through its lifecycle (errors.ts): only one that needs
   * the user keeps `error`. A newly exited team agent is the orchestrator's
   * first; resolved, shown and dismissed errors are lines in Activity.
   */
  private watchErrors(agents: AgentView[], board: BoardState, claudeIds: ReadonlyMap<string, string | null>): AgentView[] {
    const tick: ErrorTick = this.errorWatch.update(this.now(), agents, board.tasks, (id) => this.manages(id), claudeIds)
    this.errorLines.push(...tick.log)
    // Logged on the next publish (logErrors), so it is never logged from a compute inside run().
    if (tick.log.length) this.changed()
    for (const r of tick.raised) {
      // By its taskIds (tab, slot and conversation): a restored or respawned tile has a new session id.
      const held = agents.find((a) => a.sessionId === r.sessionId)?.taskIds ?? []
      const task = board.tasks.find((t) => held.includes(t.id) && t.column === 'in-progress') ?? board.tasks.find((t) => held.includes(t.id) && t.column !== 'done')
      this.wake(r.workspaceId, task?.id ?? null,
        `${r.label} ${r.reason}${task ? ` on ${task.key}` : ''}. Resume its conversation in a new tile with create_session (resume), ` +
        `or give ${task ? task.key : 'its task'} to a new agent with assign_task; either clears its error. ` +
        `Left for ${Math.round(r.graceMs / 60_000)} min, it is shown to the user.`)
    }
    return tick.agents
  }

  /**
   * The error lines compute left, into Activity. Never from compute itself: it
   * also runs in the middle of an op (memberOf), whose store.set would then
   * overwrite them, and a change there would be lost to `stale = false`.
   */
  private logErrors(): void {
    const lines = this.errorLines
    this.errorLines = []
    for (const l of lines) this.run({ op: 'logActivity', workspaceId: l.workspaceId, kind: l.kind, sessionId: l.sessionId, text: l.text }, SYSTEM)
  }

  /** The user's Dismiss on an agent's error: no longer a badge, and said in Activity. */
  private dismissError(sessionId: string, actor: Actor): ApplyResult {
    const board = this.d.store.get()
    const line = this.errorWatch.dismiss(sessionId)
    this.changed()
    if (!line) return { state: board, events: [] }
    return this.run({ op: 'logActivity', workspaceId: line.workspaceId, kind: line.kind, sessionId, text: line.text }, actor)
  }

  /**
   * The stall watchdog's look at every workspace (stall.ts): one that has
   * stayed stalled past the debounce reads `stalled`, with why; its
   * orchestrator is woken once, and the user gets one card when there is no
   * orchestrator, or it has let the stall stand.
   */
  private watchStalls(views: WorkspaceView[], board: BoardState): WorkspaceView[] {
    const found = new Map<string, Stall>()
    for (const v of views) {
      const s = stallOf(v, board.tasks, this.agents)
      if (s) found.set(v.id, s)
    }
    const tick = this.stallWatch.update(this.now(), found, (id) => this.manages(id))
    const out = views.map((v) => {
      const s = tick.stalled.get(v.id)
      // An error, or something waiting on the user, says more than "stalled".
      return s && v.status !== 'error' && v.status !== 'waiting' ? { ...v, status: 'stalled' as const, stall: s.reason } : v
    })
    for (const id of tick.wake) {
      const s = tick.stalled.get(id)!
      this.wake(id, null, `stall: ${s.reason}.\n${s.detail}`)
    }
    this.stallCards = new Map([...tick.cards].map(([id, stall]) => [id, { name: views.find((v) => v.id === id)?.name ?? 'workspace', stall }]))
    return out
  }

  /** Decision and plan cards for the inbox, derived from the board like a ticket's cards. */
  private cards(board: BoardState): InboxItem[] {
    const name = (id: string): string => board.workspaces.find((w) => w.id === id)?.name ?? 'workspace'
    const items: InboxItem[] = []
    for (const x of board.decisions) {
      if (x.status !== 'open') continue
      const task = x.taskId ? board.tasks.find((t) => t.id === x.taskId) : undefined
      const actions: InboxAction[] = [
        ...x.options.map((o, i): InboxAction => ({ id: `option:${i}`, label: o })),
        { id: 'answer', label: 'Answer…', needsText: true, ...(x.options.length ? {} : { primary: true }) },
      ]
      items.push({
        id: `${DECISION_CARD}${x.id}`, sessionId: '', kind: 'decision', createdAt: x.createdAt,
        title: `Decision · ${name(x.workspaceId)}${task ? ` · ${task.key} ${task.title}` : ''}`,
        message: `**${x.askedBy.label}** asks:\n\n${x.question}${x.context ? `\n\n${x.context}` : ''}`,
        actions,
      })
    }
    for (const w of board.workspaces) {
      if (w.phase !== 'awaiting-approval') continue
      const tasks = board.tasks.filter((t) => t.workspaceId === w.id && t.column === 'backlog').sort((a, b) => a.order - b.order)
      items.push({
        id: `${PLAN_CARD}${w.id}`, sessionId: '', kind: 'team', createdAt: w.updatedAt,
        title: `Approve plan · ${w.name}`,
        message: [w.brief.trim(), tasks.map((t) => `- **${t.key}** ${t.title}${t.role ? ` (${t.role})` : ''}`).join('\n')].filter(Boolean).join('\n\n'),
        actions: [
          { id: 'approve', label: 'Approve plan', primary: true },
          { id: 'change', label: 'Change…', needsText: true },
        ],
      })
    }
    // A team that finished while tring watched: the user hears it once, as a card, not in their conversation.
    for (const id of [...this.doneCards.keys(), ...this.unfinished]) {
      if (!this.found.some((f) => f.workspace.id === id)) { this.doneCards.delete(id); this.unfinished.delete(id) }
    }
    for (const w of this.found.map((f) => f.workspace)) {
      const tasks = board.tasks.filter((t) => t.workspaceId === w.id)
      if (tasks.some((t) => t.column !== 'done')) { this.unfinished.add(w.id); this.doneCards.delete(w.id); continue }
      if (tasks.length && this.unfinished.delete(w.id)) this.doneCards.set(w.id, { name: w.name, total: tasks.length, at: this.now() })
    }
    for (const [id, x] of this.doneCards) {
      items.push({
        id: `${DONE_CARD}${id}`, sessionId: '', kind: 'team', createdAt: x.at,
        title: `Team done · ${x.name}`,
        message: `All ${x.total} task${x.total === 1 ? '' : 's'} reviewed and done. Nothing was pushed: that is yours to ask for.`,
        actions: [{ id: 'dismiss', label: 'Dismiss' }],
      })
    }
    // A plan approved with no one to assign it: until the lead is on, a task moves, or the user puts it away.
    for (const [id, x] of this.leadOffCards) {
      const w = board.workspaces.find((y) => y.id === id)
      const waiting = board.tasks.some((t) => t.workspaceId === id && t.column === 'backlog' && !t.assignee)
      if (!w || w.phase !== 'active' || !waiting || this.manages(id)) { this.leadOffCards.delete(id); continue }
      items.push({
        id: `${LEAD_OFF_CARD}${id}`, sessionId: '', kind: 'team', createdAt: x.at,
        title: `Plan approved · ${x.name} · no one to assign it`,
        message: `**The plan is approved, but no one is there to assign its tasks.** ${this.leadWhy(id)}\n\n` +
          'Turn on the team lead and it assigns the tasks within the agent limit, or assign them yourself on the board.',
        actions: [{ id: 'lead-on', label: 'Turn on team lead', primary: true }, { id: 'dismiss', label: 'Dismiss' }],
      })
    }
    for (const [id, { name, stall }] of this.stallCards) {
      const managed = this.manages(id)
      items.push({
        id: `${STALL_CARD}${id}`, sessionId: '', kind: 'team', createdAt: this.now(),
        title: `Workspace stalled · ${name}`,
        message: `**${stall.reason}.** ${managed ? 'The orchestrator was told and has not moved it.' : `No one is assigning its tasks: ${this.leadWhy(id)}`}\n\n${stall.detail}`,
        actions: [...managed ? [] : [{ id: 'lead-on', label: 'Turn on team lead', primary: true }], { id: 'dismiss', label: 'Dismiss' }],
      })
    }
    return items
  }

  /** Mentions, assignments and answers, handed to the delivery queue. */
  private afterApply(op: BoardOp, r: ApplyResult, actor: Actor): void {
    const board = r.state
    if (op.op === 'comment') {
      const c = board.comments.find((x) => x.id === r.id)
      for (const to of c ? this.mentioned(c.workspaceId, c.text, actor) : []) {
        this.deliver.enqueue({ to, why: 'mention', workspaceId: c!.workspaceId, taskId: c!.taskId, text: `[tring team] ${actor.label} mentioned you: ${c!.text}` })
      }
    }
    if (op.op === 'answerDecision') {
      const x = board.decisions.find((y) => y.id === op.decisionId)
      if (!x) return
      const task = x.taskId ? board.tasks.find((t) => t.id === x.taskId) : undefined
      const text = `[tring team] Your decision${task ? ` on ${task.key}` : ''} was answered.\nQuestion: ${x.question}\nAnswer: ${x.answer ?? ''}`
      const to: Delivery['to'] = x.askedBy.kind === 'agent'
        ? { kind: 'tile', sessionId: x.askedBy.sessionId ?? null, tile: x.askedBy.sessionId ? this.tileOf(x.askedBy.sessionId) : null }
        : { kind: this.manages(x.workspaceId) ? 'lead' : 'orchestrator' }
      this.deliver.enqueue({ to, why: 'decision', workspaceId: x.workspaceId, taskId: x.taskId, decisionId: x.id, text })
    }
    if (op.op === 'assignTask' && op.sessionId && actor.sessionId !== op.sessionId) {
      const t = board.tasks.find((x) => x.id === op.taskId)
      if (t) {
        this.deliver.enqueue({
          to: { kind: 'tile', sessionId: op.sessionId, tile: t.assignee }, why: 'assignment', workspaceId: t.workspaceId, taskId: t.id,
          text: `[tring team] ${actor.label} assigned you ${t.key}: ${t.title}. Call team_context, then get_task ${t.key}.`,
        })
      }
    }
    // A seat given a task: its running agent is told; one with none is the orchestrator's to start.
    if (op.op === 'assignMember' && op.memberId) {
      const t = board.tasks.find((x) => x.id === op.taskId)
      const m = board.workspaces.find((x) => x.id === t?.workspaceId)?.roster?.find((x) => x.id === op.memberId)
      if (t && m && t.assignee?.sessionId && actor.sessionId !== t.assignee.sessionId) {
        this.deliver.enqueue({
          to: { kind: 'tile', sessionId: t.assignee.sessionId, tile: t.assignee }, why: 'assignment', workspaceId: t.workspaceId, taskId: t.id,
          text: `[tring team] ${actor.label} assigned you ${t.key}: ${t.title}. Call team_context, then get_task ${t.key}.`,
        })
      } else if (t && m && !t.assignee && actor.kind !== 'orchestrator' &&
        board.workspaces.find((x) => x.id === t.workspaceId)?.phase === 'active') {
        this.wake(t.workspaceId, t.id, `${actor.label} gave ${t.key} ${t.title} to ${memberLabel(m)}, who has no agent running: ` +
          `start ${m.name} with assign_task (member "${m.name}").`)
      }
    }
    // Ready for review, or done: the orchestrator moves the work on (its own moves it knows of).
    if (op.op === 'moveTask' && (op.column === 'review' || op.column === 'done') && actor.kind !== 'orchestrator') {
      const t = board.tasks.find((x) => x.id === op.taskId)
      if (t) this.wake(t.workspaceId, t.id, `${actor.label} moved ${t.key} ${t.title} to ${t.column}.`)
    }
    // Its member's next planned task, once their agent is idle (handOver).
    if (op.op === 'moveTask' && op.column === 'done' && this.d.startTask) {
      const t = board.tasks.find((x) => x.id === op.taskId)
      if (t?.member) this.handoffs.add(`${t.workspaceId}\n${t.member}`)
    }
    if (op.op === 'approvePlan') {
      const w = board.workspaces.find((x) => x.id === op.workspaceId)
      if (!w) return
      // The plan's first task has nothing before it to wait for: tring starts it
      // itself, so an approval never depends on a conversation being up to start
      // work. The rest, in order and as their dependencies allow, are the lead's.
      const first = w.managed !== false && this.d.startTask
        ? board.tasks.filter((t) => t.workspaceId === w.id && t.column === 'backlog' && !t.assignee).sort((a, b) => a.order - b.order)[0]
        : undefined
      if (first) this.startFirst(w.id, first.key, first.title)
      const text = `[tring team] The plan for ${w.name} is approved: ` +
        (first ? `tring is starting ${first.key} ${first.title} itself; assign the next tasks while under the limit, in order and as their dependencies allow.` : 'assign its tasks.')
      if (this.manages(w.id)) { this.deliver.enqueue({ to: { kind: 'lead' }, why: 'plan', workspaceId: w.id, taskId: null, text, replaces: `plan:${w.id}` }); return }
      // The lead is down: an approval must not lead nowhere. The user's own
      // orchestrator assigns them when it is up and the team is left to it;
      // otherwise the user is told now, not when the stall watch notices.
      const why = this.leadWhy(w.id)
      if (w.managed !== false && this.d.agentUp?.()) {
        this.deliver.enqueue({
          to: { kind: 'orchestrator' }, why: 'plan', workspaceId: w.id, taskId: null,
          text: `${text} tring's team lead is down (${why}), so assign them yourself with assign_task: ` +
            `${this.boardLine(w.id, w.maxAgents)} Stay within the limit and respect dependencies.`,
        })
        this.run({ op: 'logActivity', workspaceId: w.id, kind: 'note', text: `plan approved; the team lead is down, so the orchestrator was asked to assign the tasks (${why})` }, SYSTEM, { deliver: false })
        return
      }
      this.leadOffCards.set(w.id, { name: w.name, at: this.now() })
      // Kept for the lead: one that comes back by itself (retrust) takes it then, without the user.
      if (w.managed !== false) this.deliver.enqueue({ to: { kind: 'lead' }, why: 'plan', workspaceId: w.id, taskId: null, text, replaces: `plan:${w.id}` })
    }
  }

  /** Who `@names` reach in a workspace: roles, `slot-N`, tile names, the orchestrator. Never the author. */
  private mentioned(workspaceId: string, text: string, author: Actor): Delivery['to'][] {
    const f = this.found.find((x) => x.workspace.id === workspaceId)
    const mine = this.agents.filter((a) => f?.sessionIds.includes(a.sessionId))
    const tasks = this.d.store.get().tasks.filter((t) => t.workspaceId === workspaceId)
    const out = new Map<string, Delivery['to']>()
    const reach = (a: AgentView): void => {
      if (a.sessionId !== author.sessionId) out.set(a.sessionId, { kind: 'tile', sessionId: a.sessionId, tile: this.tileOf(a.sessionId) })
    }
    // The most specific target first: a whole tile name ("@developer T7"), a
    // role and task key (T7's assignee), a slot. Only a bare @role broadcasts.
    for (const match of text.matchAll(MENTION)) {
      const m = match[1]!.toLowerCase()
      if (m === 'user' || m === 'you') continue
      if (m === 'orchestrator') { out.set('orchestrator', { kind: this.manages(workspaceId) ? 'lead' : 'orchestrator' }); continue }
      const said = slug(text.slice(match.index! + 1, match.index! + 1 + 80))
      const named = mine.filter((a) => a.name && namedAt(said, slug(a.name))).sort((a, b) => b.name!.length - a.name!.length)[0]
      if (named && !(slug(named.name!) === m && mine.some((a) => a.role === m))) { reach(named); continue }
      // A roster member by name ("@Maya"): the tile running that seat.
      const seat = findMember(this.d.store.get().workspaces.find((x) => x.id === workspaceId)?.roster, m)
      const seated = seat ? mine.find((a) => a.member === seat.name) : undefined
      if (seated) { reach(seated); continue }
      const key = /^\s+(T\d+)\b/i.exec(text.slice(match.index! + match[0].length))
      const task = key ? tasks.find((t) => t.key === key[1]!.toUpperCase()) : undefined
      const holder = task && mine.find((a) => a.taskIds.includes(task.id) && (!a.role || a.role === m))
      if (holder) { reach(holder); continue }
      // No such task, unassigned, or held by another role ("@code-reviewer T1" when T1 is a developer's): the role, as a bare @role.
      const slot = /^slot-(\d+)$/.exec(m)
      for (const a of mine) if (slot ? a.slot === Number(slot[1]) : a.role === m) reach(a)
    }
    return [...out.values()]
  }

  /**
   * Why this assignment or claim would give a task to a tile that is not one of
   * its workspace's own, or null. A workspace's tasks go only to its members
   * (memberOf), never to another workspace's agents (T10).
   */
  private outsider(op: BoardOp, actor: Actor): string | null {
    if (op.op !== 'assignTask' && op.op !== 'claimTask') return null
    const sessionId = op.op === 'assignTask' ? op.sessionId : actor.sessionId ?? null
    if (!sessionId) return null
    const t = this.d.store.get().tasks.find((x) => x.id === op.taskId)
    if (!t || this.memberOf(t.workspaceId, sessionId)) return null
    const w = this.d.store.get().workspaces.find((x) => x.id === t.workspaceId)
    const tile = this.tileOf(sessionId)
    // An unknown tile is the board's to refuse, in its own words.
    if (!w || !tile) return null
    const there = this.found.find((f) => f.workspace.id !== w.id && f.workspace.source !== 'derived' && f.sessionIds.includes(sessionId))
    return `${tile.name ?? `slot ${tile.slot}`} is not in ${w.name}${there ? ` (it is ${there.workspace.name}'s)` : ''}: ` +
      `only ${w.name}'s own agents can take its tasks. Attach the tile to ${w.name} first, or use assign_task for a new agent.`
  }

  /**
   * One of a workspace's own tiles: live in it as discovered, or attached to
   * it. Who can be assigned its tasks, mentioned in it and listed in it. The
   * named roster (T9) adds its members here.
   */
  memberOf(workspaceId: string, sessionId: string): boolean {
    // Discovery's answer, as the web's membersOf: it folds in attached and detached
    // tiles and puts a tile in one workspace only, where stored attachments can name two.
    if (!this.current || this.stale) this.compute()
    return this.found.find((f) => f.workspace.id === workspaceId)?.sessionIds.includes(sessionId) ?? false
  }

  /**
   * The agent once holding `tile` has exited, or no tile runs in its tab and
   * slot as that session any more: its tasks can be taken over (claim_task).
   */
  private gone(tile: TileRef): boolean {
    if (!this.current || this.stale) this.compute()
    const a = this.agents.find((x) => x.projectId === tile.projectId && x.slot === tile.slot)
    if (!a || a.status === 'exited') return true
    // Resumed in place: a new session, the same Claude conversation. Still the same agent at work.
    const same = tile.sessionId === null || a.sessionId === tile.sessionId ||
      (!!tile.claude && this.d.session(a.sessionId)?.claude?.id === tile.claude)
    return !same
  }

  /** The workspace a live tile is in, or null. */
  workspaceOf(sessionId: string): string | null {
    if (!this.current || this.stale) this.compute()
    return this.found.find((f) => f.sessionIds.includes(sessionId))?.workspace.id ?? null
  }

  private tileOf(sessionId: string): TileRef | null {
    const s = this.d.session(sessionId)
    return s ? { projectId: s.projectId, slot: s.slot, sessionId: s.id, claude: s.claude?.id ?? null, name: s.name } : null
  }

  private agentActor(s: TeamSession): Actor {
    return { kind: 'agent', sessionId: s.id, label: s.name ?? `slot ${s.slot}` }
  }

  /** Reads a directory's git place in the background; `force` reads one already cached. */
  private async lookup(dir: string, force: boolean): Promise<void> {
    if (!this.enabled || this.looking.has(dir) || (!force && this.places.has(dir))) return
    this.looking.add(dir)
    try {
      const p = await (this.d.place ?? teamPlace)(dir).catch(() => null)
      const before = this.places.get(dir)
      this.places.set(dir, p)
      if (JSON.stringify(before) !== JSON.stringify(p)) this.changed()
    } finally {
      this.looking.delete(dir)
    }
  }

  private async readModel(file: string): Promise<void> {
    const m = await (this.d.model ?? transcriptModel)(file).catch(() => null)
    const before = this.models.get(file)
    this.models.set(file, m)
    if (before !== m) this.changed()
  }

  /** A conversation's opening, read until it has a prompt: it never changes after that. */
  private async readOpening(file: string): Promise<void> {
    const o = await (this.d.opening ?? transcriptOpening)(file).catch(() => null)
    const before = this.openings.get(file)
    this.openings.set(file, o)
    if (JSON.stringify(before) !== JSON.stringify(o)) this.changed()
  }

  /** Files its agent edited, counted by folder (relative paths say nothing about where). */
  private countEdits(sessionId: string, files: string[]): void {
    const per = this.edited.get(sessionId) ?? new Map<string, number>()
    for (const f of files) {
      if (!path.isAbsolute(f)) continue
      const dir = path.dirname(f)
      if (per.has(dir) || per.size < MAX_EDIT_DIRS) per.set(dir, (per.get(dir) ?? 0) + 1)
    }
    this.edited.set(sessionId, per)
  }

  /**
   * What a conversation edited before tring saw its hooks (a restart, a
   * resume, a tile that took it over): read once per tile and conversation.
   * Merged by the larger count per folder: an edit its hooks counted before
   * the read is in the transcript too, and is not counted twice.
   */
  private async seedEdits(sessionId: string, file: string): Promise<void> {
    this.seeded.add(`${sessionId}|${file}`)
    const files = await (this.d.edits ?? editedFiles)(file).catch(() => [])
    if (!files.length) return
    const seed = new Map<string, number>()
    for (const f of files) if (path.isAbsolute(f)) seed.set(path.dirname(f), (seed.get(path.dirname(f)) ?? 0) + 1)
    const per = this.edited.get(sessionId) ?? new Map<string, number>()
    for (const [dir, n] of seed) if (per.has(dir) || per.size < MAX_EDIT_DIRS) per.set(dir, Math.max(per.get(dir) ?? 0, n))
    this.edited.set(sessionId, per)
    this.changed()
  }

  /**
   * The linked worktree its agent works in by its edits: the one holding more
   * than half of them, so a stray edit in someone's worktree does not move a
   * tile that works in its main checkout. Only a linked worktree counts: a
   * main checkout's branch never groups tiles (discover.ts). Every folder
   * counts, by its place; those not placed yet are looked up (a few at a
   * time, busiest first) and count against the worktree until they are.
   */
  private workedIn(sessionId: string): TilePlace | null {
    const per = this.edited.get(sessionId)
    if (!per?.size) return null
    let total = 0
    let asked = 0
    const perTree = new Map<string, { place: TilePlace; n: number }>()
    for (const [dir, n] of [...per].sort((a, b) => b[1] - a[1])) {
      // Counted before it is placed, as not the worktree's: the tile joins a
      // worktree once it holds most of every edit, and never jumps in and back.
      total += n
      if (!this.places.has(dir)) {
        if (asked++ < LOOKUPS_AT_ONCE) void this.lookup(dir, false)
        continue
      }
      const place = this.places.get(dir)
      if (!place?.worktree) continue
      const t = perTree.get(place.worktree) ?? { place, n: 0 }
      t.n += n
      perTree.set(place.worktree, t)
    }
    const best = [...perTree.values()].sort((a, b) => b.n - a.n)[0]
    return best && best.n * 2 > total ? best.place : null
  }

  /** Every tile's place read again; a tile whose branch moved since the last read says so in its workspace. */
  async refreshGit(): Promise<void> {
    if (!this.enabled) return
    const sessions = this.d.projects().flatMap((p) => p.sessions).map((i) => this.d.session(i.id)).filter((s): s is TeamSession => !!s)
    const dirs = [...new Set(sessions.map((s) => s.agentCwd ?? s.cwd))]
    // The workspace each tile was in before the read: a tile that moved branch says so where it was.
    const was = new Map(sessions.map((s) => [s.id, this.workspaceOf(s.id)]))
    await Promise.all(dirs.map((dir) => this.lookup(dir, true)))
    for (const s of sessions) {
      if (s.transcript) void this.readModel(s.transcript)
      if (s.transcript && !this.openings.get(s.transcript)?.prompt) void this.readOpening(s.transcript)
      const p = this.places.get(s.agentCwd ?? s.cwd)
      const branch = p ? `${p.repo}|${p.branch ?? ''}` : null
      const before = this.branches.get(s.id)
      this.branches.set(s.id, branch)
      if (before === undefined || before === branch || !p || !before) continue
      if (before.split('|')[0] !== p.repo) continue
      const workspaceId = was.get(s.id)
      if (!workspaceId) continue
      this.run({
        op: 'logActivity', workspaceId, kind: 'branch-changed', sessionId: s.id,
        text: `${this.agentActor(s).label} moved from ${before.split('|')[1] || 'a detached HEAD'} to ${p.branch ?? 'a detached HEAD'}`,
      }, SYSTEM)
    }
    // Tiles that are gone.
    for (const id of [...this.branches.keys()]) if (!sessions.some((s) => s.id === id)) this.branches.delete(id)
    for (const id of [...this.edited.keys()]) if (!sessions.some((s) => s.id === id)) this.edited.delete(id)
  }
}

/** Folders counted per tile; more than an agent really works in. */
const MAX_EDIT_DIRS = 200
/** Folders a tile's workedIn looks up at once, of those not placed yet. */
const LOOKUPS_AT_ONCE = 10

/** The files a conversation has edited (Edit, Write and the like), from its transcript. */
async function editedFiles(file: string): Promise<string[]> {
  return (await readTranscript(file))?.turns.flatMap((t) => t.files ?? []) ?? []
}

/** The one state sent when the setting is switched off. */
export function disabled(): TeamState {
  return { enabled: false, workspaces: [], tasks: [], comments: [], decisions: [], notes: {}, agents: [], activity: [] }
}

/** `said` (slugged text after an @) starts with the whole tile name `name` (slugged), not just a prefix of a word. */
function namedAt(said: string, name: string): boolean {
  return !!name && said.startsWith(name) && !/[a-z0-9]/.test(said.charAt(name.length))
}

/** At most `n` characters, with an ellipsis when cut. */
function cut(text: string, n: number): string {
  return text.length > n ? `${text.slice(0, n - 1)}…` : text
}

/** A tile name as a mention: "Payments API" → "payments-api". */
export function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
}

/** The ticket store's tickets and views, as discovery reads them. */
export function ticketInputs(
  tickets: Array<{ id: string; key: string | null; localKey: string; title: string; text: string; projectId: string | null; archived?: boolean; repos: Array<{ id: string; root: string; baseBranch: string }> }>,
  views: Array<{ id: string; repos: Array<{ id: string; combined: { prUrl: string | null; status: string } | null; prs: Array<{ prUrl: string | null; status: string }> }> }>,
): TicketInput[] {
  return tickets.filter((t) => !t.archived).map((t) => {
    const view = views.find((v) => v.id === t.id)
    return {
      id: t.id, key: t.key, localKey: t.localKey, title: t.title, text: t.text, projectId: t.projectId,
      repos: t.repos.map((r) => {
        const rv = view?.repos.find((x) => x.id === r.id)
        const pr = rv?.combined?.prUrl ? rv.combined : rv?.prs.find((p) => p.prUrl) ?? null
        return { repo: r.id, root: r.root, baseBranch: r.baseBranch, prUrl: pr?.prUrl ?? null, prState: pr?.status ?? null }
      }),
    }
  })
}

