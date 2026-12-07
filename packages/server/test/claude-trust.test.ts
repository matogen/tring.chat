import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { claudeStateFile, trustWorktree, worktreeRepo } from '../src/claude-trust.ts'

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
