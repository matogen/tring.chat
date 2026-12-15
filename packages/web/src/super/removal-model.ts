import type { WorkspaceGit, WorkspaceView } from '@tring/shared/team'

/**
 * What the Delete… dialog says about a workspace (Team.removal): the tiles it
 * closes, the busy ones the user must agree to stop, its tab, and that git is
 * left alone.
 */
export interface RemovalText {
  /** Each tile that closes: "Maya · developer (slot 2), at work". */
  tiles: string[]
  /** Tiles at work now: deleting needs a tick to stop them (busyOk). */
  busy: number
  lines: string[]
  /** The tick the user must give first; null when nothing is at work. */
  confirm: string | null
}

export function removalText(w: Pick<WorkspaceView, 'source' | 'removal'>): RemovalText {
  const r = w.removal ?? { tiles: [], tab: null, kept: 0 }
  const tiles = r.tiles.map((t) => `${t.name ?? `slot ${t.slot}`} (slot ${t.slot})${t.busy ? ', at work' : t.sessionId === null ? ', not reopened since the restart' : ''}`)
  const busy = r.tiles.filter((t) => t.busy).length
  const lines = ['Its tasks, comments and notes go.']
  if (tiles.length) lines.push(`${tiles.length === 1 ? 'This agent tile closes' : `These ${tiles.length} agent tiles close`}, ending its Claude Code. Each conversation is kept, and noted in the Activity, to resume later.`)
  else lines.push(w.source === 'team' ? 'It has no agent tiles open.' : 'No tiles close: the ones in it are yours.')
  if (r.tab) lines.push(`Its tab ${r.tab.name} is removed.`)
  else if (r.kept) lines.push(`Its tab stays, with the ${r.kept} tile${r.kept === 1 ? '' : 's'} in it that it did not start.`)
  lines.push('Worktrees and branches are not touched: remove them yourself when you are done with them.')
  return {
    tiles, busy, lines,
    confirm: busy ? `Stop ${busy === 1 ? 'the agent' : `the ${busy} agents`} still at work` : null,
  }
}

/** A warning about work not committed in its worktrees, or null when there is none. */
export function uncommittedNote(git: WorkspaceGit): string | null {
  const dirty = git.repos.filter((r) => r.uncommitted.length)
  if (!dirty.length) return null
  const each = dirty.map((r) => `${r.repo}${r.branch ? ` (${r.branch})` : ''}: ${r.uncommitted.length} file${r.uncommitted.length === 1 ? '' : 's'}`)
  return `Uncommitted changes in ${each.join(', ')}. They stay in the worktree${dirty.length === 1 ? '' : 's'}, but an agent stopped mid-edit may leave them half done.`
}
