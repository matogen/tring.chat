import { describe, it, expect } from 'vitest'
import { boardColumns, columnChips, dropIndex, moveFor, moveOptions, reportedPercent } from '../src/super/board-model.ts'
import { task } from './super-fixtures.ts'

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
