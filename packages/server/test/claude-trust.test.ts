import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { claudeStateFile, isTrusted, tooWide, trustFolder, trustKey, trustTile, trustWorktree, worktreeRepo, type TrustIo } from '../src/claude-trust.ts'

let tmp: string
let repo: string
let tree: string
let file: string

const key = (d: string): string => (process.platform === 'win32' ? d.replace(/\\/g, '/') : d)
const state = async (): Promise<{ projects: Record<string, Record<string, unknown>>; other?: unknown }> =>
  JSON.parse(await readFile(file, 'utf8'))

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'tring-trust-'))
  repo = path.join(tmp, 'api')
  tree = path.join(tmp, 'api.worktrees', 'feature-x')
  file = path.join(tmp, '.claude.json')
  // What `git worktree add` leaves: a .git file pointing into the repo's .git.
  const admin = path.join(repo, '.git', 'worktrees', 'feature-x')
  await mkdir(admin, { recursive: true })
  await writeFile(path.join(admin, 'commondir'), '../..\n')
  await mkdir(tree, { recursive: true })
  await writeFile(path.join(tree, '.git'), `gitdir: ${admin}\n`)
})

describe('worktreeRepo', () => {
  it('finds the main checkout a worktree belongs to', () => {
    expect(worktreeRepo(tree)).toBe(repo)
  })
  it('is null for the main checkout and for a plain folder', () => {
    expect(worktreeRepo(repo)).toBeNull()
    expect(worktreeRepo(tmp)).toBeNull()
  })
})

describe('trustWorktree', () => {
  it('trusts a worktree of a trusted repo, keeping everything else in the file', async () => {
    await writeFile(file, JSON.stringify({ other: 1, projects: { [key(repo)]: { hasTrustDialogAccepted: true, allowedTools: [] } } }))
    expect(trustWorktree(tree, { file })).toBe(true)
    const s = await state()
    expect(s.projects[key(tree)]).toEqual({ hasTrustDialogAccepted: true })
    expect(s.projects[key(repo)]).toEqual({ hasTrustDialogAccepted: true, allowedTools: [] })
    expect(s.other).toBe(1)
  })
  it('counts a trusted folder above the repo, as Claude Code does', async () => {
    await writeFile(file, JSON.stringify({ projects: { [key(tmp)]: { hasTrustDialogAccepted: true } } }))
    // Already trusted through that folder: nothing to write.
    expect(trustWorktree(tree, { file })).toBe(false)
    expect(Object.keys((await state()).projects)).toEqual([key(tmp)])
  })
  it('leaves a repo the user never trusted to ask', async () => {
    await writeFile(file, JSON.stringify({ projects: { [key(repo)]: { hasTrustDialogAccepted: false } } }))
    expect(trustWorktree(tree, { file })).toBe(false)
    expect((await state()).projects[key(tree)]).toBeUndefined()
  })
  it('does nothing outside a worktree or without a state file', async () => {
    await writeFile(file, JSON.stringify({ projects: { [key(tmp)]: { hasTrustDialogAccepted: true } } }))
    expect(trustWorktree(repo, { file })).toBe(false)
    expect(trustWorktree(tree, { file: path.join(tmp, 'missing.json') })).toBe(false)
  })
})

describe('claudeStateFile', () => {
  it('follows CLAUDE_CONFIG_DIR', () => {
    expect(claudeStateFile({ CLAUDE_CONFIG_DIR: '/cfg' }, '/home/u')).toBe(path.join('/cfg', '.claude.json'))
    expect(claudeStateFile({}, '/home/u')).toBe(path.join('/home/u', '.claude.json'))
  })
})

/** ~/.claude.json in memory: what the writer reads, swaps in and reads back, with another Claude Code able to write between. */
function memIo(text: string | null) {
  const files = new Map<string, string>()
  if (text !== null) files.set('/h/.claude.json', text)
  const log: string[] = []
  const modes: Array<number | undefined> = []
  /** Lock files held, by the file they lock: another Claude Code saving it. */
  const held = new Set<string>()
  let beforeRead: ((n: number) => void) | null = null
  let reads = 0
  const io: TrustIo = {
    read: (f) => { beforeRead?.(++reads); return files.get(f) ?? null },
    write: (f, t, mode) => { log.push(`write ${f.includes('.tring-') ? 'tmp' : f}`); modes.push(mode); files.set(f, t) },
    real: (f) => (f === '/h/link.json' ? '/h/.claude.json' : f),
    mode: () => 0o600,
    lock: (f) => { if (held.has(f)) return false; held.add(f); log.push('lock'); return true },
    unlock: (f) => { held.delete(f); log.push('unlock') },
    rename: (a, b) => { log.push('rename'); files.set(b, files.get(a)!); files.delete(a) },
    remove: (f) => { files.delete(f) },
    sleep: () => {},
  }
  const json = (): { projects: Record<string, Record<string, unknown>> } & Record<string, unknown> => JSON.parse(files.get('/h/.claude.json')!)
  return { io, files, log, modes, held, json, onRead: (fn: (n: number) => void) => { beforeRead = fn } }
}
const FILE = '/h/.claude.json'

describe('trustFolder', () => {
  it('keys a Windows folder as Claude Code does: forward slashes, capital drive letter', () => {
    expect(trustKey(String.raw`c:\QuantumComputingLayer.worktrees\research-qcl-ideation`, 'win32')).toBe('C:/QuantumComputingLayer.worktrees/research-qcl-ideation')
    expect(trustKey('/home/u/src/api', 'linux')).toBe('/home/u/src/api')
  })

  it('merges the answer in, keeping every other key, swapped in whole', () => {
    const m = memIo(JSON.stringify({ numStartups: 9, projects: { 'C:/QuantumComputingLayer': { hasTrustDialogAccepted: true, allowedTools: ['Bash'] } } }))
    expect(trustFolder(String.raw`C:\QuantumComputingLayer.worktrees\research-qcl-ideation`, { file: FILE, platform: 'win32', io: m.io })).toBe('wrote')
    const s = m.json()
    expect(s.numStartups).toBe(9)
    expect(s.projects['C:/QuantumComputingLayer']).toEqual({ hasTrustDialogAccepted: true, allowedTools: ['Bash'] })
    expect(s.projects['C:/QuantumComputingLayer.worktrees/research-qcl-ideation']).toEqual({ hasTrustDialogAccepted: true })
    // A temp file renamed over it: never the file itself written in place.
    expect(m.log).toEqual(['lock', 'write tmp', 'rename', 'unlock'])
    expect([...m.files.keys()]).toEqual([FILE])
  })

  it('updates the entry Claude Code already keeps for the folder, however it is cased, and writes nothing when already trusted', () => {
    const m = memIo(JSON.stringify({ projects: { 'c:/Work/new': { hasTrustDialogAccepted: false, history: [1] } } }))
    expect(trustFolder(String.raw`C:\Work\new`, { file: FILE, platform: 'win32', io: m.io })).toBe('wrote')
    expect(m.json().projects).toEqual({ 'c:/Work/new': { hasTrustDialogAccepted: true, history: [1] } })
    m.log.length = 0
    expect(trustFolder(String.raw`C:\Work\new`, { file: FILE, platform: 'win32', io: m.io })).toBe('already')
    expect(m.log).toEqual(['lock', 'unlock'])
  })

  it('another Claude Code writing between the read and the swap: its write is kept, and the answer merged into it', () => {
    const m = memIo(JSON.stringify({ projects: {} }))
    m.onRead((n) => {
      // Between the writer's first read and its check before the swap.
      if (n === 2) m.files.set(FILE, JSON.stringify({ projects: { '/other': { hasTrustDialogAccepted: true } }, tipsHistory: { a: 1 } }))
    })
    expect(trustFolder('/src/new', { file: FILE, platform: 'linux', io: m.io })).toBe('wrote')
    expect(m.json()).toEqual({ projects: { '/other': { hasTrustDialogAccepted: true }, '/src/new': { hasTrustDialogAccepted: true } }, tipsHistory: { a: 1 } })
    expect([...m.files.keys()]).toEqual([FILE])
  })

  it('a rewrite that undoes it straight after is noticed on reading back, and the answer written again', () => {
    const m = memIo(JSON.stringify({ projects: {} }))
    let undone = false
    m.onRead((n) => {
      // The read-back after the first swap: another process wrote its stale copy over it.
      if (n === 3 && !undone) { undone = true; m.files.set(FILE, JSON.stringify({ projects: {}, theirs: true })) }
    })
    expect(trustFolder('/src/new', { file: FILE, platform: 'linux', io: m.io })).toBe('wrote')
    expect(m.json()).toEqual({ projects: { '/src/new': { hasTrustDialogAccepted: true } }, theirs: true })
  })

  it('never replaces a file that is missing or not JSON, and gives up after its tries', () => {
    const none = memIo(null)
    expect(trustFolder('/src/new', { file: FILE, platform: 'linux', io: none.io })).toBe('failed')
    expect(none.files.size).toBe(0)
    const half = memIo('{"projects": {')
    expect(trustFolder('/src/new', { file: FILE, platform: 'linux', io: half.io, tries: 3 })).toBe('failed')
    expect(half.files.get(FILE)).toBe('{"projects": {')
    expect(half.log.filter((l) => l.startsWith('write') || l === 'rename')).toEqual([])
  })

  it('a swap Windows refuses is retried, and the temp file cleaned up', () => {
    const m = memIo(JSON.stringify({ projects: {} }))
    const rename = m.io.rename
    let refused = 0
    m.io.rename = (a, b) => { if (!refused++) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); rename(a, b) }
    expect(trustFolder('/src/new', { file: FILE, platform: 'linux', io: m.io })).toBe('wrote')
    expect([...m.files.keys()]).toEqual([FILE])
  })
})

describe('trustFolder: Claude Code\'s lock', () => {
  it('waits while Claude Code holds its lock on the file, and writes once it lets go', () => {
    const m = memIo(JSON.stringify({ projects: {} }))
    m.held.add(FILE)
    let waits = 0
    m.io.sleep = () => { if (++waits === 2) m.held.delete(FILE) }
    expect(trustFolder('/src/new', { file: FILE, platform: 'linux', io: m.io })).toBe('wrote')
    expect(waits).toBe(2)
    expect(m.held.size).toBe(0)
  })

  it('a lock never let go: gives up, the file untouched, so the dialog asks', () => {
    const m = memIo(JSON.stringify({ projects: {} }))
    m.held.add(FILE)
    expect(trustFolder('/src/new', { file: FILE, platform: 'linux', io: m.io, tries: 3 })).toBe('failed')
    expect(m.json()).toEqual({ projects: {} })
  })

  it('locks the path Claude Code uses, not the file its symlink names', () => {
    const m = memIo(JSON.stringify({ projects: {} }))
    m.held.add('/h/link.json')
    expect(trustFolder('/src/new', { file: '/h/link.json', platform: 'linux', io: m.io, tries: 2 })).toBe('failed')
  })
})

describe('trustFolder: what it will not do', () => {
  it('never trusts a drive or filesystem root, the home folder, or a folder above it', () => {
    const m = memIo(JSON.stringify({ projects: {} }))
    const o = { file: FILE, io: m.io, home: String.raw`C:\Users\me`, platform: 'win32' as const }
    for (const d of ['C:\\', String.raw`C:\Users`, String.raw`c:\users\ME`]) expect(trustFolder(d, o)).toBe('refused')
    expect(m.log).toEqual([])
    expect(tooWide(String.raw`C:\Users\me\src\api`, 'win32', String.raw`C:\Users\me`)).toBe(false)
    expect(tooWide('/', 'linux', '/home/u')).toBe(true)
    expect(tooWide('/home', 'linux', '/home/u')).toBe(true)
    expect(tooWide('/home/u2', 'linux', '/home/u')).toBe(false)
  })

  it('keeps the file as private as it was, and replaces the file a symlink points at, not the link', () => {
    const m = memIo(JSON.stringify({ projects: {} }))
    expect(trustFolder('/src/new', { file: '/h/link.json', platform: 'linux', io: m.io })).toBe('wrote')
    expect(m.modes).toEqual([0o600])
    expect(m.json().projects['/src/new']).toEqual({ hasTrustDialogAccepted: true })
    expect(m.files.has('/h/link.json')).toBe(false)
  })
})

describe('trustTile', () => {
  it('with auto-trust on, trusts any folder a tile starts in; off, only a worktree of a trusted repo', async () => {
    const plain = path.join(tmp, 'new-project')
    await mkdir(plain)
    await writeFile(file, JSON.stringify({ projects: { [key(repo)]: { hasTrustDialogAccepted: true } } }))
    expect(trustTile(plain, false, { file })).toBe(false)
    expect(isTrusted(plain, { file })).toBe(false)
    expect(trustTile(plain, true, { file })).toBe(true)
    expect(isTrusted(plain, { file })).toBe(true)
    expect(trustTile(tree, false, { file })).toBe(true)
    expect(isTrusted(tree, { file })).toBe(true)
  })
})
