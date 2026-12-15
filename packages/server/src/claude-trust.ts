import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Where Claude Code keeps its per-folder state, the trust dialog's answer
 * among it: `~/.claude.json`, or inside CLAUDE_CONFIG_DIR when that is set.
 */
export function claudeStateFile(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const dir = env['CLAUDE_CONFIG_DIR']
  return dir ? path.join(dir, '.claude.json') : path.join(home, '.claude.json')
}

/**
 * The main checkout a worktree belongs to, read off its `.git` file
 * (`gitdir: <repo>/.git/worktrees/<name>`) and that folder's `commondir`.
 * Null for a main checkout, a folder outside git, or anything unreadable.
 */
export function worktreeRepo(dir: string): string | null {
  let gitdir: string
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(path.join(dir, '.git'), 'utf8'))
    if (!m) return null
    gitdir = path.resolve(dir, m[1]!)
  } catch {
    return null
  }
  let common: string
  try {
    common = path.resolve(gitdir, readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim())
  } catch {
    return null
  }
  return path.basename(common) === '.git' ? path.dirname(common) : null
}

/** A folder as Claude Code keys it in `projects`: absolute, forward slashes on Windows. */
function key(dir: string, platform: NodeJS.Platform): string {
  const abs = path.resolve(dir)
  return platform === 'win32' ? abs.replace(/\\/g, '/') : abs
}

type Projects = Record<string, { hasTrustDialogAccepted?: boolean } & Record<string, unknown>>

/** Claude Code trusts a folder when it, or any folder above it, was trusted. */
function trusted(projects: Projects, dir: string, platform: NodeJS.Platform): boolean {
  const fold = (s: string): string => (platform === 'win32' ? s.toLowerCase() : s)
  const yes = new Set(Object.entries(projects).filter(([, v]) => v?.hasTrustDialogAccepted === true).map(([k]) => fold(k)))
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (yes.has(fold(key(d, platform)))) return true
    if (path.dirname(d) === d) return false
  }
}

/**
 * Trusts a worktree whose repository the user already trusts, so the tile
 * tring starts in it goes straight to work. Claude Code asks once per folder,
 * and a worktree is a new folder beside the repo, not inside it: every
 * worktree tring made stopped at "Do you trust the files in this folder?"
 * until someone answered it in the tile. Nothing else is trusted: a repo the
 * user never said yes to still asks. True when it wrote the answer.
 */
export function trustWorktree(dir: string, opts: { file?: string; platform?: NodeJS.Platform } = {}): boolean {
  const repo = worktreeRepo(dir)
  return repo ? trustLike(dir, repo, opts) : false
}

/**
 * Trusts `dir` when the user already trusts `like`: a worktree as its
 * repository, the team lead's folder as the orchestrator's. Nothing else: a
 * `like` the user never said yes to still asks. True when it wrote the answer.
 */
export function trustLike(dir: string, like: string, opts: { file?: string; platform?: NodeJS.Platform } = {}): boolean {
  const platform = opts.platform ?? process.platform
  const repo = like
  const file = opts.file ?? claudeStateFile()
  let state: { projects?: Projects } & Record<string, unknown>
  try {
    state = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    // No state yet, or one being rewritten this instant: Claude Code will just ask.
    return false
  }
  if (!state || typeof state !== 'object') return false
  const projects: Projects = state.projects && typeof state.projects === 'object' ? state.projects : {}
  if (trusted(projects, dir, platform) || !trusted(projects, repo, platform)) return false
  const k = key(dir, platform)
  state.projects = { ...projects, [k]: { ...projects[k], hasTrustDialogAccepted: true } }
  const text = JSON.stringify(state, null, 2)
  // Claude Code rewrites this file all the time: a whole new file, swapped in, never half of one.
  const tmp = `${file}.tring-${process.pid}.tmp`
  try {
    writeFileSync(tmp, text)
    renameSync(tmp, file)
  } catch {
    rmSync(tmp, { force: true })
    try { writeFileSync(file, text) } catch { return false }
  }
  return true
}
