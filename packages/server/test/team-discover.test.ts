import { describe, it, expect } from 'vitest'
import type { AgentView, TeamDecision, TeamTask, Workspace } from '@tring/shared/team'
import {
  discover, hashId, subjectKey, summarize, type DiscoverInput, type DiscoverProject, type TicketInput, type TilePlace,
} from '../src/team/discover.ts'

const SYS = { kind: 'system' as const, label: 'tring' }

const place = (repo: string, branch: string | null, extra: Partial<TilePlace> = {}): TilePlace =>
  ({ repo, root: `/src/${repo}`, branch, worktree: null, defaultBranch: 'trunk', ...extra })

const tile = (id: string, slot: number, p: TilePlace | null, name: string | null = null) =>
  ({ id, slot, name, claude: null, place: p })

function input(projects: DiscoverProject[], extra: Partial<DiscoverInput> = {}): DiscoverInput {
  return { projects, tickets: [], stored: [], inUse: new Set(), now: 5, maxAgents: 4, ...extra }
}

function stored(over: Partial<Workspace>): Workspace {
  return {
    id: 'w1', name: 'Stored', projectId: 'p1', source: 'manual', derivedKey: null, ticketId: null, ticketKey: null, brief: '',
    repos: [], tiles: [], detached: [], phase: 'active', maxAgents: 4, roles: {}, createdBy: SYS, createdAt: 0, updatedAt: 0, ...over,
  }
}

const ref = (projectId: string, slot: number) => ({ projectId, slot, sessionId: null, claude: null, name: null })

describe('discover', () => {
  // A linked worktree of `shop` on `branch`.
  const linked = (branch: string | null, dir = `/src/shop.worktrees/${branch ?? 'detached'}`) => place('shop', branch, { worktree: dir })

  it('groups a tab\'s tiles by linked worktree, named after its branch', () => {
    const out = discover(input([
      { id: 'p1', name: 'Alpha', sessions: [tile('a', 0, linked('feature/pay')), tile('b', 1, linked('feature/pay')), tile('c', 2, linked('trunk'))] },
      { id: 'p2', name: 'Beta', sessions: [tile('f', 0, linked('feature/pay'))] },
    ]))
    const pick = (ids: string[]) => out.find((f) => f.sessionIds.join() === ids.join())!
    expect(out).toHaveLength(3)
    expect(pick(['a', 'b']).workspace).toMatchObject({ name: 'feature/pay', source: 'derived', derivedKey: 'p1|shop|feature/pay', projectId: 'p1' })
    expect(pick(['c']).workspace.name).toBe('trunk')
    // The same branch in another tab is another workspace.
    expect(pick(['f']).workspace.id).not.toBe(pick(['a', 'b']).workspace.id)
    expect(pick(['f']).projectName).toBe('Beta')
    expect(out.every((f) => !f.stored)).toBe(true)
  })

  it('never groups tiles because their main checkout is on the same branch: each is its own', () => {
    const out = discover(input([{ id: 'p1', name: 'Alpha', sessions: [
      tile('a', 0, place('shop', 'feature/pay'), 'Refund copy'), tile('b', 1, place('shop', 'feature/pay')),
      tile('c', 2, place('shop', 'trunk')), tile('d', 3, null), tile('e', 4, null),
    ] }]))
    expect(out.map((f) => f.sessionIds)).toEqual([['a'], ['b'], ['c'], ['d'], ['e']])
    expect(out.map((f) => f.workspace.name)).toEqual(['Refund copy', 'slot 1', 'slot 2', 'slot 3', 'slot 4'])
    expect(out[0]!.workspace.derivedKey).toBe('p1|@0')
    // A main checkout's branch is not the workspace's: only the default branch is shown.
    expect(out[0]!.workspace.repos).toEqual([{ repo: 'shop', root: '/src/shop', branch: null, worktree: null, baseBranch: 'trunk' }])
    expect(out[2]!.workspace.repos[0]!.branch).toBe('trunk')
  })

  it('the CHV-2844 checkout: a CHV-3516 review and a git-history question are not its workspace', () => {
    const main = place('cypherview.reporting-1', 'hotfix/CHV-2844-add-logging-for-no-data', { defaultBranch: 'release/20261214' })
    const out = discover(input([{ id: 'cv', name: 'CYPHERVIEW', sessions: [
      tile('review', 5, main, 'CHV-3516 Reporting review'),
      tile('geo', 15, main, 'Geofence In Progress history'),
    ] }]))
    expect(out).toHaveLength(2)
    const review = out.find((f) => f.sessionIds.includes('review'))!.workspace
    const geo = out.find((f) => f.sessionIds.includes('geo'))!.workspace
    expect(review).toMatchObject({ name: 'CHV-3516 Reporting review', ticketKey: 'CHV-3516', derivedKey: 'cv|#CHV-3516' })
    expect(geo).toMatchObject({ name: 'Geofence In Progress history', ticketKey: null, derivedKey: 'cv|@15' })
    expect(out.map((f) => f.workspace.name).some((n) => n.includes('CHV-2844'))).toBe(false)
    expect(review.repos[0]!.branch).toBeNull()
  })

  it('groups by ticket key from the name, the conversation title, a worktree branch or the first prompt', () => {
    const out = discover(input([{ id: 'p1', name: 'A', sessions: [
      tile('a', 0, place('shop', 'trunk'), 'CHV-1234 API'),
      { ...tile('b', 1, place('shop', 'other')), opening: { title: 'Tests for CHV-1234', prompt: null } },
      tile('c', 2, linked('feature/chv-1234-ui')),
      { ...tile('d', 3, null), opening: { title: null, prompt: 'Please look at CHV-1234 and fix UTF-8 handling' } },
      { ...tile('e', 4, null), opening: { title: null, prompt: 'Read RFC-7231 and SHA-256 notes' } },
    ] }]))
    expect(out.map((f) => f.sessionIds)).toEqual([['a', 'b', 'c', 'd'], ['e']])
    expect(out[0]!.workspace).toMatchObject({ name: 'CHV-1234 API', ticketKey: 'CHV-1234' })
    // The default branch and the worktree's branch are shown; another main checkout branch is not.
    expect(out[0]!.workspace.repos.map((r) => r.branch)).toEqual(['trunk', 'feature/chv-1234-ui'])
  })

  it('a key a prompt or title only mentions in passing does not group: the Geofence question stays its own', () => {
    const main = place('cypherview.reporting-1', 'hotfix/CHV-2844-add-logging-for-no-data')
    const brief = 'You are the developer on T3 in the tring workspace "tring tile reliability".\n' +
      'BUG 1: a derived workspace "hotfix/CHV-2844-add-logging-for-no-data" held "CHV-3516 Reporting review"…'
    const out = discover(input([{ id: 'cv', name: 'CYPHERVIEW', sessions: [
      tile('log', 0, main, 'CHV-2844 logging'),
      { ...tile('geo', 1, main), opening: { title: null, prompt: 'What changed in the geofence history since CHV-2844 merged?' } },
      { ...tile('t', 2, main), opening: { title: 'Geofence history after CHV-2844 landed', prompt: null } },
      { ...tile('team', 3, main), opening: { title: null, prompt: brief } },
    ] }]))
    expect(out.map((f) => f.sessionIds)).toEqual([['log'], ['geo'], ['t'], ['team']])
    expect(out.filter((f) => f.workspace.ticketKey === 'CHV-2844').map((f) => f.sessionIds)).toEqual([['log']])
  })

  it('subjectKey: the key a first line is about, not an aside', () => {
    expect(subjectKey('CHV-3516: review the reporting PR')).toBe('CHV-3516')
    expect(subjectKey('Fix CHV-41: the export times out')).toBe('CHV-41')
    expect(subjectKey('Please look at CHV-1234 and fix UTF-8 handling')).toBe('CHV-1234')
    expect(subjectKey('Port CHV-77 like CHV-12 did')).toBe('CHV-77')
    expect(subjectKey('Regression since CHV-12; fix it under CHV-90')).toBe('CHV-90')
    expect(subjectKey('Is the bug back now CHV-5 merged?')).toBeNull()
    expect(subjectKey('Read RFC-7231 and SHA-256 notes')).toBeNull()
    expect(subjectKey('Plan the sprint\nCHV-1, CHV-2 and CHV-3 are in it')).toBeNull()
    expect(subjectKey(null)).toBeNull()
  })

  it('a tile\'s own name beats its worktree branch; a key-less worktree groups by branch, or by folder when detached', () => {
    const out = discover(input([{ id: 'p1', name: 'A', sessions: [
      tile('a', 0, linked('feature/CHV-1-x'), 'CHV-2 spike'), tile('b', 1, linked('feature/CHV-1-x')),
      tile('c', 2, linked('feature/pay')), tile('d', 3, linked(null, '/wt/review')), tile('e', 4, linked(null, '/wt/review')),
    ] }]))
    expect(out.map((f) => [f.workspace.name, f.sessionIds])).toEqual([
      ['CHV-2 spike', ['a']], ['feature/CHV-1-x', ['b']], ['feature/pay', ['c']], ['review', ['d', 'e']],
    ])
  })

  it('names a ticket workspace by its key alone when no tile name or branch carries it', () => {
    const out = discover(input([{ id: 'p1', name: 'A', sessions: [{ ...tile('a', 0, null, 'Logging'), opening: { title: null, prompt: 'Do ABC-9' } }] }]))
    expect(out[0]!.workspace).toMatchObject({ name: 'ABC-9', ticketKey: 'ABC-9' })
  })

  it('gives a derived workspace the same id every time', () => {
    const projects = [{ id: 'p1', name: 'A', sessions: [tile('a', 0, linked('fix/1'))] }]
    const one = discover(input(projects))[0]!.workspace.id
    const two = discover(input([{ id: 'p1', name: 'Renamed', sessions: [tile('zz', 7, linked('fix/1'))] }]))[0]!.workspace.id
    expect(one).toBe(two)
    expect(one).toBe(hashId('d', 'p1|shop|fix/1'))
    expect(one).toMatch(/^d-[0-9a-f]{12}$/)
    expect(discover(input([{ id: 'p1', name: 'A', sessions: [tile('a', 3, null, 'XY-1 y')] }]))[0]!.workspace.id).toBe(hashId('d', 'p1|#XY-1'))
  })

  it('a renamed tile shows its new name; a workspace the user named keeps it', () => {
    const projects = [{ id: 'p1', name: 'A', sessions: [tile('a', 0, null, 'New name')] }]
    expect(discover(input(projects))[0]!.workspace.name).toBe('New name')
    const named = stored({ id: hashId('d', 'p1|@0'), source: 'derived', derivedKey: 'p1|@0', name: 'Mine', renamed: true })
    expect(discover(input(projects, { stored: [named] }))[0]!.workspace.name).toBe('Mine')
  })

  it('a stored derived workspace takes its group and keeps its tasks when its tiles close', () => {
    const key = 'p1|shop|fix/1'
    const w = stored({ id: hashId('d', key), source: 'derived', derivedKey: key, name: 'fix/1' })
    const live = discover(input([{ id: 'p1', name: 'A', sessions: [tile('a', 0, linked('fix/1'))] }], { stored: [w] }))
    expect(live).toHaveLength(1)
    expect(live[0]).toMatchObject({ stored: true, sessionIds: ['a'] })
    const closed = discover(input([{ id: 'p1', name: 'A', sessions: [] }], { stored: [w], inUse: new Set([w.id]) }))
    expect(closed).toHaveLength(1)
    expect(closed[0]).toMatchObject({ stored: true, sessionIds: [] })
  })

  it('re-derives workspaces stored by the old branch rule: adopted by their ticket, else gone when empty', () => {
    const old = (branch: string, over: Partial<Workspace> = {}) => {
      const key = `cv|cypherview.reporting-1|${branch}`
      return stored({ id: hashId('d', key), source: 'derived', derivedKey: key, name: branch, projectId: 'cv', ...over })
    }
    const hotfix = old('hotfix/CHV-2844-add-logging-for-no-data')
    const release = old('release-20261214')
    const kept = old('release/20261214', { renamed: true, name: 'Release notes' })
    const main = place('cypherview.reporting-1', 'hotfix/CHV-2844-add-logging-for-no-data')
    const projects = [{ id: 'cv', name: 'CYPHERVIEW', sessions: [
      tile('review', 5, main, 'CHV-3516 Reporting review'), tile('log', 6, main, 'CHV-2844 logging'),
    ] }]
    const out = discover(input(projects, { stored: [hotfix, release, kept] }))
    // The CHV-2844 tile takes the hotfix workspace, its id and tasks, under its new key.
    expect(out.find((f) => f.workspace.id === hotfix.id)).toMatchObject({
      stored: true, sessionIds: ['log'], workspace: { derivedKey: 'cv|#CHV-2844', ticketKey: 'CHV-2844', name: 'CHV-2844 logging' },
    })
    expect(out.find((f) => f.sessionIds.includes('review'))!.workspace.id).not.toBe(hotfix.id)
    // An empty one with nothing on it is not shown; one the user named, or with tasks, is.
    expect(out.some((f) => f.workspace.id === release.id)).toBe(false)
    expect(out.some((f) => f.workspace.id === kept.id)).toBe(true)
    expect(discover(input(projects, { stored: [release], inUse: new Set([release.id]) })).some((f) => f.workspace.id === release.id)).toBe(true)
    // No tile in two workspaces.
    const ids = out.flatMap((f) => f.sessionIds)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('release/20261214: tiles started in a checkout on it are each their own; its worktree is one workspace, not two', () => {
    const main = place('cypherview.reporting-1', 'release/20261214', { defaultBranch: 'master' })
    const wt = place('cypherview.reporting-1', 'release/20261214', { defaultBranch: 'master', worktree: '/src/cypherview.reporting-1-release-20261214' })
    const out = discover(input([{ id: 'cv', name: 'CYPHERVIEW', sessions: [
      tile('q', 0, main, 'Geofence In Progress history'), tile('r', 1, main), tile('w1', 2, wt), tile('w2', 3, wt, 'Release smoke tests'),
    ] }]))
    expect(out.map((f) => f.sessionIds)).toEqual([['q'], ['r'], ['w1', 'w2']])
    const release = out.filter((f) => /release.?20261214/.test(f.workspace.name))
    expect(release).toHaveLength(1)
    expect(release[0]!.workspace).toMatchObject({ name: 'release/20261214', derivedKey: 'cv|cypherview.reporting-1|release/20261214' })
  })

  it('a tile\'s own workspace goes with it once its ticket key or worktree is known: no orphan, no duplicate', () => {
    const own = stored({ id: hashId('d', 'p1|@3'), source: 'derived', derivedKey: 'p1|@3', name: 'slot 3', projectId: 'p1' })
    // Its first prompt has been read since: it names CHV-41.
    const keyed = { ...tile('a', 3, null), opening: { title: null, prompt: 'Fix CHV-41: the export times out' } }
    const out = discover(input([{ id: 'p1', name: 'A', sessions: [keyed] }], { stored: [own], inUse: new Set([own.id]) }))
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ stored: true, sessionIds: ['a'], workspace: { id: own.id, derivedKey: 'p1|#CHV-41', ticketKey: 'CHV-41' } })
    // Moved into a linked worktree instead: the same.
    const moved = discover(input([{ id: 'p1', name: 'A', sessions: [tile('a', 3, linked('spike/cache'))] }], { stored: [own], inUse: new Set([own.id]) }))
    expect(moved).toHaveLength(1)
    expect(moved[0]).toMatchObject({ sessionIds: ['a'], workspace: { id: own.id, derivedKey: 'p1|shop|spike/cache' } })
  })

  it('attach takes a tile out of its derived group; detach leaves it out, and is remembered', () => {
    const projects = [{ id: 'p1', name: 'A', sessions: [tile('a', 0, linked('fix/1')), tile('b', 1, linked('fix/1'))] }]
    const manual = stored({ id: 'm1', tiles: [ref('p1', 1)] })
    const out = discover(input(projects, { stored: [manual] }))
    expect(out.find((f) => f.workspace.id === 'm1')!.sessionIds).toEqual(['b'])
    expect(out.find((f) => f.workspace.source === 'derived')!.sessionIds).toEqual(['a'])

    const key = 'p1|shop|fix/1'
    const derived = stored({ id: hashId('d', key), source: 'derived', derivedKey: key, detached: [ref('p1', 0)] })
    const out2 = discover(input(projects, { stored: [derived] }))
    expect(out2.find((f) => f.workspace.id === derived.id)!.sessionIds).toEqual(['b'])
    expect(out2.flatMap((f) => f.sessionIds)).toEqual(['b'])

    // Detached from its ticket's workspace: in none, every time.
    const t = stored({ id: hashId('d', 'p1|#CHV-7'), source: 'derived', derivedKey: 'p1|#CHV-7', detached: [ref('p1', 0)] })
    const keyed = [{ id: 'p1', name: 'A', sessions: [tile('a', 0, null, 'CHV-7 a'), tile('b', 1, null, 'CHV-7 b')] }]
    expect(discover(input(keyed, { stored: [t] })).map((f) => f.sessionIds)).toEqual([['b']])
  })

  it('a tile with the ticket key of a workspace the orchestrator or the user started joins it', () => {
    const team = stored({ id: 'tw', source: 'team', ticketKey: 'CHV-3516', name: 'Review CHV-3516' })
    const done = stored({ id: 'old', source: 'manual', ticketKey: 'CHV-9', phase: 'done' })
    const projects = [{ id: 'p1', name: 'A', sessions: [
      tile('a', 0, null, 'CHV-3516 Reporting review'), tile('b', 1, null, 'CHV-9 again'), tile('c', 2, null, 'CHV-3516 tests'),
    ] }]
    const out = discover(input(projects, { stored: [team, done] }))
    expect(out.find((f) => f.workspace.id === 'tw')!.sessionIds).toEqual(['a', 'c'])
    expect(out.filter((f) => f.workspace.ticketKey === 'CHV-3516')).toHaveLength(1)
    // A finished one does not.
    expect(out.find((f) => f.sessionIds.includes('b'))!.workspace.source).toBe('derived')
    // Detached from it: in none.
    const detached = discover(input(projects, { stored: [{ ...team, detached: [ref('p1', 2)] }, done] }))
    expect(detached.find((f) => f.workspace.id === 'tw')!.sessionIds).toEqual(['a'])
    expect(detached.flatMap((f) => f.sessionIds)).not.toContain('c')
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
