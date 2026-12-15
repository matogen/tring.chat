import { describe, it, expect } from 'vitest'
import { breadcrumb, HOME, notesByKind, resolveRoute, workspaceActivity } from '../src/super/nav-model.ts'
import { agentRows, exitActions, membersOf, sortAgents, statusWords } from '../src/super/agents-model.ts'
import { relTime } from '../src/super/time.ts'
import { agent, task, workspace } from './super-fixtures.ts'

const state = { workspaces: [workspace({ id: 'w1', name: 'payments', projectId: 'p1', projectName: 'api' })] }
const names = (id: string) => (id === 'p1' ? 'api' : id === 'p2' ? 'web' : null)
const labels = (r: Parameters<typeof breadcrumb>[0]) => breadcrumb(r, state, names).map((c) => c.label)

describe('breadcrumb', () => {
  it('is always there, on the overview too', () => {
    expect(labels(HOME)).toEqual(['Super-Orchestrator', 'All projects', 'Overview'])
    expect(labels({ ...HOME, projectId: 'p2' })).toEqual(['Super-Orchestrator', 'web', 'Overview'])
  })

  it('goes project › workspace › view inside a workspace, each crumb back a level', () => {
    const crumbs = breadcrumb({ ...HOME, workspaceId: 'w1', tab: 'terminals' }, state, names)
    expect(crumbs.map((c) => c.label)).toEqual(['Super-Orchestrator', 'api', 'payments', 'Terminals'])
    expect(crumbs[0]!.to).toEqual(HOME)
    expect(crumbs[1]!.to).toEqual({ ...HOME, projectId: 'p1' })
    expect(crumbs[2]!.to).toMatchObject({ workspaceId: 'w1', tab: 'board' })
    expect(crumbs[3]!.to).toBeNull()
  })

  it('names the orchestrator agent\'s own view', () => {
    expect(labels({ ...HOME, agent: true })).toEqual(['Super-Orchestrator', 'Orchestrator agent'])
  })

  it('falls back when a workspace or tab is gone', () => {
    expect(resolveRoute({ ...HOME, workspaceId: 'gone', projectId: 'p1' }, state, ['p1'])).toEqual({ ...HOME, projectId: 'p1' })
    expect(resolveRoute({ ...HOME, projectId: 'p9' }, state, ['p1'])).toEqual(HOME)
    expect(resolveRoute({ ...HOME, workspaceId: 'w1' }, state, ['p1'])).toMatchObject({ workspaceId: 'w1', projectId: 'p1' })
  })
})

describe('agent list', () => {
  it('puts what waits on you first, then errors, then work, newest activity first', () => {
    const sorted = sortAgents([
      agent({ sessionId: 'idle', status: 'idle', lastActivityAt: 9 }),
      agent({ sessionId: 'busy-old', status: 'busy', lastActivityAt: 1 }),
      agent({ sessionId: 'busy-new', status: 'busy', lastActivityAt: 5 }),
      agent({ sessionId: 'err', status: 'idle', error: 'exit 1' }),
      agent({ sessionId: 'ask', status: 'idle', waiting: 'decision' }),
      agent({ sessionId: 'gone', status: 'exited' }),
    ]).map((a) => a.sessionId)
    expect(sorted).toEqual(['ask', 'err', 'busy-new', 'busy-old', 'idle', 'gone'])
  })

  it('shows the workspace, task keys, and "—" for an unknown model', () => {
    const rows = agentRows({
      agents: [agent({ sessionId: 's1', slot: 3, workspaceId: 'w1', taskIds: ['t1', 'zz'] })],
      workspaces: state.workspaces,
      tasks: [task({ id: 't1', key: 'T4' })],
    })
    expect(rows[0]).toMatchObject({ name: 'slot 3', workspace: 'payments', tasks: ['T4'], model: '—' })
    expect(statusWords({ status: 'busy', waiting: null, error: null, parked: false })).toBe('working')
    expect(statusWords({ status: 'busy', waiting: 'permission', error: null, parked: false })).toBe('waiting: permission')
  })
})

describe('a tile whose tool failed, or whose process exited', () => {
  it('a live agent with a failed Bash call reads as what it is doing, with the failure as a note', () => {
    const [row] = agentRows({ agents: [agent({ status: 'idle', note: 'Bash failed: Exit code 1' })], workspaces: [], tasks: [] })
    expect(row).toMatchObject({ error: null, note: 'Bash failed: Exit code 1' })
    expect(statusWords(row!)).toBe('idle')
  })

  it('only an exited tile offers Restart, and Resume when it ran a Claude conversation', () => {
    expect(exitActions('idle', true)).toEqual([])
    expect(exitActions('busy', true)).toEqual([])
    expect(exitActions('exited', true)).toEqual(['restart', 'resume'])
    expect(exitActions('exited', false)).toEqual(['restart'])
  })
})

describe('activity and notes', () => {
  const by = { kind: 'user' as const, label: 'you' }
  it('lists one workspace\'s events newest first, by group', () => {
    const ev = [
      { id: '1', workspaceId: 'w1', at: 1, kind: 'task-created' as const, actor: by, text: '' },
      { id: '2', workspaceId: 'w1', at: 3, kind: 'comment' as const, actor: by, text: '' },
      { id: '3', workspaceId: 'w2', at: 2, kind: 'comment' as const, actor: by, text: '' },
      { id: '4', workspaceId: 'w1', at: 2, kind: 'commit' as const, actor: by, text: '' },
    ]
    expect(workspaceActivity(ev, 'w1', 'all').map((e) => e.id)).toEqual(['2', '4', '1'])
    expect(workspaceActivity(ev, 'w1', 'git').map((e) => e.id)).toEqual(['4'])
  })

  it('groups notes by kind in the fixed order', () => {
    const n = (id: string, kind: 'plan' | 'requirement', at: number) => ({ id, kind, text: '', by, at, taskId: null })
    expect(notesByKind([n('a', 'plan', 1), n('b', 'requirement', 1), n('c', 'plan', 2)]).map((g) => [g.kind, g.notes.map((x) => x.id)]))
      .toEqual([['requirement', ['b']], ['plan', ['c', 'a']]])
  })
})

describe('relative time', () => {
  const now = 1_000_000_000
  it('is short and never negative', () => {
    expect(relTime(now - 2000, now)).toBe('just now')
    expect(relTime(now + 5000, now)).toBe('just now')
    expect(relTime(now - 45_000, now)).toBe('45s ago')
    expect(relTime(now - 3 * 60_000, now)).toBe('3m ago')
    expect(relTime(now - 5 * 3600_000, now)).toBe('5h ago')
    expect(relTime(now - 3 * 86400_000, now)).toBe('3d ago')
    expect(relTime(0, now)).toBe('—')
    expect(relTime(null, now)).toBe('—')
  })
})

describe('agents inside a workspace (T10)', () => {
  const state = {
    agents: [
      agent({ sessionId: 'a1', name: 'developer T1', role: 'developer', workspaceId: 'w1' }),
      agent({ sessionId: 'a2', name: 'code-reviewer T5', role: 'code-reviewer', workspaceId: 'w1' }),
      agent({ sessionId: 'b1', name: 'developer B', role: 'developer', workspaceId: 'w2' }),
      agent({ sessionId: 'loose', name: 'shell', workspaceId: null }),
    ],
    workspaces: [workspace({ id: 'w1', name: 'payments', sessionIds: ['a1', 'a2'] }), workspace({ id: 'w2', name: 'search', sessionIds: ['b1'] })],
    tasks: [],
  }

  it('lists and offers only the workspace\'s own agents, never another workspace\'s', () => {
    expect(membersOf(state, state.workspaces[0]!).map((a) => a.sessionId)).toEqual(['a1', 'a2'])
    expect(agentRows(state, state.workspaces[0]!).map((r) => r.sessionId).sort()).toEqual(['a1', 'a2'])
    expect(agentRows(state, state.workspaces[1]!).map((r) => r.sessionId)).toEqual(['b1'])
  })

  it('keeps every agent in the global view', () => {
    expect(agentRows(state).map((r) => r.sessionId).sort()).toEqual(['a1', 'a2', 'b1', 'loose'])
  })
})
