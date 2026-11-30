import { describe, it, expect, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:net'
import { mkdtemp, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { portInUse } from '../src/port-check.ts'

const DAEMON = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/index.ts')
const servers: Server[] = []
afterEach(() => { for (const s of servers.splice(0)) s.close() })

async function occupied(): Promise<number> {
  const s = createServer()
  servers.push(s)
  await new Promise<void>((res) => s.listen(0, '127.0.0.1', res))
  return (s.address() as { port: number }).port
}

describe('a port another daemon holds', () => {
  it('is told apart from a free one', async () => {
    const port = await occupied()
    expect(await portInUse('127.0.0.1', port)).toBe(true)
    servers.pop()!.close()
    await new Promise((r) => setTimeout(r, 50))
    expect(await portInUse('127.0.0.1', port)).toBe(false)
  })

  it('stops a second daemon before it writes a single file to the config dir', async () => {
    const port = await occupied()
    const config = await mkdtemp(path.join(os.tmpdir(), 'tring-second-'))
    const child = spawn(process.execPath, ['--import', 'tsx', DAEMON, '--port', String(port), '--no-open', '--no-update-check'], {
      env: { ...process.env, TRING_CONFIG_DIR: config, TRING_TOKEN: 'a'.repeat(64) }, stdio: ['ignore', 'ignore', 'pipe'],
    })
    let err = ''
    child.stderr.on('data', (c: Buffer) => { err += c.toString() })
    const code = await new Promise<number | null>((res) => child.on('exit', res))
    expect(code).toBe(1)
    expect(err).toMatch(new RegExp(`127\.0\.0\.1:${port} is already in use`))
    expect(await readdir(config)).toEqual([])
  }, 30_000)
})
