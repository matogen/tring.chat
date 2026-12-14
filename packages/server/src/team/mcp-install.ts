import { execFile } from 'node:child_process'

/**
 * The `tring-team` MCP server in Claude Code's user scope (spec Q5): every
 * Claude Code the user starts gets it, and it offers tools only inside a
 * tring tile while the Super-Orchestrator is on (mcp-cli.ts --api team).
 *
 * Added and removed through Claude Code's own `claude mcp` commands, never by
 * editing ~/.claude.json by hand.
 */

export const TEAM_MCP_NAME = 'tring-team'

export interface McpStatus {
  installed: boolean
  error: string | null
}

export interface RunResult {
  code: number
  out: string
}

/** Runs `claude` with these arguments; null when there is no `claude` to run. */
export type ClaudeRun = (args: string[]) => Promise<RunResult | null>

const MISSING = 'Claude Code (`claude`) was not found on PATH'

export const runClaude: ClaudeRun = async (args) => {
  const attempt = (file: string, argv: string[], shell: boolean): Promise<RunResult | null> => new Promise((resolve) => {
    execFile(file, argv, { encoding: 'utf8', timeout: 30_000, windowsHide: true, shell }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { code?: unknown }) | null
      if (e && e.code === 'ENOENT') return resolve(null)
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${stdout}${stderr}`.trim() })
    })
  })
  const direct = await attempt('claude', args, false)
  if (direct || process.platform !== 'win32') return direct
  // An npm-installed Claude Code on Windows is claude.cmd, which only a shell runs.
  const line = ['claude', ...args.map((a) => `"${a.replace(/"/g, '""')}"`)].join(' ')
  const viaShell = await attempt(line, [], true)
  // cmd says so in words rather than ENOENT.
  return viaShell && /is not recognized as an internal or external command/i.test(viaShell.out) ? null : viaShell
}

export async function teamMcpStatus(run: ClaudeRun = runClaude): Promise<McpStatus> {
  const r = await run(['mcp', 'get', TEAM_MCP_NAME])
  if (!r) return { installed: false, error: MISSING }
  return { installed: r.code === 0, error: null }
}

/** Adds it (again, so a moved install or Node is picked up) for `node script --api team`. */
export async function installTeamMcp(node: string, script: string | null, run: ClaudeRun = runClaude): Promise<McpStatus> {
  if (!script) return { installed: false, error: 'the tring-mcp relay is not built; run `npm run build` first' }
  const before = await teamMcpStatus(run)
  if (before.error) return before
  if (before.installed) await run(['mcp', 'remove', '--scope', 'user', TEAM_MCP_NAME])
  const r = await run(['mcp', 'add', '--scope', 'user', TEAM_MCP_NAME, '--', node, script, '--api', 'team'])
  if (!r) return { installed: false, error: MISSING }
  if (r.code !== 0) return { installed: false, error: `claude mcp add failed: ${lastLine(r.out)}` }
  return teamMcpStatus(run)
}

export async function uninstallTeamMcp(run: ClaudeRun = runClaude): Promise<McpStatus> {
  const before = await teamMcpStatus(run)
  if (before.error || !before.installed) return before
  const r = await run(['mcp', 'remove', '--scope', 'user', TEAM_MCP_NAME])
  if (!r) return { installed: false, error: MISSING }
  if (r.code !== 0) return { installed: true, error: `claude mcp remove failed: ${lastLine(r.out)}` }
  return teamMcpStatus(run)
}

function lastLine(s: string): string {
  return s.split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? 'no output'
}
