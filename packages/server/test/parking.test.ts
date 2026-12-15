import { describe, it, expect } from 'vitest'
import { Parker, Pulse, type ParkableSession } from '../src/parking.ts'
import type { Proc } from '../src/workflow/reaper.ts'
import { claudeUnder, parsePs } from '../src/workflow/reaper.ts'

const MIN = 60_000

type Tile = ParkableSession & { parkedCalls: number; why?: string }

/** A tile on tab 'p', which is open unless a test says otherwise. */
function tile(id: string, over: Partial<ParkableSession> = {}): Tile {
  const t: Tile = {
    id, projectId: 'p', claude: { id: `conv-${id}`, cwd: '/repo' }, tracker: { status: 'done', since: 0 }, pid: 100, parked: null as unknown, wokeAt: 0, heardAt: 0, pausedOnWork: false,
    parkedCalls: 0,
    agentUp: () => true,
    park(why) { if (this.parked) return false; this.parked = { ...this.claude }; this.why = why; this.parkedCalls++; return true },
    ...over,
  }
  return t
}

function parker(sessions: ParkableSession[], o: {
  minutes?: number; away?: number; viewed?: Set<string>; tabs?: Set<string>; driven?: string[]; waiting?: string[]; now?: () => number
  /** Processes under each tile's Claude Code (pid + 1), by tile id. */
  under?: Record<string, Proc[]>
} = {}) {
  const killed: number[] = []
  const lists = { n: 0 }
  const p = new Parker({
    sessions: () => sessions,
    minutes: () => o.minutes ?? 30,
    awayMinutes: () => o.away ?? 10,
    waitsOnUser: (id) => (o.waiting ?? []).includes(id),
    viewed: () => o.viewed ?? new Set(),
    viewedProjects: () => o.tabs ?? new Set(['p']),
    driven: (id) => (o.driven ?? []).includes(id),
    // Each tile's shell is its pid, with its Claude Code at pid + 1.
    processes: async () => {
      lists.n++
      return sessions.flatMap((s) => [{ pid: s.pid!, ppid: 1, started: 'a', name: 'pwsh.exe' }, { pid: s.pid! + 1, ppid: s.pid!, started: 'b', name: 'claude.exe' }, ...(o.under?.[s.id] ?? [])])
    },
    kill: async (pid) => { killed.push(pid) },
    now: o.now ?? (() => 60 * MIN),
  })
  return { p, killed, lists }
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
    const { p, killed } = parker(tiles, { viewed: new Set(['viewed']), driven: ['ticket'], waiting: ['asks'] })
    expect(await p.sweep()).toEqual([])
    expect(killed).toEqual([])
  })

  it('a busy agent past 30 minutes stays busy: never parked however long it works', async () => {
    const a = tile('a', { tracker: { status: 'busy', since: 0 } })
    for (const at of [31, 90, 6 * 60]) {
      const { p, killed } = parker([a], { now: () => at * MIN })
      expect(await p.sweep()).toEqual([])
      expect(killed).toEqual([])
    }
    expect(a.parked).toBeNull()
  })

  it('leaves alone an agent paused on its own background work (a build, a Monitor, a wakeup), however long it takes', async () => {
    // Its Stop went done an hour ago, silent since: waiting on a two-hour build.
    const a = tile('a', { pausedOnWork: true })
    const { p, killed } = parker([a], { now: () => 3 * 60 * MIN })
    expect(await p.sweep()).toEqual([])
    expect(killed).toEqual([])
  })

  it('leaves alone a tile marked done that is still at work (a ralph loop a Stop hook sent back): idle counts from its last output', async () => {
    // Went done at 0, has printed or sent hooks right up to a minute ago.
    const a = tile('a', { heardAt: 59 * MIN })
    const { p, killed } = parker([a])
    expect(await p.sweep()).toEqual([])
    expect(killed).toEqual([])
    // Silent for the full time once it really is idle: parked then.
    const later = parker([a], { now: () => (59 + 30) * MIN })
    expect(await later.p.sweep()).toEqual(['a'])
  })

  it('counts idle from when its Claude Code was brought back or typed into, not from when it went done', async () => {
    // Done for an hour, brought back (looked at, typed into) a minute ago.
    const a = tile('a', { wokeAt: 59 * MIN })
    const { p, killed } = parker([a])
    expect(await p.sweep()).toEqual([])
    expect(killed).toEqual([])
  })

  it('counts idle from when the user last looked at it, so it is not parked the moment they look away', async () => {
    const a = tile('a')
    let now = 60 * MIN
    const viewed = new Set(['a'])
    const { p } = parker([a], { viewed, now: () => now })
    expect(await p.sweep()).toEqual([])
    viewed.clear()
    now += MIN
    expect(await p.sweep()).toEqual([])
    now += 30 * MIN
    expect(await p.sweep()).toEqual(['a'])
  })

  it('reads the process list once a sweep, however many tiles it parks', async () => {
    const tiles = Array.from({ length: 30 }, (_, i) => tile(`t${i}`, { pid: 100 + i * 10 }))
    const { p, killed, lists } = parker(tiles)
    expect(await p.sweep()).toHaveLength(30)
    expect(lists.n).toBe(1)
    expect(killed).toHaveLength(30)
  })

  it('does not read the process list when nothing qualifies', async () => {
    const { p, lists } = parker([tile('a', { tracker: { status: 'busy', since: 0 } })])
    await p.sweep()
    expect(lists.n).toBe(0)
  })

  it('never runs two sweeps at once: a slow sweep is not joined by the next', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const a = tile('a')
    const { p, killed } = parker([a])
    const kill = (p as unknown as { d: { kill: (pid: number) => Promise<void> } }).d
    const first = kill.kill
    kill.kill = async (pid) => { await gate; await first(pid) }
    const one = p.sweep()
    expect(await p.sweep()).toEqual([])
    release()
    expect(await one).toEqual(['a'])
    expect(killed).toEqual([101])
  })

  it('parks nothing when the setting is 0', async () => {
    const { p } = parker([tile('a')], { minutes: 0 })
    expect(await p.sweep()).toEqual([])
  })

  it('parks a tile on a tab nobody has open sooner, as away, so its tab brings it back', async () => {
    // Done 15 minutes ago: under the 30 of an open tab, over the 10 of a closed one.
    const open = tile('open', { tracker: { status: 'done', since: 45 * MIN } })
    const closed = tile('closed', { projectId: 'q', tracker: { status: 'done', since: 45 * MIN } })
    const { p } = parker([open, closed])
    expect(await p.sweep()).toEqual(['closed'])
    expect((closed as Tile).why).toBe('away')
    const idle = tile('idle')
    await parker([idle]).p.sweep()
    expect((idle as Tile).why).toBe('idle')
  })

  it('counts a closed tab\'s idle from when it was last open', async () => {
    const a = tile('a')
    let now = 60 * MIN
    const tabs = new Set(['p'])
    const { p } = parker([a], { minutes: 0, tabs, now: () => now })
    expect(await p.sweep()).toEqual([])
    tabs.clear()
    now += 5 * MIN
    expect(await p.sweep()).toEqual([])
    now += 6 * MIN
    expect(await p.sweep()).toEqual(['a'])
  })

  it('never parks on a closed tab when that setting is 0', async () => {
    const { p } = parker([tile('a', { projectId: 'q' })], { away: 0 })
    expect(await p.sweep()).toEqual([])
  })
})

describe('a tile running a background job', () => {
  // What Claude Code's Bash tool leaves running (run_in_background, Monitor):
  // a shell sourcing its shell snapshot, straight under claude.
  const job = (claude: number, pid = 900): Proc[] => [
    { pid, ppid: claude, started: 'c', name: 'bash', args: '/usr/bin/bash -c source /home/u/.claude/shell-snapshots/snapshot-bash-1.sh 2>/dev/null || true && npm run dev' },
    { pid: pid + 1, ppid: pid, started: 'd', name: 'node', args: 'node vite' },
  ]
  const mcp = (claude: number): Proc[] => [
    { pid: 800, ppid: claude, started: 'c', name: 'node', args: '/usr/bin/node /home/u/goby-mcp/build/index.js' },
    { pid: 801, ppid: claude, started: 'c', name: 'npm', args: 'npm exec @azure/mcp@latest server start' },
  ]

  it('is not parked while the job runs, since parking would kill it, and is once it has ended', async () => {
    const a = tile('a', { pid: 100 })
    const under: Record<string, Proc[]> = { a: [...mcp(101), ...job(101)] }
    const { p, killed } = parker([a], { under })
    expect(await p.sweep()).toEqual([])
    expect(killed).toEqual([])
    under['a'] = mcp(101)
    expect(await p.sweep()).toEqual(['a'])
    expect(killed).toEqual([101])
  })

  it('on a tab nobody has open too', async () => {
    const a = tile('a')
    const { p } = parker([a], { tabs: new Set(), under: { a: job(101) } })
    expect(await p.sweep()).toEqual([])
  })

  it('counts a shell under Claude Code as a job where the command line is not known (Windows)', async () => {
    const a = tile('a')
    const { p } = parker([a], { under: { a: [{ pid: 900, ppid: 101, started: 'c', name: 'bash.exe' }] } })
    expect(await p.sweep()).toEqual([])
  })
})

describe('the process list on Linux and macOS', () => {
  it('keeps each command line, and names a process after its program', () => {
    const out = [
      '    1     0 Mon Dec 15 08:01:02 2026 /sbin/init splash',
      ' 4242  4100 Tue Dec  2 10:00:00 2026 /home/u/.local/bin/claude --resume abc',
      ' 4300  4242 Tue Dec  2 10:00:05 2026 /usr/bin/bash -c source /home/u/.claude/shell-snapshots/s.sh',
      '',
    ].join('\n')
    expect(parsePs(out)).toEqual([
      { pid: 1, ppid: 0, started: 'Mon Dec 15 08:01:02 2026', name: 'init', args: '/sbin/init splash' },
      { pid: 4242, ppid: 4100, started: 'Tue Dec  2 10:00:00 2026', name: 'claude', args: '/home/u/.local/bin/claude --resume abc' },
      { pid: 4300, ppid: 4242, started: 'Tue Dec  2 10:00:05 2026', name: 'bash', args: '/usr/bin/bash -c source /home/u/.claude/shell-snapshots/s.sh' },
    ])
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

describe('what counts as hearing from a tile (Pulse): sustained output, not a repaint now and then', () => {
  it('a status line, title or clock an idle Claude Code repaints on a timer never counts', () => {
    const p = new Pulse()
    // 120 bytes every 5 s for an hour: each a burst of its own, far under the threshold.
    for (let t = 0; t < 60 * MIN; t += 5_000) expect(p.feed(120, t)).toBe(false)
  })

  it('the spinner of a working agent (small chunks kept up) counts once it has gone on for the sustained time', () => {
    const p = new Pulse()
    const heard = [0, 100, 400, 800, 1200, 1500, 1600].map((t) => p.feed(40, t))
    expect(heard).toEqual([false, false, false, false, false, true, true])
  })

  it('a big burst counts at once', () => {
    expect(new Pulse().feed(4096, 0)).toBe(true)
  })
})
