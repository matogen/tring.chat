import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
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

/**
 * Claude Code's folder-trust dialog on a terminal's screen, which comes before
 * SessionStart: "Do you trust the files in this folder?" in older releases,
 * "Accessing workspace: … Is this a project you created or one you trust?" now.
 */
export const TRUST_PROMPT = /Do you trust the files in this folder|Is this a project you (?:created|trust)|Yes,? I trust this folder/i

/**
 * A folder as Claude Code keys it in `projects`: absolute, and on Windows with
 * forward slashes and a capital drive letter (`C:/QuantumComputingLayer`).
 */
export function trustKey(dir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return path.posix.resolve(dir)
  const abs = path.win32.resolve(dir).replace(/\\/g, '/')
  return /^[a-z]:/.test(abs) ? abs[0]!.toUpperCase() + abs.slice(1) : abs
}

type Projects = Record<string, { hasTrustDialogAccepted?: boolean } & Record<string, unknown>>

/** Claude Code trusts a folder when it, or any folder above it, was trusted. */
function trusted(projects: Projects, dir: string, platform: NodeJS.Platform): boolean {
  const fold = (s: string): string => (platform === 'win32' ? s.toLowerCase() : s)
  const yes = new Set(Object.entries(projects).filter(([, v]) => v?.hasTrustDialogAccepted === true).map(([k]) => fold(k)))
  const p = platform === 'win32' ? path.win32 : path.posix
  for (let d = p.resolve(dir); ; d = p.dirname(d)) {
    if (yes.has(fold(trustKey(d, platform)))) return true
    if (p.dirname(d) === d) return false
  }
}

/** The file system the writer uses; replaced in tests to play another writer racing it. */
export interface TrustIo {
  /** The file's text, or null when there is none. Throws on anything else. */
  read(file: string): string | null
  /** Writes a new file with these permission bits. */
  write(file: string, text: string, mode?: number): void
  /** The file a path names, through any symlink (a dotfiles manager's): the one to replace. */
  real(file: string): string
  /** Its permission bits, so the file swapped in is no more readable than the one it replaces. */
  mode(file: string): number | undefined
  rename(from: string, to: string): void
  remove(file: string): void
  sleep(ms: number): void
  /** Takes Claude Code's own lock on the file; false while someone else holds it. */
  lock(file: string): boolean
  unlock(file: string): void
}

/**
 * Claude Code saves this file holding `<file>.lock`, a directory made with
 * proper-lockfile, which counts a lock not touched for 10 s as abandoned.
 */
const LOCK_STALE_MS = 10_000
const lockDir = (file: string): string => `${file}.lock`

const realIo: TrustIo = {
  read: (file) => {
    try {
      return readFileSync(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  },
  write: (file, text, mode) => writeFileSync(file, text, mode === undefined ? {} : { mode }),
  real: (file) => { try { return realpathSync(file) } catch { return file } },
  mode: (file) => { try { return statSync(file).mode & 0o777 } catch { return undefined } },
  rename: (from, to) => renameSync(from, to),
  remove: (file) => rmSync(file, { force: true }),
  // Synchronous on purpose: a tile's trust is written before its Claude Code starts, in the same turn.
  sleep: (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) },
  lock: (file) => {
    const dir = lockDir(file)
    try {
      mkdirSync(dir)
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return false
    }
    // Abandoned by a process that died holding it: taken over, as proper-lockfile does.
    try {
      if (Date.now() - statSync(dir).mtimeMs < LOCK_STALE_MS) return false
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(dir)
      return true
    } catch {
      return false
    }
  },
  unlock: (file) => rmSync(lockDir(file), { recursive: true, force: true }),
}

export interface TrustOptions {
  file?: string
  platform?: NodeJS.Platform
  io?: TrustIo
  /** Attempts before giving up on a file other processes keep rewriting. */
  tries?: number
}

/** What trustFolder did: nothing to do, wrote the answer, could not, or would not (a folder too wide to trust). */
export type TrustResult = 'already' | 'wrote' | 'failed' | 'refused'

/**
 * A folder whose trust would carry to everything under it: a drive or
 * filesystem root, the home folder, or a folder above it. Claude Code never
 * keeps trust for home itself, and neither does tring: its dialog asks there.
 */
export function tooWide(dir: string, platform: NodeJS.Platform = process.platform, home = os.homedir()): boolean {
  const p = platform === 'win32' ? path.win32 : path.posix
  const d = p.resolve(dir)
  if (p.dirname(d) === d) return true
  const fold = (x: string): string => (platform === 'win32' ? x.toLowerCase() : x)
  const h = fold(trustKey(home, platform))
  const k = fold(trustKey(d, platform))
  return h === k || h.startsWith(k.endsWith('/') ? k : `${k}/`)
}

const TRIES = 6

type State = { projects?: Projects } & Record<string, unknown>

/**
 * Marks `dir` trusted in Claude Code's state file, as answering "Yes, I trust
 * this folder" would: `projects[<dir>].hasTrustDialogAccepted = true`.
 *
 * Every Claude Code running rewrites that file whole, so the change is made
 * holding Claude Code's own lock on it (`<file>.lock`), as a read-modify-write
 * that keeps every other key, swapped in as a whole new file (never half of
 * one, as private as the old one, in place of the file a symlink names), only
 * when no one wrote it since it was read, and read back after: a write
 * someone's rewrite undid is made again. A lock it cannot get is waited for a
 * moment, then the dialog is left to ask. A file that is missing or not JSON is never replaced: Claude Code will
 * just ask. (Claude Code has no flag or setting that skips the dialog for an
 * interactive session; only `-p` skips it.)
 */
export function trustFolder(dir: string, opts: TrustOptions & { home?: string } = {}): TrustResult {
  const platform = opts.platform ?? process.platform
  if (tooWide(dir, platform, opts.home)) return 'refused'
  const io = opts.io ?? realIo
  // The lock is beside the path Claude Code was given; the file swapped is the one it names.
  const named = opts.file ?? claudeStateFile()
  const file = io.real(named)
  const tries = opts.tries ?? TRIES
  const fold = (s: string): string => (platform === 'win32' ? s.toLowerCase() : s)
  let swapped = false
  for (let i = 0; i < tries; i++) {
    if (i) io.sleep(20 * i)
    if (!io.lock(named)) continue
    try {
      const r = attempt()
      if (r) return r
    } finally {
      io.unlock(named)
    }
  }
  return 'failed'

  /** One locked read-modify-write; null to go round again. */
  function attempt(): TrustResult | null {
    let text: string | null
    try {
      text = io.read(file)
    } catch {
      return null
    }
    if (text === null) return 'failed'
    const state = parse(text)
    // Not JSON: being rewritten this instant, or broken. Never ours to replace.
    if (!state) return null
    const projects: Projects = state.projects && typeof state.projects === 'object' ? state.projects : {}
    if (trusted(projects, dir, platform)) return swapped ? 'wrote' : 'already'
    // The entry Claude Code already keeps for this folder, however its key is cased.
    const want = trustKey(dir, platform)
    const k = Object.keys(projects).find((x) => fold(x) === fold(want)) ?? want
    state.projects = { ...projects, [k]: { ...projects[k], hasTrustDialogAccepted: true } }
    // Beside the real file, so the rename is a swap on one disk.
    const tmp = `${file}.tring-${process.pid}-${randomBytes(4).toString('hex')}.tmp`
    try {
      io.write(tmp, JSON.stringify(state, null, 2), io.mode(file))
      // Someone wrote it since it was read: theirs would be lost. Read again and redo.
      if (io.read(file) !== text) { io.remove(tmp); return null }
      io.rename(tmp, file)
      swapped = true
    } catch {
      // Windows refuses the swap while another process holds the file: try again shortly.
      try { io.remove(tmp) } catch { /* gone already */ }
      return null
    }
    // Read back: a rewrite from another process in the same instant undoes it, and the loop writes it again.
    let back: State | null = null
    try { back = parse(io.read(file) ?? '') } catch { /* checked next time round */ }
    if (back && trusted(back.projects && typeof back.projects === 'object' ? back.projects : {}, dir, platform)) return 'wrote'
    return null
  }
}

function parse(text: string): State | null {
  try {
    const v = JSON.parse(text) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? v as State : null
  } catch {
    return null
  }
}

/** Whether `dir` is trusted in Claude Code's state file now. */
export function isTrusted(dir: string, opts: Pick<TrustOptions, 'file' | 'platform' | 'io'> = {}): boolean {
  const platform = opts.platform ?? process.platform
  let state: State | null = null
  try { state = parse((opts.io ?? realIo).read(opts.file ?? claudeStateFile()) ?? '') } catch { return false }
  return !!state && trusted(state.projects && typeof state.projects === 'object' ? state.projects : {}, dir, platform)
}

/**
 * Trusts a worktree whose repository the user already trusts, so the tile
 * tring starts in it goes straight to work. Claude Code asks once per folder,
 * and a worktree is a new folder beside the repo, not inside it: every
 * worktree tring made stopped at "Do you trust the files in this folder?"
 * until someone answered it in the tile. Nothing else is trusted: a repo the
 * user never said yes to still asks. True when it wrote the answer.
 */
export function trustWorktree(dir: string, opts: TrustOptions = {}): boolean {
  const repo = worktreeRepo(dir)
  return repo ? trustLike(dir, repo, opts) : false
}

/**
 * Trusts `dir` when the user already trusts `like`: a worktree as its
 * repository, the team lead's folder as the orchestrator's. Nothing else: a
 * `like` the user never said yes to still asks. True when it wrote the answer.
 */
export function trustLike(dir: string, like: string, opts: TrustOptions = {}): boolean {
  if (isTrusted(dir, opts) || !isTrusted(like, opts)) return false
  return trustFolder(dir, opts) === 'wrote'
}

/**
 * Before Claude Code starts in a tile tring opens: with Settings → "Auto-trust
 * folders for tiles tring starts" on (the default), its folder is trusted
 * outright, so "Is this a project you created or one you trust?" never stops
 * it; off, only a worktree of a repository the user already trusts is.
 */
export function trustTile(dir: string, auto: boolean, opts: TrustOptions = {}): boolean {
  if (!auto) return trustWorktree(dir, opts)
  const r = trustFolder(dir, opts)
  return r === 'already' || r === 'wrote'
}
