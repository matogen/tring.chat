import type { WorkspaceRemoval } from '@tring/shared/team'
import { claudeUnder, type Proc } from '../workflow/reaper.ts'

/**
 * Closes what deleting a workspace closes (Team.removal): each agent tile it
 * started, its Claude Code ended with everything it started first (as the
 * Parker ends an idle one: taskkill /T on Windows), then the tile itself; and
 * the tab started for it, when nothing else is left in it.
 *
 * Git is out of reach here on purpose: worktrees and branches stay, and so do
 * the conversations on disk, to resume later.
 */

export interface CloseDeps {
  /** A live tile's shell pid, or null when it has none (or is gone). */
  shellPid(sessionId: string): number | null
  /** Closes a tile: its PTY and shell, and its place in the ring. */
  kill(sessionId: string): void
  /** Forgets tiles of a tab not opened since the restart: they have no process. */
  forget(projectId: string, slots: number[]): void
  /** The live tile in that slot running that conversation: an asleep one whose tab was opened meanwhile. */
  liveAt(projectId: string, slot: number, claude: string | null): string | null
  /** The tiles in a tab now, live and asleep: its slots. */
  tabSlots(projectId: string): number[]
  deleteProject(projectId: string): void
  /** Every process, with its parent; read once. */
  processes(): Promise<Proc[]>
  /** Ends a process and everything under it. */
  killTree(pid: number): Promise<void>
}

export async function closeRemoval(r: WorkspaceRemoval, d: CloseDeps): Promise<void> {
  // An asleep tile whose tab was opened since the plan is a live one now.
  const tiles = r.tiles.map((t) => (t.sessionId === null ? { ...t, sessionId: d.liveAt(t.projectId, t.slot, t.claude) } : t))
  const live = tiles.filter((t): t is typeof t & { sessionId: string } => t.sessionId !== null)
  const procs = live.length
    ? await d.processes().catch((err: Error): Proc[] => {
      console.warn('tring: listing processes to end a deleted workspace\'s agents; only their tiles close:', err.message)
      return []
    })
    : []
  for (const t of live) {
    const shell = d.shellPid(t.sessionId)
    const agent = shell === null ? null : claudeUnder(procs, shell)
    if (agent !== null) await d.killTree(agent)
    d.kill(t.sessionId)
  }
  const asleep = new Map<string, number[]>()
  for (const t of tiles) if (t.sessionId === null) asleep.set(t.projectId, [...asleep.get(t.projectId) ?? [], t.slot])
  for (const [projectId, slots] of asleep) d.forget(projectId, slots)
  // Looked at again: a tile the user opened in it while the agents were ended keeps the tab, and itself.
  if (r.tab && d.tabSlots(r.tab.id).length === 0) d.deleteProject(r.tab.id)
}
