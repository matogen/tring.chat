import { randomUUID } from 'node:crypto'
import { SLOT_COUNT } from '@tring/shared/keymap'
import { Session, type ClaudeConversation } from './session.ts'
import { trustWorktree } from './claude-trust.ts'

export interface SessionSpec {
  slot?: number
  cwd?: string
  command?: string | null
  name?: string | null
  color?: string | null
  /** False when restoring from disk; see Session's `autorun`. */
  autorun?: boolean
  /** A Claude conversation to reopen in the new shell; see Session's `resume`. */
  resume?: ClaudeConversation | null
  /** Restored: the conversation waits for the waker; see Session's `asleep`. */
  asleep?: boolean
  /** See Session's `claudeArgs`. */
  claudeArgs?: string | null
}

export interface SessionManagerOptions {
  projectId: string
  projectName: string
  root: string
  url: string
  token?: string | null
  scrollback: number
  idleMs: number
  shell?: string
  /**
   * Run before Claude Code starts in a tile, with its folder: marks it trusted
   * (claude-trust.ts trustTile). Absent, a worktree of a trusted repo is.
   */
  trust?: (cwd: string) => void
}

/** One number for both sides: the keymap binds exactly these slots. */
export { SLOT_COUNT }

const HEX = /^#[0-9a-f]{6}$/i

/** The fixed slots of one project (spec §4.3): SLOT_COUNT of them. */
export class SessionManager {
  private readonly bySlot = new Map<number, Session>()
  private readonly byId = new Map<string, Session>()
  /** Set while a compound change runs, so listeners are told once, at the end. */
  private quiet = false

  onSessionData: ((s: Session, data: string) => void) | null = null
  onSessionStatus: ((s: Session) => void) | null = null
  onSessionExit: ((s: Session, code: number) => void) | null = null
  onStructureChange: (() => void) | null = null

  constructor(private readonly opts: SessionManagerOptions) {}

  create(spec: SessionSpec = {}): Session {
    const slot = spec.slot ?? this.firstEmptySlot()
    if (slot === null) throw new Error(`all ${SLOT_COUNT} slots are full`)
    if (slot < 1 || slot > SLOT_COUNT) throw new Error(`slot ${slot} out of range`)
    if (this.bySlot.has(slot)) throw new Error(`slot ${slot} is occupied`)

    const cwd = spec.cwd ?? this.opts.root
    // Its Claude Code starts working rather than asking "trust this folder?" (Settings → Auto-trust).
    // A resumed conversation is trusted by the session itself, when it types claude --resume: a restored tile may wake hours later.
    const trust = this.opts.trust ?? trustWorktree
    if (!spec.resume && /^claude(\s|$)/.test(spec.command ?? '')) trust(cwd)

    const session = new Session({
      // Globally unique across every project, which is what lets the HTTP API
      // and the Claude Code Stop hook address a session without knowing its
      // project (spec §4.5).
      id: randomUUID(),
      projectId: this.opts.projectId,
      projectName: this.opts.projectName,
      slot,
      cwd,
      command: spec.command ?? null,
      name: spec.name ?? null,
      color: HEX.test(spec.color ?? '') ? spec.color! : null,
      url: this.opts.url,
      token: this.opts.token ?? null,
      scrollback: this.opts.scrollback,
      idleMs: this.opts.idleMs,
      ...(this.opts.shell ? { shell: this.opts.shell } : {}),
      autorun: spec.autorun,
      resume: spec.resume ?? null,
      asleep: spec.asleep ?? false,
      trust,
      claudeArgs: spec.claudeArgs ?? null,
    })

    session.onData = (data) => this.onSessionData?.(session, data)
    session.onStatusChange = () => this.onSessionStatus?.(session)
    session.onExit = (code) => this.onSessionExit?.(session, code)
    // A moved shell changes what a restart would restore, so persist it.
    session.onCwdChange = () => this.structureChanged()
    session.onClaudeChange = () => this.structureChanged()

    this.bySlot.set(slot, session)
    this.byId.set(session.id, session)
    this.structureChanged()
    return session
  }

  get(id: string): Session | undefined {
    return this.byId.get(id)
  }

  at(slot: number): Session | undefined {
    return this.bySlot.get(slot)
  }

  list(): Session[] {
    return [...this.bySlot.entries()].sort((a, b) => a[0] - b[0]).map(([, s]) => s)
  }

  rename(id: string, name: string): void {
    const s = this.byId.get(id)
    if (!s) return
    s.name = name
    this.structureChanged()
  }

  /**
   * The tint ends up in a CSS custom property in the browser, and arrives from
   * a socket, so anything but a plain hex value clears the colour rather than
   * being passed along. Every path that sets a colour routes through here.
   */
  setColor(id: string, color: string | null): void {
    const s = this.byId.get(id)
    if (!s) return
    s.color = color !== null && HEX.test(color) ? color : null
    this.structureChanged()
  }

  /**
   * Drags a session to another slot, swapping with whatever already holds it.
   * One structure change for the pair, so no client ever sees both sessions
   * claiming a slot, or one of them nowhere.
   */
  move(id: string, slot: number): void {
    const s = this.byId.get(id)
    if (!s || !Number.isInteger(slot) || slot < 1 || slot > SLOT_COUNT) return
    if (s.slot === slot) return
    const other = this.bySlot.get(slot)
    const from = s.slot
    this.bySlot.delete(from)
    if (other) {
      other.slot = from
      this.bySlot.set(from, other)
    }
    s.slot = slot
    this.bySlot.set(slot, s)
    this.structureChanged()
  }

  kill(id: string): void {
    const s = this.byId.get(id)
    if (!s) return
    s.dispose()
    this.bySlot.delete(s.slot)
    this.byId.delete(id)
    this.structureChanged()
  }

  /**
   * Explicit user-initiated respawn of a dead tile. Unlike daemon restore this
   * *does* re-run the recorded command, because the user asked for it.
   * With `resume`, a tile that ran a Claude conversation comes back to it
   * instead: a shell, with `claude --resume <id>` typed in, as on restore.
   */
  respawn(id: string, opts: { resume?: boolean } = {}): Session | undefined {
    const old = this.byId.get(id)
    if (!old) return undefined
    const resume = opts.resume === true && old.claude !== null
    const spec: SessionSpec = {
      slot: old.slot,
      cwd: old.cwd,
      command: old.command,
      name: old.name,
      color: old.color,
      autorun: !resume,
      // A dead tile that was a shell running Claude comes back to the same
      // conversation; one with its own command re-runs that instead.
      resume: old.claude,
      claudeArgs: old.claudeArgs,
    }
    // One change, not two. The new PTY gets a new id, so a client watching
    // this slot has to follow it there — and a client that is first told the
    // slot is empty concludes the session is gone and blanks its terminal
    // instead, a moment before the replacement arrives.
    this.quiet = true
    try {
      this.kill(id)
    } finally {
      this.quiet = false
    }
    return this.create(spec)
  }

  tick(now: number): void {
    for (const s of this.bySlot.values()) s.tick(now)
  }

  disposeAll(): void {
    for (const s of this.bySlot.values()) s.dispose()
    this.bySlot.clear()
    this.byId.clear()
  }

  private structureChanged(): void {
    if (!this.quiet) this.onStructureChange?.()
  }

  private firstEmptySlot(): number | null {
    for (let slot = 1; slot <= SLOT_COUNT; slot++) if (!this.bySlot.has(slot)) return slot
    return null
  }
}
