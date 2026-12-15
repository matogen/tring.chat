import { describe, it, expect } from 'vitest'
import { currentTask, type TeamComment } from '@tring/shared/team'
import { boardColumns, cardSignal, columnChips, dropIndex, moveFor, moveOptions, reportedPercent } from '../src/super/board-model.ts'
import { agent, task } from './super-fixtures.ts'

const tasks = [
  task({ id: 'a', column: 'backlog', order: 2 }),
  task({ id: 'b', column: 'backlog', order: 1 }),
  task({ id: 'c', column: 'backlog', order: 3 }),
  task({ id: 'd', column: 'in-progress', order: 0 }),
  task({ id: 'x', column: 'done', order: 0, workspaceId: 'other' }),
]
const cols = boardColumns(tasks, 'w1')

describe('Board columns', () => {
  it('has the five columns in order, each sorted by its managed order', () => {
    expect(cols.map((c) => c.label)).toEqual(['Backlog', 'In Progress', 'Review', 'Done', 'Blocked'])
    expect(cols[0]!.tasks.map((t) => t.id)).toEqual(['b', 'a', 'c'])
    expect(cols[3]!.tasks).toEqual([])
  })
})

describe('drag-and-drop index maths', () => {
  it('counts the cards whose middle is above the pointer', () => {
    expect(dropIndex([10, 30, 50], 5)).toBe(0)
    expect(dropIndex([10, 30, 50], 31)).toBe(2)
    expect(dropIndex([10, 30, 50], 99)).toBe(3)
    expect(dropIndex([], 10)).toBe(0)
  })

  it('moves between columns to the final index, clamped', () => {
    expect(moveFor(cols, 'a', 'in-progress', 0)).toEqual({ column: 'in-progress', index: 0 })
    expect(moveFor(cols, 'a', 'in-progress', 9)).toEqual({ column: 'in-progress', index: 1 })
    expect(moveFor(cols, 'a', 'review', -3)).toEqual({ column: 'review', index: 0 })
  })

  it('moves within a column, the card itself left out of the count', () => {
    // b, a, c: a (index 1) to the bottom is index 2 of the two others.
    expect(moveFor(cols, 'a', 'backlog', 2)).toEqual({ column: 'backlog', index: 2 })
    expect(moveFor(cols, 'c', 'backlog', 0)).toEqual({ column: 'backlog', index: 0 })
  })

  it('sends nothing when the card lands where it was, or is unknown', () => {
    expect(moveFor(cols, 'a', 'backlog', 1)).toBeNull()
    expect(moveFor(cols, 'nope', 'backlog', 0)).toBeNull()
  })
})

describe('the phone\'s column switcher', () => {
  it('has a chip per column with its count, one active', () => {
    const chips = columnChips(cols, 'in-progress')
    expect(chips.map((c) => [c.column, c.count, c.active])).toEqual([
      ['backlog', 3, false], ['in-progress', 1, true], ['review', 0, false], ['done', 0, false], ['blocked', 0, false],
    ])
  })

  it('offers every other column, to its bottom', () => {
    expect(moveOptions(cols, { id: 'd', column: 'in-progress' }).map((o) => [o.column, o.index])).toEqual([
      ['backlog', 3], ['review', 0], ['done', 0], ['blocked', 0],
    ])
  })
})

describe('reported progress', () => {
  it('is clamped, and null when the agent gave no number', () => {
    const by = { kind: 'agent' as const, label: 'x' }
    expect(reportedPercent(task({ report: { percent: 140, note: '', by, at: 0 } }))).toBe(100)
    expect(reportedPercent(task({ report: { percent: null, note: 'started', by, at: 0 } }))).toBeNull()
    expect(reportedPercent(task({}))).toBeNull()
  })
})

describe('a card dot is for its task, not its agent (Bug 9)', () => {
  const dev = { projectId: 'p1', slot: 1, sessionId: 'dev', claude: null, name: 'developer T1' }
  const rev = { projectId: 'p1', slot: 3, sessionId: 'rev', claude: null, name: 'code-reviewer T5' }
  // developer T1 did T1, then took T2 and T12; it is on T12 now.
  const t1 = task({ id: 't1', key: 'T1', column: 'done', assignee: dev, updatedAt: 10, report: { percent: 75, note: '', by: { kind: 'agent', label: 'dev' }, at: 0 } })
  const t2 = task({ id: 't2', key: 'T2', column: 'in-progress', assignee: dev, updatedAt: 20 })
  const t12 = task({ id: 't12', key: 'T12', column: 'in-progress', assignee: dev, updatedAt: 30 })
  const t4 = task({ id: 't4', key: 'T4', column: 'review', assignee: dev, updatedAt: 5 })
  const tasks = [t1, t2, t12, t4]
  const comment = (taskId: string | null, at: number): TeamComment =>
    ({ id: `c${at}`, workspaceId: 'w1', taskId, author: { kind: 'agent', sessionId: 'rev', label: 'rev' }, text: '', mentions: [], at })
  const state = (devOver = {}, comments: TeamComment[] = [], revStatus: 'busy' | 'idle' = 'idle') => ({
    tasks, comments,
    agents: [agent({ sessionId: 'dev', name: 'developer T1', status: 'busy', ...devOver }), agent({ sessionId: 'rev', name: 'code-reviewer T5', role: 'code-reviewer', status: revStatus, slot: 3 })],
  })

  it('an agent busy on T12 does not make its done T1 look busy', () => {
    expect(currentTask(tasks, { sessionId: 'dev', taskIds: [] })?.key).toBe('T12')
    expect(cardSignal(t1, state())).toEqual({ cls: 'st-done', label: 'done' })
    expect(cardSignal(t12, state())).toEqual({ cls: 'st-busy', label: 'busy' })
  })

  it('a done task whose agent tile errored shows done, not error', () => {
    const errored = state({ status: 'exited', error: 'exited with code 1' })
    expect(cardSignal(t1, errored)).toEqual({ cls: 'st-done', label: 'done' })
    // The error belongs to the task it was on.
    expect(cardSignal(t12, errored)!.cls).toBe('st-exited')
  })

  it('an in-progress task shows busy only while its assignee is on it; else queued behind the one it is on', () => {
    expect(cardSignal(t2, state())).toEqual({ cls: 'st-idle', label: 'queued: its agent is on T12' })
    // T12 done: T2 is what it is on now.
    const after = { ...state(), tasks: [t1, t2, { ...t12, column: 'done' as const }, t4] }
    expect(cardSignal(t2, after)).toEqual({ cls: 'st-busy', label: 'busy' })
    // Waiting on you shows on the task it is on.
    expect(cardSignal(t12, state({ waiting: 'permission' }))).toEqual({ cls: 'st-wait', label: 'waiting on you (permission)' })
  })

  it('review: under review while a reviewer at work last wrote on it, else waiting for review', () => {
    expect(cardSignal(t4, state())).toEqual({ cls: 'st-idle', label: 'waiting for review' })
    expect(cardSignal(t4, state({}, [comment('t4', 1)], 'busy'))).toEqual({ cls: 'st-busy', label: 'under review by code-reviewer T5' })
    // Busy, but on another task since.
    expect(cardSignal(t4, state({}, [comment('t4', 1), comment('t2', 2)], 'busy'))!.label).toBe('waiting for review')
    // At rest.
    expect(cardSignal(t4, state({}, [comment('t4', 1)], 'idle'))!.label).toBe('waiting for review')
  })

  it('a busy agent on its only unfinished task, never moved to In Progress, shows on it', () => {
    const solo = task({ id: 's', key: 'T9', column: 'backlog', assignee: rev })
    const done = task({ id: 'd', key: 'T8', column: 'done', assignee: rev })
    const st = { tasks: [solo, done], comments: [], agents: [agent({ sessionId: 'rev', status: 'busy', slot: 3 })] }
    expect(cardSignal(solo, st)).toEqual({ cls: 'st-busy', label: 'busy; the task is not moved to In Progress' })
    // Two unfinished, none in progress: which one it is on is not known.
    const other = task({ id: 'o', key: 'T10', column: 'backlog', assignee: rev })
    expect(cardSignal(solo, { ...st, tasks: [solo, done, other] })!.label).toBe('assigned, idle')
    // At rest, finished a turn, or exited: not at work on it, and never a green "done" on a task that is not.
    for (const status of ['idle', 'done', 'exited'] as const) {
      expect(cardSignal(solo, { ...st, agents: [agent({ sessionId: 'rev', status, slot: 3 })] }), status).toEqual({ cls: 'st-idle', label: 'assigned, idle' })
    }
    // Waiting on you counts as at work.
    expect(cardSignal(solo, { ...st, agents: [agent({ sessionId: 'rev', status: 'idle', waiting: 'question', slot: 3 })] }))
      .toEqual({ cls: 'st-wait', label: 'waiting on you (question); the task is not moved to In Progress' })
  })

  it('a respawned agent (new session id) is found by its taskIds, not taken for a closed tile', () => {
    const st = { tasks, comments: [], agents: [agent({ sessionId: 'dev-2', name: 'developer T1', status: 'busy', taskIds: ['t1', 't2', 't12', 't4'] })] }
    expect(cardSignal(t12, st)).toEqual({ cls: 'st-busy', label: 'busy' })
    expect(cardSignal(t2, st)!.label).toBe('queued: its agent is on T12')
  })

  it('blocked, unassigned and closed tiles', () => {
    expect(cardSignal(task({ column: 'blocked' }), state())).toEqual({ cls: 'st-exited', label: 'blocked' })
    expect(cardSignal(task({ column: 'backlog' }), state())).toBeNull()
    expect(cardSignal(task({ column: 'in-progress', assignee: { ...dev, sessionId: 'gone' } }), state())!.label).toBe('its tile is closed')
    expect(cardSignal(task({ id: 'b', column: 'backlog', assignee: rev }), state())).toEqual({ cls: 'st-idle', label: 'assigned, idle' })
  })

  it('the reported bar of a done task reads 100%', () => {
    expect(reportedPercent(t1)).toBe(100)
    expect(reportedPercent({ ...t1, column: 'in-progress' })).toBe(75)
    expect(reportedPercent({ ...t1, report: null })).toBeNull()
  })
})
