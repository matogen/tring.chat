import { describe, it, expect } from 'vitest'
import { isFiltered, NO_FILTER, overviewGroups, toCard } from '../src/super/overview-model.ts'
import { task, workspace } from './super-fixtures.ts'

const repo = (repo: string, branch: string | null) => ({ repo, root: `/code/${repo}`, branch, worktree: null, baseBranch: 'main' })

const state = {
  workspaces: [
    workspace({ id: 'a', name: 'payments', projectId: 'p2', projectName: 'web', repos: [repo('web', 'feat/pay')], status: 'idle' }),
    workspace({ id: 'b', name: 'login bug', projectId: 'p1', projectName: 'api', repos: [repo('api', 'fix/login')], status: 'working', source: 'team' }),
    workspace({ id: 'c', name: 'audit', projectId: 'p1', projectName: 'api', status: 'error', approvals: 2, source: 'manual' }),
    workspace({ id: 'd', name: 'old', projectId: null, projectName: null }),
  ],
  tasks: [task({ id: 't1', workspaceId: 'a', title: 'Stripe webhook', key: 'T1' })],
}

describe('Overview grouping', () => {
  it('groups by tab in the bar\'s order, closed tabs last, most urgent first within a tab', () => {
    const g = overviewGroups(state, NO_FILTER, ['p1', 'p2'])
    expect(g.map((x) => [x.projectId, x.name])).toEqual([['p1', 'api'], ['p2', 'web'], [null, 'Closed tabs']])
    expect(g[0]!.workspaces.map((w) => w.id)).toEqual(['c', 'b'])
    expect(g[2]!.workspaces[0]!.closed).toBe(true)
  })

  it('narrows to one tab', () => {
    expect(overviewGroups(state, NO_FILTER, ['p1', 'p2'], 'p2').map((x) => x.projectId)).toEqual(['p2'])
  })

  it('counts progress from the managed columns', () => {
    const c = toCard(workspace({ counts: { backlog: 2, 'in-progress': 1, review: 0, done: 3, blocked: 1 }, repos: [repo('api', 'x'), repo('db', null)] }))
    expect([c.done, c.total]).toEqual([3, 7])
    expect(c.places).toEqual(['api · x', 'db'])
  })
})

describe('Overview search and filters', () => {
  const ids = (f: Partial<typeof NO_FILTER>) => overviewGroups(state, { ...NO_FILTER, ...f }, ['p1', 'p2']).flatMap((g) => g.workspaces.map((w) => w.id))

  it('searches name, branch, repo and task titles, every word', () => {
    expect(ids({ query: 'login' })).toEqual(['b'])
    expect(ids({ query: 'fix/login' })).toEqual(['b'])
    expect(ids({ query: 'WEB' })).toEqual(['a'])
    expect(ids({ query: 'stripe' })).toEqual(['a'])
    expect(ids({ query: 'stripe api' })).toEqual([])
  })

  it('filters by status, approvals and source', () => {
    expect(ids({ status: 'working' })).toEqual(['b'])
    expect(ids({ approvals: true })).toEqual(['c'])
    expect(ids({ source: 'manual' })).toEqual(['c'])
  })

  it('knows when it is filtered', () => {
    expect(isFiltered(NO_FILTER)).toBe(false)
    expect(isFiltered({ ...NO_FILTER, query: ' x ' })).toBe(true)
    expect(isFiltered({ ...NO_FILTER, source: 'team' })).toBe(true)
  })
})

describe('a stalled workspace', () => {
  const stalled = workspace({ id: 's', name: 'reliability', projectId: 'p1', projectName: 'api', status: 'stalled', stall: 'T1 in review, no reviewer at work' })
  const idle = workspace({ id: 'i', name: 'aaa', projectId: 'p1', projectName: 'api', status: 'idle' })
  const working = workspace({ id: 'w', name: 'aab', projectId: 'p1', projectName: 'api', status: 'working' })

  it('carries why on its card, and comes before working and idle ones', () => {
    expect(toCard(stalled)).toMatchObject({ status: 'stalled', stall: 'T1 in review, no reviewer at work' })
    expect(toCard(idle).stall).toBeUndefined()
    const [g] = overviewGroups({ workspaces: [idle, working, stalled], tasks: [] }, NO_FILTER, ['p1'])
    expect(g!.workspaces.map((w) => w.id)).toEqual(['s', 'w', 'i'])
  })

  it('can be filtered on', () => {
    const g = overviewGroups({ workspaces: [idle, stalled], tasks: [] }, { ...NO_FILTER, status: 'stalled' }, ['p1'])
    expect(g.flatMap((x) => x.workspaces.map((w) => w.id))).toEqual(['s'])
  })
})
