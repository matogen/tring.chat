/**
 * Brings sleeping tiles' Claude Code back: only on the tabs someone has open,
 * and a few at a time.
 *
 * After a restart every tile used to type `claude --resume` at once: thirty
 * Claude Codes (about half a gigabyte each, plus their MCP servers) starting
 * together left the machine unusable. Now a restored tile sleeps (Session
 * `asleep`, parked 'restore'), as does one parked on a tab nobody had open
 * ('away', parking.ts). The waker brings them back while their tab is open,
 * `atOnce` at a time: the next once one has reported in (Session.waking ends),
 * and none while free memory is under `minFree`. A ticket's tiles are brought
 * back whichever tab is open, so its agents carry on. A tile parked for being
 * idle on an open tab ('idle') is left for the user to look at or type into.
 */

import type { Memory } from './workflow/memory.ts'

export interface WakeableSession {
  id: string
  projectId: string
  slot: number
  parked: { why: string } | null
  /** Brought back, and its Claude Code has not reported in yet. */
  waking: boolean
  unpark(): boolean
}

export interface WakerDeps {
  sessions: () => WakeableSession[]
  /** Tabs (projects) a client has open now. */
  viewedProjects: () => Set<string>
  /** Tiles a client is looking at now: brought back first. */
  viewed: () => Set<string>
  /** A ticket's tile: brought back whichever tab is open. */
  driven: (sessionId: string) => boolean
  /** Claude Codes started at once. */
  atOnce: () => number
  memory: () => Promise<Memory>
  /** Below this much free memory nothing more is started. */
  minFree: number
  now?: () => number
}

/** How long a read of free memory is trusted: on Windows each read is a PowerShell run. */
const MEMORY_MS = 15_000

export class Waker {
  private running = false
  private mem: { at: number; m: Memory } | null = null
  private held = false

  constructor(private readonly d: WakerDeps) {}

  /** The tiles waiting to be brought back now, first first. */
  waiting(): WakeableSession[] {
    const tabs = this.d.viewedProjects()
    const viewed = this.d.viewed()
    const rank = (s: WakeableSession): number => (viewed.has(s.id) ? 0 : this.d.driven(s.id) ? 1 : 2)
    return this.d.sessions()
      .filter((s) => {
        const why = s.parked?.why
        if (why === 'restore' && this.d.driven(s.id)) return true
        return (why === 'restore' || why === 'away') && tabs.has(s.projectId)
      })
      .sort((a, b) => rank(a) - rank(b) || a.slot - b.slot)
  }

  /** One look: brings back as many as there is room for. Returns their ids. */
  async tick(): Promise<string[]> {
    if (this.running) return []
    this.running = true
    try {
      const waiting = this.waiting()
      if (!waiting.length) return []
      const starting = this.d.sessions().filter((s) => s.waking).length
      const room = Math.max(0, this.d.atOnce() - starting)
      if (!room) return []
      if (await this.lowMemory()) return []
      const woken: string[] = []
      for (const s of waiting.slice(0, room)) if (s.unpark()) woken.push(s.id)
      return woken
    } finally {
      this.running = false
    }
  }

  private async lowMemory(): Promise<boolean> {
    const now = (this.d.now ?? Date.now)()
    if (!this.mem || now - this.mem.at >= MEMORY_MS) {
      const m = await this.d.memory().catch(() => null)
      if (m) this.mem = { at: now, m }
    }
    const low = !!this.mem && this.mem.m.free < this.d.minFree
    if (low && !this.held) console.warn(`tring: ${(this.mem!.m.free / 2 ** 30).toFixed(1)} GB free; holding back sleeping Claude Code tiles until there is more`)
    this.held = low
    return low
  }
}
