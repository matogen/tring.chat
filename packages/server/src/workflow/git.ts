import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { branchSlug, defaultWorktreePath, realGit, samePath, type GitOps } from '../git-worktrees.ts'
import { isMainLine } from './guard.ts'

/**
 * What the stack engine needs to know from git, asked of the user's own local
 * clones. tring reads code from no remote and clones nothing; the one network
 * call is `git fetch origin <base>`, and it never waits for a password.
 *
 * Read-only calls run with fsmonitor off, as in git-diff.ts. Adding a
 * worktree runs as plain git (filters, hooks), as create_session does.
 */

const run = promisify(execFile)

interface Ran { ok: boolean; out: string; err: string; code: number | null }

/**
 * core.longpaths on every call: Git for Windows otherwise stops at 260
 * characters, and a worktree's node_modules goes past that (an npm install's
 * nesting under a .worktrees folder), so removing one failed half-way with
 * "Filename too long". Git ignores it elsewhere.
 */
async function git(cwd: string, args: string[], opts: { timeout?: number; plain?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<Ran> {
  try {
    const { stdout, stderr } = await run('git', ['-c', 'core.longpaths=true', ...(opts.plain ? [] : ['-c', 'core.fsmonitor=false']), ...args], {
      cwd, encoding: 'utf8', timeout: opts.timeout ?? 10_000, maxBuffer: 16 * 2 ** 20,
      ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
    })
    return { ok: true, out: stdout, err: stderr, code: 0 }
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; code?: number | string; message: string }
    return { ok: false, out: err.stdout ?? '', err: (err.stderr || err.message).trim(), code: typeof err.code === 'number' ? err.code : null }
  }
}

const lastLines = (s: string): string => s.trim().split(/\r?\n/).slice(-3).join(' ')

/** Who tring's own commits are by: integration merges, which no one pushes. */
const TRING_IDENTITY = { GIT_AUTHOR_NAME: 'tring', GIT_AUTHOR_EMAIL: 'tring@localhost', GIT_COMMITTER_NAME: 'tring', GIT_COMMITTER_EMAIL: 'tring@localhost' }

export interface WorktreeMade {
  path: string
  /** What `from` pointed at when the branch was made: what the PR sits on. */
  baseSha: string
  /** The base it was made from: `from`, or the local base when origin's was not there. */
  from?: string
}

export class StackGit {
  constructor(private readonly ops: GitOps = realGit) {}

  async isRepo(dir: string): Promise<boolean> {
    return (await this.ops.place(dir)) !== null
  }

  /** `develop` when the repo has one, locally or on origin; else origin's default branch. */
  async baseBranch(repo: string): Promise<string> {
    for (const ref of ['refs/heads/develop', 'refs/remotes/origin/develop']) {
      if ((await git(repo, ['show-ref', '--verify', '--quiet', ref])).ok) return 'develop'
    }
    const head = await git(repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
    if (head.ok && head.out.trim()) return head.out.trim().replace(/^origin\//, '')
    const current = await git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    return current.ok && current.out.trim() ? current.out.trim() : 'main'
  }

  /**
   * A worktree with `branch` made from `from`, beside the repo's other
   * worktrees, in a folder called `name` (short: "CHV-3307-6", not the branch).
   * One that is already on the branch is used as it is.
   *
   * Environment trouble is sorted out here rather than handed to the user:
   * `origin/<base>` that does not exist (a repo with no remote, a base never
   * pushed) falls back to the local `<base>`; Windows' 260-character limit is
   * lifted (core.longpaths, in the repo's config too, so the agent's own git
   * commands work); and a folder git cannot check out into is followed by a
   * shorter one beside the repo. Only when every way fails does it throw, with
   * what each said.
   */
  async createWorktree(repo: string, spec: { branch: string; from: string; name?: string }): Promise<WorktreeMade> {
    const bad = await this.ops.checkBranch(repo, spec.branch)
    if (bad) throw new Error(bad)
    if (spec.from.startsWith('-')) throw new Error(`"${spec.from}" is not a usable base`)
    const from = await this.usableBase(repo, spec.from)
    if (!from) throw new Error(`${spec.from} does not exist in ${repo}${spec.from.startsWith('origin/') ? `, nor ${spec.from.slice('origin/'.length)} locally` : ''}`)
    const place = await this.ops.place(repo)
    if (!place) throw new Error(`${repo} is not a git repository`)
    if (process.platform === 'win32') {
      const set = await git(repo, ['config', '--get', 'core.longpaths'])
      if (set.out.trim() !== 'true') await git(repo, ['config', 'core.longpaths', 'true'])
    }
    await git(repo, ['worktree', 'prune'])
    let trees = await this.ops.worktrees(repo)
    const there = trees.find((w) => w.branch === spec.branch && !w.prunable)
    if (there) return { path: there.path, baseSha: from.sha, from: from.ref }
    const repoDir = path.basename(place.commonDir) === '.git' ? path.dirname(place.commonDir) : place.commonDir
    const name = spec.name ?? spec.branch
    const dirs = [...new Set([
      path.resolve(defaultWorktreePath(place.commonDir, trees, name)),
      // Beside the repo: the shortest place that is still its own.
      path.resolve(path.dirname(repoDir), `${path.basename(repoDir)}-${branchSlug(name)}`),
    ])]
    const failed: string[] = []
    for (const dir of dirs) {
      if (existsSync(dir)) { failed.push(`${dir} is already there and is not a worktree of the branch`); continue }
      // A failed attempt can leave the branch made (-b) and its worktree half-registered.
      const exists = await this.ops.branchExists(repo, spec.branch)
      const err = await this.ops.addWorktree(repo, { path: dir, branch: spec.branch, create: !exists, ...(exists ? {} : { base: from.ref }) })
      if (!err) return { path: dir, baseSha: from.sha, from: from.ref }
      failed.push(`${dir}: ${err}`)
      await git(repo, ['worktree', 'prune'])
      trees = await this.ops.worktrees(repo)
      const half = trees.find((w) => w.branch === spec.branch && !w.prunable)
      if (half && existsSync(half.path)) return { path: half.path, baseSha: from.sha, from: from.ref }
    }
    throw new Error(`git worktree add failed: ${failed.join('; ')}`)
  }

  /** `from` as a commit, or, for `origin/<base>` that is not there, the local `<base>`. Null when neither is. */
  private async usableBase(repo: string, from: string): Promise<{ ref: string; sha: string } | null> {
    for (const ref of from.startsWith('origin/') ? [from, from.slice('origin/'.length)] : [from]) {
      const r = await git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
      if (r.ok && r.out.trim()) return { ref, sha: r.out.trim() }
    }
    return null
  }

  /**
   * A worktree someone else made for `branch` (a coder that made its own, when
   * tring could not), checked before tring takes it as the PR's: a worktree of
   * this repository, there on disk, on that branch, and sharing history with
   * `from` (or the local base). Where it sits, its head and the base it grew
   * from; or why not.
   */
  async adoptable(repo: string, branch: string, from: string, at?: string): Promise<{ path: string; head: string; baseSha: string } | { error: string }> {
    const trees = await this.ops.worktrees(repo)
    const want = at ? path.resolve(at) : null
    const tree = trees.find((w) => !w.prunable && !w.bare && (want ? samePath(w.path, want) : w.branch === branch))
    if (!tree) return { error: want ? `${want} is not a worktree of ${repo} (git worktree list)` : `no worktree of ${repo} is on ${branch}` }
    if (!existsSync(tree.path)) return { error: `${tree.path} is not there any more` }
    if (tree.branch !== branch) return { error: `${tree.path} is on ${tree.branch ?? 'a detached HEAD'}, not ${branch}` }
    const head = await this.resolve(tree.path, 'HEAD')
    const base = await this.usableBase(repo, from)
    if (!head || !base) return { error: `${branch} or its base ${from} is not there` }
    const meet = await this.mergeBase(tree.path, head, base.sha)
    if (!meet) return { error: `${branch} shares no history with ${base.ref}` }
    return { path: path.resolve(tree.path), head, baseSha: meet }
  }

  /** HEAD, the branch checked out ('' when detached), and whether there is anything uncommitted (untracked files included). */
  async check(worktree: string): Promise<{ head: string; branch: string; clean: boolean }> {
    const head = await git(worktree, ['rev-parse', 'HEAD'])
    const branch = await git(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    const status = await git(worktree, ['status', '--porcelain', '--untracked-files=normal'])
    return { head: head.out.trim(), branch: branch.ok ? branch.out.trim() : '', clean: status.ok && status.out.trim() === '' }
  }

  /** Each branch's head, in one call; null for a branch that does not exist. */
  async heads(repo: string, branches: string[]): Promise<Map<string, string | null>> {
    const r = await git(repo, ['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'])
    const all = new Map<string, string>()
    for (const line of r.out.split(/\r?\n/)) {
      const at = line.lastIndexOf(' ')
      if (at > 0) all.set(line.slice(0, at), line.slice(at + 1))
    }
    return new Map(branches.map((b) => [b, all.get(b) ?? null]))
  }

  /**
   * Whether a rebase changed the unit's own change. A verdict covers a patch:
   * the review survives when the whole change has the same `git patch-id`
   * before and after, however its commits were rebased or squashed.
   */
  async diffChanged(worktree: string, before: { base: string; head: string }, after: { base: string; head: string }): Promise<boolean> {
    const [a, b] = await Promise.all([this.patchId(worktree, before.base, before.head), this.patchId(worktree, after.base, after.head)])
    return a === null || b === null || a !== b // cannot tell: the review does not hold
  }

  /** `git diff base head | git patch-id --stable`: the id of a change, whatever commits carry it. Null for no change. */
  async patchId(worktree: string, base: string, head: string): Promise<string | null> {
    if (base.startsWith('-') || head.startsWith('-')) return null
    const diff = await git(worktree, ['diff', '--no-color', '--no-ext-diff', '--full-index', base, head], { timeout: 60_000 })
    if (!diff.ok || !diff.out.trim()) return null
    const id = await new Promise<string | null>((resolve) => {
      const p = spawn('git', ['patch-id', '--stable'], { cwd: worktree, stdio: ['pipe', 'pipe', 'ignore'] })
      let out = ''
      p.stdout.on('data', (d: Buffer) => { out += d.toString() })
      p.on('error', () => resolve(null))
      p.on('close', (code) => resolve(code === 0 ? out.trim().split(/\s+/)[0] ?? null : null))
      p.stdin.end(diff.out)
    })
    return id && /^[0-9a-f]{40,64}$/.test(id) ? id : null
  }

  /**
   * `git fetch origin <base>`, and how many commits it has that `since` does
   * not. Never prompts: a fetch that would need a password fails, with git's
   * words, for the feature card.
   */
  async fetchBase(repo: string, base: string, since: string): Promise<{ commits: number; error: string | null; head?: string }> {
    const f = await git(repo, ['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], {
      plain: true, timeout: 60_000, env: { GIT_TERMINAL_PROMPT: '0' },
    })
    if (!f.ok) return { commits: 0, error: lastLines(f.err) || 'git fetch failed' }
    const n = await git(repo, ['rev-list', '--count', `${since}..origin/${base}`])
    const head = await this.resolve(repo, `origin/${base}`)
    return { commits: n.ok ? Number(n.out.trim()) || 0 : 0, error: n.ok ? null : lastLines(n.err), ...(head ? { head } : {}) }
  }

  /**
   * How many commits `origin/<base>` has that `branch` does not: how far the
   * lane really is behind its base, whatever tring recorded it was built on.
   * Null when either is missing. Run after fetchBase.
   */
  async behind(repo: string, branch: string, base: string): Promise<number | null> {
    if (branch.startsWith('-') || base.startsWith('-')) return null
    const r = await git(repo, ['rev-list', '--count', `refs/heads/${branch}..refs/remotes/origin/${base}`])
    return r.ok ? Number(r.out.trim()) || 0 : null
  }

  /** Whether `ancestor` is in `ref`'s history: a lane already on top of what it would be rebased onto. */
  async contains(repo: string, ref: string, ancestor: string): Promise<boolean> {
    if (ref.startsWith('-') || ancestor.startsWith('-')) return false
    return (await git(repo, ['merge-base', '--is-ancestor', ancestor, ref])).ok
  }

  /** Brings a worktree's branch up to `sha` when that only moves it forward (git merge --ff-only). Git's words, or null. */
  async fastForward(worktree: string, sha: string): Promise<string | null> {
    if (sha.startsWith('-')) return 'not a commit'
    const r = await git(worktree, ['merge', '--ff-only', '--quiet', sha], { plain: true, timeout: 60_000 })
    return r.ok ? null : lastLines(r.err) || 'git merge --ff-only failed'
  }

  /** Where two histories meet (git merge-base), or null. */
  async mergeBase(dir: string, a: string, b: string): Promise<string | null> {
    if (a.startsWith('-') || b.startsWith('-')) return null
    const r = await git(dir, ['merge-base', a, b])
    return r.ok && r.out.trim() ? r.out.trim() : null
  }

  /** The commit `ref` names now, or null. */
  async resolve(dir: string, ref: string): Promise<string | null> {
    if (ref.startsWith('-')) return null
    const r = await git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
    return r.ok && r.out.trim() ? r.out.trim() : null
  }

  /** A commit's tree: two merges of the same code have the same one, whatever the commits are called. */
  async treeOf(dir: string, sha: string): Promise<string | null> {
    if (sha.startsWith('-')) return null
    const r = await git(dir, ['rev-parse', '--verify', '--quiet', `${sha}^{tree}`])
    return r.ok && r.out.trim() ? r.out.trim() : null
  }

  /** Whether `branch` is in `base` on origin (or locally): merged by a merge or a fast-forward. A squash merge is not. */
  /**
   * The branch's work is in `base` on origin: merged, or squashed or rebased
   * in (Bitbucket's default), which leaves no ancestry, so merging it again
   * would change nothing. For following a pushed PR; not for deleting a branch,
   * which git refuses after a squash (isMerged).
   */
  async landed(repo: string, branch: string, base: string): Promise<boolean> {
    if (await this.isMerged(repo, branch, base)) return true
    const into = `refs/remotes/origin/${base}`
    if (!(await git(repo, ['show-ref', '--verify', '--quiet', into])).ok) return false
    const merged = await git(repo, ['merge-tree', '--write-tree', into, `refs/heads/${branch}`])
    const tree = await git(repo, ['rev-parse', `${into}^{tree}`])
    return merged.ok && tree.ok && merged.out.split('\n')[0]!.trim() === tree.out.trim()
  }

  async isMerged(repo: string, branch: string, base: string): Promise<boolean> {
    for (const into of [`refs/remotes/origin/${base}`, `refs/heads/${base}`]) {
      if (!(await git(repo, ['show-ref', '--verify', '--quiet', into])).ok) continue
      return (await git(repo, ['merge-base', '--is-ancestor', `refs/heads/${branch}`, into])).ok
    }
    return false
  }

  /**
   * Creates `branch` on origin at what `from` is here (a final PR's feature
   * branch, made from origin's base): the one push tring makes itself, on the
   * user's Push. Never prompts. Git's words, or null.
   */
  async pushBranch(repo: string, from: string, branch: string, expect?: string | null): Promise<string | null> {
    const ok = await git(repo, ['check-ref-format', '--branch', branch])
    if (!ok.ok || branch.startsWith('-')) return `${branch} is not a valid branch name`
    if (isMainLine(branch, [await this.defaultBranch(repo)])) return `${branch} is a main line: tring never pushes to it`
    const sha = await git(repo, ['rev-parse', '--verify', '--quiet', `${from}^{commit}`])
    if (!sha.ok || from.startsWith('-')) return `${from} does not exist in ${repo}`
    // Replacing what tring pushed before (a single PR, assembled again): only if it is still that.
    const lease = expect ? [`--force-with-lease=refs/heads/${branch}:${expect}`] : []
    const r = await git(repo, ['push', '--quiet', ...lease, 'origin', `${sha.out.trim()}:refs/heads/${branch}`], {
      plain: true, timeout: 60_000, env: { GIT_TERMINAL_PROMPT: '0' },
    })
    return r.ok ? null : lastLines(r.err) || 'git push failed'
  }

  /** What origin's `branch` points at now (git ls-remote), null when it has none; undefined when origin cannot be asked. */
  async remoteHead(repo: string, branch: string): Promise<string | null | undefined> {
    if (branch.startsWith('-')) return undefined
    const r = await git(repo, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], { plain: true, timeout: 60_000, env: { GIT_TERMINAL_PROMPT: '0' } })
    if (!r.ok) return undefined
    const line = r.out.split(/\r?\n/).find((l) => l.endsWith(`refs/heads/${branch}`))
    return line ? line.split(/\s+/)[0]! : null
  }

  /** origin's default branch (origin/HEAD), when git knows it. */
  async defaultBranch(repo: string): Promise<string | null> {
    const head = await git(repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
    return head.ok && head.out.trim() ? head.out.trim().replace(/^origin\//, '') : null
  }

  /** origin's URL, as git has it; null when there is no origin. */
  async originUrl(repo: string): Promise<string | null> {
    const r = await git(repo, ['remote', 'get-url', 'origin'])
    return r.ok && r.out.trim() ? r.out.trim() : null
  }

  /** `git worktree remove`, never forced: one with changes in it stays. Git's words, or null. */
  async removeWorktree(repo: string, worktree: string): Promise<string | null> {
    // Tens of thousands of files in its node_modules take longer than a git call's usual 10s.
    const r = await git(repo, ['worktree', 'remove', worktree], { plain: true, timeout: 300_000 })
    return r.ok ? null : lastLines(r.err) || 'git worktree remove failed'
  }

  /**
   * `git branch -d`, never -D. Git checks -d against the branch's upstream,
   * so that is pointed at origin/<base> first: it deletes exactly what is
   * merged into the base, and refuses the rest.
   */
  async deleteBranch(repo: string, branch: string, base: string): Promise<string | null> {
    await git(repo, ['branch', '--quiet', `--set-upstream-to=origin/${base}`, branch])
    const r = await git(repo, ['branch', '-d', branch])
    return r.ok ? null : lastLines(r.err) || 'git branch -d failed'
  }

  /**
   * The integration check's merge: `origin/<base>` (or the local base, without
   * a remote) with every tip merged in, in order, as plain objects
   * (merge-tree, commit-tree), so no branch moves. On a clean merge the
   * result is checked out, detached, in a worktree kept for the purpose
   * (`name`), reused on the next run. On a conflict, the units whose changes
   * meet in the conflicting files, and nothing is checked out.
   */
  async integrate(repo: string, spec: { base: string; tips: Array<{ unit: number; branch: string }>; name: string }):
    Promise<{ sha: string; base: string; worktree: string } | { conflict: { units: number[]; files: string[] } }> {
    const base = await this.baseCommit(repo, spec.base)
    const touched = new Map<number, string[]>()
    const env = TRING_IDENTITY
    let at = base
    for (const tip of spec.tips) {
      if (tip.branch.startsWith('-')) throw new Error(`"${tip.branch}" is not a branch`)
      const diff = await git(repo, ['diff', '--name-only', `${base}...${tip.branch}`])
      touched.set(tip.unit, diff.out.split(/\r?\n/).filter(Boolean))
      const m = await git(repo, ['merge-tree', '--write-tree', '--name-only', '--no-messages', at, tip.branch])
      if (!m.ok && m.code === 1) {
        const files = [...new Set(m.out.split(/\r?\n/).slice(1).filter(Boolean))].sort()
        const units = spec.tips.filter((x) => x.unit === tip.unit || (touched.get(x.unit) ?? []).some((f) => files.includes(f)))
          .map((x) => x.unit)
        return { conflict: { units: [...new Set(units)].sort((a, b) => a - b), files } }
      }
      if (!m.ok) throw new Error(`git merge-tree failed: ${lastLines(m.err)}`)
      const tree = m.out.split(/\r?\n/)[0]!.trim()
      const c = await git(repo, ['commit-tree', tree, '-p', at, '-p', tip.branch, '-m', `tring: integration check, unit ${tip.unit}`], { env })
      if (!c.ok) throw new Error(`git commit-tree failed: ${lastLines(c.err)}`)
      at = c.out.trim()
    }
    return { sha: at, base, worktree: await this.checkoutDetached(repo, spec.name, at) }
  }

  /**
   * A single PR's branch, as objects: on the base, one commit per unit in
   * order, each made of that unit's own change (`from`..`head`, applied with
   * a three-way merge on `from`) and titled with `message`. A commit whose
   * tree is the unit's own head tree is exactly what was reviewed and tested
   * (verified). Checked out, detached, in the integration worktree. On a
   * clash, the units whose changes meet there.
   */
  async assemble(repo: string, spec: { base: string; name: string; units: Array<{ unit: number; from: string; head: string; message: string }> }):
    Promise<{ sha: string; base: string; worktree: string; commits: Array<{ unit: number; sha: string; verified: boolean }> } | { conflict: { units: number[]; files: string[] } }> {
    const base = await this.baseCommit(repo, spec.base)
    const touched = new Map<number, string[]>()
    const commits: Array<{ unit: number; sha: string; verified: boolean }> = []
    let at = base
    for (const u of spec.units) {
      if ([u.from, u.head].some((x) => x.startsWith('-')) || !u.head) throw new Error(`"${u.head}" is not a commit`)
      // A unit whose base tring did not record (rebased onto the base): its change starts where it meets the base.
      const from = u.from || (await git(repo, ['merge-base', base, u.head])).out.trim()
      if (!from) throw new Error(`${u.head} shares no history with ${spec.base}`)
      const diff = await git(repo, ['diff', '--name-only', from, u.head])
      touched.set(u.unit, diff.out.split(/\r?\n/).filter(Boolean))
      const m = await git(repo, ['merge-tree', '--write-tree', '--name-only', '--no-messages', `--merge-base=${from}`, at, u.head])
      if (!m.ok && m.code === 1) {
        const files = [...new Set(m.out.split(/\r?\n/).slice(1).filter(Boolean))].sort()
        const units = spec.units.filter((x) => x.unit === u.unit || (touched.get(x.unit) ?? []).some((f) => files.includes(f))).map((x) => x.unit)
        return { conflict: { units: [...new Set(units)].sort((a, b) => a - b), files } }
      }
      if (!m.ok) throw new Error(`git merge-tree failed: ${lastLines(m.err)}`)
      const tree = m.out.split(/\r?\n/)[0]!.trim()
      // The user's own identity, as for any commit of theirs; tring's only when git has none.
      let c = await git(repo, ['commit-tree', tree, '-p', at, '-m', u.message])
      if (!c.ok) c = await git(repo, ['commit-tree', tree, '-p', at, '-m', u.message], { env: TRING_IDENTITY })
      if (!c.ok) throw new Error(`git commit-tree failed: ${lastLines(c.err)}`)
      const own = await git(repo, ['rev-parse', `${u.head}^{tree}`])
      at = c.out.trim()
      commits.push({ unit: u.unit, sha: at, verified: own.ok && own.out.trim() === tree })
    }
    return { sha: at, base, worktree: await this.checkoutDetached(repo, spec.name, at), commits }
  }

  /** origin's `base` (or the local one, without a remote), as a commit. */
  private async baseCommit(repo: string, name: string): Promise<string> {
    for (const ref of [`refs/remotes/origin/${name}`, `refs/heads/${name}`]) {
      const r = await git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
      if (r.ok) return r.out.trim()
    }
    throw new Error(`${name} does not exist in ${repo}`)
  }

  /** `sha` checked out, detached, in the worktree called `name`, made beside the others on first use. */
  private async checkoutDetached(repo: string, name: string, sha: string): Promise<string> {
    const place = await this.ops.place(repo)
    if (!place) throw new Error(`${repo} is not a git repository`)
    const trees = await this.ops.worktrees(repo)
    const there = trees.find((w) => path.basename(w.path) === name && !w.prunable)
    const dir = path.resolve(there ? there.path : defaultWorktreePath(place.commonDir, trees, name))
    const r = there
      ? await git(dir, ['checkout', '--quiet', '--detach', sha], { plain: true, timeout: 60_000 })
      : await git(repo, ['worktree', 'add', '--quiet', '--detach', dir, sha], { plain: true, timeout: 60_000 })
    if (!r.ok) throw new Error(`could not check out ${sha.slice(0, 8)}: ${lastLines(r.err)}`)
    return dir
  }

  /** Whether `branch` would conflict with `onto` (merge-tree, nothing written to any worktree). */
  async conflicts(repo: string, branch: string, onto: string): Promise<boolean> {
    const r = await git(repo, ['merge-tree', '--write-tree', '--quiet', onto, branch])
    return !r.ok && r.code === 1
  }
}

export interface Watched {
  /** Whatever the caller needs to know which PR it is, e.g. "<ticket>:<pr>". */
  key: string
  repo: string
  branch: string
}

/**
 * Tells the engine when a PR's branch head moves. Polled (every few seconds
 * while tickets are active, and at once after a coder's commit), since a
 * commit, a rebase and a reset all move a branch and none says so.
 */
export class HeadWatcher {
  private watched: Watched[] = []
  private readonly known = new Map<string, { branch: string; sha: string | null }>()
  private timer: NodeJS.Timeout | null = null
  private polling: Promise<void> | null = null

  constructor(private readonly sg: Pick<StackGit, 'heads'>, private readonly onMove: (key: string, sha: string) => void) {}

  /** What to watch from now on. A key whose branch changed starts afresh, without a report. */
  watch(list: Watched[]): void {
    this.watched = list
    const keys = new Set(list.map((w) => w.key))
    for (const k of [...this.known.keys()]) if (!keys.has(k)) this.known.delete(k)
  }

  /** One look at every watched head. Overlapping calls share one look. */
  poll(): Promise<void> {
    this.polling ??= this.look().finally(() => { this.polling = null })
    return this.polling
  }

  start(everyMs = 5000): void {
    this.stop()
    this.timer = setInterval(() => { void this.poll() }, everyMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private async look(): Promise<void> {
    const byRepo = new Map<string, Watched[]>()
    for (const w of this.watched) byRepo.set(w.repo, [...(byRepo.get(w.repo) ?? []), w])
    for (const [repo, list] of byRepo) {
      const heads = await this.sg.heads(repo, list.map((w) => w.branch))
      for (const w of list) {
        const sha = heads.get(w.branch) ?? null
        const was = this.known.get(w.key)
        this.known.set(w.key, { branch: w.branch, sha })
        if (was && was.branch === w.branch && sha && was.sha !== sha) this.onMove(w.key, sha)
      }
    }
  }
}
