import { execFile } from 'node:child_process'
import os from 'node:os'
import { promisify } from 'node:util'

/**
 * How much memory the machine has left, for the workflow's limits: on Windows
 * the commit charge is what runs out first (node test workers died with "heap
 * out of memory" and ENOMEM while gigabytes of RAM looked free), so it is read
 * from Win32_OperatingSystem; elsewhere free RAM is the measure.
 */

const run = promisify(execFile)

export interface Memory {
  /** Bytes that can still be committed (Windows), or free RAM. */
  free: number
  total: number
}

/** Below this, integration checks run one at a time and integrators are told to test with little parallelism. */
export const LOW_MEMORY_BYTES = 8 * 2 ** 30

export function lowMemory(m: Memory | null): boolean {
  return !!m && m.free < LOW_MEMORY_BYTES
}

export async function readMemory(platform: NodeJS.Platform = process.platform): Promise<Memory> {
  const ram = { free: os.freemem(), total: os.totalmem() }
  if (platform !== 'win32') return ram
  try {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$o = Get-CimInstance Win32_OperatingSystem; "$($o.FreeVirtualMemory) $($o.TotalVirtualMemorySize) $($o.FreePhysicalMemory)"'],
    { timeout: 15_000, windowsHide: true })
    const [commitFree, commitTotal, physFree] = stdout.trim().split(/\s+/).map((n) => Number(n) * 1024)
    if (!commitFree || !commitTotal) return ram
    return { free: Math.min(commitFree, physFree || commitFree), total: commitTotal }
  } catch {
    return ram
  }
}

/** For an integrator's brief when memory is low: how to keep its test runs small. */
export function testConcurrencyHint(m: Memory): string {
  const gb = (m.free / 2 ** 30).toFixed(1)
  return `Memory is low on this machine (${gb} GB free): run test suites with little parallelism, one suite at a time — ` +
    'vitest `--pool=forks --poolOptions.forks.maxForks=2` (or `--maxWorkers=2`), jest `--maxWorkers=2`, ' +
    '`node --test --test-concurrency=2`, or the project\'s own equivalent; and NODE_OPTIONS=--max-old-space-size=4096 if a run dies with "heap out of memory".'
}
