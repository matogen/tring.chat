import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import type { GitCommit, WorkspaceGit, WorkspaceRepo } from '@tring/shared/team'
import { gitDiff } from '../git-diff.ts'
import { realGit, repoName } from '../git-worktrees.ts'
import type { TilePlace } from './discover.ts'

/**
 * The Super-Orchestrator's git reads: where a tile works, and a workspace's
 * branch, commits and changes. Read-only, never prompting for credentials,
 * every command on a timeout; a repository that cannot be read says why
 * instead of failing the rest.
 */

const run = promisify(execFile)
const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }

async function git(cwd: string, args: string[], timeout = 5000): Promise<string> {
  const { stdout } = await run('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', timeout, env: ENV })
  return stdout
}

const quiet = (cwd: string, args: string[]): Promise<string | null> => git(cwd, args).then((s) => s.trim() || null, () => null)

/** The repo, branch and worktree a directory is in, with the remote's default branch; null outside git. */
export async function teamPlace(dir: string): Promise<TilePlace | null> {
  const p = await realGit.place(dir)
  if (!p) return null
  const head = await quiet(p.root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  return {
    repo: repoName(p.commonDir),
    // The main checkout holds the common .git directory.
    root: p.linked && path.basename(p.commonDir) === '.git' ? path.dirname(p.commonDir) : p.root,
    branch: p.branch,
    worktree: p.linked ? p.root : null,
    defaultBranch: head ? head.replace(/^origin\//, '') : null,
  }
}

/** A repo of a workspace, with what is known of its PR. */
export interface GitTarget extends WorkspaceRepo {
  pr: { url: string; state: string } | null
}

/** GET /api/team/workspaces/:id/git, one repository at a time. */
export async function workspaceGit(targets: GitTarget[]): Promise<WorkspaceGit> {
  return { repos: await Promise.all(targets.map(readRepo)) }
}

async function readRepo(t: GitTarget): Promise<WorkspaceGit['repos'][number]> {
  const dir = t.worktree ?? t.root
  const out: WorkspaceGit['repos'][number] = {
    repo: t.repo, root: t.root, worktree: t.worktree, branch: t.branch, baseBranch: t.baseBranch,
    ahead: null, behind: null, commits: [], uncommitted: [], pr: t.pr, error: null,
  }
  try {
    out.branch = (await quiet(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD'])) ?? t.branch
    out.commits = parseLog(await git(dir, ['log', '-10', '--no-color', '--format=%H%x1f%s%x1f%an%x1f%ct']).catch(() => ''))
    const against = (await quiet(dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])) ??
      (t.baseBranch ? await firstRef(dir, [`origin/${t.baseBranch}`, t.baseBranch]) : null)
    if (against) {
      const counts = (await quiet(dir, ['rev-list', '--left-right', '--count', `HEAD...${against}`]))?.split(/\s+/).map(Number)
      if (counts?.length === 2 && counts.every(Number.isFinite)) [out.ahead, out.behind] = counts as [number, number]
    }
    const diff = await gitDiff(dir)
    if ('error' in diff) out.error = diff.error
    else out.uncommitted = diff.files.map((f) => ({ path: f.path, added: f.added, removed: f.removed }))
  } catch (err) {
    out.error = (err as Error).message.split('\n')[0] ?? 'cannot read this repository'
  }
  return out
}

async function firstRef(dir: string, refs: string[]): Promise<string | null> {
  for (const r of refs) if (await quiet(dir, ['rev-parse', '--verify', '--quiet', `${r}^{commit}`])) return r
  return null
}

export function parseLog(text: string): GitCommit[] {
  return text.split('\n').map((l) => l.split('\x1f')).filter((f) => f.length === 4 && f[0]).map(([sha, subject, author, ct]) => ({
    sha: sha!, subject: subject!, author: author!, at: Number(ct) * 1000,
  }))
}
