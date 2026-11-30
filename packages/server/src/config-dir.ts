import os from 'node:os'
import path from 'node:path'

/**
 * The directory every daemon file lives in: projects, token, cards, tickets,
 * the orchestrator's workspace, and the `bin/` the hook shim is written to.
 *
 * An installed tring uses `~/.config/tring` (or `$XDG_CONFIG_HOME/tring`). A
 * daemon run from a source checkout (`npm start`, `npm run dev`, `tsx
 * src/index.ts`) uses `tring-dev` beside it instead. Two daemons sharing one
 * directory each rewrite the hook shim, projects.json and the orchestrator's
 * TRING.md and MCP config with their own idea of them: a dev build left every
 * Claude Code hook of the installed tring running its TypeScript source, and
 * the orchestrator's ticket tools came and went with whichever started last.
 *
 * `TRING_CONFIG_DIR` overrides both, for running a checkout against the live
 * data on purpose.
 */
export function resolveConfigDir(env: NodeJS.ProcessEnv, fromSource: boolean, home = os.homedir()): string {
  const set = env['TRING_CONFIG_DIR']?.trim()
  if (set) return path.resolve(set)
  const base = env['XDG_CONFIG_HOME'] || path.join(home, '.config')
  return path.join(base, fromSource ? 'tring-dev' : 'tring')
}

let chosen: string | null = null

/** Set once by the daemon at startup (index.ts), before anything reads a path. */
export function useConfigDir(dir: string): void {
  chosen = dir
}

/** The daemon's directory; an installed build's default until `useConfigDir` says otherwise. */
export function configDir(): string {
  return chosen ?? resolveConfigDir(process.env, false)
}
