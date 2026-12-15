import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

/**
 * Kills what a ticket tile leaves behind: test runners, watchers and node
 * workers that kept running after the tile's shell was closed, or after its
 * Claude Code exited (an agent gone, its children orphaned).
 *
 * Only processes tring saw running under one of its own workflow tiles are ever
 * killed. Each is known by its pid and its start time together, so a pid the
 * system has since given to another process is never touched. A process still
 * under a live tile whose agent is up is left alone, however it got there.
 */

export interface Proc {
  pid: number
  ppid: number
  started: string
  name?: string
  /** Its whole command line, where it is known (not on Windows). */
  args?: string
}

const run = promisify(execFile)

/** Every process, with its parent and start time. */
export async function listProcesses(platform: NodeJS.Platform = process.platform): Promise<Proc[]> {
  if (platform === 'win32') {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToFileTimeUtc()) $($_.Name)" }'],
    { timeout: 30_000, windowsHide: true, maxBuffer: 8 * 2 ** 20 })
    return parse(stdout)
  }
  // The C locale, so the start time has the one shape parsePs reads.
  const { stdout } = await run('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'args='],
    { timeout: 15_000, maxBuffer: 32 * 2 ** 20, env: { ...process.env, LC_ALL: 'C' } })
  return parsePs(stdout)
}

/** `ps -o pid=,ppid=,lstart=,args=`: each process, named after the program its command line runs. */
export function parsePs(out: string): Proc[] {
  const line = /^\s*(\d+)\s+(\d+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d \d{4})\s*(.*?)\s*$/
  return out.split(/\r?\n/).map((l) => line.exec(l)).filter((m): m is RegExpExecArray => !!m).map((m) => {
    const args = m[4]!
    const name = (args.split(' ')[0] ?? '').split('/').pop()
    return { pid: Number(m[1]), ppid: Number(m[2]), started: m[3]!, ...(name ? { name } : {}), ...(args ? { args } : {}) }
  })
}

function parse(out: string): Proc[] {
  return out.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((w) => w.length >= 3 && /^\d+$/.test(w[0]!) && /^\d+$/.test(w[1]!))
    .map(([pid, ppid, started, ...name]) => ({ pid: Number(pid), ppid: Number(ppid), started: started!, ...(name.length ? { name: name.join(' ') } : {}) }))
}

/** The process and everything under it: taskkill /T on Windows, a signal elsewhere. */
export async function killTree(pid: number, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform === 'win32') {
    await run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeout: 15_000, windowsHide: true }).catch(() => {})
    return
  }
  try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
}

export interface TileProcs {
  /** The tile, as the caller knows it (ticket, role, PR). */
  key: string
  /** Its shell's pid; null when the tile is gone. */
  pid: number | null
  /** Claude Code is running in it. */
  agentUp: boolean
}

export class Reaper {
  /** Per tile: what tring has seen running under it, pid -> start time. */
  private readonly known = new Map<string, Map<number, string>>()

  constructor(
    private readonly list: () => Promise<Proc[]> = () => listProcesses(),
    private readonly kill: (pid: number) => Promise<void> = (pid) => killTree(pid),
    private readonly self: number = process.pid,
    /** The kill takes the process's whole tree (taskkill /T), so what is under a killed one is not killed again. */
    private readonly tree: boolean = process.platform === 'win32',
  ) {}

  /** Whether there is anything to watch or to reap: so the caller can skip a scan. */
  busy(tiles: TileProcs[]): boolean {
    return tiles.length > 0 || [...this.known.values()].some((m) => m.size > 0)
  }

  /**
   * One look: records what runs under each live tile now, and kills what tring
   * saw under a tile that is gone, or whose agent is down, and that is no
   * longer under its shell. Returns the pids it killed.
   */
  async scan(tiles: TileProcs[]): Promise<number[]> {
    const procs = await this.list()
    const byPid = new Map(procs.map((p) => [p.pid, p]))
    const kids = new Map<number, Proc[]>()
    for (const p of procs) if (p.pid !== p.ppid) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p])
    const under = (root: number): Proc[] => {
      const out: Proc[] = []
      const seen = new Set<number>([root])
      for (let q = [...(kids.get(root) ?? [])]; q.length;) {
        const p = q.shift()!
        if (seen.has(p.pid)) continue
        seen.add(p.pid)
        out.push(p)
        q.push(...(kids.get(p.pid) ?? []))
      }
      return out
    }
    const alive = new Set<string>()
    for (const tile of tiles) {
      if (tile.pid === null || !byPid.has(tile.pid)) continue
      const m = this.known.get(tile.key) ?? new Map<number, string>()
      for (const p of under(tile.pid)) { m.set(p.pid, p.started); alive.add(`${p.pid}@${p.started}`) }
      this.known.set(tile.key, m)
    }
    const killed: number[] = []
    for (const [key, m] of this.known) {
      const tile = tiles.find((x) => x.key === key)
      const shellUp = !!tile && tile.pid !== null && byPid.has(tile.pid)
      if (shellUp && tile!.agentUp) continue
      const doomed = new Set<number>()
      for (const [pid, started] of [...m]) {
        const p = byPid.get(pid)
        // Gone, or the pid is another process now: forget it.
        if (!p || p.started !== started) { m.delete(pid); continue }
        // Still under its live shell (not an agent's orphan): left alone.
        if (shellUp && alive.has(`${pid}@${started}`)) continue
        if (pid === this.self || pid === tile?.pid) continue
        doomed.add(pid)
      }
      for (const pid of doomed) {
        m.delete(pid)
        // Its parent's tree kill takes it too.
        if (this.tree && doomed.has(byPid.get(pid)!.ppid)) continue
        await this.kill(pid)
        killed.push(pid)
      }
      if (!shellUp && !m.size) this.known.delete(key)
    }
    return killed
  }
}

/**
 * The Claude Code process under a shell: a descendant named claude, else the
 * shell's own foreground child (a node running Claude Code's cli), never the
 * console host. Null when nothing runs there.
 */
export function claudeUnder(procs: Proc[], shellPid: number): number | null {
  const kids = new Map<number, Proc[]>()
  for (const p of procs) if (p.pid !== p.ppid) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p])
  const host = /^(conhost|openconsole)(\.exe)?$/i
  const under: Proc[] = []
  for (let q = [...(kids.get(shellPid) ?? [])]; q.length;) { const p = q.shift()!; under.push(p); q.push(...(kids.get(p.pid) ?? [])) }
  const named = under.find((p) => /^claude(\.exe)?$/i.test(p.name ?? ''))
  if (named) return named.pid
  const child = (kids.get(shellPid) ?? []).find((p) => !host.test(p.name ?? ''))
  return child?.pid ?? null
}
