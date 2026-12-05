import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Ticket } from '@tring/shared/workflow'
import { isMainLine, mergeRefusal, pushRefusal, ticketBranches } from '../src/workflow/guard.ts'
import { StackGit } from '../src/workflow/git.ts'

function ticket(): Ticket {
  const pr = (index: number, branch: string) => ({ index, branch }) as Ticket['prs'][number]
  return {
    id: 't1', key: 'CHV-1', localKey: 'CHV-1', title: 'x', text: '', source: 'pasted',
    repos: [{ id: 'api', root: '/src/api', baseBranch: 'develop' }, { id: 'web', root: '/src/web', baseBranch: 'staging-next' }],
    projectId: null, phase: 'building', maxAgents: 4, log: [], createdAt: 0, amendments: [], baseMoved: {}, planErrors: [],
    strategy: 'stacked', combinedPr: false, integrationCheck: true, integration: {}, followUps: [], interview: [], decisions: [],
    plan: { prs: [{ index: 1, repo: 'api' }, { index: 2, repo: 'api' }, { index: 3, repo: 'web' }] } as Ticket['plan'],
    prs: [pr(1, 'feature/CHV-1-1-table'), pr(2, 'feature/CHV-1-2-api'), pr(3, 'feature/CHV-1-3-page')],
    combined: { api: { branch: 'feature/CHV-1-orders' } as Ticket['combined'][string] },
  }
}

describe('what tring may push and merge into (guard.ts)', () => {
  it('never pushes a main line, whatever it is called or prefixed with', () => {
    const t = ticket()
    for (const b of ['develop', 'main', 'master', 'release', 'release/2.4', 'releases/x', 'production', 'refs/heads/main', 'origin/develop', 'Main', '']) {
      expect([b, pushRefusal(t, 'api', b)]).toEqual([b, expect.stringMatching(/main line/)])
    }
    // The repo's own base, and origin's default branch, are main lines too.
    expect(pushRefusal(t, 'web', 'staging-next')).toMatch(/main line/)
    expect(pushRefusal(t, 'api', 'trunk-2', 'trunk-2')).toMatch(/main line/)
    expect(isMainLine('feature/CHV-1-1-table')).toBe(false)
  })

  it('pushes only a branch the ticket created, in its own repo', () => {
    const t = ticket()
    expect(pushRefusal(t, 'api', 'feature/CHV-1-1-table')).toBeNull()
    expect(pushRefusal(t, 'api', 'refs/heads/feature/CHV-1-2-api')).toBeNull()
    expect(pushRefusal(t, 'api', 'feature/CHV-1-orders')).toBeNull()
    expect(pushRefusal(t, 'api', 'feature/someone-elses')).toMatch(/not a branch CHV-1 created/)
    // PR 3's branch belongs to web, not api.
    expect(pushRefusal(t, 'api', 'feature/CHV-1-3-page')).toMatch(/not a branch CHV-1 created/)
    expect([...ticketBranches(t, 'web')]).toEqual(['feature/CHV-1-3-page'])
  })

  it('merges only into the ticket\'s own branches: a stacked PR into the one below, a lane into the feature branch', () => {
    const t = ticket()
    expect(mergeRefusal(t, 'api', 'feature/CHV-1-1-table')).toBeNull()
    expect(mergeRefusal(t, 'api', 'feature/CHV-1-orders')).toBeNull()
    for (const b of ['develop', 'main', 'master', 'release/1.0', 'production']) expect(mergeRefusal(t, 'api', b)).toMatch(/merging into it is the user's/)
    expect(mergeRefusal(t, 'api', 'hotfix/other')).toMatch(/merges only into its own/)
  })

  it('refuses in git itself too: StackGit.pushBranch never pushes a main line', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'tring-guard-'))
    const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim()
    const origin = path.join(tmp, 'o.git')
    g(tmp, 'init', '-q', '--bare', origin)
    const repo = path.join(tmp, 'r')
    g(tmp, 'clone', '-q', origin, repo)
    g(repo, 'checkout', '-qb', 'develop')
    writeFileSync(path.join(repo, 'a'), 'a\n')
    g(repo, 'add', '.')
    g(repo, 'commit', '-qm', 'a')
    const sg = new StackGit()
    for (const b of ['develop', 'main', 'release/1']) expect(await sg.pushBranch(repo, 'HEAD', b)).toMatch(/main line/)
    expect(await sg.pushBranch(repo, 'HEAD', 'feature/CHV-1-1-table')).toBeNull()
    expect(await sg.remoteHead(repo, 'feature/CHV-1-1-table')).toBe(g(repo, 'rev-parse', 'HEAD'))
    expect(await sg.remoteHead(repo, 'develop')).toBeNull()
  })
})
