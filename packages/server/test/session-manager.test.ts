import { describe, it, expect, afterEach } from 'vitest'
import { SessionManager } from '../src/session-manager.ts'

const live: SessionManager[] = []
afterEach(() => { for (const m of live.splice(0)) m.disposeAll() })

function manager(): SessionManager {
  const m = new SessionManager({
    projectId: 'p1',
    projectName: 'demo',
    root: process.cwd(),
    url: 'http://127.0.0.1:7331',
    scrollback: 50,
    idleMs: 200,
    // Never the developer's own ~/.claude.json.
    trust: () => {},
  })
  live.push(m)
  return m
}

describe('SessionManager.respawn', () => {
  it('reports one structure change, not an empty slot followed by a new one', () => {
    const m = manager()
    const first = m.create({ slot: 3 })

    // Watching the slot from inside the notification is the client's position:
    // told the slot is empty, it blanks the terminal it was focused on.
    const seen: (string | null)[] = []
    m.onStructureChange = () => seen.push(m.at(3)?.id ?? null)

    const second = m.respawn(first.id)
    expect(seen).toEqual([second!.id])
  })

  it('keeps the slot, cwd, name and colour, and gives the new PTY a new id', () => {
    const m = manager()
    const first = m.create({ slot: 2, name: 'agent', command: 'echo hi', color: '#a06cf0' })
    const second = m.respawn(first.id)!

    expect(second.id).not.toBe(first.id)
    expect(second.slot).toBe(2)
    expect(second.name).toBe('agent')
    expect(second.color).toBe('#a06cf0')
    expect(second.command).toBe('echo hi')
    expect(m.get(first.id)).toBeUndefined()
    expect(m.at(2)).toBe(second)
  })

  it('does nothing for an id it does not hold', () => {
    const m = manager()
    let changes = 0
    m.onStructureChange = () => { changes++ }
    expect(m.respawn('nobody')).toBeUndefined()
    expect(changes).toBe(0)
  })

  it('still announces an ordinary kill, which really does empty the slot', () => {
    const m = manager()
    const s = m.create({ slot: 1 })
    const seen: (string | null)[] = []
    m.onStructureChange = () => seen.push(m.at(1)?.id ?? null)
    m.kill(s.id)
    expect(seen).toEqual([null])
  })
})

describe('SessionManager.move', () => {
  it('moves a session into an empty slot', () => {
    const m = manager()
    const s = m.create({ slot: 2 })
    m.move(s.id, 5)
    expect(s.slot).toBe(5)
    expect(m.at(5)).toBe(s)
    expect(m.at(2)).toBeUndefined()
  })

  it('swaps with whatever holds an occupied slot, in one structure change', () => {
    const m = manager()
    const a = m.create({ slot: 2 })
    const b = m.create({ slot: 5 })
    const seen: [string | undefined, string | undefined][] = []
    m.onStructureChange = () => seen.push([m.at(2)?.id, m.at(5)?.id])

    m.move(a.id, 5)
    expect([a.slot, b.slot]).toEqual([5, 2])
    expect(seen).toEqual([[b.id, a.id]])
    expect(m.list().map((s) => s.id)).toEqual([b.id, a.id])
  })

  it('does nothing for its own slot, an unknown id or an out-of-range slot', () => {
    const m = manager()
    const s = m.create({ slot: 3 })
    let changes = 0
    m.onStructureChange = () => { changes++ }

    m.move(s.id, 3)
    m.move('nobody', 4)
    m.move(s.id, 0)
    m.move(s.id, 25)
    m.move(s.id, 2.5)
    expect(changes).toBe(0)
    expect(m.at(3)).toBe(s)
  })

  it('respawns into the slot it was moved to', () => {
    const m = manager()
    const s = m.create({ slot: 1 })
    m.move(s.id, 9)
    expect(m.respawn(s.id)!.slot).toBe(9)
  })
})

describe('SessionManager slots', () => {
  it('holds 24 slots: 24 is a slot, 25 is not', () => {
    const m = manager()
    expect(m.create({ slot: 24 }).slot).toBe(24)
    expect(() => m.create({ slot: 25 })).toThrow(/out of range/)
  })

  it('moves a session up to slot 24', () => {
    const m = manager()
    const s = m.create({ slot: 3 })
    m.move(s.id, 20)
    expect(m.at(20)).toBe(s)
  })
})

describe('SessionManager.respawn with resume', () => {
  const conv = { id: '0f8e2a6c-1b2d-4c3e-9f4a-5b6c7d8e9f0a', cwd: process.cwd() }

  it('brings an exited Claude tile back to its conversation rather than a new one', () => {
    const m = manager()
    const first = m.create({ slot: 4, name: 'agent', command: 'echo hi' })
    first.setClaude(conv)
    expect(m.respawn(first.id)!.claude).toBeNull()

    const again = m.at(4)!
    again.setClaude(conv)
    const back = m.respawn(again.id, { resume: true })!
    expect(back.claude).toEqual(conv)
    expect(back.slot).toBe(4)
    expect(back.name).toBe('agent')
  })

  it('restarts as usual when there is no conversation to resume', () => {
    const m = manager()
    const first = m.create({ slot: 5, command: 'echo hi' })
    const back = m.respawn(first.id, { resume: true })!
    expect(back.claude).toBeNull()
    expect(back.command).toBe('echo hi')
  })
})

describe('SessionManager: the folder-trust hook', () => {
  it('trusts the folder before Claude Code starts in a tile, and only for Claude Code', () => {
    const trusted: string[] = []
    const m = new SessionManager({
      projectId: 'p1', projectName: 'demo', root: process.cwd(), url: 'http://127.0.0.1:7331', scrollback: 50, idleMs: 200,
      trust: (cwd) => trusted.push(cwd),
    })
    live.push(m)
    m.create({ slot: 1, cwd: process.cwd(), command: 'claude --model opus', autorun: false })
    // Restored asleep: trusted when it wakes and types claude --resume (hours later, maybe), not now.
    const asleep = m.create({ slot: 2, cwd: process.cwd(), command: null, resume: { id: '4829d509-83c4-4775-a266-f94c990d0e69', cwd: process.cwd() }, asleep: true })
    m.create({ slot: 3, cwd: process.cwd(), command: 'npm test', autorun: false })
    m.create({ slot: 4 })
    expect(trusted).toEqual([process.cwd()])
    expect((asleep as unknown as { trust: unknown }).trust).toBeTypeOf('function')
  })
})
