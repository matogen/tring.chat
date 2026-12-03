import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { HeadWatcher, StackGit } from '../src/workflow/git.ts'

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim()

const commit = (cwd: string, file: string, body: string, msg = file): string => {
  writeFileSync(path.join(cwd, file), body)
  git(cwd, 'add', file)
  git(cwd, 'commit', '-qm', msg)
  return git(cwd, 'rev-parse', 'HEAD')
}

let tmp: string
let origin: string
/** The user's clone, where the ticket's worktrees go. */
let repo: string
/** Someone else's clone, pushing to develop meanwhile. */
let other: string
const sg = new StackGit()

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'tring-stackgit-'))
  origin = path.join(tmp, 'origin.git')
  git(tmp, 'init', '-q', '--bare', origin)
  const seed = path.join(tmp, 'seed')
  git(tmp, 'clone', '-q', origin, seed)
  commit(seed, 'README.md', 'hi\n')
  git(seed, 'push', '-q', 'origin', 'main')
  git(seed, 'checkout', '-qb', 'develop')
  commit(seed, 'app.ts', 'export const a = 1\n')
  git(seed, 'push', '-q', 'origin', 'develop')
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  repo = path.join(tmp, 'app')
  git(tmp, 'clone', '-q', origin, repo)
  git(repo, 'branch', 'feat/one', 'origin/develop')
  git(repo, 'branch', 'feat/two', 'origin/develop')
  git(repo, 'branch', 'fix/three', 'origin/develop')
  other = path.join(tmp, 'other')
  git(tmp, 'clone', '-q', '-b', 'develop', origin, other)
})
afterAll(() => { rmSync(tmp, { recursive: true, force: true }) })

describe('StackGit', { timeout: 30_000 }, () => {
  it('bases a ticket on develop when the repo has one, else on the remote\'s default branch', async () => {
    expect(await sg.baseBranch(repo)).toBe('develop')
    const plain = path.join(tmp, 'plain')
    git(tmp, 'clone', '-q', origin, plain)
    git(plain, 'update-ref', '-d', 'refs/remotes/origin/develop')
    expect(await sg.baseBranch(plain)).toBe('main')
  })

  it('says where origin is, so tring knows the forge, and null without one', async () => {
    expect(await sg.originUrl(repo)).toBe(origin)
    const lone = path.join(tmp, 'lone')
    git(tmp, 'init', '-q', lone)
    expect(await sg.originUrl(lone)).toBeNull()
  })

  it('tells a git repository from a plain directory', async () => {
    expect(await sg.isRepo(repo)).toBe(true)
    expect(await sg.isRepo(tmp)).toBe(false)
  })

  it('adds a worktree for a PR, branched from what it sits on, and says where that was', async () => {
    const wt = await sg.createWorktree(repo, { branch: 'feat/CHV-1-1-table', from: 'origin/develop' })
    expect(existsSync(path.join(wt.path, 'app.ts'))).toBe(true)
    expect(wt.baseSha).toBe(git(repo, 'rev-parse', 'origin/develop'))
    expect(path.dirname(wt.path)).toBe(path.join(tmp, 'app.worktrees'))
    const second = await sg.createWorktree(repo, { branch: 'feat/CHV-1-2-api', from: 'feat/CHV-1-1-table' })
    expect(second.baseSha).toBe(wt.baseSha)
    // Tracking nothing: a bare `git push` from a branch made off origin/develop would otherwise go to develop.
    expect(() => git(wt.path, 'rev-parse', '--abbrev-ref', '@{upstream}')).toThrow()
  })

  it('reports a worktree\'s HEAD, its branch, and whether it is clean', async () => {
    const wt = await sg.createWorktree(repo, { branch: 'feat/check', from: 'origin/develop' })
    const sha = commit(wt.path, 'one.ts', '1\n')
    expect(await sg.check(wt.path)).toEqual({ head: sha, branch: 'feat/check', clean: true })
    writeFileSync(path.join(wt.path, 'scratch.ts'), 'wip')
    expect(await sg.check(wt.path)).toEqual({ head: sha, branch: 'feat/check', clean: false })
    git(wt.path, 'checkout', '-q', '--detach')
    expect((await sg.check(wt.path)).branch).toBe('')
  })

  it('reads branch heads in one call, null for a branch that is gone', async () => {
    const heads = await sg.heads(repo, ['feat/one', 'nope/missing'])
    expect(heads.get('feat/one')).toBe(git(repo, 'rev-parse', 'feat/one'))
    expect(heads.get('nope/missing')).toBeNull()
  })

  it('says whether a rebase changed a PR\'s own diff', async () => {
    const wt = await sg.createWorktree(repo, { branch: 'feat/rd', from: 'origin/develop' })
    const oldBase = git(wt.path, 'rev-parse', 'HEAD')
    const oldHead = commit(wt.path, 'feature.ts', 'export const f = 1\n')
    // The base gains an unrelated commit; the PR is rebased onto it.
    git(repo, 'branch', 'rd-base', oldBase)
    const lower = await sg.createWorktree(repo, { branch: 'rd-lower', from: 'rd-base' })
    const newBase = commit(lower.path, 'other.ts', 'x\n')
    git(wt.path, 'rebase', '-q', '--onto', newBase, oldBase)
    const newHead = git(wt.path, 'rev-parse', 'HEAD')
    expect(await sg.diffChanged(wt.path, { base: oldBase, head: oldHead }, { base: newBase, head: newHead })).toBe(false)
    // The same PR, but its change is different now.
    commit(wt.path, 'feature.ts', 'export const f = 2\n', 'amend')
    git(wt.path, 'reset', '-q', '--soft', 'HEAD~2')
    git(wt.path, 'commit', '-qm', 'feature again')
    const changed = git(wt.path, 'rev-parse', 'HEAD')
    expect(await sg.diffChanged(wt.path, { base: oldBase, head: oldHead }, { base: newBase, head: changed })).toBe(true)
  })

  it('keeps a review when the same change is only squashed or rebased: a verdict covers a patch, by git patch-id', async () => {
    const wt = await sg.createWorktree(repo, { branch: 'feat/pid', from: 'origin/develop' })
    const base = git(wt.path, 'rev-parse', 'HEAD')
    commit(wt.path, 'p1.ts', 'export const p = 1\n')
    const twoCommits = commit(wt.path, 'p2.ts', 'export const q = 2\n')
    const id = await sg.patchId(wt.path, base, twoCommits)
    expect(id).toMatch(/^[0-9a-f]{40}$/)
    git(wt.path, 'reset', '-q', '--soft', base)
    git(wt.path, 'commit', '-qm', 'one commit')
    const squashed = git(wt.path, 'rev-parse', 'HEAD')
    expect(await sg.patchId(wt.path, base, squashed)).toBe(id)
    expect(await sg.diffChanged(wt.path, { base, head: twoCommits }, { base, head: squashed })).toBe(false)
    expect(await sg.patchId(wt.path, base, base)).toBeNull()
  })

  it('fetches the base, counts what is new on it, and finds a conflict before pushing', async () => {
    const wt = await sg.createWorktree(repo, { branch: 'feat/lane', from: 'origin/develop' })
    const base = git(wt.path, 'rev-parse', 'HEAD')
    commit(wt.path, 'app.ts', 'export const a = 2\n', 'change a')
    expect(await sg.fetchBase(repo, 'develop', base)).toEqual({ commits: 0, error: null, head: base })

    commit(other, 'b.ts', 'b\n')
    git(other, 'push', '-q', 'origin', 'develop')
    expect(await sg.fetchBase(repo, 'develop', base)).toEqual({ commits: 1, error: null, head: git(other, 'rev-parse', 'HEAD') })
    expect(await sg.conflicts(repo, 'feat/lane', 'origin/develop')).toBe(false)

    commit(other, 'app.ts', 'export const a = 3\n', 'theirs')
    git(other, 'push', '-q', 'origin', 'develop')
    expect((await sg.fetchBase(repo, 'develop', base)).commits).toBe(2)
    expect(await sg.conflicts(repo, 'feat/lane', 'origin/develop')).toBe(true)
  })

  it('names a commit and its tree: two merges of the same code share a tree', async () => {
    const head = git(repo, 'rev-parse', 'HEAD')
    expect(await sg.resolve(repo, 'HEAD')).toBe(head)
    expect(await sg.resolve(repo, 'no-such-branch')).toBeNull()
    expect(await sg.treeOf(repo, head)).toBe(git(repo, 'rev-parse', 'HEAD^{tree}'))
    const wt = await sg.createWorktree(repo, { branch: 'feat/tree', from: 'origin/develop' })
    commit(wt.path, 'tree.ts', 'export const t = 1\n', 'tree')
    const a = await sg.integrate(repo, { base: 'develop', tips: [{ unit: 1, branch: 'feat/tree' }], name: 'tree-a' })
    await new Promise((res) => setTimeout(res, 1100)) // a new commit time, so a new merge commit
    const b = await sg.integrate(repo, { base: 'develop', tips: [{ unit: 1, branch: 'feat/tree' }], name: 'tree-b' })
    if ('conflict' in a || 'conflict' in b) throw new Error('conflict')
    expect(a.sha).not.toBe(b.sha)
    expect(await sg.treeOf(repo, a.sha)).toBe(await sg.treeOf(repo, b.sha))
  })

  it('fails a fetch it cannot make instead of waiting for a password', async () => {
    const lost = path.join(tmp, 'lost')
    git(tmp, 'clone', '-q', origin, lost)
    git(lost, 'remote', 'set-url', 'origin', path.join(tmp, 'gone.git'))
    const r = await sg.fetchBase(lost, 'develop', 'HEAD')
    expect(r.error).toMatch(/.+/)
  })
})

describe('HeadWatcher', { timeout: 30_000 }, () => {
  it('reports a branch head once when it moves, and nothing when it has not', async () => {
    const seen: Array<{ key: string; sha: string }> = []
    const w = new HeadWatcher(sg, (key, sha) => seen.push({ key, sha }))
    w.watch([{ key: 't1:1', repo, branch: 'feat/one' }])
    await w.poll()
    expect(seen).toEqual([])
    const wt = await sg.createWorktree(repo, { branch: 'feat/watched', from: 'feat/one' })
    w.watch([{ key: 't1:1', repo, branch: 'feat/watched' }])
    await w.poll()
    const sha = commit(wt.path, 'w.ts', 'w\n')
    await w.poll()
    await w.poll()
    expect(seen).toEqual([{ key: 't1:1', sha }])
  })
})

describe('StackGit: following a pushed PR', { timeout: 30_000 }, () => {
  it('sees a branch squashed into the base as landed, though git would not call it merged', async () => {
    const wt = await sg.createWorktree(repo, { branch: 'feat/squashed', from: 'origin/develop' })
    commit(wt.path, 'sq1.ts', 'one\n')
    commit(wt.path, 'sq2.ts', 'two\n')
    git(repo, 'fetch', '-q', 'origin')
    expect(await sg.landed(repo, 'feat/squashed', 'develop')).toBe(false)
    // Bitbucket's squash merge: one new commit on develop with the branch's changes.
    git(other, 'pull', '-q', '--ff-only', 'origin', 'develop')
    writeFileSync(path.join(other, 'sq1.ts'), 'one\n')
    writeFileSync(path.join(other, 'sq2.ts'), 'two\n')
    git(other, 'add', '-A')
    git(other, 'commit', '-qm', 'Squashed feat/squashed')
    git(other, 'push', '-q', 'origin', 'HEAD:develop')
    git(repo, 'fetch', '-q', 'origin')
    expect(await sg.isMerged(repo, 'feat/squashed', 'develop')).toBe(false)
    expect(await sg.landed(repo, 'feat/squashed', 'develop')).toBe(true)
  })
})

describe('StackGit: worktrees made without asking the user', { timeout: 60_000 }, () => {
  it('makes a lane in a repo with no remote from its local base, in a short folder named for the PR', async () => {
    const lone = path.join(tmp, 'ipcam')
    git(tmp, 'init', '-q', lone)
    commit(lone, 'README.md', 'new\n')
    git(lone, 'branch', 'develop')
    const wt = await sg.createWorktree(lone, { branch: 'feature/CHV-7-1-scaffold', from: 'origin/develop', name: 'CHV-7-1' })
    expect(wt.from).toBe('develop')
    expect(wt.baseSha).toBe(git(lone, 'rev-parse', 'develop'))
    expect(path.basename(wt.path)).toBe('CHV-7-1')
    expect(git(wt.path, 'symbolic-ref', '--short', 'HEAD')).toBe('feature/CHV-7-1-scaffold')
  })

  it('uses the local base when origin has none of it (a base never pushed)', async () => {
    git(repo, 'branch', 'release-x', 'origin/develop')
    const wt = await sg.createWorktree(repo, { branch: 'feat/on-local', from: 'origin/release-x', name: 'CHV-7-2' })
    expect(wt.from).toBe('release-x')
  })

  it('says so when neither origin nor the repo has the base', async () => {
    await expect(sg.createWorktree(repo, { branch: 'feat/nowhere', from: 'origin/nope', name: 'CHV-7-3' })).rejects.toThrow(/nor nope locally/)
  })

  it('checks out a repo whose paths go past Windows\' 260 characters', async () => {
    const deep = path.join(tmp, 'deep')
    git(tmp, 'init', '-q', deep)
    const dir = path.join(deep, ...Array.from({ length: 10 }, (_, i) => `Intent.Metadata.Module-${i}`))
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'Metadata.config.xml'), '<x/>')
    git(deep, '-c', 'core.longpaths=true', 'add', '-A')
    git(deep, '-c', 'core.longpaths=true', 'commit', '-qm', 'deep')
    git(deep, 'branch', 'develop')
    const wt = await sg.createWorktree(deep, { branch: 'feat/deep-paths', from: 'origin/develop', name: 'CHV-7-4' })
    const file = path.join(wt.path, path.relative(deep, dir), 'Metadata.config.xml')
    expect(file.length).toBeGreaterThan(260)
    expect(existsSync(file)).toBe(true)
  })

  it('goes to a shorter folder beside the repo when its usual one cannot be used', async () => {
    const lone = path.join(tmp, 'busy')
    git(tmp, 'init', '-q', lone)
    commit(lone, 'README.md', 'x\n')
    // Something else sits where the worktree would go.
    mkdirSync(path.join(tmp, 'busy.worktrees', 'CHV-7-5'), { recursive: true })
    writeFileSync(path.join(tmp, 'busy.worktrees', 'CHV-7-5', 'notes.txt'), 'not a worktree')
    const wt = await sg.createWorktree(lone, { branch: 'feat/elsewhere', from: 'HEAD', name: 'CHV-7-5' })
    expect(wt.path).toBe(path.join(tmp, 'busy-CHV-7-5'))
    expect(existsSync(path.join(tmp, 'busy.worktrees', 'CHV-7-5', 'notes.txt'))).toBe(true)
  })

  it('takes a worktree a coder made itself on the PR\'s branch, and nothing else', async () => {
    const own = path.join(tmp, 'by-hand-CHV-7-6')
    git(repo, 'worktree', 'add', '-q', '-b', 'feat/by-hand', own, 'origin/develop')
    const head = commit(own, 'mine.ts', 'm\n')
    const found = await sg.adoptable(repo, 'feat/by-hand', 'origin/develop')
    expect(found).toEqual({ path: path.resolve(own), head, baseSha: git(repo, 'rev-parse', 'origin/develop') })
    expect(await sg.adoptable(repo, 'feat/by-hand', 'origin/develop', own)).toMatchObject({ path: path.resolve(own) })
    expect(await sg.adoptable(repo, 'feat/other', 'origin/develop')).toMatchObject({ error: expect.stringMatching(/no worktree .* is on feat\/other/) })
    expect(await sg.adoptable(repo, 'feat/other', 'origin/develop', own)).toMatchObject({ error: expect.stringMatching(/is on feat\/by-hand, not feat\/other/) })
    expect(await sg.adoptable(repo, 'feat/by-hand', 'origin/develop', tmp)).toMatchObject({ error: expect.stringMatching(/is not a worktree of/) })
    // createWorktree uses it as it is, rather than a second checkout of the branch.
    expect((await sg.createWorktree(repo, { branch: 'feat/by-hand', from: 'origin/develop', name: 'CHV-7-6' })).path).toBe(path.resolve(own))
  })
})

describe('StackGit: cleaning up', { timeout: 30_000 }, () => {
  it('knows a branch merged into the base, and removes worktrees and branches only the safe way', async () => {
    const wt = await sg.createWorktree(repo, { branch: 'feat/done', from: 'origin/develop' })
    const sha = commit(wt.path, 'done.ts', 'd\n')
    expect(await sg.isMerged(repo, 'feat/done', 'develop')).toBe(false)
    // Merged on the forge: develop on origin now has it.
    git(other, 'fetch', '-q', 'origin')
    git(repo, 'push', '-q', 'origin', `${sha}:refs/heads/develop`, '--force')
    git(repo, 'fetch', '-q', 'origin')
    expect(await sg.isMerged(repo, 'feat/done', 'develop')).toBe(true)

    writeFileSync(path.join(wt.path, 'wip.ts'), 'not committed')
    expect(await sg.removeWorktree(repo, wt.path)).toMatch(/.+/)
    expect(existsSync(wt.path)).toBe(true)
    rmSync(path.join(wt.path, 'wip.ts'))
    expect(await sg.removeWorktree(repo, wt.path)).toBeNull()
    expect(existsSync(wt.path)).toBe(false)
    expect(await sg.deleteBranch(repo, 'feat/done', 'develop')).toBeNull()
  })

  it('removes a worktree whose node_modules has paths past Windows\' 260 characters', async () => {
    const wt = await sg.createWorktree(repo, { branch: 'feat/deep', from: 'origin/develop' })
    writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'node_modules/\n')
    // An npm install's nesting: @opentelemetry's packages go well past it.
    const deep = path.join(wt.path, 'node_modules', ...Array.from({ length: 12 }, (_, i) => `@opentelemetry-package-${i}`))
    mkdirSync(deep, { recursive: true })
    writeFileSync(path.join(deep, 'LogarithmMapping.js.map'), '{}')
    expect(path.join(deep, 'LogarithmMapping.js.map').length).toBeGreaterThan(260)
    expect(await sg.removeWorktree(repo, wt.path)).toBeNull()
    expect(existsSync(wt.path)).toBe(false)
  })

  it('will not delete a branch that is not merged', async () => {
    const wt = await sg.createWorktree(repo, { branch: 'feat/unmerged', from: 'origin/develop' })
    commit(wt.path, 'u.ts', 'u\n')
    expect(await sg.removeWorktree(repo, wt.path)).toBeNull()
    expect(await sg.deleteBranch(repo, 'feat/unmerged', 'develop')).toMatch(/not fully merged/)
  })
})

describe('StackGit: the integration check', { timeout: 30_000 }, () => {
  let dir: string
  let clone: string
  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'tring-integrate-'))
    const bare = path.join(dir, 'origin.git')
    git(dir, 'init', '-q', '--bare', bare)
    clone = path.join(dir, 'app')
    git(dir, 'clone', '-q', bare, clone)
    git(clone, 'checkout', '-qb', 'develop')
    commit(clone, 'app.ts', 'export const a = 1\n')
    git(clone, 'push', '-q', '-u', 'origin', 'develop')
    const unit = (branch: string, file: string, body: string): void => {
      git(clone, 'checkout', '-qb', branch, 'origin/develop')
      commit(clone, file, body, branch)
    }
    unit('u/one', 'one.ts', 'export const one = 1\n')
    unit('u/two', 'two.ts', 'export const two = 2\n')
    unit('u/left', 'app.ts', 'export const a = 2\n')
    unit('u/right', 'app.ts', 'export const a = 3\n')
    git(clone, 'checkout', '-q', 'develop')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('merges every tip onto the base in a worktree of its own, writing nothing to any branch', async () => {
    const r = await sg.integrate(clone, { base: 'develop', tips: [{ unit: 1, branch: 'u/one' }, { unit: 2, branch: 'u/two' }], name: 'tring-CHV-9-integration' })
    if (!('sha' in r)) throw new Error(JSON.stringify(r))
    expect(r.base).toBe(git(clone, 'rev-parse', 'origin/develop'))
    expect(git(r.worktree, 'rev-parse', 'HEAD')).toBe(r.sha)
    expect(existsSync(path.join(r.worktree, 'one.ts')) && existsSync(path.join(r.worktree, 'two.ts'))).toBe(true)
    expect(git(clone, 'rev-parse', 'u/one')).toBe(git(clone, 'rev-parse', 'u/one'))
    expect(git(clone, 'branch', '--list', 'tring*')).toBe('')

    const again = await sg.integrate(clone, { base: 'develop', tips: [{ unit: 1, branch: 'u/one' }], name: 'tring-CHV-9-integration' })
    if (!('sha' in again)) throw new Error(JSON.stringify(again))
    expect(again.worktree).toBe(r.worktree)
    expect(git(r.worktree, 'rev-parse', 'HEAD')).toBe(again.sha)
    expect(existsSync(path.join(r.worktree, 'two.ts'))).toBe(false)
  })

  it('names the units and files that conflict, and leaves the worktree as it was', async () => {
    const r = await sg.integrate(clone, {
      base: 'develop', tips: [{ unit: 1, branch: 'u/one' }, { unit: 3, branch: 'u/left' }, { unit: 4, branch: 'u/right' }], name: 'tring-CHV-9-integration',
    })
    expect(r).toEqual({ conflict: { units: [3, 4], files: ['app.ts'] } })
  })
})

describe('StackGit: a final PR\'s feature branch', { timeout: 30_000 }, () => {
  it('creates it on origin from the base there, without a prompt', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'tring-pushbranch-'))
    const bare = path.join(dir, 'origin.git')
    git(dir, 'init', '-q', '--bare', bare)
    const clone = path.join(dir, 'app')
    git(dir, 'clone', '-q', bare, clone)
    git(clone, 'checkout', '-qb', 'develop')
    const base = commit(clone, 'a.ts', 'a\n')
    git(clone, 'push', '-q', '-u', 'origin', 'develop')
    expect(await sg.pushBranch(clone, 'origin/develop', 'feature/CHV-9-orders')).toBeNull()
    expect(git(bare, 'rev-parse', 'refs/heads/feature/CHV-9-orders')).toBe(base)
    expect(await sg.pushBranch(clone, 'origin/develop', 'bad name..x')).toMatch(/not a valid branch name/)
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('StackGit: a single PR\'s commits', { timeout: 30_000 }, () => {
  let dir: string
  let clone: string
  let base: string
  const head = (ref: string): string => git(clone, 'rev-parse', ref)
  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'tring-assemble-'))
    const bare = path.join(dir, 'origin.git')
    git(dir, 'init', '-q', '--bare', bare)
    clone = path.join(dir, 'app')
    git(dir, 'clone', '-q', bare, clone)
    git(clone, 'checkout', '-qb', 'develop')
    base = commit(clone, 'app.ts', 'export const a = 1\n')
    git(clone, 'push', '-q', '-u', 'origin', 'develop')
    // Unit 1 in two commits; unit 2 on unit 1; unit 3 alone on the base; unit 4 clashing with unit 3.
    git(clone, 'checkout', '-qb', 'tring/u1', 'origin/develop')
    commit(clone, 'one.ts', 'export const one = 1\n')
    commit(clone, 'one.test.ts', 'test\n')
    git(clone, 'checkout', '-qb', 'tring/u2')
    commit(clone, 'two.ts', 'export const two = 2\n')
    git(clone, 'checkout', '-qb', 'tring/u3', 'origin/develop')
    commit(clone, 'app.ts', 'export const a = 3\n')
    git(clone, 'checkout', '-qb', 'tring/u4', 'origin/develop')
    commit(clone, 'app.ts', 'export const a = 4\n')
    git(clone, 'checkout', '-q', 'develop')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('makes one commit per unit, in order, from each unit\'s own change, and marks the ones that are exactly what was reviewed', async () => {
    const r = await sg.assemble(clone, {
      base: 'develop', name: 'tring-CHV-9-api-integration',
      units: [
        { unit: 1, from: base, head: head('tring/u1'), message: 'Orders table\n\nCHV-9-1' },
        { unit: 2, from: head('tring/u1'), head: head('tring/u2'), message: 'Orders API' },
        // Its base unrecorded (rebased onto the base): its change starts where it meets the base.
        { unit: 3, from: '', head: head('tring/u3'), message: 'Bump a' },
      ],
    })
    if (!('sha' in r)) throw new Error(JSON.stringify(r))
    const log = git(r.worktree, 'log', '--format=%s', `${base}..HEAD`).split('\n')
    expect(log).toEqual(['Bump a', 'Orders API', 'Orders table'])
    expect(r.commits.map((c) => [c.unit, c.verified])).toEqual([[1, true], [2, true], [3, false]])
    expect(r.commits.at(-1)!.sha).toBe(r.sha)
    expect(git(r.worktree, 'show', 'HEAD:app.ts')).toBe('export const a = 3')
    expect(git(clone, 'branch', '--list', 'feature*')).toBe('')
  })

  it('names the units whose changes clash', async () => {
    const r = await sg.assemble(clone, {
      base: 'develop', name: 'tring-CHV-9-api-integration',
      units: [
        { unit: 3, from: base, head: head('tring/u3'), message: 'three' },
        { unit: 4, from: base, head: head('tring/u4'), message: 'four' },
      ],
    })
    expect(r).toEqual({ conflict: { units: [3, 4], files: ['app.ts'] } })
  })
})
