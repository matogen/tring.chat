import { describe, it, expect, afterEach } from 'vitest'
import { Waker, type WakeableSession } from '../src/waking.ts'
import { Session } from '../src/session.ts'

const GB = 2 ** 30

type Tile = WakeableSession & { woken: number }

function tile(id: string, o: { projectId?: string; slot?: number; why?: string | null } = {}): Tile {
  const why = o.why === undefined ? 'restore' : o.why
  return {
    id, projectId: o.projectId ?? 'p', slot: o.slot ?? 1, parked: why ? { why } : null, waking: false, woken: 0,
    unpark() { if (!this.parked) return false; this.parked = null; this.waking = true; this.woken++; return true },
  }
}

function waker(tiles: Tile[], o: { tabs?: string[]; viewed?: string[]; driven?: string[]; atOnce?: number; free?: number } = {}) {
  const reads = { n: 0 }
  const w = new Waker({
    sessions: () => tiles,
    viewedProjects: () => new Set(o.tabs ?? ['p']),
    viewed: () => new Set(o.viewed ?? []),
    driven: (id) => (o.driven ?? []).includes(id),
    atOnce: () => o.atOnce ?? 2,
    memory: async () => { reads.n++; return { free: o.free ?? 16 * GB, total: 32 * GB } },
    minFree: 4 * GB,
  })
  return { w, reads }
}

describe('bringing sleeping tiles back, a few at a time, on the open tab only', () => {
  it('starts only the open tab\'s sleeping tiles, never another tab\'s', async () => {
    const here = tile('here'), there = tile('there', { projectId: 'q' })
    const { w } = waker([here, there])
    expect(await w.tick()).toEqual(['here'])
    expect(there.woken).toBe(0)
  })

  it('starts nothing with no tab open (no browser connected)', async () => {
    const { w, reads } = waker([tile('a')], { tabs: [] })
    expect(await w.tick()).toEqual([])
    expect(reads.n).toBe(0)
  })

  it('starts at most atOnce, and the next only once one has come up', async () => {
    const tiles = [1, 2, 3, 4, 5].map((n) => tile(`t${n}`, { slot: n }))
    const { w } = waker(tiles, { atOnce: 2 })
    expect(await w.tick()).toEqual(['t1', 't2'])
    expect(await w.tick()).toEqual([])
    tiles[0]!.waking = false
    expect(await w.tick()).toEqual(['t3'])
  })

  it('starts the tile being looked at first', async () => {
    const tiles = [tile('a', { slot: 1 }), tile('b', { slot: 2 }), tile('c', { slot: 3 })]
    const { w } = waker(tiles, { atOnce: 1, viewed: ['c'] })
    expect(await w.tick()).toEqual(['c'])
  })

  it('starts nothing while memory is low', async () => {
    const { w } = waker([tile('a')], { free: 2 * GB })
    expect(await w.tick()).toEqual([])
  })

  it('brings back a tab\'s tiles parked while it was closed, but leaves ones parked idle on the open tab to be looked at', async () => {
    const away = tile('away', { why: 'away', slot: 1 }), idle = tile('idle', { why: 'idle', slot: 2 })
    const { w } = waker([away, idle], { atOnce: 4 })
    expect(await w.tick()).toEqual(['away'])
    expect(idle.woken).toBe(0)
  })

  it('brings back a ticket\'s restored tiles whichever tab is open, so its agents carry on', async () => {
    const agent = tile('agent', { projectId: 'ticket' })
    const { w } = waker([agent], { tabs: ['p'], driven: ['agent'] })
    expect(await w.tick()).toEqual(['agent'])
  })
})

describe('a restored tile sleeps until brought back', () => {
  const live: Session[] = []
  afterEach(() => { for (const s of live.splice(0)) s.dispose() })

  const conv = { id: '6a3c2e4b-1f2d-4c3b-9a8e-7d6c5b4a3f21', cwd: process.cwd() }
  function make(asleep: boolean): Session {
    const s = new Session({
      id: 's1', projectId: 'p1', projectName: 'demo', slot: 1, cwd: process.cwd(), command: null,
      url: 'http://127.0.0.1:7331', token: null, idleMs: 200, scrollback: 100, resume: conv, asleep,
    })
    live.push(s)
    return s
  }

  it('starts parked to be restored, keeping its conversation', () => {
    const s = make(true)
    expect(s.parked).toEqual({ ...conv, why: 'restore' })
    expect(s.claude).toEqual(conv)
    expect(make(false).parked).toBeNull()
  })

  it('types a prompt sent while it sleeps only once its Claude Code has reported in', async () => {
    const s = make(true)
    const typed: string[] = []
    s.whenUp(() => typed.push('prompt'))
    // Brought back by the prompt, but not up yet: nothing typed into the shell.
    expect(s.parked).toBeNull()
    expect(s.waking).toBe(true)
    expect(typed).toEqual([])
    s.agentAt(process.cwd())
    await new Promise((r) => setTimeout(r, 1700))
    expect(typed).toEqual(['prompt'])
    expect(s.waking).toBe(false)
  })

  it('types at once into a tile whose Claude Code is up', () => {
    const s = make(false)
    const typed: string[] = []
    s.whenUp(() => typed.push('prompt'))
    expect(typed).toEqual(['prompt'])
  })

  it('is not parked again while it is still coming back', () => {
    const s = make(true)
    s.unpark()
    expect(s.park('away')).toBe(false)
  })
})
