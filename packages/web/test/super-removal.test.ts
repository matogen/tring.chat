import { describe, it, expect } from 'vitest'
import { removalText, uncommittedNote } from '../src/super/removal-model.ts'
import { workspace } from './super-fixtures.ts'

const tile = (over: Partial<{ sessionId: string | null; slot: number; name: string | null; busy: boolean }>) => ({
  sessionId: 's1', projectId: 'p2', slot: 1, name: 'Maya · developer', claude: 'c1', busy: false, ...over,
})

describe('the Delete… dialog of a workspace', () => {
  it('lists the agent tiles it closes, says its tab goes, and that git stays', () => {
    const t = removalText(workspace({ source: 'team', removal: { tiles: [tile({}), tile({ sessionId: 's2', slot: 2, name: null })], tab: { id: 'p2', name: 'ABC-12 Refunds' }, kept: 0 } }))
    expect(t.tiles).toEqual(['Maya · developer (slot 1)', 'slot 2 (slot 2)'])
    expect(t.lines.join(' ')).toMatch(/These 2 agent tiles close/)
    expect(t.lines.join(' ')).toMatch(/Its tab ABC-12 Refunds is removed/)
    expect(t.lines.join(' ')).toMatch(/Worktrees and branches are not touched/)
    expect(t.confirm).toBeNull()
  })

  it('asks for a tick before stopping a busy agent', () => {
    const t = removalText(workspace({ source: 'team', removal: { tiles: [tile({ busy: true }), tile({ slot: 2 })], tab: null, kept: 1 } }))
    expect(t.busy).toBe(1)
    expect(t.tiles[0]).toMatch(/at work/)
    expect(t.confirm).toBe('Stop the agent still at work')
    expect(t.lines.join(' ')).toMatch(/Its tab stays, with the 1 tile in it that it did not start/)
  })

  it('closes nothing of a derived workspace, and says so', () => {
    const t = removalText(workspace({ source: 'derived', removal: { tiles: [], tab: null, kept: 0 } }))
    expect(t.tiles).toEqual([])
    expect(t.confirm).toBeNull()
    expect(t.lines.join(' ')).toMatch(/No tiles close: the ones in it are yours/)
  })

  it('warns of uncommitted changes in its worktrees', () => {
    const repo = (name: string, files: number) => ({
      repo: name, root: `/src/${name}`, worktree: null, branch: 'feature/x', baseBranch: 'main', ahead: 0, behind: 0, commits: [], pr: null, error: null,
      uncommitted: Array.from({ length: files }, (_, i) => ({ path: `f${i}`, added: 1, removed: 0 })),
    })
    expect(uncommittedNote({ repos: [repo('shop', 0)] })).toBeNull()
    expect(uncommittedNote({ repos: [repo('shop', 3), repo('api', 0)] })).toMatch(/^Uncommitted changes in shop \(feature\/x\): 3 files\. They stay in the worktree,/)
  })
})
