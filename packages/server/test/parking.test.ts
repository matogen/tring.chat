import { describe, it, expect } from 'vitest'
import { Parker, type ParkableSession } from '../src/parking.ts'
import { claudeUnder } from '../src/workflow/reaper.ts'

const MIN = 60_000

function tile(id: string, over: Partial<ParkableSession> = {}): ParkableSession & { parkedCalls: number } {
  const t = {
    id, claude: { id: `conv-${id}`, cwd: '/repo' }, tracker: { status: 'done', since: 0 }, pid: 100, parked: null as unknown,
    parkedCalls: 0,
    agentUp: () => true,
    park() { if (this.parked) return false; this.parked = { ...this.claude }; this.parkedCalls++; return true },
    ...over,
  }
  return t
}

function parker(sessions: ParkableSession[], o: { minutes?: number; viewed?: string[]; driven?: string[]; waiting?: string[]; now?: number } = {}) {
  const killed: number[] = []
  const p = new Parker({
    sessions: () => sessions,
    minutes: () => o.minutes ?? 30,
    waitsOnUser: (id) => (o.waiting ?? []).includes(id),
    viewed: () => new Set(o.viewed ?? []),
    driven: (id) => (o.driven ?? []).includes(id),
    claudePid: async (shell) => shell + 1,
    kill: async (pid) => { killed.push(pid) },
    now: () => o.now ?? 60 * MIN,
  })
  return { p, killed }
}

describe('parking idle Claude Code tiles to free memory', () => {
  it('parks a tile idle past the time, ending its Claude Code and keeping the conversation to bring back', async () => {
    const a = tile('a')
    const { p, killed } = parker([a])
    expect(await p.sweep()).toEqual(['a'])
    expect(killed).toEqual([101])
    expect(a.parked).toEqual({ id: 'conv-a', cwd: '/repo' })
    // Once only.
    expect(await p.sweep()).toEqual([])
  })

  it('leaves alone a tile that is busy, recent, looked at, a ticket\'s, waiting on the user, or not running Claude Code', async () => {
    const tiles = [
      tile('busy', { tracker: { status: 'busy', since: 0 } }),
      tile('recent', { tracker: { status: 'done', since: 45 * MIN } }),
      tile('viewed'), tile('ticket'), tile('asks'),
      tile('shell', { claude: null }),
      tile('down', { agentUp: () => false }),
    ]
    const { p, killed } = parker(tiles, { viewed: ['viewed'], driven: ['ticket'], waiting: ['asks'] })
    expect(await p.sweep()).toEqual([])
    expect(killed).toEqual([])
  })

  it('parks nothing when the setting is 0', async () => {
    const { p } = parker([tile('a')], { minutes: 0 })
    expect(await p.sweep()).toEqual([])
  })
})

describe('finding Claude Code under a tile\'s shell', () => {
  it('takes the claude process under the shell, else the shell\'s foreground child, never the console host', () => {
    const procs = [
      { pid: 10, ppid: 1, started: 'a', name: 'powershell.exe' }, { pid: 11, ppid: 10, started: 'b', name: 'conhost.exe' },
      { pid: 12, ppid: 10, started: 'c', name: 'claude.exe' }, { pid: 13, ppid: 12, started: 'd', name: 'node.exe' },
    ]
    expect(claudeUnder(procs, 10)).toBe(12)
    const npm = [{ pid: 10, ppid: 1, started: 'a', name: 'bash' }, { pid: 11, ppid: 10, started: 'b', name: 'conhost.exe' }, { pid: 14, ppid: 10, started: 'c', name: 'node.exe' }]
    expect(claudeUnder(npm, 10)).toBe(14)
    expect(claudeUnder([{ pid: 10, ppid: 1, started: 'a', name: 'cmd.exe' }], 10)).toBeNull()
  })
})
