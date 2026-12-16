import type { WebSocket, WebSocketServer } from 'ws'
import {
  encodeOutput, type ClientMessage, type ServerMessage, type UpdateInfo,
} from '@tring/shared/protocol'
import type { ProjectManager } from './project-manager.ts'
import { secretEquals } from './security.ts'
import type { Session } from './session.ts'
import type { Inbox } from './inbox.ts'
import type { AutoAnswerer } from './auto-answer.ts'
import type { OrchestratorAgent } from './orchestrator-agent.ts'
import type { WorkspaceAgents } from './workspace-agents.ts'
import type { TicketView } from '@tring/shared/workflow'
import type { Actor, TeamOp, TeamState } from '@tring/shared/team'
import { cleanPrompt, typePrompt } from './type-prompt.ts'
import { SizeOwners } from './size-owner.ts'
import { TEAM_OPS } from './team/board.ts'

export interface HubOptions {
  pm: ProjectManager
  token?: string | null
  /** Snapshot cadence; spec caps thumbnails at 4 per second. */
  snapshotMs?: number
  /** Orchestrator mode's cards. Without one, `answer` and `reply` do nothing. */
  inbox?: Inbox | null
  /** The supervisor; its switch and history are pushed to every client. */
  auto?: AutoAnswerer | null
  /** The orchestrator agent; its terminal is reachable by id like any session's. */
  agent?: OrchestratorAgent | null
  /** The Workspace Orchestrators (workspace-agents.ts): their terminals too, by id. */
  workspaceAgents?: WorkspaceAgents | null
  /** The multi-PR workflow: where its cards' buttons go. Resolves to why nothing happened, or null. */
  workflow?: {
    act(ticketId: string, cardId: string, action: string, text?: string, value?: number | string): Promise<string | null>
    /** Leaves a ticket's card out of the inbox; the ticket itself is untouched (WorkflowRunner.dismiss). */
    dismiss?(ticketId: string, cardId: string): Promise<string | null>
    ticketViews(): TicketView[]
  } | null
  /** The Super-Orchestrator (team/team.ts): its board ops and its cards' buttons. */
  team?: {
    /** Null while the setting is off: nothing is sent. */
    state(): TeamState | null
    apply(op: TeamOp, actor: Actor): { error?: string }
    act(itemId: string, actionId: string, text?: string): Promise<string | null>
  } | null
}

interface Client {
  ws: WebSocket
  authed: boolean
  /** Each socket views its own project, so two tabs can sit in different ones. */
  projectId: string | null
  focusedId: string | null
  /** This client's terminal size for its focused session, from focus and resize. */
  size: { cols: number; rows: number } | null
  /** Until when this screen counts as in front of someone (presence messages). */
  activeUntil: number
}

/** A size a PTY can take; anything else is ignored rather than passed to it. */
function validSize(cols: unknown, rows: unknown): { cols: number; rows: number } | null {
  const ok = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 2000
  return ok(cols) && ok(rows) ? { cols, rows } : null
}

/** Cards derived from a ticket or the team board, which belong to no tile (sessionId ''). */
const BOARD_CARDS = new Set(['workflow', 'feature', 'decision', 'team'])

/** Who a board change from a screen is by. */
const USER: Actor = { kind: 'user', label: 'you' }

/** How long a presence message counts for; the browser repeats it every minute. */
const PRESENCE_MS = 90_000

export class Hub {
  private readonly clients = new Set<Client>()

  /** The tiles some device is looking at now: never parked (parking.ts). */
  viewed(): Set<string> {
    return new Set([...this.clients].filter((c) => c.authed && c.focusedId).map((c) => c.focusedId!))
  }

  /** The tabs some device has open now: only theirs keep Claude Code running (parking.ts, waking.ts). */
  viewedProjects(): Set<string> {
    return new Set([...this.clients].filter((c) => c.authed && c.projectId).map((c) => c.projectId!))
  }
  private readonly timer: NodeJS.Timeout
  private update: UpdateInfo | null = null
  /** Which client each session's PTY is sized for. */
  private readonly sizes = new SizeOwners<Client>()

  constructor(private readonly opts: HubOptions) {
    const pm = opts.pm
    pm.onChange = () => {
      // A killed or deleted session never sends `exit` here, and its cards
      // would otherwise wait for an agent that no longer exists. Not a
      // ticket's cards: they belong to no tile (sessionId ''), and go when
      // the ticket moves on (Inbox.syncWorkflow). Dropped here, every tab
      // switch took the plan card away until the ticket next changed.
      opts.inbox?.drop((i) => !BOARD_CARDS.has(i.kind) && !pm.findSession(i.sessionId))
      for (const id of opts.inbox?.settlingSessions() ?? []) if (!pm.findSession(id)) opts.inbox?.cancelReply(id)
      this.broadcastState()
    }
    pm.onSessionStatus = (s) => {
      // A reply card is "this session stopped and is waiting for you". Once
      // it is working again that is over. Typing a prompt into its terminal
      // ends it too, through the UserPromptSubmit hook; idle is not enough on
      // its own, since a reply short enough never to have looked busy leaves
      // the session idle from start to finish. (Not a card restored after a
      // restart: see Inbox.working.)
      if (s.tracker.status === 'busy') opts.inbox?.working(s.id)
      this.broadcastStatus(s)
    }
    pm.onSessionExit = (s, code) => {
      opts.inbox?.dropSession(s.id)
      this.broadcast({ type: 'exit', id: s.id, code })
    }
    if (opts.inbox) opts.inbox.onChange = () => this.broadcastInbox()
    if (opts.auto) opts.auto.onChange = () => this.broadcastAuto()
    const output = (s: Session, data: string): void => {
      const frame = encodeOutput(s.id, Buffer.from(data, 'utf8'))
      for (const c of this.clients) {
        if (c.authed && c.focusedId === s.id) c.ws.send(frame, { binary: true })
      }
    }
    pm.onSessionData = output
    if (opts.agent) {
      opts.agent.onData = output
      opts.agent.onChange = () => this.broadcastAgent()
    }
    if (opts.workspaceAgents) {
      opts.workspaceAgents.onData = output
      opts.workspaceAgents.onChange = () => this.broadcastWorkspaceAgents()
    }

    // One loop for the whole hub rather than one per socket: takeSnapshot()
    // reports a change only once, so a per-socket loop would starve the second
    // tab viewing the same project.
    this.timer = setInterval(() => this.pumpSnapshots(), opts.snapshotMs ?? 250)
    this.timer.unref?.()
  }

  /** The registry check is async and must never delay startup, so the notice
   *  arrives later and is pushed to whoever is already connected. */
  setUpdate(update: UpdateInfo): void {
    this.update = update
    this.broadcastState()
  }

  attach(wss: WebSocketServer): void {
    wss.on('connection', (ws) => this.accept(ws))
  }

  dispose(): void {
    clearInterval(this.timer)
  }

  private accept(ws: WebSocket): void {
    const client: Client = { ws, authed: false, projectId: null, focusedId: null, size: null, activeUntil: 0 }
    this.clients.add(client)
    ws.on('close', () => {
      this.clients.delete(client)
      this.sizes.release(client)
    })
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return
      let msg: ClientMessage
      try {
        msg = JSON.parse(String(raw)) as ClientMessage
      } catch {
        return this.send(client, { type: 'error', message: 'malformed message' })
      }
      try {
        this.handle(client, msg)
      } catch (err) {
        this.send(client, { type: 'error', message: (err as Error).message })
      }
    })
  }

  private handle(c: Client, msg: ClientMessage): void {
    const pm = this.opts.pm

    if (msg.type === 'hello') {
      // Compared in constant time: this one is reachable from off the machine
      // whenever the daemon is bound past loopback, which is the whole reason
      // a token exists.
      if (this.opts.token && !secretEquals(this.opts.token, msg.token)) {
        this.send(c, { type: 'error', message: 'unauthorized' })
        c.ws.close()
        return
      }
      c.authed = true
      c.projectId = pm.activeProjectId
      this.sendState(c)
      this.sendSnapshots(c)
      if (this.opts.inbox) this.send(c, { type: 'inbox', items: this.opts.inbox.list() })
      if (this.opts.auto) this.send(c, this.autoMessage(this.opts.auto))
      if (this.opts.agent) this.send(c, { type: 'agent', agent: this.opts.agent.info() })
      if (this.opts.workspaceAgents) this.send(c, { type: 'workspaceAgents', agents: this.opts.workspaceAgents.info() })
      const team = this.opts.team?.state()
      if (team) this.send(c, { type: 'team', state: team })
      return
    }
    if (!c.authed) return this.send(c, { type: 'error', message: 'expected hello' })

    switch (msg.type) {
      case 'activateProject': {
        pm.activate(msg.projectId)
        c.projectId = msg.projectId
        // The orchestrator agent belongs to no project: switching projects
        // underneath it must not stop its output reaching this screen. That
        // was the "freezes when I change tabs": keys still went in, nothing
        // came back.
        c.focusedId = this.keepFocus(c)
        this.sendState(c)
        this.sendSnapshots(c)
        break
      }
      case 'createProject': {
        const id = pm.createProject(msg.name, msg.root)
        c.projectId = id
        break
      }
      case 'renameProject':
        pm.renameProject(msg.projectId, msg.name)
        break
      case 'deleteProject':
        pm.deleteProject(msg.projectId)
        if (c.projectId === msg.projectId) {
          c.projectId = pm.activeProjectId
          c.focusedId = this.keepFocus(c)
        }
        break
      case 'create':
        pm.create(msg.projectId ?? c.projectId ?? undefined, {
          slot: msg.slot,
          cwd: msg.cwd,
          command: msg.command ?? null,
          name: msg.name ?? null,
        })
        break
      case 'focus': {
        // Looking away from a session gives up its size: the next device to
        // touch it takes it without a fight.
        if (c.focusedId && c.focusedId !== msg.id) this.sizes.release(c, c.focusedId)
        c.focusedId = msg.id
        c.size = validSize(msg.cols, msg.rows)
        if (!msg.id) break
        const s = this.find(msg.id)
        if (!s) break
        // Looking at a parked tile brings its Claude Code back (parking.ts),
        // and restarts the idle time before any tile is parked.
        s.looked?.()
        s.unpark?.()
        // Focusing is using: this device takes the size. Its own replay comes
        // just below, after the resize, so it is drawn at the new size.
        this.take(c, s, false)
        this.send(c, { type: 'screen', id: s.id, ansi: s.serialize() })
        break
      }
      case 'input': {
        // Input never claims the size by itself: xterm answers a program's
        // terminal queries on the same channel as keystrokes, so a redraw on
        // the device that just lost the size would take it straight back. The
        // browser claims on a real key press instead (main.ts).
        this.find(msg.id)?.write(msg.data)
        break
      }
      case 'resize': {
        c.size = validSize(msg.cols, msg.rows)
        const s = c.focusedId ? this.find(c.focusedId) : undefined
        if (!s) break
        if (msg.claim === true || this.sizes.mayResize(s.id, c)) this.take(c, s, true)
        break
      }
      case 'presence':
        // Renewed while true; a screen that stops saying so lapses.
        c.activeUntil = msg.active === true ? Date.now() + PRESENCE_MS : 0
        break
      case 'workspaceAgent': {
        const agents = this.opts.workspaceAgents
        if (!agents || typeof msg.workspaceId !== 'string') break
        const done = msg.restart === 'resume' || msg.restart === 'fresh'
          ? agents.restart(msg.workspaceId, msg.restart === 'fresh')
          : agents.open(msg.workspaceId)
        void Promise.resolve(done).catch((err: Error) => this.send(c, { type: 'error', message: `Workspace Orchestrator: ${err.message}` }))
        break
      }
      case 'agent': {
        const agent = this.opts.agent
        if (!agent) break
        if (typeof msg.enabled === 'boolean') void agent.setEnabled(msg.enabled)
        else if (msg.restart === 'resume' || msg.restart === 'fresh') void agent.restart(msg.restart === 'fresh')
        break
      }
      case 'kill':
        pm.findManager(msg.id)?.kill(msg.id)
        break
      case 'rename':
        pm.findManager(msg.id)?.rename(msg.id, msg.name)
        break
      case 'color':
        pm.findManager(msg.id)?.setColor(msg.id, msg.color)
        break
      case 'move':
        pm.findManager(msg.id)?.move(msg.id, msg.slot)
        break
      case 'ack':
        pm.findSession(msg.id)?.ack()
        break
      case 'respawn':
        // A parked tile's button brings its Claude Code back; it is not dead.
        if (pm.findSession(msg.id)?.unpark?.()) break
        pm.findManager(msg.id)?.respawn(msg.id, { resume: msg.resume === true })
        break
      case 'action': {
        const item = this.opts.inbox?.get(msg.itemId)
        if ((item?.kind === 'decision' || item?.kind === 'team') && this.opts.team && typeof msg.actionId === 'string') {
          void this.opts.team.act(item.id, msg.actionId, typeof msg.text === 'string' ? msg.text : undefined).then((notice) => {
            if (notice) this.send(c, { type: 'error', message: notice })
          }, (err: Error) => this.send(c, { type: 'error', message: err.message }))
          break
        }
        const wf = this.opts.workflow
        if (!item?.ticketId || !wf || typeof msg.actionId !== 'string') break
        const text = typeof msg.text === 'string' ? msg.text : undefined
        // A number, or a choice's short value (independent, independent:combined…); nothing else.
        const value = typeof msg.value === 'number' && Number.isFinite(msg.value) ? msg.value
          : typeof msg.value === 'string' && /^[a-z][a-z:-]{0,40}$/.test(msg.value) ? msg.value : undefined
        void wf.act(item.ticketId, item.id, msg.actionId, text, value).then((notice) => {
          // Pressed on a card that is no longer current: say so here only. The
          // inbox broadcast with the current cards is already on its way.
          if (notice) this.send(c, { type: 'error', message: notice })
        })
        break
      }

      case 'answer': {
        const inbox = this.opts.inbox
        const item = inbox?.get(msg.itemId)
        // A card already settled elsewhere is not an error worth showing:
        // the inbox broadcast that removed it is already on its way.
        if (!inbox || !item) break
        // A ticket's card, dismissed: only taken off the inbox, never answered (WorkflowRunner.dismiss).
        if (item.kind === 'workflow' || item.kind === 'feature') {
          if (msg.decision === 'terminal' && item.ticketId) void this.opts.workflow?.dismiss?.(item.ticketId, item.id)
          break
        }
        // The board's cards are settled by their buttons, never dismissed into a tile.
        if (item.kind === 'decision' || item.kind === 'team') break
        if (msg.decision !== 'allow' && msg.decision !== 'deny' && msg.decision !== 'terminal') break
        // A reply card can only be dismissed; its answer is typed, via `reply`.
        if (item.kind === 'reply' && msg.decision !== 'terminal') break
        inbox.answer(item.id, {
          decision: msg.decision,
          ...(msg.answers ? { answers: msg.answers } : {}),
          ...(typeof msg.message === 'string' ? { message: msg.message } : {}),
        })
        // Answering a card is looking at that tile, as much as typing into it
        // would be: without this it stays green and in the tab badge until
        // someone presses a key in its terminal.
        pm.findSession(item.sessionId)?.ack()
        break
      }
      case 'agentPrompt': {
        const refuse = (reason: 'off' | 'busy' | 'exited' | 'empty'): void =>
          this.send(c, { type: 'agentPromptRefused', reason })
        const agent = this.opts.agent
        const s = agent?.enabled ? agent.session : null
        const text = cleanPrompt(msg.text)
        if (!s) { refuse('off'); break }
        if (!text) { refuse('empty'); break }
        // Typed into a turn already running, it would wait unseen behind it,
        // and the call would read out the answer to something else first.
        if (s.tracker.status === 'busy') { refuse('busy'); break }
        if (s.tracker.status === 'exited') { refuse('exited'); break }
        typePrompt(s, `[voice] ${text}`)
        break
      }
      case 'team': {
        const team = this.opts.team
        if (!team) { this.send(c, { type: 'error', message: 'the Super-Orchestrator is not available' }); break }
        const op = msg.op as TeamOp | undefined
        if (!op || typeof op !== 'object' || !TEAM_OPS.has(op.op)) { this.send(c, { type: 'error', message: 'malformed team op' }); break }
        const r = team.apply(op, USER)
        if (r.error) this.send(c, { type: 'error', message: r.error })
        break
      }
      case 'autoAnswer':
        void this.opts.auto?.setEnabled(msg.enabled === true)
        break
      case 'reply': {
        const inbox = this.opts.inbox
        const item = inbox?.get(msg.itemId)
        if (!inbox || !item || item.kind !== 'reply') break
        const s = pm.findSession(item.sessionId)
        const text = cleanPrompt(msg.text)
        // Never typed into a session that has started working again: the
        // prompt this reply was written for is no longer the one on screen.
        if (!s || s.tracker.status === 'busy' || s.tracker.status === 'exited' || !text) break
        inbox.answer(item.id, { decision: 'allow' })
        // A follow-up typed into a session that has stopped and is waiting.
        typePrompt(s, text)
        break
      }
    }
  }

  /**
   * Every tile in the project this client has just started viewing, once.
   *
   * The pump below only emits on change, which is what keeps sixteen tiles
   * cheap — but it means a session that has gone quiet is never sent again.
   * Attaching is exactly when a viewer has seen nothing, so it gets the
   * screens as they stand rather than waiting for output that may never come.
   */
  private sendSnapshots(c: Client): void {
    if (!c.projectId) return
    const mgr = this.opts.pm.managerFor(c.projectId)
    if (!mgr) return
    for (const session of mgr.list()) {
      this.send(c, { type: 'snapshot', id: session.id, snapshot: session.snapshotNow() })
    }
  }

  /**
   * Snapshots go only to sockets whose viewed project owns the session. A
   * background project keeps its PTYs and its status tracking — that is what
   * the tab badge reads — but costs no pixels.
   */
  private pumpSnapshots(): void {
    const viewed = new Set<string>()
    for (const c of this.clients) if (c.authed && c.projectId) viewed.add(c.projectId)
    if (viewed.size === 0) return

    for (const project of this.opts.pm.list()) {
      if (!viewed.has(project.id)) continue
      const mgr = this.opts.pm.managerFor(project.id)
      if (!mgr) continue
      for (const session of mgr.list()) {
        const shot = session.takeSnapshot()
        if (!shot) continue
        const msg: ServerMessage = { type: 'snapshot', id: session.id, snapshot: shot }
        for (const c of this.clients) {
          if (c.authed && c.projectId === project.id) this.send(c, msg)
        }
      }
    }
  }

  private broadcastStatus(s: Session): void {
    this.broadcast({
      type: 'status',
      id: s.id,
      status: s.tracker.status,
      since: s.tracker.since,
      title: s.title,
      notable: s.tracker.notable,
    })
  }

  private autoMessage(auto: AutoAnswerer): ServerMessage {
    return { type: 'autoAnswer', enabled: auto.enabled, history: auto.decisions }
  }

  private broadcastAuto(): void {
    if (this.opts.auto) this.broadcast(this.autoMessage(this.opts.auto))
  }

  /**
   * What a socket stays focused on when its project changes: the orchestrator
   * agent, which is in no project, and nothing else.
   */
  private keepFocus(c: Client): string | null {
    return c.focusedId && (this.opts.agent?.find(c.focusedId) ?? this.opts.workspaceAgents?.find(c.focusedId)) ? c.focusedId : null
  }

  /**
   * Sizes `s`'s PTY for `c` and makes `c` its owner (see size-owner.ts).
   *
   * Every client watching `s` is told the size and whether it is theirs; the
   * ones that are not draw at exactly that size. When the size really changed,
   * the others are sent a fresh screen at it, and so is `c` when `replay` —
   * a device taking the size back had been drawing at another device's size,
   * and a clean copy from the daemon's mirror is what stops it staying
   * garbled. The program's own redraw (it gets SIGWINCH) follows as output.
   */
  private take(c: Client, s: Session, replay: boolean): void {
    if (!c.size) return
    const newOwner = this.sizes.claim(s.id, c)
    const changed = s.cols !== c.size.cols || s.rows !== c.size.rows
    if (changed) s.resize(c.size.cols, c.size.rows)
    if (!newOwner && !changed) return
    for (const o of this.clients) {
      if (!o.authed || o.focusedId !== s.id) continue
      this.send(o, { type: 'size', id: s.id, cols: s.cols, rows: s.rows, mine: o === c })
      if (changed && (o !== c || replay)) this.send(o, { type: 'screen', id: s.id, ansi: s.serialize() })
    }
  }

  /** Whether any connected screen has tring in front of someone right now. */
  anyoneActive(now = Date.now()): boolean {
    for (const c of this.clients) if (c.authed && c.activeUntil > now) return true
    return false
  }

  /** A tile, or the orchestrator agent's own terminal. */
  private find(id: string): Session | undefined {
    return this.opts.pm.findSession(id) ?? this.opts.agent?.find(id) ?? this.opts.workspaceAgents?.find(id)
  }

  private broadcastWorkspaceAgents(): void {
    if (this.opts.workspaceAgents) this.broadcast({ type: 'workspaceAgents', agents: this.opts.workspaceAgents.info() })
  }

  private broadcastAgent(): void {
    if (this.opts.agent) this.broadcast({ type: 'agent', agent: this.opts.agent.info() })
  }

  private broadcastInbox(): void {
    if (this.opts.inbox) this.broadcast({ type: 'inbox', items: this.opts.inbox.list() })
  }

  private sendState(c: Client): void {
    this.send(c, {
      type: 'state',
      projects: this.opts.pm.list(),
      activeProjectId: c.projectId ?? this.opts.pm.activeProjectId,
      update: this.update,
      ...(this.opts.workflow ? { tickets: this.opts.workflow.ticketViews() } : {}),
    })
  }

  /** A ticket changed: every screen's badges and stack rails follow. */
  refreshTickets(): void {
    this.broadcastState()
  }

  private broadcastState(): void {
    for (const c of this.clients) if (c.authed) this.sendState(c)
  }

  /** The Super-Orchestrator board changed (team/team.ts decides when, and only while it is on). */
  broadcastTeam(state: TeamState): void {
    this.broadcast({ type: 'team', state })
  }

  /** The orchestrator agent stopped with these words; a voice call reads them out. */
  agentSaid(text: string): void {
    this.broadcast({ type: 'agentSaid', text, at: Date.now() })
  }

  private broadcast(msg: ServerMessage): void {
    for (const c of this.clients) if (c.authed) this.send(c, msg)
  }

  private send(c: Client, msg: ServerMessage): void {
    if (c.ws.readyState === 1) c.ws.send(JSON.stringify(msg))
  }
}
