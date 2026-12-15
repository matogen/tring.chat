import { readlinkSync } from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { spawn, type IPty } from 'node-pty'
import type { Terminal as TerminalT } from '@xterm/headless'
import type { SerializeAddon as SerializeAddonT } from '@xterm/addon-serialize'
import { inputKind } from '@tring/shared/input'
import { ActivityTracker, DEFAULT_IDLE_MS } from '@tring/shared/status'
import { DEFAULT_SCROLLBACK, type ScreenSnapshot, type SessionInfo } from '@tring/shared/protocol'
import { snapshot } from './snapshot.ts'
import { Pulse } from './parking.ts'
import { useModernWidths } from './widths.ts'
import { commandArgs, defaultShell, interactiveArgs, isShellPrompt, promptInput, shQuote, usesPosixCd } from './shell.ts'
import { NO_CONVERSATION, resumeNotFound } from './type-prompt.ts'

// Both xterm packages are CJS bundles that assign their exports in a way
// Node's ESM lexer cannot detect, so `import { Terminal }` resolves to
// undefined under a native loader even though bundlers cope. Requiring them
// explicitly is correct at runtime; `typeof import(...)` keeps the types.
const require = createRequire(import.meta.url)
const { Terminal } = require('@xterm/headless') as typeof import('@xterm/headless')
const { SerializeAddon } = require('@xterm/addon-serialize') as typeof import('@xterm/addon-serialize')

/** How often to re-read the shell's working directory. */
const CWD_POLL_MS = 2000
/** Grace period for rc files to finish before checking where we landed. */
const CWD_ENFORCE_MS = 400
/** Claude Code draws its input box a moment after its first hook: what waited to be typed goes in after this. */
const UP_SETTLE_MS = 1500
/** A brought-back Claude Code that has not reported in by now is not coming: what waited is dropped, never typed into a shell. */
const WAKE_GIVE_UP_MS = 90_000
/** How long a typed `claude --resume` is watched for a conversation that is not there. */
const RESUME_WATCH_MS = 60_000
/** Output kept while watching: the message, and a line or two around it. */
const RESUME_TAIL = 400
/** Escape sequences (CSI, OSC), stripped before the resume watch reads the text. */
// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g

/**
 * Turns off what makes a terminal type on its own: focus reports (`?1004`)
 * and every mouse tracking mode with its encodings. See `settleModes`.
 */
const REPORTS_OFF = '\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?9l\x1b[?1006l\x1b[?1016l\x1b[?1015l\x1b[?1005l'
/**
 * A focus report (`ESC [ I`, `ESC [ O`) or a mouse report (SGR `ESC [ < b;x;y M`,
 * URXVT `ESC [ b;x;y M` for `?1015`, or legacy X10), one or more of them and nothing else.
 */
const REPORTS_ONLY = /^(?:\x1b\[[IO]|\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[\d+;\d+;\d+M|\x1b\[M[\s\S]{3})+$/
/** A program turning focus or mouse reports on (`h`) or off (`l`), in what it prints. */
const REPORT_MODE = /\x1b\[\?(?:\d+;)*(?:9|100[0-6]|101[56])(?:;\d+)*([hl])/g
/**
 * How long after a program turned reports on, as printed, they count as on
 * whatever the mirror says: it parses a moment after browsers have the
 * output, and one may already report (see staleReports).
 */
const REPORTS_ON_GRACE_MS = 500
/** How long PowerShell or cmd gets to clear its line on Escape before tring types (see typeClean). */
const CLEAR_SETTLE_MS = 80

/** Why a tile's Claude Code is not running: see Session.parked. */
export type ParkReason = 'idle' | 'away' | 'restore'

/** The Claude Code conversation a tile was running, from its SessionStart hook. */
export interface ClaudeConversation {
  id: string
  /** Where Claude was started; its transcripts are filed under this directory. */
  cwd: string
}

/**
 * Claude Code's session ids are UUIDs. Anything else is refused before it is
 * kept, because the id is later typed into a shell.
 */
const CLAUDE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * What a running Claude Code hands its own child processes. A daemon started
 * from inside Claude (`npm run dev` in an agent's terminal) would pass them to
 * every tile, and a `claude` there then runs as that session's child: it saves
 * no transcript of its own, so there is nothing to resume later. Only these
 * per-process ones go; settings a user exports (CLAUDE_CODE_USE_BEDROCK, …) stay.
 */
const INHERITED_CLAUDE = [
  'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
]

export function claudeConversation(v: unknown): ClaudeConversation | null {
  if (!v || typeof v !== 'object') return null
  const { id, cwd } = v as Record<string, unknown>
  if (typeof id !== 'string' || !CLAUDE_ID.test(id)) return null
  return { id, cwd: typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : '' }
}

export interface SessionOptions {
  /** Marks a folder trusted for Claude Code just before `claude --resume` is typed there (claude-trust.ts). */
  trust?: (cwd: string) => void
  id: string
  projectId: string
  projectName: string
  slot: number
  cwd: string
  command?: string | null
  name?: string | null
  color?: string | null
  url: string
  /** The daemon's bearer token, exported as $TRING_TOKEN. Null when disabled. */
  token?: string | null
  scrollback?: number
  idleMs?: number
  /** Overrides the platform default; see shell.ts. */
  shell?: string
  /**
   * Whether to actually execute `command`. False on daemon restore, which
   * spawns a plain shell in the right cwd but keeps the recorded command so
   * the tile can offer it as a re-run — auto-executing whatever was there
   * last time is how four dev servers end up fighting over a port.
   */
  autorun?: boolean
  /**
   * A Claude conversation to reopen: typed into the shell as
   * `claude --resume <id>` once rc files have run, so quitting Claude leaves
   * the tile the shell it was before. Ignored when `command` autoruns.
   */
  resume?: ClaudeConversation | null
  /**
   * Restored from disk: `resume` is not typed in, the tile starts parked
   * ('restore') and the waker brings its Claude Code back when its tab is open
   * (waking.ts), a few tiles at a time rather than every tile at once.
   */
  asleep?: boolean
  /**
   * Options typed in front of `--resume` when that conversation is reopened
   * (a multi-PR workflow tile's settings, tools and permission mode). Built by
   * tring, never from user input; kept so a restart reopens the tile as it was.
   */
  claudeArgs?: string | null
}

/**
 * One PTY, its headless mirror, and its activity state (spec §4.1).
 *
 * The mirror is what makes reloading the page free: the daemon holds the
 * screen and scrollback, so a client can attach at any time and be sent a
 * full replay. Out-of-band signals are parsed out of the same stream rather
 * than a second channel.
 */
export class Session {
  readonly id: string
  readonly projectId: string
  /** Changes only through SessionManager.move; `$TRING_SLOT` keeps the spawn-time value. */
  slot: number
  readonly command: string | null
  readonly claudeArgs: string | null
  name: string | null
  color: string | null
  title: string | null = null
  /** The conversation running here, kept so a restart can reopen it. */
  claude: ClaudeConversation | null = null
  /** What the agent said when it last stopped (Stop hook), for the orchestrator. */
  lastMessage: string | null = null
  /** When the agent last stopped; 0 for never. */
  stoppedAt = 0
  /** When it was last given a prompt, typed or sent by the orchestrator; 0 for never. */
  promptedAt = 0
  /**
   * Where the agent in this tile is working, from the `cwd` every Claude Code
   * hook reports. Not the shell's directory: an agent that has moved into a
   * git worktree (`claude --worktree`, or its own `cd`) is there, while the
   * shell that started it never moved. Null when no agent has reported.
   */
  agentCwd: string | null = null
  /** The conversation's transcript (`transcript_path` in every hook); null until one reports. */
  transcript: string | null = null
  /** Its last tool failure (PostToolUseFailure hook), in words; null again once a prompt goes in. */
  lastError: string | null = null

  readonly tracker: ActivityTracker

  onData: ((data: string) => void) | null = null
  onStatusChange: (() => void) | null = null
  onExit: ((code: number) => void) | null = null

  private readonly pty: IPty
  private readonly term: TerminalT
  private readonly serializer: SerializeAddonT
  private lastSnapshot: string | null = null
  private disposed = false

  private readonly spawnCwd: string
  private readonly trust: ((cwd: string) => void) | null
  /** When a program last turned reports on, as printed (0 once off again); see REPORTS_ON_GRACE_MS. */
  private reportsOnAt = 0
  /** Its shell is a POSIX one (bash, zsh…), not PowerShell or cmd. */
  private readonly posixShell: boolean
  private liveCwd: string | null = null
  private lastCwdPoll = 0
  private enforceTimer: NodeJS.Timeout | null = null
  private hasInput = false
  /**
   * Its Claude Code is not running, to save memory; the conversation to bring
   * back, and why: idle on the tab you have open, idle on a tab nobody has
   * open (parking.ts), or restored and not brought back yet (waking.ts).
   */
  parked: { id: string; cwd: string; why: ParkReason } | null = null
  /** When it was last brought back, typed into or looked at: parking counts idle from here too. */
  wokeAt = 0
  /**
   * When its PTY last printed sustained output (parking.ts Pulse: not a
   * status-line repaint) or its agent last sent a hook. The tracker's `done`
   * does not go back to busy on output, so an agent a Stop hook sent back to
   * work (a ralph loop) is `done` for as long as it works: parking counts idle
   * from here too.
   */
  heardAt = 0
  private readonly pulse = new Pulse()
  /** Its agent's last Stop left work in flight that wakes it again (hand-back.ts pendingWork): never parked. */
  pausedOnWork = false
  /**
   * Brought back, and its Claude Code has not reported in yet: what waits to
   * be typed until it has, and whom to tell if it never is (dropQueue).
   */
  private wakeQueue: Array<{ type: () => void; dropped?: (why: string) => void }> | null = null
  private wakeTimer: NodeJS.Timeout | null = null
  /** A `claude --resume` typed here and not yet up: its output is read for "No conversation found". */
  private resumeWatch: { id: string; tail: string; until: number } | null = null

  /** A device is looking at it now (ws.ts focus). */
  looked(): void {
    this.wokeAt = Date.now()
  }

  /** Brought back and still starting: its Claude Code has not reported in yet. */
  get waking(): boolean {
    return this.wakeQueue !== null
  }

  /** Fires when the shell moves, so the new location gets persisted. */
  onCwdChange: (() => void) | null = null
  /** Fires when Claude starts, switches or ends a conversation here. */
  onClaudeChange: (() => void) | null = null

  /**
   * Where the shell *is*, not where it started. A session spawned in a project
   * root that the developer then `cd`s out of must come back to where they
   * were working, not to the root.
   */
  get cwd(): string {
    return this.liveCwd ?? this.spawnCwd
  }

  constructor(opts: SessionOptions) {
    this.id = opts.id
    this.projectId = opts.projectId
    this.slot = opts.slot
    this.spawnCwd = opts.cwd
    this.trust = opts.trust ?? null
    this.command = opts.command ?? null
    this.claudeArgs = opts.claudeArgs ?? null
    this.name = opts.name ?? null
    this.color = opts.color ?? null
    this.tracker = new ActivityTracker(Date.now(), opts.idleMs ?? DEFAULT_IDLE_MS)

    const shell = opts.shell ?? defaultShell()
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
    for (const k of INHERITED_CLAUDE) delete env[k]
    env['TRING_SESSION_ID'] = this.id
    env['TRING_SLOT'] = String(this.slot)
    env['TRING_PROJECT'] = opts.projectName
    env['TRING_URL'] = opts.url
    // So the documented Stop hook can authenticate without anyone pasting a
    // secret into settings.json. Deleted rather than left inherited when the
    // daemon has no token, so $TRING_TOKEN is never a stale one from the
    // environment the daemon happened to start in.
    if (opts.token) env['TRING_TOKEN'] = opts.token
    else delete env['TRING_TOKEN']

    const autorun = opts.autorun ?? true
    const args = this.command && autorun
      ? commandArgs(shell, this.command)
      : interactiveArgs(shell)
    this.pty = spawn(shell, args, {
      name: 'xterm-256color',
      cols: 120,
      rows: 36,
      cwd: this.spawnCwd,
      env,
    })

    this.term = new Terminal({
      cols: 120,
      rows: 36,
      scrollback: opts.scrollback ?? DEFAULT_SCROLLBACK,
      allowProposedApi: true,
    })
    useModernWidths(this.term)
    this.serializer = new SerializeAddon()
    this.term.loadAddon(this.serializer)

    // onBell rather than scanning for 0x07: the parser knows the difference
    // between a real bell and the BEL that terminates an OSC sequence, which
    // a raw byte scan does not — every title change would look like a bell.
    this.term.onBell(() => this.signal((t, now) => t.bell(now)))
    this.term.onTitleChange((title) => {
      this.title = title
      this.onStatusChange?.()
    })
    // OSC 7 is the standard "my working directory is now X" sequence. Shells
    // that emit it (via PROMPT_COMMAND, or by default in many setups) keep us
    // exact and cost nothing; pollCwd covers the ones that do not.
    this.term.parser.registerOscHandler(7, (data) => {
      try {
        const url = new URL(data)
        if (url.protocol === 'file:') this.setCwd(decodeURIComponent(url.pathname))
      } catch {
        // Not a URL; ignore rather than let a stray sequence break parsing.
      }
      return true
    })
    this.term.parser.registerOscHandler(133, (data) => {
      const kind = data.split(';')[0]
      if (kind === 'C') this.signal((t, now) => t.commandStart(now))
      else if (kind === 'D') this.signal((t, now) => t.commandEnd(now))
      return true
    })

    this.pty.onData((chunk) => {
      if (this.pulse.feed(Buffer.byteLength(chunk), Date.now())) this.heardAt = Date.now()
      this.signal((t, now) => t.output(Buffer.byteLength(chunk), now))
      if (this.resumeWatch) this.watchResume(chunk)
      const modes = [...chunk.matchAll(REPORT_MODE)]
      if (modes.length) this.reportsOnAt = modes.at(-1)![1] === 'h' ? Date.now() : 0
      this.term.write(chunk)
      this.onData?.(chunk)
    })

    // A shell's rc file may cd elsewhere — `cd /mnt/c` in ~/.bashrc is a real
    // and common example — which would silently discard the directory the user
    // chose in the dialog. An explicit per-session choice should beat a global
    // default, so put the shell back once, after rc files have run.
    const interactive = !(this.command && autorun)
    const resume = interactive ? claudeConversation(opts.resume) : null
    this.claude = resume
    // Restored: its conversation waits, parked, for the waker (waking.ts).
    const sleeping = !!(resume && opts.asleep)
    if (sleeping) this.parked = { ...resume!, why: 'restore' }
    const posix = usesPosixCd(shell)
    this.posixShell = posix
    if (interactive && (posix || (resume && !sleeping))) {
      this.enforceTimer = setTimeout(() => {
        if (posix) this.enforceCwd()
        if (resume && !sleeping) this.typeResume(resume, posix)
      }, CWD_ENFORCE_MS)
      this.enforceTimer.unref?.()
    }

    this.pty.onExit(({ exitCode }) => {
      this.signal((t, now) => t.exit(exitCode, now))
      this.dropQueue(`its process exited (code ${exitCode}) before Claude Code was back`)
      // Said on its screen too: otherwise its last frame, an agent at its
      // prompt, looks alive while nothing typed into it can reach anything.
      // With the reports a crashed Claude Code left on turned off: nothing here reads them now.
      this.reportsOnAt = 0
      const said = `${REPORTS_OFF}\r\n\x1b[0m\x1b[2m[${exitNote(exitCode, this.claude !== null)}]\x1b[0m\r\n`
      this.term.write(said)
      this.onData?.(said)
      this.onExit?.(exitCode)
    })
  }

  write(data: string): void {
    if (this.disposed) return
    // A key in a parked tile wakes its Claude Code; the key itself is not for the shell.
    if (this.parked) { this.unpark(); return }
    // A browser that has not yet heard the modes are off still reports; the shell would print it.
    // Not for a moment after a program turned them on: the mirror may not show that, or its screen, yet.
    const justOn = this.reportsOnAt > 0 && Date.now() - this.reportsOnAt < REPORTS_ON_GRACE_MS
    if (REPORTS_ONLY.test(data) && !justOn && (this.staleReports(data) || this.settleModes(true) || this.atPromptWithInput())) return
    this.wokeAt = Date.now()
    this.hasInput = true
    this.signal((t, now) => t.input(now, inputKind(data)))
    this.pty.write(data)
  }

  /**
   * Runs `type` once Claude Code is up here: now if it is, else once a parked
   * tile has been brought back and reported in. A prompt or reply typed into a
   * tile while it sleeps would otherwise be lost, or land in the bare shell.
   */
  whenUp(type: () => void, dropped?: (why: string) => void): void {
    if (this.disposed) { dropped?.('its tile was closed'); return }
    if (this.parked) this.unpark()
    if (this.wakeQueue) this.wakeQueue.push({ type, dropped })
    else type()
  }

  /**
   * What waited to be typed will never be: each waiter is told why (a
   * send_prompt that answered "Queued" tells the orchestrator), rather than
   * the prompts going without a word.
   */
  private dropQueue(why: string): void {
    const queue = this.wakeQueue ?? []
    this.wakeQueue = null
    if (this.wakeTimer) clearTimeout(this.wakeTimer)
    this.wakeTimer = null
    for (const q of queue) q.dropped?.(why)
  }

  /** The PTY's size now: whichever client owns it (see size-owner.ts). */
  get cols(): number {
    return this.term.cols
  }

  get rows(): number {
    return this.term.rows
  }

  resize(cols: number, rows: number): void {
    // An exited PTY cannot be resized (node-pty throws, and a viewer's resize
    // turned that into a toast); its screen stays as it ended.
    if (this.disposed || cols < 1 || rows < 1 || this.tracker.status === 'exited') return
    try {
      this.pty.resize(cols, rows)
    } catch (err) {
      // Exited a moment before the tracker heard.
      if (/exited/i.test((err as Error).message)) return
      throw err
    }
    this.term.resize(cols, rows)
  }

  /** Full buffer including scrollback, for replay on focus or reconnect. */
  serialize(): string {
    return this.serializer.serialize({ scrollback: this.term.options.scrollback ?? 0 }) + this.mouseEncodingMode()
  }

  /**
   * The serialize addon restores the mouse *tracking* mode (`?1002h`, `?1003h`)
   * but not the report *encoding* the program asked for alongside it (`?1006h`
   * for SGR, which is what everything modern uses). A browser that attaches
   * from that replay therefore tracks the mouse in the legacy X10 encoding,
   * and xterm hands those reports out on its binary channel, which never
   * reaches the PTY — so wheel and click did nothing in Claude Code or vim,
   * on desktop as much as on a phone. The encoding is not public API on the
   * headless terminal, so it is read off the core defensively: an unknown
   * shape simply appends nothing, which is the old behaviour.
   */
  private mouseEncodingMode(): string {
    // The encoding outlives the tracking it was chosen for; only tracking
    // makes it matter, so a program that turned the mouse off leaves nothing.
    if (this.term.modes.mouseTrackingMode === 'none') return ''
    const core = (this.term as unknown as { _core?: { coreMouseService?: { activeEncoding?: string } } })._core
    switch (core?.coreMouseService?.activeEncoding) {
      case 'SGR': return '\x1b[?1006h'
      case 'SGR_PIXELS': return '\x1b[?1016h'
      case 'URXVT': return '\x1b[?1015h'
      case 'UTF8': return '\x1b[?1005h'
      default: return ''
    }
  }

  /**
   * Claude Code turns on focus reports and mouse tracking, and turns them off
   * again only when it quits cleanly. Ended any other way (parked, crashed,
   * killed with its window) it leaves them on, in this mirror and in the
   * browser, and the replay on every visit turns them back on. A shell does
   * not read them: each click, each mouse move over the tile and each switch
   * to or from its tab arrived at the prompt as `^[[I`, `^[[O` and
   * `^[[<35;40;12M`, as if typed. Once the tile is back at its shell's prompt
   * they are turned off here and in whoever is watching. Not in the alternate
   * screen, where a full-screen program (vim, less) asked for them itself.
   * True when they were on, or (with `drop`) when the tile is at a prompt.
   */
  private settleModes(drop = false): boolean {
    const m = this.term.modes
    const on = m.sendFocusMode || m.mouseTrackingMode !== 'none'
    if (!on && !drop) return false
    if (this.term.buffer.active.type !== 'normal' || !this.atShellPrompt()) return false
    if (on) this.term.write(REPORTS_OFF)
    // Also to a browser still reporting after the mirror settled: it missed the first one.
    this.onData?.(REPORTS_OFF)
    return true
  }

  /**
   * Reports for modes nothing in this tile turned on: a browser kept them
   * from a Claude Code that crashed, or from the tile this one replaced
   * (restart, resume), and nothing here reads them. At the shell they are
   * typed text, `[I[555;1;26M…` once its line editor eats the ESC, and once
   * one is on the line it no longer reads as a prompt, so settleModes alone
   * let every later one through. Dropped by mode, wherever they land, and
   * the browser told to stop.
   */
  private staleReports(data: string): boolean {
    const m = this.term.modes
    const focus = /\x1b\[[IO]/.test(data)
    const mouse = data.replace(/\x1b\[[IO]/g, '') !== ''
    if ((focus && m.sendFocusMode) || (mouse && m.mouseTrackingMode !== 'none')) return false
    this.onData?.(REPORTS_OFF)
    return true
  }

  /**
   * The shell's prompt with something already typed on it: the shell is
   * reading, whatever is on the line, so a report is never for it. Only
   * dropped, the modes left as they are: a Claude Code just typed there may
   * be the one that turned them on, a moment before it draws.
   */
  private atPromptWithInput(): boolean {
    if (this.term.buffer.active.type !== 'normal') return false
    const line = this.lastLine()
    return line !== null && promptInput(line) !== null
  }

  /** Focus and mouse reports off, in this mirror and in whoever is watching. */
  private reportsOff(): void {
    this.reportsOnAt = 0
    this.term.write(REPORTS_OFF)
    this.onData?.(REPORTS_OFF)
  }

  /**
   * Its Claude Code ended (SessionEnd, not a /clear): the reports it turned
   * on for its screen end with it, rather than at the next look at a prompt.
   */
  agentEnded(): void {
    if (this.disposed || this.term.buffer.active.type !== 'normal') return
    this.reportsOff()
  }

  /** Returns null when the visible buffer has not changed since last time. */
  /**
   * The current screen, ignoring the change gate below.
   *
   * A client that has just attached has never seen this session, however long
   * it has been quiet — and a shell sitting at its prompt never changes again,
   * so waiting for the gate to open means a black tile forever.
   */
  snapshotNow(): ScreenSnapshot {
    return snapshot(this.term)
  }

  /**
   * The last `lines` lines of screen and scrollback as plain text, trailing
   * blank lines dropped. What the orchestrator agent reads a tile through.
   */
  recentText(lines: number): string {
    const buf = this.term.buffer.active
    const line = (y: number): string => buf.getLine(y)?.translateToString(true) ?? ''
    // Counted back from the last line with anything on it: a shell that has
    // just started fills one line at the top, and the rows below it are blank.
    let end = buf.length
    while (end > 0 && !line(end - 1).trim()) end--
    const out: string[] = []
    for (let y = Math.max(0, end - Math.max(1, lines)); y < end; y++) out.push(line(y))
    return out.join('\n')
  }

  /**
   * The terminal is back at its shell's prompt: nothing runs in it. Read off
   * the last line with anything on it, joined across the rows it wrapped onto
   * (a worktree's path makes a long prompt).
   */
  atShellPrompt(): boolean {
    const line = this.lastLine()
    return line !== null && isShellPrompt(line)
  }

  /** The last line with anything on it, joined across the rows it wrapped onto; null on a blank screen. */
  private lastLine(): string | null {
    const buf = this.term.buffer.active
    let y = buf.length - 1
    while (y >= 0 && !buf.getLine(y)?.translateToString(true).trim()) y--
    if (y < 0) return null
    let line = buf.getLine(y)!.translateToString(true)
    while (y > 0 && buf.getLine(y)?.isWrapped) line = buf.getLine(--y)!.translateToString(true) + line
    return line
  }

  /**
   * Types a command of tring's at the shell's prompt on a clean line. What
   * is already on it (a report typed before it could be dropped) would run
   * in front of it: `[claude --resume …` was a PowerShell parse error. POSIX
   * shells take Ctrl+U in the same write; PowerShell and cmd clear on Escape,
   * which goes alone, or their line editor reads it as Alt with the next key.
   * That is PSReadLine's default Windows edit mode (RevertLine); in its Emacs
   * mode (Set-PSReadLineOption -EditMode Emacs) Escape is a meta prefix and
   * would take the command's first letter with it.
   */
  private typeClean(command: string): void {
    const line = this.lastLine()
    const typed = line === null ? '' : promptInput(line) ?? ''
    if (!typed) { this.pty.write(command); return }
    if (this.posixShell) { this.pty.write(`\x15${command}`); return }
    this.pty.write('\x1b')
    const t = setTimeout(() => { if (!this.disposed) this.pty.write(command) }, CLEAR_SETTLE_MS)
    t.unref?.()
  }

  /**
   * Claude Code is running here now. Not `claude`, which a restored tile has
   * from before the restart, before its conversation is back (or when it never
   * comes back): Claude has sent a hook since the tile started, its
   * conversation has not ended, and the tile is not back at its shell's prompt
   * (a crash ends it without a hook).
   */
  agentUp(): boolean {
    return this.tracker.status !== 'exited' && this.agentCwd !== null && !this.atShellPrompt()
  }

  /** The agent stopped and said this; see `lastMessage`. */
  said(text: string): void {
    this.lastMessage = text
    this.stoppedAt = Date.now()
  }

  /** Its agent sent a hook; see `heardAt`. */
  heard(): void {
    this.heardAt = Date.now()
  }

  /** Its agent stopped, with work in flight or not; see `pausedOnWork`. */
  paused(onWork: boolean): void {
    this.pausedOnWork = onWork
  }

  /** A prompt went in; see `promptedAt`. */
  prompted(): void {
    this.promptedAt = Date.now()
  }

  /** The agent reported where it is; null when it has ended. See `agentCwd`. */
  agentAt(dir: string | null): void {
    this.agentCwd = dir && path.isAbsolute(dir) ? dir : null
    // A brought-back Claude Code has reported in: what waited is typed once it has drawn its input box.
    if (this.agentCwd && this.wakeQueue) {
      if (this.wakeTimer) clearTimeout(this.wakeTimer)
      this.wakeTimer = setTimeout(() => this.woke(), UP_SETTLE_MS)
      this.wakeTimer.unref?.()
    }
  }

  private woke(): void {
    const queue = this.wakeQueue ?? []
    this.wakeQueue = null
    this.wakeTimer = null
    if (this.disposed) return
    for (const q of queue) q.type()
  }

  /** A tool failed (hook-route.ts); null clears it. */
  failed(error: string | null): void {
    this.lastError = error
  }

  /** Where the running conversation is recorded. Only an absolute .jsonl is kept. */
  transcriptAt(file: string): void {
    if (path.isAbsolute(file) && file.endsWith('.jsonl')) this.transcript = file
  }

  /** Only when the screen actually changed, which is what keeps 16 tiles cheap. */
  takeSnapshot(): ScreenSnapshot | null {
    const shot = snapshot(this.term)
    const key = JSON.stringify(shot.rows)
    if (key === this.lastSnapshot) return null
    this.lastSnapshot = key
    return shot
  }

  ack(): void {
    this.signal((t, now) => t.ack(now))
  }

  hook(): void {
    this.signal((t, now) => t.hook(now))
  }

  tick(now: number): void {
    this.signal((t) => t.tick(now))
    this.settleModes()
    if (now - this.lastCwdPoll >= CWD_POLL_MS) {
      this.lastCwdPoll = now
      this.pollCwd()
    }
  }

  /**
   * Reads the shell's real working directory from /proc, which needs no
   * cooperation from the shell at all — the common case on Linux and WSL,
   * where a stock bash emits no OSC 7. Elsewhere OSC 7 is the only source.
   */
  private pollCwd(): void {
    if (process.platform !== 'linux' || this.disposed) return
    try {
      this.setCwd(readlinkSync(`/proc/${this.pty.pid}/cwd`))
    } catch {
      // Process gone, or /proc not readable; keep the last known directory.
    }
  }

  /**
   * Claude Code's hook payload is the only source of these, and it reports a
   * conversation start (new, resumed, after /clear) and end. Null forgets it.
   */
  setClaude(conv: ClaudeConversation | null): void {
    const next = conv ? claudeConversation(conv) : null
    if (conv && !next) return
    if (next?.id === this.claude?.id && next?.cwd === this.claude?.cwd) return
    this.claude = next
    this.onClaudeChange?.()
  }

  /**
   * Typed straight to the PTY rather than through write(): it is tring's
   * keystroke, not the user's, and must not count as them having taken over
   * the shell. Skipped if they already have, since then the prompt is theirs.
   */
  private typeResume(conv: ClaudeConversation, posix: boolean): void {
    if (this.disposed || this.hasInput) return
    const cd = posix && conv.cwd && conv.cwd !== this.spawnCwd ? `cd -- ${shQuote(conv.cwd)} && ` : ''
    this.resumeIn(conv, cd)
  }

  /** Types `claude --resume <id>`, and watches what it prints for a conversation that is not there. */
  private resumeIn(conv: { id: string; cwd?: string | null }, cd: string): void {
    this.trust?.(conv.cwd || this.spawnCwd)
    this.resumeWatch = { id: conv.id, tail: '', until: Date.now() + RESUME_WATCH_MS }
    this.typeClean(`${cd}claude ${this.claudeArgs ? `${this.claudeArgs} ` : ''}--resume ${conv.id}\r`)
  }

  /** Output while a resume is typed: until Claude Code reports in, or the watch ends. */
  private watchResume(chunk: string): void {
    const w = this.resumeWatch!
    if (this.agentCwd || Date.now() > w.until) { this.resumeWatch = null; return }
    w.tail = (w.tail + chunk.replace(ESCAPES, '')).slice(-RESUME_TAIL)
    if (resumeNotFound(w.tail, w.id)) this.resumeFailed(w.id)
  }

  /**
   * `claude --resume` found no conversation and left the bare shell. Said,
   * rather than left looking like a Claude tile that never came up: the
   * conversation is forgotten (so no restart types it again), what waited to
   * be typed is dropped, and the agent view notes why.
   */
  private resumeFailed(id: string): void {
    this.resumeWatch = null
    this.lastError = `${NO_CONVERSATION} ${id}`
    console.warn(`tring: ${this.name ?? this.id}: ${NO_CONVERSATION} ${id}` +
      (this.wakeQueue?.length ? `; ${this.wakeQueue.length} prompt(s) not typed` : ''))
    this.dropQueue(`${NO_CONVERSATION} ${id}, so its Claude Code did not come back`)
    if (this.claude?.id === id) this.setClaude(null)
    this.onStatusChange?.()
  }

  /** Marks it parked, before its Claude Code is ended (parking.ts). False when there is no conversation to bring back. */
  park(why: Exclude<ParkReason, 'restore'> = 'idle'): boolean {
    if (this.disposed || !this.claude || this.parked || this.wakeQueue) return false
    this.parked = { id: this.claude.id, cwd: this.claude.cwd, why }
    this.onClaudeChange?.()
    return true
  }

  /**
   * Brings a parked tile's Claude Code back in its own conversation: the same
   * command it ran, with --resume. True when it was parked.
   */
  unpark(): boolean {
    const conv = this.parked
    if (this.disposed || !conv) return false
    this.parked = null
    this.wokeAt = Date.now()
    // Its last Claude Code was ended without a SessionEnd: not up until the new one reports in.
    this.agentCwd = null
    this.wakeQueue = []
    if (this.wakeTimer) clearTimeout(this.wakeTimer)
    this.wakeTimer = setTimeout(() => {
      // Never came up (a resume that failed): what waited is dropped rather than typed into the shell.
      if (this.wakeQueue?.length) console.warn(`tring: ${this.name ?? this.id}: Claude Code did not come back; ${this.wakeQueue.length} prompt(s) not typed`)
      this.dropQueue(`its Claude Code did not come back within ${WAKE_GIVE_UP_MS / 1000} s`)
    }, WAKE_GIVE_UP_MS)
    this.wakeTimer.unref?.()
    const posix = process.platform !== 'win32'
    const cd = posix && conv.cwd && conv.cwd !== this.spawnCwd ? `cd -- ${shQuote(conv.cwd)} && ` : ''
    this.resumeIn(conv, cd)
    this.onClaudeChange?.()
    return true
  }

  /** Runs once, only if the shell is not where it was asked to be. */
  private enforceCwd(): void {
    // Once the user has typed, the shell belongs to them — a corrective cd
    // would fight a directory they chose themselves, moments ago.
    if (this.disposed || this.hasInput || process.platform !== 'linux') return
    let actual: string
    try {
      actual = readlinkSync(`/proc/${this.pty.pid}/cwd`)
    } catch {
      return
    }
    if (actual === this.spawnCwd) return
    this.pty.write(`cd -- ${shQuote(this.spawnCwd)}\n`)
  }

  private setCwd(next: string): void {
    if (!next || next === this.cwd) return
    this.liveCwd = next
    this.onCwdChange?.()
  }

  /** The shell's process id (the workflow's reaper finds what runs under it). */
  get pid(): number | null {
    try { return this.pty.pid } catch { return null }
  }

  kill(): void {
    if (this.disposed) return
    try {
      this.pty.kill()
    } catch {
      // Already gone; onExit has fired or will.
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.enforceTimer) clearTimeout(this.enforceTimer)
    this.enforceTimer = null
    this.dropQueue('its tile was closed')
    this.kill()
    this.term.dispose()
  }

  info(): SessionInfo {
    return {
      id: this.id,
      projectId: this.projectId,
      slot: this.slot,
      name: this.name,
      title: this.title,
      cwd: this.cwd,
      command: this.command,
      color: this.color,
      status: this.tracker.status,
      since: this.tracker.since,
      exitCode: this.tracker.exitCode,
      ...(this.parked ? { parked: true } : {}),
    }
  }

  /** Runs a tracker mutation and fires onStatusChange only on a real change. */
  private signal(fn: (t: ActivityTracker, now: number) => void): void {
    const before = this.tracker.status
    fn(this.tracker, Date.now())
    if (this.tracker.status !== before) this.onStatusChange?.()
  }
}

/**
 * What an exited tile says on its screen: how it ended, and what its tile
 * offers (web exitActions): a restart, and its conversation back only when it ran one.
 */
export function exitNote(code: number | undefined, claude: boolean): string {
  const how = typeof code === 'number' ? `exited with code ${code}` : 'exited'
  return `${how}: ${claude ? 'restart it, or resume its conversation, from its tile' : 'restart it from its tile'}`
}
