import { describe, it, expect, afterEach } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { configDir, resolveConfigDir, useConfigDir } from '../src/config-dir.ts'
import { bundledScript, writeHookShim } from '../src/hook-shim.ts'
import { HOOK_COMMAND, HOOK_SPECS, withHooks } from '../src/hooks-install.ts'
import { defaultStatePath } from '../src/project-manager.ts'
import { defaultTokenPath } from '../src/token.ts'

const HOME = path.resolve('/home/u')
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

afterEach(() => useConfigDir(resolveConfigDir(process.env, false)))

describe('the config dir', () => {
  it('is ~/.config/tring for an installed build and tring-dev beside it for a source run', () => {
    expect(resolveConfigDir({}, false, HOME)).toBe(path.join(HOME, '.config', 'tring'))
    expect(resolveConfigDir({}, true, HOME)).toBe(path.join(HOME, '.config', 'tring-dev'))
    expect(resolveConfigDir({ XDG_CONFIG_HOME: '/xdg' }, true, HOME)).toBe(path.join('/xdg', 'tring-dev'))
  })

  it('is TRING_CONFIG_DIR when that is set, for either', () => {
    expect(resolveConfigDir({ TRING_CONFIG_DIR: '/data/tring' }, true, HOME)).toBe(path.resolve('/data/tring'))
    expect(resolveConfigDir({ TRING_CONFIG_DIR: '/data/tring' }, false, HOME)).toBe(path.resolve('/data/tring'))
    expect(resolveConfigDir({ TRING_CONFIG_DIR: '  ' }, false, HOME)).toBe(path.join(HOME, '.config', 'tring'))
  })

  it('holds the projects and the token of the daemon that chose it', () => {
    useConfigDir(path.resolve('/x/tring-dev'))
    expect(configDir()).toBe(path.resolve('/x/tring-dev'))
    expect(defaultStatePath()).toBe(path.join(path.resolve('/x/tring-dev'), 'projects.json'))
    expect(defaultTokenPath()).toBe(path.join(path.resolve('/x/tring-dev'), 'token'))
  })
})

describe('the hook command tring installs', () => {
  it('is a bare `tring-hook <Event>` in settings.json: no path, no worktree, no .ts', () => {
    const groups = Object.values(withHooks({}).hooks ?? {}).flat()
    const commands = groups.flatMap((g) => (g.hooks ?? []).map((h) => h.command ?? ''))
    expect(commands).toHaveLength(HOOK_SPECS.length)
    for (const c of commands) {
      expect(c).toMatch(new RegExp(`^${HOOK_COMMAND} [A-Za-z]+$`))
      expect(c).not.toMatch(/\.ts\b|[\\/]|worktrees/)
    }
  })

  it('runs a bundled .js from the daemon\'s dir, or from dist/ beside src/, never the .ts source', () => {
    const src = path.join(SERVER, 'src')
    const dist = path.join(SERVER, 'dist')
    const has = (...files: string[]) => (p: string) => files.includes(p)
    // Installed: dist/tring.js finds dist/tring-hook.js.
    expect(bundledScript(dist, 'tring-hook', has(path.join(dist, 'tring-hook.js')))).toBe(path.join(dist, 'tring-hook.js'))
    // A source run, built: src/index.ts finds dist/tring-hook.js.
    expect(bundledScript(src, 'tring-hook', has(path.join(dist, 'tring-hook.js'), path.join(src, 'hook-cli.ts'))))
      .toBe(path.join(dist, 'tring-hook.js'))
    // A source run, never built: nothing, rather than src/hook-cli.ts.
    expect(bundledScript(src, 'tring-hook', has(path.join(src, 'hook-cli.ts')))).toBeNull()
    expect(bundledScript(src, 'tring-mcp', has(path.join(src, 'mcp-cli.ts')))).toBeNull()
    // And in this checkout, whatever exists on disk.
    const real = bundledScript(src, 'tring-hook', existsSync)
    if (real) expect(real).toMatch(/[\\/]dist[\\/]tring-hook\.js$/)
  })

  it('a source run writes its shim into tring-dev, never the installed tring\'s bin', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'tring-home-'))
    const live = resolveConfigDir({}, false, home)
    const dev = resolveConfigDir({}, true, home)
    const script = path.join(SERVER, 'dist', 'tring-hook.js')
    await writeHookShim(path.join(dev, 'bin'), process.execPath, script)
    expect(existsSync(path.join(live, 'bin'))).toBe(false)
    for (const f of await readdir(path.join(dev, 'bin'))) {
      const body = await readFile(path.join(dev, 'bin', f), 'utf8')
      expect(body).toContain('tring-hook.js')
      expect(body).not.toMatch(/\.ts\b/)
    }
  })
})
