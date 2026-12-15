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
  deleteProject(projectId: string): void
  /** Every process, with its parent; read once. */
  processes(): Promise<Proc[]>
  /** Ends a process and everything under it. */
  killTree(pid: number): Promise<void>
}

export async function closeRemoval(r: WorkspaceRemoval, d: CloseDeps): Promise<void> {
  const live = r.tiles.filter((t): t is typeof t & { sessionId: string } => t.sessionId !== null)
  const procs = live.length ? await d.processes().catch((): Proc[] => []) : []
  for (const t of live) {
    const shell = d.shellPid(t.sessionId)
    const agent = shell === null ? null : claudeUnder(procs, shell)
    if (agent !== null) await d.killTree(agent)
    d.kill(t.sessionId)
  }
  const asleep = new Map<string, number[]>()
  for (const t of r.tiles) if (t.sessionId === null) asleep.set(t.projectId, [...asleep.get(t.projectId) ?? [], t.slot])
  for (const [projectId, slots] of asleep) d.forget(projectId, slots)
  if (r.tab) d.deleteProject(r.tab.id)
}
