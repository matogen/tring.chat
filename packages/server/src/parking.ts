/**
 * Parks idle Claude Code tiles to free memory. Each Claude Code process holds
 * about half a gigabyte, and one more process per MCP server it starts; with
 * thirty tiles open that was 15 GB, nearly all of it idle.
 *
 * A tile is parked when its Claude Code has been idle (done or waiting, not
 * busy, not paused on background work, and silent) long enough, nothing waits
 * on the user in it, nobody is looking at it,
 * and it is not one of a ticket's tiles (the workflow closes those itself).
 * Long enough is `minutes` on a tab someone has open ('idle': it comes back
 * when looked at or typed into), and the shorter `awayMinutes` on a tab nobody
 * has open ('away': it comes back when its tab is opened, waking.ts). Parking
 * ends that Claude Code process and what it started; the shell and the tile
 * stay, and so does the conversation on disk (Session.unpark: --resume).
 *
 * A tile whose Claude Code still runs a command it started in the background
 * (a dev server, a long build, a Monitor) is not parked: that would end the
 * command too (runsJob).
 */

import { BURST_GAP_MS, SUSTAINED_BYTES, SUSTAINED_MS } from '@tring/shared/status'
import { claudeUnder, type Proc } from './workflow/reaper.ts'

/**
 * Whether a tile's output is the agent at work (ParkableSession.heardAt), by
 * the tracker's own rule for busy: output kept up for SUSTAINED_MS, or
 * SUSTAINED_BYTES inside one burst. A status line, title or clock an idle
 * Claude Code repaints now and then is a few bytes with gaps between, so it
 * does not keep an idle tile from being parked; a working agent's spinner does.
 */
export class Pulse {
  private start: number | null = null
  private last: number | null = null
  private bytes = 0

  /** True when this chunk makes the output sustained. */
  feed(bytes: number, now: number): boolean {
    if (this.last !== null && now - this.last > BURST_GAP_MS) { this.start = null; this.bytes = 0 }
    this.last = now
    if (this.start === null) this.start = now
    this.bytes += bytes
    return now - this.start >= SUSTAINED_MS || this.bytes >= SUSTAINED_BYTES
  }
}

/**
 * Whether a Claude Code is still running a command it started: a background
 * Bash command, a dev server, a Monitor. Parking would end it with Claude
 * Code. Its Bash tool runs each command in a shell that sources Claude Code's
 * shell snapshot; where command lines are not known (Windows), any shell under
 * it counts. Its MCP servers are not shells, and do not count.
 */
export function runsJob(procs: Proc[], claudePid: number): boolean {
  const kids = new Map<number, Proc[]>()
  for (const p of procs) if (p.pid !== p.ppid) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p])
  const shell = /^(bash|sh|zsh|dash|fish)(\.exe)?$/i
  for (let q = [...(kids.get(claudePid) ?? [])]; q.length;) {
    const p = q.shift()!
    if (p.args !== undefined ? /[\\/]shell-snapshots[\\/]/.test(p.args) : shell.test(p.name ?? '')) return true
    q.push(...(kids.get(p.pid) ?? []))
  }
  return false
}

export interface ParkableSession {
  id: string
  projectId: string
  claude: { id: string; cwd: string } | null
  tracker: { status: string; since: number }
  /** The shell's process id. */
  pid: number | null
  parked: unknown
  /**
   * When its Claude Code was last brought back, typed into or looked at. The
   * tracker's `since` is when it went done or idle, which a glance does not
   * change: idle counted from there alone parked a tile again within a minute
   * of the user looking away, and every glance relaunched Claude Code.
   */
  wokeAt: number
  /**
   * When its PTY last printed sustained output (Pulse) or its agent last sent
   * a hook. `done` stays `done` while an agent a Stop hook sent back to work
   * (a ralph loop) carries on, so idle counts from here too.
   */
  heardAt: number
  /**
   * Its agent's last Stop left a background shell, Monitor, subagent or wakeup
   * in flight, which wakes it again: paused, not idle, however long the work
   * takes. Parking it would kill that work. A shell that never exits (a dev
   * server, a watcher) so keeps its tile from being parked for as long as it
   * runs, by design: ending the agent would end the server too.
   */
  pausedOnWork: boolean
  agentUp(): boolean
  park(why: 'idle' | 'away'): boolean
}

export interface ParkerDeps {
  sessions: () => ParkableSession[]
  /** Minutes idle before a tile on an open tab is parked; 0 is off. */
  minutes: () => number
  /** Minutes idle before a tile on a tab nobody has open is parked; 0 is off. */
  awayMinutes: () => number
  /** Something in the inbox waits on the user in this tile (a permission, a question). */
  waitsOnUser: (sessionId: string) => boolean
  /** Tiles a client is looking at now. */
  viewed: () => Set<string>
  /** Tabs (projects) a client has open now. */
  viewedProjects: () => Set<string>
  /** A ticket's tile: the workflow runner manages it. */
  driven: (sessionId: string) => boolean
  /**
   * Every process, with its parent. Read at most once a sweep: on Windows it
   * is a PowerShell WMI query of about half a second, and one per tile made a
   * sweep of thirty idle tiles a quarter of a minute of it.
   */
  processes: () => Promise<Proc[]>
  /** Ends a process and everything under it. */
  kill: (pid: number) => Promise<void>
  now?: () => number
}

export class Parker {
  /** When each tile, and each tab, was last seen looked at, by a sweep. */
  private readonly seen = new Map<string, number>()
  private readonly seenTab = new Map<string, number>()
  private running = false

  constructor(private readonly d: ParkerDeps) {}

  /**
   * One look: parks every tile that qualifies, and returns their ids. A sweep
   * still running (a slow process list on a loaded machine) is not joined by
   * another, which would only add to the load.
   */
  async sweep(): Promise<string[]> {
    if (this.running) return []
    this.running = true
    try {
      return await this.sweepOnce()
    } finally {
      this.running = false
    }
  }

  private async sweepOnce(): Promise<string[]> {
    const minutes = this.d.minutes()
    const away = this.d.awayMinutes()
    if (!(minutes > 0) && !(away > 0)) return []
    const now = (this.d.now ?? Date.now)()
    const viewed = this.d.viewed()
    const tabs = this.d.viewedProjects()
    for (const id of viewed) this.seen.set(id, now)
    for (const id of tabs) this.seenTab.set(id, now)
    const sessions = this.d.sessions()
    const live = new Set(sessions.map((s) => s.id))
    for (const id of this.seen.keys()) if (!live.has(id)) this.seen.delete(id)
    const due: { s: ParkableSession; why: 'idle' | 'away' }[] = []
    for (const s of sessions) {
      if (!s.claude || s.parked || s.pid === null || !s.agentUp()) continue
      if (s.tracker.status !== 'idle' && s.tracker.status !== 'done') continue
      if (s.pausedOnWork) continue
      if (viewed.has(s.id) || this.d.driven(s.id) || this.d.waitsOnUser(s.id)) continue
      const open = tabs.has(s.projectId)
      const limit = open ? minutes : away
      if (!(limit > 0)) continue
      // On a tab nobody has open, idle counts from when it was last open too.
      const idleFrom = Math.max(s.tracker.since, s.wokeAt, s.heardAt, this.seen.get(s.id) ?? 0, open ? 0 : this.seenTab.get(s.projectId) ?? 0)
      if (now - idleFrom < limit * 60_000) continue
      due.push({ s, why: open ? 'idle' : 'away' })
    }
    if (!due.length) return []
    const procs = await this.d.processes()
    const parked: string[] = []
    for (const { s, why } of due) {
      const pid = claudeUnder(procs, s.pid!)
      if (pid === null || runsJob(procs, pid)) continue
      if (!s.park(why)) continue
      await this.d.kill(pid)
      parked.push(s.id)
    }
    return parked
  }
}
