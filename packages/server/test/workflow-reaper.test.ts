import { describe, it, expect } from 'vitest'
import { Reaper, type Proc } from '../src/workflow/reaper.ts'
import { lowMemory, testConcurrencyHint, LOW_MEMORY_BYTES } from '../src/workflow/memory.ts'

/** A process table the test edits between looks, and the pids the reaper killed. */
function machine(procs: Proc[]) {
  const killed: number[] = []
  const reaper = new Reaper(async () => procs, async (pid) => {
    killed.push(pid)
    // taskkill /T: the process and everything under it.
    const gone = new Set([pid])
    for (let grew = true; grew;) { grew = false; for (const p of procs) if (gone.has(p.ppid) && !gone.has(p.pid)) { gone.add(p.pid); grew = true } }
    procs.splice(0, procs.length, ...procs.filter((p) => !gone.has(p.pid)))
  }, 1, true)
  return { procs, killed, reaper }
}

describe('ending what ticket tiles leave behind (reaper.ts)', () => {
  // tring (1) > a tile's shell (10) > claude (11) > vitest (12) > workers (13, 14); the user's own editor (50) elsewhere.
  const table = (): Proc[] => [
    { pid: 1, ppid: 0, started: 't1' }, { pid: 10, ppid: 1, started: 't10' }, { pid: 11, ppid: 10, started: 't11' },
    { pid: 12, ppid: 11, started: 't12' }, { pid: 13, ppid: 12, started: 't13' }, { pid: 14, ppid: 12, started: 't14' },
    { pid: 50, ppid: 0, started: 't50' },
  ]

  it('leaves everything under a live tile whose agent is up alone', async () => {
    const m = machine(table())
    expect(await m.reaper.scan([{ key: 'CHV-1:coder:1', pid: 10, agentUp: true }])).toEqual([])
    expect(m.procs).toHaveLength(7)
  })

  it('ends what was running under a tile once its shell is gone, and nothing it never saw there', async () => {
    const m = machine(table())
    await m.reaper.scan([{ key: 'CHV-1:coder:1', pid: 10, agentUp: true }])
    // The tile is closed: its shell and claude went, vitest and its workers kept running (orphans).
    m.procs.splice(0, m.procs.length, ...m.procs.filter((p) => p.pid !== 10 && p.pid !== 11))
    expect(await m.reaper.scan([])).toEqual([12])
    expect(m.procs.map((p) => p.pid)).toEqual([1, 50])
  })

  it('ends an agent\'s orphans when its Claude Code exits, but not what is still under the live shell', async () => {
    const m = machine([...table(), { pid: 20, ppid: 10, started: 't20' }])
    await m.reaper.scan([{ key: 'k', pid: 10, agentUp: true }])
    // claude (11) exits back to the shell; its test run (12…) is orphaned. The shell's own child (20) stays.
    m.procs.splice(0, m.procs.length, ...m.procs.filter((p) => p.pid !== 11))
    expect(await m.reaper.scan([{ key: 'k', pid: 10, agentUp: false }])).toEqual([12])
    expect(m.procs.map((p) => p.pid).sort((a, b) => a - b)).toEqual([1, 10, 20, 50])
  })

  it('never touches a pid the system has given to another process since', async () => {
    const m = machine(table())
    await m.reaper.scan([{ key: 'k', pid: 10, agentUp: true }])
    // Everything of the tile is gone; pid 12 now belongs to something started later.
    m.procs.splice(0, m.procs.length, { pid: 1, ppid: 0, started: 't1' }, { pid: 12, ppid: 0, started: 'later' }, { pid: 50, ppid: 0, started: 't50' })
    expect(await m.reaper.scan([])).toEqual([])
    expect(m.reaper.busy([])).toBe(false)
  })
})

describe('free memory (memory.ts)', () => {
  it('calls memory low under the threshold, and tells integrators how to test with little parallelism', () => {
    expect(lowMemory(null)).toBe(false)
    expect(lowMemory({ free: LOW_MEMORY_BYTES + 1, total: 100 * 2 ** 30 })).toBe(false)
    expect(lowMemory({ free: 6 * 2 ** 30, total: 93 * 2 ** 30 })).toBe(true)
    const hint = testConcurrencyHint({ free: 6 * 2 ** 30, total: 93 * 2 ** 30 })
    expect(hint).toMatch(/^Memory is low on this machine \(6\.0 GB free\)/)
    expect(hint).toContain('--test-concurrency=2')
    expect(hint).toContain('--maxWorkers=2')
  })
})
