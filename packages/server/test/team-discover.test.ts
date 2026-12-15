import { describe, it, expect } from 'vitest'
import type { AgentView, TeamDecision, TeamTask, Workspace } from '@tring/shared/team'
import {
  discover, hashId, summarize, type DiscoverInput, type DiscoverProject, type TicketInput, type TilePlace,
} from '../src/team/discover.ts'

const SYS = { kind: 'system' as const, label: 'tring' }

const place = (repo: string, branch: string | null, extra: Partial<TilePlace> = {}): TilePlace =>
  ({ repo, root: `/src/${repo}`, branch, worktree: null, defaultBranch: 'trunk', ...extra })

const tile = (id: string, slot: number, p: TilePlace | null, name: string | null = null) =>
  ({ id, slot, name, claude: null, place: p })

function input(projects: DiscoverProject[], extra: Partial<DiscoverInput> = {}): DiscoverInput {
  return { projects, tickets: [], stored: [], now: 5, maxAgents: 4, ...extra }
}

function stored(over: Partial<Workspace>): Workspace {
  return {
    id: 'w1', name: 'Stored', projectId: 'p1', source: 'manual', derivedKey: null, ticketId: null, ticketKey: null, brief: '',
    repos: [], tiles: [], detached: [], phase: 'active', maxAgents: 4, roles: {}, createdBy: SYS, createdAt: 0, updatedAt: 0, ...over,
  }
}

const ref = (projectId: string, slot: number) => ({ projectId, slot, sessionId: null, claude: null, name: null })

describe('discover', () => {
  it('groups each tab\'s tiles by repo and branch, named after the branch', () => {
    const out = discover(input([
      { id: 'p1', name: 'Alpha', sessions: [
        tile('a', 0, place('shop', 'feature/pay')), tile('b', 1, place('shop', 'feature/pay')),
        tile('c', 2, place('shop', 'trunk')), tile('d', 3, null), tile('e', 4, null),
      ] },
      { id: 'p2', name: 'Beta', sessions: [tile('f', 0, place('shop', 'feature/pay'))] },
    ]))
    const pick = (ids: string[]) => out.find((f) => f.sessionIds.join() === ids.join())!
    expect(out).toHaveLength(4)
    expect(pick(['a', 'b']).workspace).toMatchObject({ name: 'feature/pay', source: 'derived', derivedKey: 'p1|shop|feature/pay', projectId: 'p1' })
    // On the remote's default branch: the repository's name.
    expect(pick(['c']).workspace.name).toBe('shop')
    // No git: the tab's name.
    expect(pick(['d', 'e']).workspace.name).toBe('Alpha')
    // The same branch in another tab is another workspace.
    expect(pick(['f']).workspace.id).not.toBe(pick(['a', 'b']).workspace.id)
    expect(pick(['f']).projectName).toBe('Beta')
    expect(out.every((f) => !f.stored)).toBe(true)
  })

  it('gives a derived workspace the same id every time', () => {
    const projects = [{ id: 'p1', name: 'A', sessions: [tile('a', 0, place('shop', 'fix/1'))] }]
    const one = discover(input(projects))[0]!.workspace.id
    const two = discover(input([{ id: 'p1', name: 'Renamed', sessions: [tile('zz', 7, place('shop', 'fix/1'))] }]))[0]!.workspace.id
    expect(one).toBe(two)
    expect(one).toBe(hashId('d', 'p1|shop|fix/1'))
    expect(one).toMatch(/^d-[0-9a-f]{12}$/)
  })

  it('a renamed tab shows its new name; a workspace the user named keeps it', () => {
    const projects = [{ id: 'p1', name: 'New name', sessions: [tile('a', 0, null)] }]
    expect(discover(input(projects))[0]!.workspace.name).toBe('New name')
    const named = stored({ id: hashId('d', 'p1||'), source: 'derived', derivedKey: 'p1||', name: 'Mine', renamed: true })
    expect(discover(input(projects, { stored: [named] }))[0]!.workspace.name).toBe('Mine')
  })

  it('a stored derived workspace takes its group and keeps its tasks when its tiles close', () => {
    const key = 'p1|shop|fix/1'
    const w = stored({ id: hashId('d', key), source: 'derived', derivedKey: key, name: 'fix/1' })
    const live = discover(input([{ id: 'p1', name: 'A', sessions: [tile('a', 0, place('shop', 'fix/1'))] }], { stored: [w] }))
    expect(live).toHaveLength(1)
    expect(live[0]).toMatchObject({ stored: true, sessionIds: ['a'] })
    const closed = discover(input([{ id: 'p1', name: 'A', sessions: [] }], { stored: [w] }))
    expect(closed).toHaveLength(1)
    expect(closed[0]).toMatchObject({ stored: true, sessionIds: [] })
  })

  it('attach takes a tile out of its derived group; detach leaves it out of one', () => {
    const projects = [{ id: 'p1', name: 'A', sessions: [tile('a', 0, place('shop', 'fix/1')), tile('b', 1, place('shop', 'fix/1'))] }]
    const manual = stored({ id: 'm1', tiles: [ref('p1', 1)] })
    const out = discover(input(projects, { stored: [manual] }))
    expect(out.find((f) => f.workspace.id === 'm1')!.sessionIds).toEqual(['b'])
    expect(out.find((f) => f.workspace.source === 'derived')!.sessionIds).toEqual(['a'])

    const key = 'p1|shop|fix/1'
    const derived = stored({ id: hashId('d', key), source: 'derived', derivedKey: key, detached: [ref('p1', 0)] })
    const out2 = discover(input(projects, { stored: [derived] }))
    expect(out2.find((f) => f.workspace.id === derived.id)!.sessionIds).toEqual(['b'])
  })

  it('keeps a workspace whose tab closed, with projectId null', () => {
    const team = stored({ id: 't1', source: 'team', projectId: 'gone', tiles: [ref('gone', 0)] })
    const out = discover(input([{ id: 'p1', name: 'A', sessions: [] }], { stored: [team] }))
    expect(out).toEqual([expect.objectContaining({ projectName: null, sessionIds: [], stored: true })])
    expect(out[0]!.workspace.projectId).toBeNull()
  })

  it('mirrors each multi-PR ticket as a workspace of its tab\'s tiles', () => {
    const ticket: TicketInput = {
      id: 'tk1', key: 'ABC-12', localKey: 'ABC-12', title: 'Refund flow', text: 'Do refunds', projectId: 'p2',
      repos: [{ repo: 'shop', root: '/src/shop', baseBranch: 'trunk', prUrl: null, prState: null }],
    }
    const out = discover(input([
      { id: 'p1', name: 'A', sessions: [tile('a', 0, place('shop', 'fix/1'))] },
      { id: 'p2', name: 'ABC-12', sessions: [tile('b', 0, place('shop', 'abc-12-1')), tile('c', 1, place('shop', 'abc-12-2'))] },
    ], { tickets: [ticket] }))
    const t = out.find((f) => f.workspace.source === 'ticket')!
    expect(t.workspace).toMatchObject({ name: 'Refund flow', ticketId: 'tk1', ticketKey: 'ABC-12', brief: 'Do refunds', projectId: 'p2' })
    expect(t.workspace.repos).toEqual([{ repo: 'shop', root: '/src/shop', branch: null, worktree: null, baseBranch: 'trunk' }])
    expect(t.sessionIds).toEqual(['b', 'c'])
    // Its tab's tiles are the ticket's, not derived workspaces of their own.
    expect(out.filter((f) => f.workspace.source === 'derived').map((f) => f.sessionIds)).toEqual([['a']])
    // A tile attached by hand elsewhere belongs to that workspace only.
    const manual = stored({ id: 'm1', projectId: 'p2', tiles: [ref('p2', 1)] })
    const again = discover(input([{ id: 'p2', name: 'ABC-12', sessions: [tile('b', 0, null), tile('c', 1, null)] }], { tickets: [ticket], stored: [manual] }))
    expect(again.find((f) => f.workspace.source === 'ticket')!.sessionIds).toEqual(['b'])
    expect(again.find((f) => f.workspace.id === 'm1')!.sessionIds).toEqual(['c'])
  })
})

describe('summarize', () => {
  const agent = (sessionId: string, over: Partial<AgentView> = {}): AgentView => ({
    sessionId, projectId: 'p1', projectName: 'A', slot: 0, name: null, claude: true, status: 'idle', parked: false, exitCode: null,
    model: null, role: null, workspaceId: null, taskIds: [], repo: null, branch: null, cwd: '/', lastActivityAt: 0,
    waiting: null, openCards: 0, error: null, note: null, ...over,
  })
  const found = (sessionIds: string[], over: Partial<Workspace> = {}) => ({ workspace: stored(over), projectName: 'A', sessionIds, stored: true })
  const task = (column: TeamTask['column']) => ({ workspaceId: 'w1', column }) as TeamTask

  it('counts tasks per column, agents, approvals and errors, and picks the most urgent status', () => {
    const [v] = summarize([found(['a', 'b', 'c'])], [task('backlog'), task('done'), task('done')],
      [{ workspaceId: 'w1', status: 'open' } as TeamDecision],
      [agent('a', { status: 'busy' }), agent('b', { waiting: 'permission' }), agent('c', { claude: false })])
    expect(v!.counts).toEqual({ backlog: 1, 'in-progress': 0, review: 0, done: 2, blocked: 0 })
    expect(v).toMatchObject({ activeAgents: 2, approvals: 2, errors: 0, status: 'waiting' })
    expect(summarize([found(['a'])], [], [], [agent('a', { error: 'boom' })])[0]!.status).toBe('error')
    expect(summarize([found(['a'])], [], [], [agent('a', { status: 'busy' })])[0]!.status).toBe('working')
    expect(summarize([found(['a'])], [], [], [agent('a')])[0]!.status).toBe('idle')
    expect(summarize([found([])], [], [], [])[0]!.status).toBe('empty')
    expect(summarize([found([], { phase: 'awaiting-approval' })], [], [], [])[0]!.approvals).toBe(1)
  })

  it('is not "waiting on you" when its agents only sit idle with tasks in review, or left a "finished" card', () => {
    const t = (column: TeamTask['column'], assigned = false) => ({ workspaceId: 'w1', column, assignee: assigned ? {} : null }) as TeamTask
    const idle = [agent('a', { waiting: 'reply', taskIds: ['T1'] }), agent('b', { waiting: 'reply', taskIds: ['T3'] })]
    const board = [t('review', true), t('review', true), ...Array.from({ length: 5 }, () => t('backlog'))]
    expect(summarize([found(['a', 'b'])], board, [], idle)[0]).toMatchObject({ status: 'review', approvals: 0 })
    expect(summarize([found(['a'])], [t('backlog'), t('done', true)], [], [agent('a')])[0]!.status).toBe('ready')
    expect(summarize([found(['a'])], [t('backlog', true)], [], [agent('a')])[0]!.status).toBe('idle')
    // What really needs you still wins.
    expect(summarize([found(['a', 'b'])], board, [], [idle[0]!, agent('b', { waiting: 'permission' })])[0]!.status).toBe('waiting')
    expect(summarize([found(['a'])], board, [{ workspaceId: 'w1', status: 'open' } as TeamDecision], [agent('a')])[0]!.status).toBe('waiting')
  })
})
