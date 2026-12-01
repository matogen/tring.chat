/**
 * Parks idle Claude Code tiles to free memory. Each Claude Code process holds
 * about half a gigabyte, and one more process per MCP server it starts; with
 * thirty tiles open that was 15 GB, nearly all of it idle.
 *
 * A tile is parked when its Claude Code has been idle (done or waiting, not
 * busy) for the configured minutes, nothing waits on the user in it, nobody is
 * looking at it, and it is not one of a ticket's tiles (the workflow closes
 * those itself). Parking ends that Claude Code process and what it started;
 * the shell and the tile stay, and so does the conversation on disk. Looking
 * at the tile, typing into it, or the orchestrator sending it a prompt brings
 * Claude Code back in the same conversation (Session.unpark: --resume).
 */

export interface ParkableSession {
  id: string
  claude: { id: string; cwd: string } | null
  tracker: { status: string; since: number }
  /** The shell's process id. */
  pid: number | null
  parked: unknown
  agentUp(): boolean
  park(): boolean
}

export interface ParkerDeps {
  sessions: () => ParkableSession[]
  /** Minutes idle before a tile is parked; 0 is off. */
  minutes: () => number
  /** Something in the inbox waits on the user in this tile (a permission, a question). */
  waitsOnUser: (sessionId: string) => boolean
  /** Tiles a client is looking at now. */
  viewed: () => Set<string>
  /** A ticket's tile: the workflow runner manages it. */
  driven: (sessionId: string) => boolean
  /** The Claude Code process running under a shell, if any. */
  claudePid: (shellPid: number) => Promise<number | null>
  /** Ends a process and everything under it. */
  kill: (pid: number) => Promise<void>
  now?: () => number
}

export class Parker {
  constructor(private readonly d: ParkerDeps) {}

  /** One look: parks every tile that qualifies, and returns their ids. */
  async sweep(): Promise<string[]> {
    const minutes = this.d.minutes()
    if (!(minutes > 0)) return []
    const now = (this.d.now ?? Date.now)()
    const viewed = this.d.viewed()
    const parked: string[] = []
    for (const s of this.d.sessions()) {
      if (!s.claude || s.parked || s.pid === null || !s.agentUp()) continue
      if (s.tracker.status !== 'idle' && s.tracker.status !== 'done') continue
      if (now - s.tracker.since < minutes * 60_000) continue
      if (viewed.has(s.id) || this.d.driven(s.id) || this.d.waitsOnUser(s.id)) continue
      const pid = await this.d.claudePid(s.pid)
      if (pid === null) continue
      if (!s.park()) continue
      await this.d.kill(pid)
      parked.push(s.id)
    }
    return parked
  }
}
