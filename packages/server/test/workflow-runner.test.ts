import { describe, it, expect } from 'vitest'
import { mkdtemp, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ProjectInfo, SessionStatus } from '@tring/shared/protocol'
import { DEFAULT_WORKFLOW, type Plan, type PlannedPr } from '@tring/shared/workflow'
import { ToolError } from '../src/orchestrator-tools.ts'
import type { Forge } from '../src/workflow/forge.ts'
import type { StackGit } from '../src/workflow/git.ts'
import { tileSettings, WorkflowRunner, type RunnerSession } from '../src/workflow/runner.ts'
import { TicketStore } from '../src/workflow/tickets.ts'
import { cardsFor, prOf } from '../src/workflow/engine.ts'
import { advice } from './workflow-advice.ts'

const ROOT = path.resolve('/src/api')

/** `up`: Claude Code runs in it; `prompt`: it is at its shell's prompt; `wrote`: keystrokes (relaunches), not prompts. */
interface FakeSession extends RunnerSession { typed: string[]; wrote: string[]; name: string; command: string; cwd: string; up: boolean; prompt: boolean }

/** Tiles that do nothing: what was typed into them is all a test reads. */
function fakePm() {
  const projects: Array<{ id: string; name: string; root: string; active: boolean; sessions: FakeSession[] }> = []
  let n = 0
  return {
    projects,
    list: (): ProjectInfo[] => projects.map((p) => ({
      id: p.id, name: p.name, root: p.root,
      sessions: p.sessions.map((s) => ({
        id: s.id, projectId: p.id, slot: s.slot, name: s.name, title: null, cwd: s.cwd, command: s.command, color: null,
        status: s.tracker.status, since: 0, exitCode: null,
      })),
    })),
    createProject(name: string, root: string, activate: boolean): string {
      const id = `p${projects.length + 1}`
      projects.push({ id, name, root, active: activate, sessions: [] })
      return id
    },
    create(projectId: string, spec: { cwd: string; command: string; name: string; claudeArgs: string }): FakeSession | null {
      const p = projects.find((x) => x.id === projectId)!
      let slot = 1
      while (p.sessions.some((s) => s.slot === slot)) slot++
      const s: FakeSession = {
        id: `s${++n}`, projectId, slot, name: spec.name, command: spec.command, cwd: spec.cwd, typed: [], wrote: [],
        claude: { id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, cwd: spec.cwd },
        tracker: { status: 'idle' as SessionStatus },
        up: true, prompt: false,
        write(d: string) { this.wrote.push(d) }, prompted() {},
        agentUp() { return this.up }, atShellPrompt() { return this.prompt },
      }
      p.sessions.push(s)
      return s
    },
    findSession: (id: string) => projects.flatMap((p) => p.sessions).find((s) => s.id === id),
    kill(id: string) { for (const p of projects) p.sessions = p.sessions.filter((s) => s.id !== id) },
    deleteProject(id: string) { projects.splice(projects.findIndex((p) => p.id === id), 1) },
  }
}

function fakeGit(over: Partial<Record<keyof StackGit, unknown>> = {}): StackGit {
  let wt = 0
  return {
    isRepo: async () => true,
    baseBranch: async () => 'develop',
    createWorktree: async () => ({ path: path.resolve(`/wt/${++wt}`), baseSha: 'base0' }),
    // No coder made a worktree of its own: tring makes one (createWorktree).
    adoptable: async () => ({ error: 'no worktree of the repo is on the branch' }),
    check: async () => ({ head: 'a1', clean: true }),
    heads: async (_repo: string, branches: string[]) => new Map(branches.map((b) => [b, null])),
    diffChanged: async () => false,
    fetchBase: async () => ({ commits: 0, error: null }),
    conflicts: async () => false,
    isMerged: async () => true,
    landed: async () => true,
    originUrl: async () => 'git@bitbucket.org:matogen/api.git',
    integrate: async () => ({ sha: 'm1', base: 'b0', worktree: path.resolve('/wt/integration') }),
    treeOf: async (_dir: string, sha: string) => `tree-${sha}`,
    resolve: async (_dir: string, ref: string) => `sha-of-${ref}`,
    behind: async () => 0,
    remoteHead: async () => null,
    pushBranch: async () => null,
    defaultBranch: async () => 'develop',
    contains: async () => false,
    removeWorktree: async () => null,
    deleteBranch: async () => null,
    ...over,
  } as unknown as StackGit
}

const planned = (over: Partial<PlannedPr> & Pick<PlannedPr, 'index'>): PlannedPr => ({
  repo: 'api', below: null, title: `PR ${over.index}`, scope: 'small', owns: [`pr${over.index}/**`], uses: [],
  tests: { add: ['t.test.ts'], run: ['npm test'] }, acceptance: ['works'], ...over,
})

const plan: Plan = {
  version: 1, summary: 'two PRs', shared: [], deployOrder: null, addRepos: [], docs: { none: 'internal' }, advice: advice(),
  interfaces: [{ name: 'Table', owner: 1, contract: 'orders(id)' }],
  prs: [
    planned({ index: 1, title: 'Table', owns: ['db/**'] }),
    planned({ index: 2, below: 1, title: 'API', owns: ['src/routes/**'], uses: ['Table'] }),
  ],
}

async function rig(git = fakeGit(), forge?: Partial<Pick<Forge, 'pr' | 'open' | 'retarget'>>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-runner-'))
  const store = new TicketStore(path.join(dir, 'tickets.json'), path.join(dir, 'tickets'))
  let now = 1_000_000
  const pm = fakePm()
  const settings = { ...DEFAULT_WORKFLOW, multiPr: true }
  const runner = new WorkflowRunner({
    store, settings: { get: () => settings }, git, pm, inbox: { list: () => [] }, quotaHigh: () => false,
    tileDir: path.join(dir, 'tiles'), url: 'http://127.0.0.1:7331', mcpScript: '/opt/tring/tring-mcp.js', node: '/usr/bin/node',
    now: () => now,
    // Checks start as soon as the lanes are quiet; the settle time is the engine's to test.
    integrationSettleMs: 0,
    type: (s, text) => { (s as FakeSession).typed.push(text) },
    ...(forge ? { forge: forge as Pick<Forge, 'pr' | 'open' | 'retarget'> } : {}),
  })
  await runner.load()
  const r = {
    dir, store, pm, runner, settings,
    advance(ms: number) { now += ms },
    tile: (name: string) => pm.projects.flatMap((p) => p.sessions).find((s) => s.name === name),
    /** Two pumps 2 s apart: an idle agent gets what is queued for it. */
    async flush() { await runner.pump(); now += 2000; await runner.pump() },
    /** A tile's tools, called with its own token (read from the file its MCP config names, once it is there). */
    as(name: string) {
      return async (tool: string, args: Record<string, unknown> = {}) => {
        const s = r.tile(name)
        if (!s) throw new Error(`no tile ${name}`)
        const end = Date.now() + 5000
        while (!tokens.has(s.id) && Date.now() < end) await new Promise((res) => setTimeout(res, 10))
        const who = runner.authorize(tokenOf(s))
        if (!who) throw new Error(`no token for ${name}`)
        return runner.call(who, tool, args)
      }
    },
    ticket: () => store.list()[0]!,
  }
  const tokens = new Map<string, string>()
  const tokenOf = (s: FakeSession): string => tokens.get(s.id)!
  // The token a tile was given is in the file its MCP config names.
  const orig = pm.create.bind(pm)
  pm.create = (projectId, spec) => {
    const s = orig(projectId, spec)!
    const file = /--mcp-config "([^"]+)"/.exec(spec.claudeArgs)![1]!
    void readFile(file, 'utf8').then((raw) => {
      const args = JSON.parse(raw).mcpServers['tring-stack'].args as string[]
      return readFile(args[args.indexOf('--token-file') + 1]!, 'utf8')
    }).then((tok) => tokens.set(s.id, tok.trim()))
    return s
  }
  return r
}

async function started() {
  const r = await rig()
  await r.runner.startTicket({ key: 'CHV-9', title: 'Orders', text: 'show orders', source: 'goby', repos: [{ path: ROOT }] })
  await new Promise((res) => setTimeout(res, 50))
  return r
}

async function approved() {
  const r = await started()
  await r.as('CHV-9 planner')('submit_plan', { plan })
  const card = cardsFor(r.ticket()).find((c) => c.kind === 'plan')!
  await r.runner.act(r.ticket().id, card.id, 'approve')
  await new Promise((res) => setTimeout(res, 50))
  return r
}

describe('WorkflowRunner: start_ticket', () => {
  it('opens a tab for the ticket without moving the user, and starts a read-only planner in it', async () => {
    const r = await started()
    expect(r.pm.projects).toEqual([expect.objectContaining({ name: 'CHV-9 Orders', root: ROOT, active: false })])
    const planner = r.tile('CHV-9 planner')!
    expect(planner.slot).toBe(1)
    expect(planner.command).toMatch(/^claude --permission-mode auto --strict-mcp-config --settings "[^"]+settings\.json" --mcp-config "[^"]+mcp\.json"$/)
    const settings = JSON.parse(await readFile(/--settings "([^"]+)"/.exec(planner.command)![1]!, 'utf8'))
    expect(settings.permissions.deny).toEqual(['Edit', 'Write', 'NotebookEdit'])
    expect(settings.hooks.PreToolUse[0]).toMatchObject({ matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell' })
    await r.flush()
    expect(planner.typed[0]).toMatch(/You are the planner for ticket CHV-9/)
    expect(planner.typed[0]).toContain('show orders')
    expect(planner.typed[0]).toMatch(/Independent PRs.*Stacked PRs.*Single PR/s)
    expect(planner.typed[0]).toMatch(/The user's default is Auto: recommend what fits best/)
  })

  it('starts each role on the model and effort Settings give it, and on the Claude Code default otherwise', async () => {
    const r = await rig()
    r.settings.models = { ...r.settings.models, planner: { model: 'opus', effort: 'xhigh' }, coder: { model: 'sonnet', effort: null } }
    await r.runner.startTicket({ key: 'CHV-9', title: 'Orders', text: 'x', source: 'goby', repos: [{ path: ROOT }] })
    await new Promise((res) => setTimeout(res, 50))
    expect(r.tile('CHV-9 planner')!.command).toMatch(/^claude --permission-mode auto --strict-mcp-config --model opus --effort xhigh --settings /)
    await r.as('CHV-9 planner')('submit_plan', { plan })
    await r.runner.ticketAction({ ticket: 'CHV-9', action: 'approve' })
    expect(r.tile('CHV-9-1')!.command).toMatch(/^claude --permission-mode auto --strict-mcp-config --model sonnet --settings /)
    expect(r.tile('CHV-9-1')!.command).not.toContain('--effort')
  })

  it('refuses a path that is not a repository, and a ticket that already has a tab', async () => {
    const r = await rig(fakeGit({ isRepo: async () => false }))
    await expect(r.runner.startTicket({ title: 'x', text: 'y', source: 'pasted', repos: [{ path: '/nope' }] })).rejects.toThrow(/not a git repository/)
    const ok = await started()
    await expect(ok.runner.startTicket({ key: 'CHV-9', title: 'again', text: 'y', source: 'goby', repos: [{ path: ROOT }] }))
      .rejects.toThrow(/already has a ticket tab/)
  })

  it('waits for an idle agent before typing, and never types into a busy one', async () => {
    const r = await rig()
    await r.runner.startTicket({ key: 'CHV-9', title: 'Orders', text: 'x', source: 'goby', repos: [{ path: ROOT }] })
    const planner = r.tile('CHV-9 planner')!
    planner.tracker.status = 'busy'
    await r.flush()
    expect(planner.typed).toEqual([])
    planner.tracker.status = 'idle'
    await r.flush()
    expect(planner.typed).toHaveLength(1)
  })
})

describe('WorkflowRunner: the tiles\' tools', () => {
  it('gives each role its own tools and refuses the others', async () => {
    const r = await started()
    const who = r.runner.authorize('not-a-token')
    expect(who).toBeNull()
    const planner = r.as('CHV-9 planner')
    await expect(planner('submit_review', { findings: [], tests_passed: true, evidence: 'x' })).rejects.toThrow(/a planner has no submit_review/)
  })

  it('sends a bad plan\'s problems back to the planner, and a good one to the user', async () => {
    const r = await started()
    const planner = r.as('CHV-9 planner')
    await expect(planner('submit_plan', { plan: { ...plan, prs: [] } })).rejects.toThrow(/1 to 16 PRs/)
    expect(await planner('submit_plan', { plan })).toMatch(/user approves it/)
    expect(r.ticket().phase).toBe('awaiting-approval')
  })

  it('never tells the planner, once its fixed plan is on the card, that the first one was not accepted', async () => {
    // CHV-2864: the planner fixed the problems submit_plan gave back and resubmitted in the same turn.
    // When that turn ended, the first submission's problems were typed in as well ("Your plan was not
    // accepted"), and it set about re-planning under a plan card the user had not answered.
    const r = await started()
    const tile = r.tile('CHV-9 planner')!
    await r.flush()
    const briefed = tile.typed.length
    const planner = r.as('CHV-9 planner')
    await expect(planner('submit_plan', { plan: { ...plan, prs: [] } })).rejects.toThrow(/1 to 16 PRs/)
    await planner('submit_plan', { plan })
    for (let i = 0; i < 5; i++) { r.advance(10_000); await r.flush() }
    expect(tile.typed.slice(briefed)).toEqual([])
    expect(r.ticket().phase).toBe('awaiting-approval')
    expect(cardsFor(r.ticket()).map((c) => c.kind)).toContain('plan')
    // And across a restart: the card is the ticket's, read back from disk.
    const again = new TicketStore(path.join(r.dir, 'tickets.json'), path.join(r.dir, 'tickets'))
    await again.load()
    expect(again.list()[0]!.phase).toBe('awaiting-approval')
    expect(cardsFor(again.list()[0]!).find((c) => c.kind === 'plan')?.actions.map((a) => a.id)).toEqual(['approve', 'revise', 'cancel', 'agents'])
  })

  it('on approval closes the planner and opens the first coder in its new worktree, named like the repo\'s branches', async () => {
    const r = await approved()
    expect(r.tile('CHV-9 planner')).toBeUndefined()
    const coder = r.tile('CHV-9-1')!
    expect(coder.cwd).toBe(path.resolve('/wt/1'))
    expect(r.ticket().prs[0]).toMatchObject({ branch: 'feature/CHV-9-1-table', status: 'coding', coder: { slot: coder.slot } })
    await r.flush()
    expect(coder.typed[0]).toMatch(/You are the coder for CHV-9-1/)
    expect(coder.typed[0]).toContain('db/**')
    expect(coder.typed[0]).toMatch(/Start now/)
  })

  it('checks a report against git, and starts a fresh reviewer for passing work', async () => {
    const r = await approved()
    const coder = r.as('CHV-9-1')
    // The fake git says HEAD is a1: a report on zz is refused, with why.
    await expect(coder('report', { kind: 'tests_passing', sha: 'zz', evidence: 'ok' })).rejects.toThrow(/HEAD is a1/)
    expect(r.ticket().prs[0]!.status).toBe('coding')
    expect(await coder('report', { kind: 'tests_passing', sha: 'a1', evidence: '12 passed' })).toMatch(/in-review/)
    const reviewer = r.tile('CHV-9-1 review')!
    expect(reviewer.cwd).toBe(path.resolve('/wt/1'))
    await r.flush()
    expect(reviewer.typed[0]).toMatch(/fresh reviewer/)
    expect(reviewer.typed[0]).toContain('git diff base0..a1')
  })
})

describe('WorkflowRunner: the gates', () => {
  it('lets a coder edit only the files its PR owns, inside its worktree', async () => {
    const r = await approved()
    const coder = r.tile('CHV-9-1')!
    const edit = (file: string) => r.runner.gate(coder.id, 'Edit', { file_path: file })
    expect(edit(path.resolve('/wt/1/db/orders.sql'))).toMatchObject({ decision: 'allow' })
    expect(edit(path.resolve('/wt/1/src/routes/orders.ts'))).toEqual({ decision: 'deny', reason: expect.stringMatching(/belongs to CHV-9-2.*request_change/) })
    expect(edit(path.resolve('/wt/1/README.md'))).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/not owned by any PR/) })
    expect(edit(path.resolve('/src/api/db/orders.sql'))).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/outside your worktree/) })
  })

  it('never lets a coder push: tring pushes its branch itself', async () => {
    const r = await approved()
    const coder = r.tile('CHV-9-1')!
    const push = (command: string) => r.runner.gate(coder.id, 'Bash', { command })
    const branch = r.ticket().prs[0]!.branch
    for (const cmd of ['git push -u origin HEAD', `git push origin ${branch}`, 'git push --force-with-lease origin HEAD',
      'git add -A && git commit -m "x" && git push -u origin HEAD', 'git push origin develop', 'git push --force origin HEAD', 'git -C ../other push']) {
      expect([cmd, push(cmd)]).toEqual([cmd, { decision: 'deny', reason: expect.stringMatching(/tring pushes your branch itself/) }])
    }
    // Even once it may go up: tring does it, not the agent.
    await r.store.update(r.ticket().id, (t) => { t.prs[0]!.pushAllowed = true; t.prs[0]!.work = 'pushing' })
    expect(push('git push -u origin HEAD')).toMatchObject({ decision: 'deny' })
    // A commit message that says "push" is not a push.
    expect(push('git commit -m "push the totals into the summary"')).toBeNull()
  })

  it('keeps a coder on its own branch: never the base or main lines, no new branches', async () => {
    const r = await approved()
    const coder = r.tile('CHV-9-1')!
    const run = (command: string) => r.runner.gate(coder.id, 'Bash', { command })
    const branch = r.ticket().prs[0]!.branch
    expect(branch).toBe('feature/CHV-9-1-table')
    for (const bad of ['git checkout develop', 'git switch main', 'git checkout origin/develop', 'git switch feature/CHV-9-2-api',
      'git checkout -b scratch', 'git switch -c scratch', 'git checkout master && git pull']) {
      expect([bad, run(bad)]).toEqual([bad, { decision: 'deny', reason: expect.stringMatching(/Stay on your branch, feature\/CHV-9-1-table/) }])
    }
    for (const ok of [`git checkout ${branch}`, `git switch ${branch}`, 'git checkout -- db/x.sql', 'git checkout HEAD~1 -- db/x.sql',
      'git checkout db/x.sql', 'git log develop..HEAD', 'git rebase --onto origin/develop abc123']) {
      expect([ok, run(ok)]).toEqual([ok, null])
    }
  })

  it('refuses a test report made on any branch but the PR\'s own', async () => {
    const r = await rig(fakeGit({ check: async () => ({ head: 'a1', branch: 'develop', clean: true }) }))
    await r.runner.startTicket({ key: 'CHV-9', title: 'Orders', text: 'show orders', source: 'goby', repos: [{ path: ROOT }] })
    await new Promise((res) => setTimeout(res, 50))
    await r.as('CHV-9 planner')('submit_plan', { plan })
    await r.runner.act(r.ticket().id, cardsFor(r.ticket()).find((c) => c.kind === 'plan')!.id, 'approve')
    await new Promise((res) => setTimeout(res, 50))
    await expect(r.as('CHV-9-1')('report', { kind: 'tests_passing', sha: 'a1', evidence: 'ok' }))
      .rejects.toThrow(/your worktree is on develop, not your branch feature\/CHV-9-1-table/)
  })

  it('names a ticket\'s branches feature/, or bugfix/ or hotfix/ when the ticket says so, never anything else', async () => {
    const r = await rig()
    await r.runner.startTicket({ key: 'CHV-7', title: 'Fix totals', text: 't', source: 'goby', repos: [{ path: ROOT }], branch_kind: 'bugfix' })
    expect(r.ticket().branchKind).toBe('bugfix')
    await expect(r.runner.startTicket({ key: 'CHV-8', title: 'x', text: 't', source: 'goby', repos: [{ path: ROOT }], branch_kind: 'develop' }))
      .rejects.toThrow(/branch_kind is one of feature, bugfix, hotfix/)
  })

  it('pre-allows a coder\'s git add and commit, so auto mode does not refuse them; never a push', async () => {
    const r = await approved()
    const t = r.ticket()
    const allow = (tileSettings(t, 'coder', 1, 'tring-hook') as { permissions: { allow: string[] } }).permissions.allow
    expect(allow).toEqual(expect.arrayContaining(['Bash(git add:*)', 'Bash(git commit:*)']))
    expect(allow).not.toContain('Bash(git push:*)')
  })

  it('keeps a single PR\'s unit branches local', async () => {
    const r = await rig()
    await r.runner.startTicket({ key: 'CHV-9', title: 'Orders', text: 'show orders', source: 'goby', repos: [{ path: ROOT }] })
    await new Promise((res) => setTimeout(res, 50))
    await r.as('CHV-9 planner')('submit_plan', { plan })
    await r.runner.act(r.ticket().id, cardsFor(r.ticket()).find((c) => c.kind === 'plan')!.id, 'approve', undefined, 'single')
    await new Promise((res) => setTimeout(res, 50))
    expect(r.runner.gate(r.tile('CHV-9-1')!.id, 'Bash', { command: 'git push -u origin HEAD' })).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/tring pushes your branch itself/) })
  })

  it('never lets anyone merge, or open and retarget PRs', async () => {
    const r = await approved()
    const coder = r.tile('CHV-9-1')!
    expect(r.runner.gate(coder.id, 'Bash', { command: 'gh pr create --draft' })).toMatchObject({ decision: 'deny' })
    expect(r.runner.gate(coder.id, 'Bash', { command: 'gh pr merge 12' })).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/never merges/) })
    expect(r.runner.gate(coder.id, 'Bash', { command: 'npm test' })).toBeNull()
    // Opening and retargeting PRs is tring's job, with its own token.
    expect(r.runner.gate(coder.id, 'Bash', { command: 'gh pr create --draft --base develop' })).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/opens and retargets its PR itself/) })
    expect(r.runner.gate(coder.id, 'Bash', { command: 'gh pr edit 12 --base develop' })).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/opens and retargets its PR itself/) })
  })

  it('keeps reviewers read-only, and has no say over tiles that are not the workflow\'s', async () => {
    const r = await approved()
    await r.as('CHV-9-1')('report', { kind: 'tests_passing', sha: 'a1', evidence: 'ok' })
    // The reviewer's tile opens once its files are written.
    const end = Date.now() + 5000
    while (!r.tile('CHV-9-1 review') && Date.now() < end) await new Promise((res) => setTimeout(res, 10))
    const reviewer = r.tile('CHV-9-1 review')!
    expect(r.runner.gate(reviewer.id, 'Write', { file_path: path.resolve('/wt/1/db/x.sql') })).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/read-only/) })
    expect(r.runner.gate(reviewer.id, 'Bash', { command: 'git push' })).toMatchObject({ decision: 'deny' })
    const coder = r.tile('CHV-9-1')!
    expect(r.runner.gate(coder.id, 'Edit', { file_path: path.resolve('/wt/1/db/x.sql') })).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/being reviewed/) })
    expect(r.runner.gate('someone-else', 'Edit', { file_path: '/x' })).toBeNull()
  }, 20_000)

  it('says which ticket a tile belongs to, for the orchestrator\'s send_prompt refusal', async () => {
    const r = await approved()
    expect(r.runner.ticketOf(r.tile('CHV-9-1')!.id)).toBe('CHV-9')
    expect(r.runner.ticketOf('someone-else')).toBeNull()
  })

  it('drives its own tiles\' turns, so their hand-backs make no inbox card', async () => {
    const r = await approved()
    expect(r.runner.drives(r.tile('CHV-9-1')!.id)).toBe(true)
    expect(r.runner.drives('someone-else')).toBe(false)
  })

  it('turns every role\'s AskUserQuestion back: the planner asks with ask_user, the rest decide', async () => {
    const r = await started()
    const ask = (id: string) => r.runner.gate(id, 'AskUserQuestion', { questions: [] })
    // Tiles open as their files are written: wait for the one asked about.
    const tile = async (name: string): Promise<FakeSession> => {
      const end = Date.now() + 5000
      while (!r.tile(name) && Date.now() < end) await new Promise((res) => setTimeout(res, 10))
      return r.tile(name)!
    }
    expect(ask((await tile('CHV-9 planner')).id)).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/Ask with `ask_user` instead/) })
    await r.as('CHV-9 planner')('submit_plan', { plan })
    await r.runner.act(r.ticket().id, cardsFor(r.ticket()).find((c) => c.kind === 'plan')!.id, 'approve')
    expect(ask((await tile('CHV-9-1')).id)).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/call `record_decision` with what you chose/) })
    await r.as('CHV-9-1')('report', { kind: 'tests_passing', sha: 'a1', evidence: 'ok' })
    expect(ask((await tile('CHV-9-1 review')).id)).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/submit_review/) })
    expect(ask('someone-else')).toBeNull()
  })

  it('answers a coder that asked through blocked: the answer is typed into its tile and it is back at work', async () => {
    const r = await approved()
    await r.flush()
    const coder = r.tile('CHV-9-1')!
    await r.as('CHV-9-1')('blocked', { reason: 'Should orders be soft-deleted? (a) yes, a deleted_at column; (b) no. I would pick (a).' })
    const card = cardsFor(r.ticket()).find((c) => c.kind === 'blocked')!
    expect(card.title).toMatch(/CHV-9-1 .* needs you/)
    expect(card.actions.find((a) => a.primary)!.id).toBe('answer')
    expect(await r.runner.ticketAction({ ticket: 'CHV-9', action: 'answer', pr: 1, text: '(a), with an index on it' })).toMatch(/Done/)
    await r.flush()
    expect(coder.typed.at(-1)).toBe('The user says: (a), with an index on it')
    const pr = r.ticket().prs[0]!
    expect(pr.flags.blocked).toBeNull()
    expect(pr.work).toBe('coding')
  })
})

describe('WorkflowRunner: the orchestrator\'s ticket tools', () => {
  it('lists tickets and does what a card button does when the user says it', async () => {
    const r = await started()
    await r.as('CHV-9 planner')('submit_plan', { plan })
    expect(r.runner.listTickets()).toMatch(/CHV-9 Orders — awaiting-approval; 1 card\(s\) waiting/)
    expect(r.runner.ticketStatus('chv-9', { detail: 'full' })).toMatch(/Plan v1: two PRs/)
    await expect(r.runner.ticketAction({ ticket: 'CHV-9', action: 'push', pr: 1 })).rejects.toThrow(/nothing to push/)
    expect(await r.runner.ticketAction({ ticket: 'CHV-9', action: 'approve' })).toMatch(/Done: approve/)
    expect(r.ticket().phase).toBe('building')
    expect(await r.runner.ticketAction({ ticket: 'CHV-9', action: 'tell', pr: 1, text: 'use snake_case' })).toMatch(/Passed to CHV-9-1/)
    await r.flush()
    expect(r.tile('CHV-9-1')!.typed.join('\n')).toContain('The user says: use snake_case')
  })

  it('sums a big ticket up compactly by default, and gives one PR or everything on request', async () => {
    const r = await approved()
    const long = 'x'.repeat(5000)
    await r.store.update(r.ticket().id, (t) => {
      // A ticket that has been at it all day: a long log, long findings on every PR.
      for (let i = 0; i < 400; i++) t.log.push({ at: 1_000_000 + i, pr: (i % 2) + 1, who: 'coder', text: `step ${i}: ${long}` })
      for (const p of t.prs) {
        p.review = { round: 2, reviewer: null, range: { base: 'a', head: 'b' }, findings: Array.from({ length: 20 }, (_, n) => ({
          id: `${p.index}.2.${n + 1}`, severity: n === 0 ? 'high' : 'low', file: 'db/x.sql', line: n, summary: `finding ${n} ${long}`,
          holds: n === 0, resolution: n < 2 ? 'open' : 'verified', routedTo: null,
        })) }
      }
      t.prs[0]!.headSha = 'abcdef1234567890'
    })
    const full = r.runner.ticketStatus('CHV-9', { detail: 'full' })
    const sum = r.runner.ticketStatus('CHV-9')
    expect(full.length).toBeGreaterThan(100_000)
    expect(sum.length).toBeLessThan(4_000)
    expect(sum.split('\n')[0]).toMatch(/^CHV-9 Orders — building · \d+ % · stacked · agents \d+$/)
    expect(sum).toContain('1 Table — coding · abcdef12 · coding · 2/1')
    expect(sum).toMatch(/^Checklist: /m)
    const log = sum.slice(sum.indexOf('Last log:')).split('\n').filter((l) => l.startsWith('- '))
    expect(log).toHaveLength(10)
    for (const l of log) expect(l.length).toBeLessThanOrEqual(220)
    // One PR in full: all its findings and its own log.
    const one = r.runner.ticketStatus('CHV-9', { pr: 2 })
    expect(one).toMatch(/^CHV-9-2 API — /)
    expect(one.match(/^- 2\.2\.\d+ /gm)).toHaveLength(20)
    expect(one).not.toContain('step 0:')
    expect(one).toContain('step 399:')
    expect(() => r.runner.ticketStatus('CHV-9', { pr: 7 })).toThrow(/has no PR 7; its PRs: 1, 2/)
  })

  it('points a fresh, restarted or compacted coder at its handoff, and keeps the quirks agents record in it', async () => {
    const r = await approved()
    await r.flush()
    const coder = r.tile('CHV-9-1')!
    const handoff = r.store.handoffPath(r.ticket(), 1)
    // The brief says where it is; stack_brief opens with it.
    expect(coder.typed[0]).toContain(handoff)
    expect(await r.as('CHV-9-1')('stack_brief')).toMatch(/^# Handoff: CHV-9-1 Table/)
    // A quirk recorded once is in every handoff of the repo, and said only once.
    expect(await r.as('CHV-9-1')('record_quirk', { quirk: 'vitest needs NODE_PATH=C:\\src\\api\\node_modules' })).toMatch(/^Recorded/)
    expect(await r.as('CHV-9-1')('record_quirk', { quirk: 'Vitest needs  NODE_PATH=C:\\src\\api\\node_modules' })).toMatch(/^Already known/)
    expect(await readFile(handoff, 'utf8')).toContain('- vitest needs NODE_PATH=C:\\src\\api\\node_modules')
    expect(await readFile(r.store.handoffPath(r.ticket(), 2), 'utf8')).toContain('NODE_PATH')
    // Compacted: told to read it, not to explore.
    r.runner.onHook(coder.id, 'SessionStart', 'compact')
    await r.flush()
    expect(coder.typed.at(-1)).toMatch(/^Your context was just compacted\. Read your handoff \(.+CHV-9-1\.handoff\.md\)/)
    // A fresh agent is told the same.
    await r.runner.ticketAction({ ticket: 'CHV-9', action: 'pause', pr: 1 }).catch(() => {})
    await r.runner.run(r.ticket().id, { type: 'blocked', pr: 1, reason: 'x' })
    await r.runner.ticketAction({ ticket: 'CHV-9', action: 'fresh', pr: 1 })
    await r.flush()
    expect(r.tile('CHV-9-1')!.typed.join('\n')).toContain(`Read your handoff first (${handoff})`)
  })

  it('brings a closed, idle agent back in its own conversation for a message that wants it', async () => {
    const r = await approved()
    await r.flush()
    const first = r.tile('CHV-9-1')!
    const conversation = first.claude!.id
    await r.store.update(r.ticket().id, (t) => { Object.assign(t.prs[0]!, { status: 'review-clean', work: 'idle', headSha: 'a1' }) })
    await r.runner.run(r.ticket().id, { type: 'tileClosed', role: 'coder', pr: 1 })
    await (r.runner as unknown as { close: (id: string, role: string, pr: number) => Promise<void> }).close(r.ticket().id, 'coder', 1)
    expect(r.tile('CHV-9-1')).toBeUndefined()
    await r.runner.ticketAction({ ticket: 'CHV-9', action: 'tell', pr: 1, text: 'keep the index name short' })
    await new Promise((res) => setTimeout(res, 50))
    const back = r.tile('CHV-9-1')!
    expect(back.command).toContain(`--resume ${conversation}`)
  })

  it('asks git whether a rebase changed the PR\'s own patch from the head it had before the rebase', async () => {
    const asked: unknown[] = []
    const r = await rig(fakeGit({
      check: async () => ({ head: 'b9', clean: true }),
      diffChanged: async (...a: unknown[]) => { asked.push(a.slice(1)); return false },
    }))
    await r.runner.startTicket({ key: 'CHV-9', title: 'Orders', text: 'x', source: 'goby', repos: [{ path: ROOT }] })
    await new Promise((res) => setTimeout(res, 50))
    await r.as('CHV-9 planner')('submit_plan', { plan })
    await r.runner.ticketAction({ ticket: 'CHV-9', action: 'approve' })
    await new Promise((res) => setTimeout(res, 50))
    // Being rebased; the head watcher has already moved its head to the rebased commit.
    await r.store.update(r.ticket().id, (t) => {
      Object.assign(t.prs[0]!, { status: 'review-clean', work: 'restacking', headSha: 'b9', restack: { from: 'a0', approved: true, deferred: false, head: 'b1' } })
    })
    await r.as('CHV-9-1')('report', { kind: 'restacked', sha: 'b9', evidence: 'ok' })
    expect(asked[0]).toEqual([{ base: 'a0', head: 'b1' }, { base: expect.any(String), head: 'b9' }])
  })

  it('answers a ticket it does not know with the ones it does', () => {
    return rig().then((r) => expect(() => r.runner.ticketStatus('CHV-1')).toThrow(ToolError))
  })
})

describe('WorkflowRunner: cards', () => {
  it('turns each ticket\'s cards into inbox items, and shows none for a ticket cleaned up', async () => {
    const r = await started()
    await r.as('CHV-9 planner')('submit_plan', { plan })
    const items = r.runner.cardItems()
    expect(items.map((i) => [i.kind, i.id.split(':').slice(1).join(':')])).toEqual([['feature', 'feature'], ['workflow', 'plan:v1']])
    expect(items[1]).toMatchObject({ ticketId: r.ticket().id, sessionId: '', title: expect.stringMatching(/Plan for CHV-9/) })
    expect(items[1]!.actions!.map((a) => a.id)).toEqual(['approve', 'revise', 'cancel', 'agents'])
    await r.store.update(r.ticket().id, (t) => { t.archived = true })
    expect(r.runner.cardItems()).toEqual([])
  })
})

describe('WorkflowRunner: after the push', () => {
  /** PR 1 pushed (as if its coder had reported it). */
  async function pushed(r: Awaited<ReturnType<typeof rig>>) {
    await r.runner.startTicket({ key: 'CHV-9', title: 'Orders', text: 'x', source: 'goby', repos: [{ path: ROOT }] })
    await new Promise((res) => setTimeout(res, 50))
    await r.as('CHV-9 planner')('submit_plan', { plan: { ...plan, prs: [plan.prs[0]], interfaces: [] } })
    await r.runner.ticketAction({ ticket: 'CHV-9', action: 'approve' })
    await r.store.update(r.ticket().id, (t) => { t.prs[0]!.status = 'pushed'; t.prs[0]!.prUrl = 'https://github.com/o/r/pull/7' })
  }

  it('follows the PR on the forge: its CI onto the checklist, and its merge into the stack', async () => {
    let state: 'open' | 'merged' = 'open'
    const r = await rig(fakeGit(), { pr: async () => ({ state, ci: 'green' }) })
    await pushed(r)
    await r.runner.readForge(r.ticket())
    expect(r.ticket().ci).toEqual({ 1: 'green' })
    state = 'merged'
    await r.runner.readForge(r.ticket())
    expect(r.ticket()).toMatchObject({ phase: 'done', prs: [expect.objectContaining({ status: 'merged' })] })
  })

  /** PR 1 cleared to push: the user clicked Push, and its coder is pushing. */
  async function pushing(r: Awaited<ReturnType<typeof rig>>, over: Partial<import('@tring/shared/workflow').StackPr> = {}) {
    await r.runner.startTicket({ key: 'CHV-9', title: 'Orders', text: 'x', source: 'goby', repos: [{ path: ROOT }] })
    await new Promise((res) => setTimeout(res, 50))
    await r.as('CHV-9 planner')('submit_plan', { plan: { ...plan, prs: [plan.prs[0]], interfaces: [] } })
    await r.runner.ticketAction({ ticket: 'CHV-9', action: 'approve' })
    await new Promise((res) => setTimeout(res, 50))
    await r.store.update(r.ticket().id, (t) => Object.assign(t.prs[0]!, { status: 'review-clean', work: 'pushing', pushAllowed: true, ...over }))
  }
  const BB_PR = 'https://bitbucket.org/matogen/api/pull-requests/42'

  it('opens the PR itself once the coder has pushed, against the branch below', async () => {
    const opened: unknown[] = []
    const r = await rig(fakeGit(), { open: async (o) => { opened.push(o); return { url: BB_PR } } })
    await pushing(r)
    expect(await r.as('CHV-9-1')('open_pr', { title: 'Orders table', body: 'Part 1 of a stack.' })).toMatch(BB_PR)
    expect(opened).toEqual([{ origin: 'git@bitbucket.org:matogen/api.git', head: r.ticket().prs[0]!.branch, base: 'develop', title: 'Orders table', body: 'Part 1 of a stack.' }])
    expect(r.ticket().prs[0]).toMatchObject({ status: 'pushed', prUrl: BB_PR, pushAllowed: false })
  })

  it('without a token, records the push and hands the user the link to open the PR', async () => {
    const link = 'https://bitbucket.org/matogen/api/pull-requests/new?source=x&dest=develop'
    const r = await rig(fakeGit(), { open: async () => ({ error: 'no Bitbucket token: …', link }) })
    await pushing(r)
    expect(await r.as('CHV-9-1')('open_pr', { title: 'T', body: 'B' })).toMatch(/no Bitbucket token.*opens it by hand/s)
    expect(r.ticket().prs[0]).toMatchObject({ status: 'pushed', prUrl: link })
    expect(r.ticket().log.at(-1)!.text).toMatch(/by hand/)
  })

  it('opens nothing before the user has said push', async () => {
    const r = await rig(fakeGit(), { open: async () => { throw new Error('must not open') } })
    await pushing(r, { work: 'idle', pushAllowed: false })
    await expect(r.as('CHV-9-1')('open_pr', { title: 'T', body: 'B' })).rejects.toThrow(/not asked you to push/)
  })

  it('after a restack, points the PR it already has at the branch below instead of opening another', async () => {
    const retargeted: unknown[] = []
    const r = await rig(fakeGit(), {
      open: async () => { throw new Error('must not open') },
      retarget: async (url, base) => { retargeted.push([url, base]); return null },
    })
    await pushing(r, { status: 'pushed', prUrl: BB_PR, flags: { needsRestack: false, baseFailing: false, blocked: null, interfaceReady: true, failing: false, repush: true } })
    expect(await r.as('CHV-9-1')('open_pr', { title: 'T', body: 'B' })).toMatch(BB_PR)
    expect(retargeted).toEqual([[BB_PR, 'develop']])
    expect(r.ticket().prs[0]).toMatchObject({ status: 'pushed', prUrl: BB_PR, flags: expect.objectContaining({ repush: false }) })
  })

  it('without the forge, counts a PR merged once its branch is in the base on origin', async () => {
    let merged = false
    const r = await rig(fakeGit({ landed: async () => merged }), { pr: async () => null })
    await pushed(r)
    await r.runner.readForge(r.ticket())
    expect(r.ticket().prs[0]!.status).toBe('pushed')
    merged = true
    await r.runner.readForge(r.ticket())
    expect(r.ticket()).toMatchObject({ phase: 'done', prs: [expect.objectContaining({ status: 'merged' })] })
  })

  it('offers to clean up only what is safe, and removes only what was ticked', async () => {
    const removed: string[] = []
    const r = await rig(fakeGit({
      check: async (wt: string) => ({ head: 'a1', clean: !wt.endsWith('2') }),
      removeWorktree: async (_repo: string, wt: string) => { removed.push(wt); return null },
      deleteBranch: async (_repo: string, b: string) => { removed.push(b); return null },
    }), { pr: async () => ({ state: 'merged', ci: 'green' }) })
    await pushed(r)
    await r.runner.readForge(r.ticket())
    const items = await r.runner.cleanupPlan(r.ticket().id)
    expect(items.map((i) => [i.id, i.safe])).toEqual([['tab', true], ['worktree:1', true], ['branch:1', true]])
    await r.runner.cleanup(r.ticket().id, ['worktree:1'])
    expect(removed).toEqual([path.resolve('/wt/1')])
    expect(r.ticket().archived).toBe(true)
    expect(r.pm.projects).toHaveLength(1)
    expect(r.runner.ticketViews()).toEqual([])
  })

  it('ticks nothing for a cancelled ticket', async () => {
    const r = await started()
    await r.as('CHV-9 planner')('submit_plan', { plan })
    // Not without the user's own "cancel": refused, saying what it would do.
    await expect(r.runner.ticketAction({ ticket: 'CHV-9', action: 'cancel' })).rejects.toThrow(/Cancelling is not undone[\s\S]*Cancelling CHV-9 stops its agents/)
    await expect(r.runner.ticketAction({ ticket: 'CHV-9', action: 'cancel', confirm: 'yes' })).rejects.toThrow(ToolError)
    expect(r.ticket().phase).toBe('awaiting-approval')
    await r.runner.ticketAction({ ticket: 'CHV-9', action: 'cancel', confirm: 'cancel' })
    expect(r.ticket().phase).toBe('abandoned')
    const items = await r.runner.cleanupPlan(r.ticket().id)
    expect(items.length).toBeGreaterThan(0)
    expect(items.every((i) => !i.safe)).toBe(true)
  })

  it('describes each ticket for its tab badge and stack rail', async () => {
    const r = await approved()
    const [v] = r.runner.ticketViews()
    expect(v).toMatchObject({ localKey: 'CHV-9', projectId: 'p1', phase: 'building', done: 0, total: 2, strategy: 'stacked' })
    expect(v!.repos[0]).toMatchObject({ integration: null, combined: null })
    expect(v!.repos[0]!.prs.map((p) => [p.key, p.on, p.status, p.queued])).toEqual([
      ['CHV-9-1', 'develop', 'coding', false],
      ['CHV-9-2', 'CHV-9-1', 'planned', true],
    ])
  })

  it('gives each PR the tiles open for it now, so a tap on the phone opens one that is there', async () => {
    const r = await approved()
    const slots = () => r.runner.ticketViews()[0]!.repos[0]!.prs.map((p) => [p.key, p.slot, p.reviewSlot])
    expect(slots()).toEqual([['CHV-9-1', r.tile('CHV-9-1')!.slot, null], ['CHV-9-2', null, null]])
    await r.as('CHV-9-1')('report', { kind: 'tests_passing', sha: 'a1', evidence: 'ok' })
    const end = Date.now() + 5000
    while (!r.tile('CHV-9-1 review') && Date.now() < end) await new Promise((res) => setTimeout(res, 10))
    expect(slots()[0]).toEqual(['CHV-9-1', r.tile('CHV-9-1')!.slot, r.tile('CHV-9-1 review')!.slot])
  }, 20_000)
})

describe('WorkflowRunner: the integration check', () => {
  /** One unit, review-clean at a1: the next step is the api repo's integration check. */
  async function clean(git = fakeGit()) {
    const r = await rig(git)
    await r.runner.startTicket({ key: 'CHV-9', title: 'Orders', text: 'x', source: 'goby', repos: [{ path: ROOT }] })
    await new Promise((res) => setTimeout(res, 50))
    await r.as('CHV-9 planner')('submit_plan', { plan: { ...plan, prs: [plan.prs[0]], interfaces: [] } })
    await r.runner.ticketAction({ ticket: 'CHV-9', action: 'approve' })
    await r.store.update(r.ticket().id, (t) => Object.assign(t.prs[0]!, { status: 'review-clean', work: 'idle', headSha: 'a1' }))
    await r.runner.run(r.ticket().id, { type: 'tick' })
    await new Promise((res) => setTimeout(res, 50))
    return r
  }

  it('merges the units onto the base and opens a read-only integrator tile on the result', async () => {
    const asked: unknown[] = []
    const r = await clean(fakeGit({ integrate: async (...a: unknown[]) => { asked.push(a); return { sha: 'm1', base: 'b0', worktree: path.resolve('/wt/integration') } } }))
    expect(asked).toEqual([[ROOT, { base: 'develop', tips: [{ unit: 1, branch: 'a1' }], name: 'tring-CHV-9-api-integration' }]])
    const tile = r.tile('CHV-9 api integration')!
    expect(tile.cwd).toBe(path.resolve('/wt/integration'))
    const settings = JSON.parse(await readFile(/--settings "([^"]+)"/.exec(tile.command)![1]!, 'utf8'))
    expect(settings.permissions).toEqual({ allow: ['Bash(npm test)'], deny: ['Edit', 'Write', 'NotebookEdit'] })
    await r.flush()
    expect(tile.typed[0]).toMatch(/integration check of ticket CHV-9 in api/)
    expect(tile.typed[0]).toContain('m1')
    expect(tile.typed[0]).toContain('- npm test')
    expect(r.runner.gate(tile.id, 'Edit', { file_path: path.resolve('/wt/integration/x.ts') })).toMatchObject({ decision: 'deny' })
    expect(r.runner.gate(tile.id, 'Bash', { command: 'git push' })).toMatchObject({ decision: 'deny' })
    expect(r.ticket().integration['api']).toMatchObject({ status: 'running', sha: 'm1', base: 'b0' })
  })

  it('runs Claude Code again in an integrator left at a shell prompt, and failing that runs the check again from the start', async () => {
    let merges = 0
    const r = await clean(fakeGit({ integrate: async () => ({ sha: `m${++merges}`, base: 'b0', worktree: path.resolve('/wt/integration') }) }))
    await r.flush()
    const old = r.tile('CHV-9 api integration')!
    const conversation = old.claude!.id
    // A restart left it at a bare PowerShell (CHV-2864's howen-driver check): nothing typed into it.
    old.up = false; old.prompt = true
    const before = old.typed.length
    await r.runner.pump(); r.advance(6000); await r.runner.pump()
    expect(old.wrote).toEqual([`${old.command} --resume ${conversation}\r`])
    r.advance(31_000); await r.runner.pump()
    r.advance(31_000); await r.runner.pump()
    expect(old.wrote).toHaveLength(2)
    expect(old.typed.slice(before)).toEqual([])
    await new Promise((res) => setTimeout(res, 50))
    // Neither came up: a new merge, a new integrator, briefed; no card for the user.
    const tile = r.tile('CHV-9 api integration')!
    expect(tile.id).not.toBe(old.id)
    expect(merges).toBe(2)
    expect(r.ticket().integration['api']).toMatchObject({ status: 'running', sha: 'm2' })
    expect(r.ticket().log.map((l) => l.text)).toContainEqual(expect.stringMatching(/^its integrator was not running \(Claude Code did not come back.*\): running the api integration check again$/))
    expect(cardsFor(r.ticket()).filter((c) => c.kind !== 'feature')).toEqual([])
    await r.flush()
    expect(tile.typed[0]).toContain('m2')
  })

  it('starts a check again at once when its integrator has no conversation to resume, or no tile at all', async () => {
    let merges = 0
    const r = await clean(fakeGit({ integrate: async () => ({ sha: `m${++merges}`, base: 'b0', worktree: path.resolve('/wt/integration') }) }))
    const old = r.tile('CHV-9 api integration')!
    old.claude = null; old.up = false; old.prompt = true
    await r.runner.pump(); r.advance(6000); await r.runner.pump()
    await new Promise((res) => setTimeout(res, 50))
    expect(old.wrote).toEqual([])
    expect(merges).toBe(2)
    // Its tile closed by hand: the same.
    r.pm.kill(r.tile('CHV-9 api integration')!.id)
    await r.store.update(r.ticket().id, () => {})
    ;(r.runner as unknown as { tiles: Array<{ role: string }> }).tiles = (r.runner as unknown as { tiles: Array<{ role: string }> }).tiles.filter((x) => x.role !== 'integrator')
    await r.runner.pump(); r.advance(6000); await r.runner.pump()
    await new Promise((res) => setTimeout(res, 50))
    expect(merges).toBe(3)
    expect(r.ticket().log.map((l) => l.text)).toContain('it had no integrator: running the api integration check again')
  })

  it('runs a check stuck at running again when the orchestrator says retry', async () => {
    let merges = 0
    const r = await clean(fakeGit({ integrate: async () => ({ sha: `m${++merges}`, base: 'b0', worktree: path.resolve('/wt/integration') }) }))
    expect(await r.runner.ticketAction({ ticket: 'CHV-9', action: 'retry', repo: 'api' })).toBe('Running the api integration check again: a new merge and a new integrator.')
    await new Promise((res) => setTimeout(res, 50))
    expect(merges).toBe(2)
    expect(r.ticket().integration['api']).toMatchObject({ status: 'running', sha: 'm2' })
  })

  it('takes the integrator\'s verdict for that merge only', async () => {
    const r = await clean()
    const integrator = r.as('CHV-9 api integration')
    await expect(integrator('report_integration', { sha: 'old', passed: true, evidence: 'ok' })).rejects.toThrow(/checking m1/)
    expect(await integrator('report_integration', {
      sha: 'm1', passed: false, evidence: 'npm test: 2 failed', failures: [{ test: 'orders.e2e', unit: 1 }],
    })).toMatch(/Recorded/)
    expect(r.ticket().integration['api']).toMatchObject({ status: 'failing', evidence: expect.stringMatching(/2 failed[\s\S]*orders\.e2e \(CHV-9-1\)/) })
  })

  it('lets the orchestrator send a failure to a PR, run the check again, or accept it', async () => {
    const r = await clean()
    await r.as('CHV-9 api integration')('report_integration', { sha: 'm1', passed: false, evidence: '1 failed' })
    await expect(r.runner.ticketAction({ ticket: 'CHV-9', action: 'accept', repo: 'api' })).rejects.toThrow(/needs a reason/)
    expect(await r.runner.ticketAction({ ticket: 'CHV-9', action: 'route', pr: 1 })).toMatch(/Done: route CHV-9-1/)
    expect(r.ticket().prs[0]!.review!.findings.at(-1)).toMatchObject({ id: '1.i1', resolution: 'fix-requested' })
  })

  it('offers tring\'s integration worktree to Clean up, and removes it when ticked', async () => {
    const removed: string[] = []
    const r = await clean(fakeGit({ removeWorktree: async (_repo: string, wt: string) => { removed.push(wt); return null } }))
    await r.store.update(r.ticket().id, (t) => { t.phase = 'done' })
    const items = await r.runner.cleanupPlan(r.ticket().id)
    expect(items.find((i) => i.id === 'integration:api')).toMatchObject({ safe: true, label: expect.stringContaining(path.resolve('/wt/integration')) })
    await r.runner.cleanup(r.ticket().id, ['integration:api'])
    expect(removed).toEqual([path.resolve('/wt/integration')])
  })

  it('tells an integrator to test with little parallelism while memory is low', async () => {
    const r = await clean()
    await r.flush()
    expect(r.tile('CHV-9 api integration')!.typed[0]).not.toMatch(/Memory is low/)
    ;(r.runner as unknown as { mem: unknown }).mem = { free: 6 * 2 ** 30, total: 93 * 2 ** 30 }
    expect(await r.runner.ticketAction({ ticket: 'CHV-9', action: 'retry', repo: 'api' })).toMatch(/Running the api integration check again/)
    await new Promise((res) => setTimeout(res, 50))
    await r.flush()
    expect(r.tile('CHV-9 api integration')!.typed[0]).toMatch(/Memory is low on this machine \(6\.0 GB free\)[\s\S]*--test-concurrency=2/)
  })

  it('opens no integrator for a merge whose tree passed before', async () => {
    let merges = 0
    // Every merge commit is new; the code in it (its tree) is the same.
    const r = await clean(fakeGit({
      integrate: async () => ({ sha: `m${++merges}`, base: 'b0', worktree: path.resolve('/wt/integration') }),
      treeOf: async () => 'same-tree',
    }))
    await r.as('CHV-9 api integration')('report_integration', { sha: 'm1', passed: true, evidence: '709 passed' })
    await new Promise((res) => setTimeout(res, 3100))
    expect(r.tile('CHV-9 api integration')).toBeUndefined()
    // A restack moves the head: merged again, and passed without a tile.
    await r.store.update(r.ticket().id, (t) => { t.prs[0]!.headSha = 'a2' })
    await r.runner.run(r.ticket().id, { type: 'tick' })
    await new Promise((res) => setTimeout(res, 50))
    expect(merges).toBe(2)
    expect(r.tile('CHV-9 api integration')).toBeUndefined()
    expect(r.ticket().integration['api']).toMatchObject({ status: 'passing', sha: 'm2', tips: { 1: 'a2' } })
  })

  it('tells the engine about a base move once, not on every fetch that finds it still moved', async () => {
    let fetched = 0
    let looked = 0
    const r = await clean(fakeGit({
      fetchBase: async () => { fetched++; return { commits: 2, error: null, head: 'origin-b5' } },
      conflicts: async () => { looked++; return false },
      behind: async () => 2,
    }))
    await r.store.update(r.ticket().id, (t) => { t.prs[0]!.baseSha = 'base0' })
    for (let n = 0; n < 3; n++) { r.advance(10 * 60_000 + 1); await r.runner.pump() }
    expect(fetched).toBe(3)
    // Only the first fetch went on to look for conflicts and tell the engine.
    expect(looked).toBe(1)
  })

  it('measures a base move from each lane\'s branch against origin/<base>, and clears one that turns out to be none', async () => {
    const asked: Array<[string, string]> = []
    let behind = 45
    const r = await clean(fakeGit({
      fetchBase: async () => ({ commits: 0, error: null, head: 'origin-b1' }),
      behind: async (_repo: string, branch: string, base: string) => { asked.push([branch, base]); return behind },
      landed: async () => false,
    }))
    await r.as('CHV-9 api integration')('report_integration', { sha: 'm1', passed: true, evidence: 'ok' })
    r.advance(10 * 60_000 + 1); await r.runner.pump()
    expect(asked[0]).toEqual([r.ticket().prs[0]!.branch, 'develop'])
    expect(r.ticket().log.map((l) => l.text)).toContainEqual("api's base moved (45 new): restacking CHV-9-1 onto it")
    // Its rebase was a no-op after all, and the base is where the branch is: nothing is pending.
    behind = 0
    await r.store.update(r.ticket().id, (t) => { t.prs[0]!.restack = null; t.prs[0]!.work = 'idle'; t.baseMoved['api'] = { commits: 45, conflict: false } })
    r.advance(10 * 60_000 + 1); await r.runner.pump()
    expect(r.ticket().baseMoved['api']).toEqual({ commits: 0, conflict: false })
  })

  it('rebases a lane with no recorded base from where it meets its new base, never from the new base itself', async () => {
    const asked: string[][] = []
    const r = await clean(fakeGit({ mergeBase: async (...a: string[]) => { asked.push(a); return 'f3f6eacf'.padEnd(40, '0') }, landed: async () => false }))
    await r.as('CHV-9 api integration')('report_integration', { sha: 'm1', passed: true, evidence: 'ok' })
    await r.store.update(r.ticket().id, (t) => { t.prs[0]!.baseSha = null })
    await r.runner.run(r.ticket().id, { type: 'baseMoved', repo: 'api', commits: 2, conflict: false, units: [1], head: 'new-base' })
    await new Promise((res) => setTimeout(res, 50))
    await r.flush()
    const old = 'f3f6eacf'.padEnd(40, '0')
    expect(asked).toEqual([[r.ticket().prs[0]!.worktree, `refs/heads/${r.ticket().prs[0]!.branch}`, 'origin/develop']])
    expect(r.tile('CHV-9-1')!.typed.join('\n')).toContain(`git rebase --onto origin/develop ${old}`)
    expect(r.ticket().prs[0]!.restack).toMatchObject({ from: old })
  })

  it('opens the PRs of lanes pushed before it had a forge token, into what each sits on, reusing one already open', async () => {
    const opened: Array<{ head: string; base: string }> = []
    const r = await approved()
    const git = (r.runner as unknown as { d: { git: Record<string, unknown> } }).d.git
    git['remoteHead'] = async (_repo: string, branch: string) => (branch.includes('-9-') ? 'on-origin' : null)
    const forge = (r.runner as unknown as { forge: Record<string, unknown> }).forge
    forge['open'] = async (o: { head: string; base: string }) => { opened.push({ head: o.head, base: o.base }); return { url: `https://bitbucket.org/matogen/api/pull-requests/${opened.length}` } }
    forge['pr'] = async () => ({ state: 'open', ci: null })
    const link = (b: string) => `https://bitbucket.org/matogen/api/pull-requests/new?source=${encodeURIComponent(b)}&dest=develop`
    await r.store.update(r.ticket().id, (t) => {
      for (const p of t.prs) Object.assign(p, { status: 'pushed', work: 'idle', reviewing: false, headSha: `h${p.index}`, pushedSha: `h${p.index}`, prUrl: link(p.branch) })
    })
    await r.runner.readForge(r.ticket())
    const [one, two] = r.ticket().prs
    // PR 2 sits on PR 1: its PR goes into PR 1's branch; PR 1's into the base.
    expect(opened).toEqual([{ head: one!.branch, base: 'develop' }, { head: two!.branch, base: one!.branch }])
    expect([one!.prUrl, two!.prUrl]).toEqual(['https://bitbucket.org/matogen/api/pull-requests/1', 'https://bitbucket.org/matogen/api/pull-requests/2'])
    expect(r.ticket().log.map((l) => l.text)).toContain(`its PR into \`${one!.branch}\`: https://bitbucket.org/matogen/api/pull-requests/2`)
    // Done once: real PRs are followed, not opened again.
    await r.runner.readForge(r.ticket())
    expect(opened).toHaveLength(2)
  })

  it('drops a pending restack where the branch already sits on what it would be rebased onto', async () => {
    const r = await clean(fakeGit({ contains: async () => true }))
    await r.store.update(r.ticket().id, (t) => { t.prs[0]!.restack = { from: 'old', approved: false, deferred: true } })
    r.advance(31_000); await r.runner.pump()
    expect(r.ticket().prs[0]!.restack).toBeNull()
    expect(r.ticket().log.at(-1)!.text).toBe('already on sha-of-o: nothing to restack')
  })

  it('restacks on the orchestrator\'s word even when the restack was put off and has no card', async () => {
    const r = await approved()
    await r.store.update(r.ticket().id, (t) => {
      t.prs[1]!.restack = { from: 'old', approved: false, deferred: true }
      t.prs[1]!.work = 'idle'
      t.prs[0]!.work = 'idle'
    })
    expect(await r.runner.ticketAction({ ticket: 'CHV-9', action: 'restack', pr: 2 })).toBe('Restacking CHV-9-2 now.')
    expect(r.ticket().prs[1]!.work).toBe('restacking')
  })

  it('reports a conflict without opening a tile, and a merge it could not make as a failure', async () => {
    const r = await clean(fakeGit({ integrate: async () => ({ conflict: { units: [1], files: ['package-lock.json'] } }) }))
    expect(r.ticket().integration['api']).toMatchObject({ status: 'conflict', conflict: { units: [1], files: ['package-lock.json'] } })
    expect(r.tile('CHV-9 api integration')).toBeUndefined()
    const broken = await clean(fakeGit({ integrate: async () => { throw new Error('develop does not exist') } }))
    expect(broken.ticket().integration['api']).toMatchObject({ status: 'failing', evidence: expect.stringMatching(/could not run it: develop does not exist/) })
  })
})

describe('WorkflowRunner: independent PRs and a final combined PR', () => {
  const BB_FINAL = 'https://bitbucket.org/matogen/api/pull-requests/50'
  async function approvedAs(strategy: string, combined: boolean, git = fakeGit(), forge?: Partial<Pick<Forge, 'pr' | 'open' | 'retarget'>>) {
    const r = await rig(git, forge)
    await r.runner.startTicket({ key: 'CHV-9', title: 'Orders', text: 'x', source: 'goby', repos: [{ path: ROOT }] })
    await new Promise((res) => setTimeout(res, 50))
    await r.as('CHV-9 planner')('submit_plan', { plan: { ...plan, prs: [plan.prs[0]], interfaces: [], advice: advice('independent') } })
    await r.runner.ticketAction({ ticket: 'CHV-9', action: 'approve', strategy, combined })
    await new Promise((res) => setTimeout(res, 50))
    return r
  }

  it('approves as the strategy the orchestrator was told, with a final PR named like the repo\'s branches', async () => {
    const r = await approvedAs('independent', true)
    expect(r.ticket()).toMatchObject({ strategy: 'independent', combinedPr: true })
    expect(r.ticket().combined['api']).toMatchObject({ branch: 'feature/CHV-9-orders', base: 'develop', status: 'local', onOrigin: false })
  })

  it('pushes the feature branch first, then the unit against it, by itself once its repo passes together', async () => {
    const pushed: unknown[] = []
    const opened: unknown[] = []
    const r = await approvedAs('independent', true, fakeGit({ pushBranch: async (...a: unknown[]) => { pushed.push(a); return null } }), {
      open: async (o) => { opened.push(o); return { url: 'https://bitbucket.org/matogen/api/pull-requests/8' } }, pr: async () => null,
    })
    await r.store.update(r.ticket().id, (t) => {
      Object.assign(t.prs[0]!, { status: 'review-clean', work: 'idle', headSha: 'a1' })
      t.phase = 'integrating'
      t.integration['api'] = { status: 'passing', base: 'b0', tips: { 1: 'a1' }, sha: 'm1', conflict: null, evidence: 'ok' }
    })
    await r.runner.run(r.ticket().id, { type: 'tick' })
    await new Promise((res) => setTimeout(res, 50))
    expect(pushed).toEqual([[ROOT, 'origin/develop', 'feature/CHV-9-orders'], [ROOT, 'a1', 'feature/CHV-9-1-table', null]])
    expect(opened).toEqual([expect.objectContaining({ head: 'feature/CHV-9-1-table', base: 'feature/CHV-9-orders', title: 'CHV-9: Table' })])
    expect((opened[0] as { body: string }).body).toMatch(/🤖 Generated with \[Claude Code\]\(https:\/\/claude\.com\/claude-code\)$/)
    expect(r.ticket().prs[0]).toMatchObject({ status: 'pushed', pushedSha: 'a1', prUrl: 'https://bitbucket.org/matogen/api/pull-requests/8' })
    expect(r.ticket().combined['api']!.onOrigin).toBe(true)
    // The coder was never asked to push.
    await r.flush()
    expect(r.tile('CHV-9-1')?.typed.join('\n') ?? '').not.toMatch(/git push/)
  })

  it('never pushes over commits on origin it did not push itself (a merge made on the forge)', async () => {
    const pushed: unknown[] = []
    const r = await approvedAs('independent', false, fakeGit({
      pushBranch: async (...a: unknown[]) => { pushed.push(a); return null },
      remoteHead: async () => 'someone-elses', contains: async () => false,
    }), { retarget: async () => null, pr: async () => null })
    await r.store.update(r.ticket().id, (t) => {
      Object.assign(t.prs[0]!, { status: 'pushed', work: 'idle', headSha: 'a2', pushedSha: 'a1', prUrl: 'https://bitbucket.org/matogen/api/pull-requests/3', flags: { ...t.prs[0]!.flags, repush: true } })
      t.phase = 'integrating'
      t.integration['api'] = { status: 'passing', base: 'b0', tips: { 1: 'a2' }, sha: 'm1', conflict: null, evidence: 'ok' }
    })
    await r.runner.run(r.ticket().id, { type: 'tick' })
    await new Promise((res) => setTimeout(res, 50))
    expect(pushed).toEqual([])
    expect(r.ticket().prs[0]!.flags.blocked).toMatch(/has commits tring did not push/)
  })

  it('merges a stacked PR only into the lane below, never into a main line, and brings that lane up to origin', async () => {
    const merged: string[] = []
    const forwarded: unknown[] = []
    let into = 'feature/CHV-9-1-table'
    const r = await approved()
    const git = (r.runner as unknown as { d: { git: StackGit } }).d.git as unknown as Record<string, unknown>
    git['fastForward'] = async (...a: unknown[]) => { forwarded.push(a); return null }
    git['resolve'] = async () => 'merged-head'
    const forge = (r.runner as unknown as { forge: Record<string, unknown> }).forge
    forge['pr'] = async () => ({ state: 'open', ci: null, into })
    forge['merge'] = async (url: string) => { merged.push(url); return null }
    forge['mainBranch'] = async () => 'develop'
    const pushedPr = (n: number, sha: string) => ({ status: 'pushed', work: 'idle', reviewing: false, headSha: sha, pushedSha: sha, prUrl: `https://bitbucket.org/matogen/api/pull-requests/${n}` })
    await r.store.update(r.ticket().id, (t) => {
      Object.assign(t.prs[0]!, pushedPr(1, 'a1'))
      Object.assign(t.prs[1]!, pushedPr(2, 'b1'), { baseSha: 'a1' })
      t.phase = 'integrating'
      t.integration['api'] = { status: 'passing', base: 'b0', tips: { 2: 'b1' }, sha: 'm1', conflict: null, evidence: 'ok' }
    })
    await r.runner.run(r.ticket().id, { type: 'tick' })
    await new Promise((res) => setTimeout(res, 50))
    expect(merged).toEqual(['https://bitbucket.org/matogen/api/pull-requests/2'])
    expect(forwarded).toEqual([[r.ticket().prs[0]!.worktree, 'merged-head']])
    expect(r.ticket().prs[1]).toMatchObject({ status: 'merged', mergedInto: 1 })
    expect(r.ticket().prs[0]).toMatchObject({ headSha: 'merged-head', pushedSha: 'merged-head', status: 'pushed' })
    // Whatever the engine asks, a PR whose target is a main line is never merged by tring.
    into = 'develop'
    await r.store.update(r.ticket().id, (t) => { Object.assign(t.prs[1]!, pushedPr(2, 'b2'), { mergedInto: null }) })
    await (r.runner as unknown as { mergeLane: (t: unknown, i: number, into: number | null, target: string) => Promise<void> })
      .mergeLane.call(r.runner, r.ticket(), 2, 1, 'feature/CHV-9-1-table')
      .catch(() => {})
    expect(merged).toHaveLength(1)
  })

  it('pushes a rebased lane over what origin has with a lease, and refuses a branch that is not the ticket\'s', async () => {
    const pushed: unknown[] = []
    const r = await approvedAs('independent', false, fakeGit({
      pushBranch: async (...a: unknown[]) => { pushed.push(a); return null },
      remoteHead: async () => 'a0',
    }), { retarget: async () => null })
    await r.store.update(r.ticket().id, (t) => {
      Object.assign(t.prs[0]!, { status: 'review-clean', work: 'idle', headSha: 'a1', prUrl: 'https://bitbucket.org/matogen/api/pull-requests/3' })
      t.phase = 'integrating'
      t.integration['api'] = { status: 'passing', base: 'b0', tips: { 1: 'a1' }, sha: 'm1', conflict: null, evidence: 'ok' }
    })
    await r.runner.run(r.ticket().id, { type: 'tick' })
    await new Promise((res) => setTimeout(res, 50))
    expect(pushed).toEqual([[ROOT, 'a1', 'feature/CHV-9-1-table', 'a0']])
    // A branch tring did not make for the ticket (here, renamed to the base) is never pushed.
    await r.store.update(r.ticket().id, (t) => {
      Object.assign(t.prs[0]!, { status: 'review-clean', branch: 'develop', headSha: 'a2', pushedSha: 'a1', flags: { ...t.prs[0]!.flags, blocked: null } })
      t.integration['api'] = { status: 'passing', base: 'b0', tips: { 1: 'a2' }, sha: 'm2', conflict: null, evidence: 'ok' }
    })
    await r.runner.run(r.ticket().id, { type: 'tick' })
    await new Promise((res) => setTimeout(res, 50))
    expect(pushed).toHaveLength(1)
    expect(r.ticket().prs[0]!.flags.blocked).toMatch(/tring could not push develop: develop is a main line/)
  })

  it('opens the final PR once every unit is merged into the feature branch, and follows it to done', async () => {
    const opened: unknown[] = []
    let state: 'open' | 'merged' = 'open'
    const r = await approvedAs('independent', true, fakeGit(), {
      open: async (o) => { opened.push(o); return { url: BB_FINAL } },
      pr: async (url) => (url === BB_FINAL ? { state, ci: 'green' } : { state: 'merged', ci: 'green' }),
    })
    await r.store.update(r.ticket().id, (t) => {
      Object.assign(t.prs[0]!, { status: 'merged', work: 'idle', headSha: 'a1' })
      t.combined['api']!.onOrigin = true
    })
    expect(await r.runner.ticketAction({ ticket: 'CHV-9', action: 'open-final', repo: 'api' })).toMatch(/Done/)
    expect(opened).toEqual([expect.objectContaining({ head: 'feature/CHV-9-orders', base: 'develop', title: 'CHV-9 Orders' })])
    expect(r.ticket().combined['api']).toMatchObject({ status: 'pushed', prUrl: BB_FINAL })
    await r.runner.readForge(r.ticket())
    expect(r.ticket().phase).not.toBe('done')
    state = 'merged'
    await r.runner.readForge(r.ticket())
    expect(r.ticket()).toMatchObject({ phase: 'done', combined: { api: { status: 'merged' } } })
  })
})

describe('WorkflowRunner: a single PR of agent commits', () => {
  /** One unit, review-clean at a1, approved as a single PR: the next step is its assembly. */
  async function clean(git = fakeGit(), forge?: Partial<Pick<Forge, 'pr' | 'open' | 'retarget'>>) {
    const r = await rig(git, forge)
    await r.runner.startTicket({ key: 'CHV-9', title: 'Orders', text: 'x', source: 'goby', repos: [{ path: ROOT }] })
    await new Promise((res) => setTimeout(res, 50))
    await r.as('CHV-9 planner')('submit_plan', { plan: { ...plan, prs: [plan.prs[0]], interfaces: [] } })
    await r.runner.ticketAction({ ticket: 'CHV-9', action: 'approve', strategy: 'single' })
    await r.store.update(r.ticket().id, (t) => Object.assign(t.prs[0]!, { status: 'review-clean', work: 'idle', headSha: 'a1', baseSha: 'b0' }))
    await r.runner.run(r.ticket().id, { type: 'tick' })
    await new Promise((res) => setTimeout(res, 50))
    return r
  }
  const assembledGit = (over: Partial<Record<keyof StackGit, unknown>> = {}) => fakeGit({
    assemble: async () => ({ sha: 's1', base: 'b0', worktree: path.resolve('/wt/integration'), commits: [{ unit: 1, sha: 's1', verified: false }] }),
    ...over,
  })

  it('assembles the units into commits and has the integrator check the ones that differ from what was reviewed', async () => {
    const asked: unknown[] = []
    const r = await clean(assembledGit({ assemble: async (...a: unknown[]) => { asked.push(a); return { sha: 's1', base: 'b0', worktree: path.resolve('/wt/integration'), commits: [{ unit: 1, sha: 's1', verified: false }] } } }))
    expect(asked).toEqual([[ROOT, {
      base: 'develop', name: 'tring-CHV-9-api-integration',
      units: [{ unit: 1, from: 'b0', head: 'a1', message: 'Table\n\nsmall\n\nCHV-9-1' }],
    }]])
    expect(r.ticket().combined['api']!.commits).toEqual([{ unit: 1, sha: 's1', verified: false }])
    await r.flush()
    const brief = r.tile('CHV-9 api integration')!.typed[0]!
    expect(brief).toMatch(/one commit per unit/)
    expect(brief).toMatch(/s1.*CHV-9-1.*check it out and run its tests/s)
  })

  it('pushes the assembled branch by itself once it passes, and opens its one PR', async () => {
    const pushed: unknown[] = []
    const opened: unknown[] = []
    const r = await clean(assembledGit({ pushBranch: async (...a: unknown[]) => { pushed.push(a); return null } }), {
      open: async (o) => { opened.push(o); return { url: 'https://bitbucket.org/matogen/api/pull-requests/7' } },
    })
    await r.as('CHV-9 api integration')('report_integration', { sha: 's1', passed: true, evidence: 'all pass' })
    await new Promise((res) => setTimeout(res, 50))
    expect(pushed).toEqual([[ROOT, 's1', 'feature/CHV-9-orders', null]])
    expect(opened).toEqual([expect.objectContaining({ head: 'feature/CHV-9-orders', base: 'develop', title: 'CHV-9 Orders' })])
    expect(r.ticket().combined['api']).toMatchObject({ status: 'pushed', pushedSha: 's1', prUrl: 'https://bitbucket.org/matogen/api/pull-requests/7' })
    expect(r.ticket().prs[0]).toMatchObject({ status: 'pushed', prUrl: 'https://bitbucket.org/matogen/api/pull-requests/7' })
  })

})

describe('WorkflowRunner: an agent that owes a report', () => {
  const reminders = (typed: string[]) => typed.filter((t) => /tring has had no report|tring restarted/.test(t))

  it('reminds a coder that stopped without reporting, once per quiet spell and at most twice', async () => {
    const r = await approved()
    await r.flush()
    const coder = r.tile('CHV-9-1')!
    expect(r.ticket().prs.find((p) => p.index === 1)!.work).toBe('coding')
    // The daemon pumps every 2 s; this one starts the quiet spell.
    await r.runner.pump()
    r.advance(60_000); await r.flush()
    expect(reminders(coder.typed)).toEqual([])
    r.advance(40_000); await r.flush()
    expect(reminders(coder.typed)).toEqual([expect.stringMatching(/^You stopped, but tring has had no report from you: you are coding CHV-9-1\. If you are done, call `report` now/)])
    // Still the same quiet spell: nothing more.
    r.advance(200_000); await r.flush()
    expect(reminders(coder.typed)).toHaveLength(1)
    // It worked and stopped again: once more, and then it is left to the stuck card.
    for (let i = 0; i < 2; i++) {
      coder.tracker.status = 'busy'; await r.runner.pump()
      coder.tracker.status = 'idle'; await r.runner.pump()
      r.advance(100_000); await r.flush()
      // Still busy to the engine: its hooks are what reset the stuck clock.
      await r.runner.onHook(coder.id)
    }
    expect(reminders(coder.typed)).toHaveLength(2)
  })

  it('nudges a quiet agent itself, but never one whose tile is still printing (a long test run sends no hooks)', async () => {
    const r = await approved()
    await r.flush()
    const coder = r.tile('CHV-9-1')!
    coder.tracker.status = 'busy'
    for (let i = 0; i < 25; i++) { r.advance(30_000); await r.runner.pump() }
    await new Promise((res) => setTimeout(res, 20))
    expect(r.ticket().log.map((l) => l.text)).not.toContain('no activity for 10 minutes: nudged it')
    // Quiet now: tring nudges it, and the nudge is typed in; no card for the user.
    coder.tracker.status = 'idle'
    const before = coder.typed.length
    for (let i = 0; i < 25; i++) { r.advance(30_000); await r.flush() }
    expect(r.ticket().log.map((l) => l.text)).toContain('no activity for 10 minutes: nudged it')
    expect(coder.typed.slice(before)).toContainEqual(expect.stringMatching(/^tring has not heard from you in a while/))
    expect(cardsFor(r.ticket()).filter((c) => c.kind === 'blocked')).toEqual([])
  })

  it('does not remind an agent that is working, waiting on a card, or has reported', async () => {
    const r = await approved()
    await r.flush()
    const coder = r.tile('CHV-9-1')!
    coder.tracker.status = 'busy'
    r.advance(300_000); await r.flush()
    expect(reminders(coder.typed)).toEqual([])
    coder.tracker.status = 'idle'
    await r.as('CHV-9-1')('blocked', { reason: 'needs the DB password' })
    r.advance(300_000); await r.flush()
    expect(reminders(coder.typed)).toEqual([])
  })

  it('after a restart, opens the ticket\'s tab and tells each agent at work where it was', async () => {
    const r = await approved()
    await r.flush()
    const coder = r.tile('CHV-9-1')!
    const ensured: string[] = []
    let now = 5_000_000
    const again = new WorkflowRunner({
      store: r.store, settings: { get: () => r.settings }, git: fakeGit(), pm: { ...r.pm, ensure: (id: string) => { ensured.push(id) } },
      inbox: { list: () => [] }, quotaHigh: () => false, tileDir: path.join(r.dir, 'tiles'), url: 'http://127.0.0.1:7331',
      mcpScript: '/opt/tring/tring-mcp.js', node: '/usr/bin/node', now: () => now,
      type: (s, text) => { (s as FakeSession).typed.push(text) },
    })
    await again.load()
    again.start()
    again.stop()
    expect(ensured).toEqual([r.ticket().projectId])
    // Down long enough for the stuck check to have fired: that time is not the agent's.
    await new Promise((res) => setTimeout(res, 20))
    expect(r.store.get(r.ticket().id)!.prs[0]!.lastActivity).toBe(now)
    const before = coder.typed.length
    await again.pump(); now += 6000; await again.pump(); now += 2000; await again.pump()
    expect(coder.typed.slice(before)).toEqual([expect.stringMatching(/^tring restarted, and reopened this conversation\. You were coding CHV-9-1\. Read your handoff first \(.+CHV-9-1\.handoff\.md\)/)])
  })

  it('after a restart, makes a lost tab again and brings its coders back in their own conversations', async () => {
    const r = await approved()
    await r.flush()
    const id = r.ticket().id
    const coders = r.ticket().prs.filter((p) => p.work === 'coding').map((p) => ({ index: p.index, worktree: p.worktree!, conv: p.coderConversation! }))
    expect(coders.map((c) => c.index)).toContain(1)
    expect(coders.every((c) => c.conv)).toBe(true)
    // projects.json lost the tab (CHV-2864): its tiles and agents are gone with it.
    r.pm.projects.splice(0)
    // Busy with no agent: the stuck check had fired, and this one has no tile to bring back.
    const idle = r.ticket().prs.find((p) => p.work === 'idle' && !coders.some((c) => c.index === p.index))!
    await r.store.update(id, (t) => {
      for (const p of t.prs) if (p.work === 'coding') p.flags.blocked = 'no activity for 10 minutes'
      const q = t.prs.find((x) => x.index === idle.index)!
      q.work = 'coding'; q.flags.blocked = 'no activity for 10 minutes'
    })
    let now = 5_000_000
    const again = new WorkflowRunner({
      store: r.store, settings: { get: () => r.settings }, git: fakeGit(), pm: r.pm,
      inbox: { list: () => [] }, quotaHigh: () => false, tileDir: path.join(r.dir, 'tiles'), url: 'http://127.0.0.1:7331',
      mcpScript: '/opt/tring/tring-mcp.js', node: '/usr/bin/node', now: () => now,
      type: (s, text) => { (s as FakeSession).typed.push(text) },
    })
    await again.load()
    again.start()
    again.stop()
    await again.pump()
    const t = r.store.get(id)!
    expect(r.pm.projects).toEqual([expect.objectContaining({ name: 'CHV-9 Orders', root: ROOT, active: false })])
    expect(t.projectId).toBe(r.pm.projects[0]!.id)
    for (const c of coders) {
      const tile = r.tile(`CHV-9-${c.index}`)!
      expect(tile.cwd).toBe(c.worktree)
      expect(tile.command).toMatch(new RegExp(`--resume ${c.conv}$`))
      expect(prOf(t, c.index)!.flags.blocked).toBeNull()
      expect(prOf(t, c.index)!.lastActivity).toBe(now)
    }
    // No agent came back for it: it stays stuck, so its card shows.
    expect(prOf(t, idle.index)!.flags.blocked).toBe('no activity for 10 minutes')
    expect(t.log.map((l) => l.text)).toContain('its tab was gone: opened a new one and brought its agents back')
    // And each is told where it was, as after any restart.
    const coder = r.tile('CHV-9-1')!
    now += 6000; await again.pump(); now += 2000; await again.pump()
    expect(reminders(coder.typed)).toEqual([expect.stringMatching(/^tring restarted, and reopened this conversation\. You were coding CHV-9-1\./)])
  })

  it('makes a ticket\'s tab again when it goes while tring runs', async () => {
    const r = await approved()
    await r.flush()
    r.pm.projects.splice(0)
    await r.runner.pump()
    // The pump does not wait for it: the tab is made, then its tiles' files written.
    const end = Date.now() + 5000
    while (!r.tile('CHV-9-1') && Date.now() < end) await new Promise((res) => setTimeout(res, 10))
    expect(r.pm.projects).toHaveLength(1)
    expect(r.ticket().projectId).toBe(r.pm.projects[0]!.id)
    expect(r.tile('CHV-9-1')).toBeDefined()
  })

  /** tring again over the same tickets and tiles, as after a restart. */
  async function restart(r: Awaited<ReturnType<typeof approved>>) {
    const clock = { now: 5_000_000 }
    const again = new WorkflowRunner({
      store: r.store, settings: { get: () => r.settings }, git: fakeGit(), pm: r.pm,
      inbox: { list: () => [] }, quotaHigh: () => false, tileDir: path.join(r.dir, 'tiles'), url: 'http://127.0.0.1:7331',
      mcpScript: '/opt/tring/tring-mcp.js', node: '/usr/bin/node', now: () => clock.now,
      type: (s, text) => { (s as FakeSession).typed.push(text) },
    })
    await again.load()
    again.start()
    again.stop()
    await new Promise((res) => setTimeout(res, 20))
    return {
      again,
      /** A pump, `ms` later. */
      async at(ms: number) { clock.now += ms; await again.pump(); await new Promise((res) => setTimeout(res, 20)) },
    }
  }

  it('after a restart, runs Claude Code again in its conversation when the tile is left at a shell prompt, and types nothing into the shell', async () => {
    const r = await approved()
    await r.flush()
    const coder = r.tile('CHV-9-1')!
    const conversation = coder.claude!.id
    // The tile came back as a bare PowerShell: its Claude Code did not (CHV-2864-4).
    coder.up = false; coder.prompt = true
    const before = coder.typed.length
    const { at } = await restart(r)
    await at(0); await at(2000)
    // The shell may still be starting Claude: nothing yet.
    expect(coder.wrote).toEqual([])
    await at(4000); await at(2000); await at(2000)
    expect(coder.wrote).toEqual([`${coder.command} --resume ${conversation}\r`])
    // Neither the resume message nor a reminder went into PowerShell.
    expect(coder.typed.slice(before)).toEqual([])
    // Claude Code is back: now it is told where it was.
    coder.up = true; coder.prompt = false
    await at(0); await at(6000); await at(2000)
    expect(coder.typed.slice(before)).toEqual([expect.stringMatching(/^tring restarted, and reopened this conversation\. You were coding CHV-9-1\./)])
    expect(coder.wrote).toHaveLength(1)
  })

  it('says the agent is not running, and offers a fresh one instead of a nudge, when Claude Code will not come back', async () => {
    const r = await approved()
    await r.flush()
    const coder = r.tile('CHV-9-1')!
    coder.up = false; coder.prompt = true
    const before = coder.typed.length
    const { again, at } = await restart(r)
    await at(0); await at(6000)
    expect(coder.wrote).toHaveLength(1)
    // Each relaunch is given 30 s to come up.
    await at(20_000)
    expect(coder.wrote).toHaveLength(1)
    await at(11_000)
    expect(coder.wrote).toHaveLength(2)
    expect(prOf(r.ticket(), 1)!.flags.blocked).toBeNull()
    await at(31_000)
    expect(coder.wrote).toHaveLength(2)
    const pr = prOf(r.ticket(), 1)!
    expect(pr.flags.blocked).toBe(`agent not running: Claude Code did not come back in its tile (slot ${coder.slot}) after 2 relaunches. Start a fresh agent on it.`)
    const card = cardsFor(r.ticket()).find((c) => c.kind === 'blocked' && c.prIndex === 1)!
    expect(card.title).toBe('CHV-9-1 Table: agent not running')
    expect(card.actions.map((a) => a.id)).toEqual(['fresh', 'pause'])
    // A nudge could only be typed into the shell.
    await expect(again.ticketAction({ ticket: 'CHV-9', action: 'nudge', pr: 1 })).rejects.toThrow(ToolError)
    await at(120_000)
    expect(coder.wrote).toHaveLength(2)
    expect(coder.typed.slice(before)).toEqual([])
    // Fresh: a new tile and agent, briefed, and watched again.
    expect(await again.ticketAction({ ticket: 'CHV-9', action: 'fresh', pr: 1 })).toMatch(/^Done: fresh CHV-9-1/)
    const fresh = r.tile('CHV-9-1')!
    expect(fresh.id).not.toBe(coder.id)
    expect(fresh.command).not.toMatch(/--resume/)
    expect(prOf(r.ticket(), 1)).toMatchObject({ work: 'coding', flags: expect.objectContaining({ blocked: null }) })
    await at(0); await at(2000)
    expect(fresh.typed).toEqual([expect.stringMatching(/You are taking over from an agent that got stuck/)])
  })

  it('runs Claude Code again before a tell reaches a tile that fell back to its shell', async () => {
    const r = await approved()
    await r.flush()
    const coder = r.tile('CHV-9-1')!
    // Claude crashed back to the prompt: it never said its conversation ended.
    coder.up = false; coder.prompt = true
    expect(await r.runner.ticketAction({ ticket: 'CHV-9', action: 'tell', pr: 1, text: 'use snake_case' })).toMatch(/Passed to CHV-9-1/)
    const before = coder.typed.length
    await r.flush(); r.advance(6000); await r.flush()
    expect(coder.typed.slice(before)).toEqual([])
    expect(coder.wrote).toEqual([`${coder.command} --resume ${coder.claude!.id}\r`])
    coder.up = true; coder.prompt = false
    await r.flush()
    expect(coder.typed.slice(before)).toEqual([expect.stringContaining('use snake_case')])
  })

  it('starts a planner again with its brief when it is left at a shell prompt with no conversation', async () => {
    const r = await started()
    await r.flush()
    const old = r.tile('CHV-9 planner')!
    old.claude = null; old.up = false; old.prompt = true
    await r.runner.pump(); r.advance(6000); await r.runner.pump()
    await new Promise((res) => setTimeout(res, 50))
    const planner = r.tile('CHV-9 planner')!
    expect(planner.id).not.toBe(old.id)
    expect(old.wrote).toEqual([])
    await r.flush()
    expect(planner.typed).toEqual([expect.stringMatching(/plan/i)])
  })

  it('says the agent is not running when its tile has closed', async () => {
    const r = await approved()
    await r.flush()
    const coder = r.tile('CHV-9-1')!
    coder.up = false; coder.tracker.status = 'exited'
    await r.runner.pump()
    await new Promise((res) => setTimeout(res, 20))
    expect(coder.wrote).toEqual([])
    expect(prOf(r.ticket(), 1)!.flags.blocked).toBe('agent not running: its tile has closed. Start a fresh agent on it.')
  })

  it('leaves a tile it cannot type a command into to the card', async () => {
    const r = await approved()
    await r.flush()
    const coder = r.tile('CHV-9-1')!
    // Not Claude, and not a prompt tring knows: it waits, and then says so.
    coder.up = false
    await r.runner.pump()
    r.advance(119_000); await r.runner.pump()
    await new Promise((res) => setTimeout(res, 20))
    expect(prOf(r.ticket(), 1)!.flags.blocked).toBeNull()
    r.advance(2000); await r.runner.pump()
    await new Promise((res) => setTimeout(res, 20))
    expect(coder.wrote).toEqual([])
    expect(prOf(r.ticket(), 1)!.flags.blocked).toMatch(/^agent not running: Claude Code is not running in its tile \(slot \d+\), and tring could not start it there/)
  })
})

describe('WorkflowRunner: a file another PR owns', () => {
  const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms))

  /** Two PRs side by side, both coding: CHV-9-1 owns db/**, CHV-9-2 owns src/routes/**. */
  async function twoAtWork() {
    const r = await rig()
    await r.runner.startTicket({ key: 'CHV-9', title: 'Orders', text: 'x', source: 'goby', repos: [{ path: ROOT }] })
    await sleep(50)
    await r.as('CHV-9 planner')('submit_plan', {
      plan: {
        ...plan, interfaces: [], advice: advice('independent'),
        prs: [planned({ index: 1, title: 'Table', owns: ['db/**'] }), planned({ index: 2, title: 'API', owns: ['src/routes/**'] })],
      },
    })
    await r.runner.ticketAction({ ticket: 'CHV-9', action: 'approve', strategy: 'independent' })
    await sleep(50)
    await r.flush()
    const one = r.tile('CHV-9-1')!
    const two = r.tile('CHV-9-2')!
    const editAs = (s: FakeSession, pr: number) => () =>
      r.runner.gate(s.id, 'Edit', { file_path: path.join(prOf(r.ticket(), pr)!.worktree!, 'db', 'orders.sql') })
    const waiting = () => r.runner.ticketViews()[0]!.repos[0]!.prs.find((p) => p.index === 2)!.waitingOn
    return { r, one, two, edit: editAs(two, 2), ownerEdit: editAs(one, 1), waiting }
  }

  it('asks the PR that owns it, not the user, and edits it once that PR lets it', async () => {
    const { r, one, two, edit, ownerEdit, waiting } = await twoAtWork()
    expect(edit()).toEqual({
      decision: 'deny',
      reason: expect.stringMatching(/^db\/orders\.sql belongs to CHV-9-1\. Ask it, not the user: call request_change with to_pr 1, files \["db\/orders\.sql"\]/),
    })
    await sleep(20)
    expect(prOf(r.ticket(), 2)!.denied).toEqual([{ path: 'db/orders.sql', owner: 1 }])
    expect(await r.as('CHV-9-2')('request_change', { to_pr: 1, what: 'add a status column', files: ['db/orders.sql'] }))
      .toBe('Asked CHV-9-1 (r1). Carry on with the rest of your work; its answer is typed to you.')
    // It waits on its peer: its lane says so, and nothing goes to the user.
    expect(waiting()).toBe('CHV-9-1')
    expect(cardsFor(r.ticket()).filter((c) => c.kind === 'blocked')).toEqual([])
    const [before1, before2] = [one.typed.length, two.typed.length]
    await r.flush()
    expect(one.typed.slice(before1)).toEqual([expect.stringContaining('CHV-9-2 asks (r1) for a change in files you own (db/orders.sql): add a status column')])
    expect(one.typed.at(-1)).toMatch(/answer_request/)
    // No "you owe a report" while it waits.
    r.advance(100_000); await r.flush()
    expect(two.typed.slice(before2)).toEqual([])
    expect(await r.as('CHV-9-1')('answer_request', { id: 'r1', outcome: 'lease', note: 'it needs your enum' })).toBe('Answered; it has been told.')
    expect(edit()).toMatchObject({ decision: 'allow', reason: 'CHV-9-2 may edit db/orders.sql too (leased).' })
    expect(ownerEdit()).toMatchObject({ decision: 'allow' })
    expect(r.ticket().leases).toEqual([expect.objectContaining({ repo: 'api', path: 'db/orders.sql', to: 2, owner: 1, by: 'owner' })])
    expect(waiting()).toBeNull()
    await r.flush()
    expect(two.typed.slice(before2)).toEqual([expect.stringContaining('CHV-9-1 answered your request: you may edit db/orders.sql now ("it needs your enum")')])
    // Answered once.
    await expect(r.as('CHV-9-1')('answer_request', { id: 'r1', outcome: 'done', note: 'x' })).rejects.toThrow(/already answered/)
  })

  it('lets the asker edit the files itself when the owner is not at work, or asks it to name them', async () => {
    const { r, one, edit } = await twoAtWork()
    // Its Claude Code is down: nobody to answer.
    one.up = false
    await expect(r.as('CHV-9-2')('request_change', { to_pr: 1, what: 'a status column' })).rejects.toThrow(/not at work: name the files/)
    const before = one.typed.length
    expect(await r.as('CHV-9-2')('request_change', { to_pr: 1, what: 'a status column', files: ['./db/orders.sql'] }))
      .toBe('CHV-9-1\'s agent is not at work, so tring lets you edit db/orders.sql now. Make your change there, keeping clear of its lines.')
    expect(edit()).toMatchObject({ decision: 'allow' })
    expect(r.ticket().leases).toEqual([expect.objectContaining({ path: 'db/orders.sql', to: 2, by: 'tring' })])
    expect(r.ticket().requests).toEqual([expect.objectContaining({ id: 'r1', status: 'leased' })])
    expect(one.typed.slice(before)).toEqual([])
    // Only the owner's files: another PR's are not its to lease.
    await expect(r.as('CHV-9-1')('request_change', { to_pr: 2, what: 'x', files: ['db/orders.sql'] })).rejects.toThrow(/not CHV-9-2's/)
  })

  it('leaves an unanswered request to tring after the stuck time, without calling the waiting PR stuck', async () => {
    const { r, two, edit } = await twoAtWork()
    await r.as('CHV-9-2')('request_change', { to_pr: 1, what: 'a status column', files: ['db/orders.sql'] })
    const before = two.typed.length
    for (let i = 0; i < 21; i++) { r.advance(30_000); await r.flush() }
    expect(edit()).toMatchObject({ decision: 'allow' })
    expect(prOf(r.ticket(), 2)!.flags.blocked).toBeNull()
    expect(two.typed.slice(before)).toContainEqual(expect.stringContaining('CHV-9-1 was not at work, so tring answered your request: you may edit db/orders.sql now'))
  })

  it('takes a decline to the user, whose card lets the asker edit the file', async () => {
    const { r, two, edit } = await twoAtWork()
    await r.as('CHV-9-2')('request_change', { to_pr: 1, what: 'a status column', files: ['db/orders.sql'] })
    expect(await r.as('CHV-9-1')('answer_request', { id: 'r1', outcome: 'decline', note: 'the plan keeps statuses out of the table' })).toBe('Declined: the user decides.')
    const card = cardsFor(r.ticket()).find((c) => c.kind === 'blocked' && c.prIndex === 2)!
    expect(card.title).toBe('CHV-9-2 API needs you')
    expect(card.body).toBe('CHV-9-1 declined CHV-9-2\'s request (a status column): the plan keeps statuses out of the table')
    expect(card.actions.map((a) => [a.id, a.label])).toContainEqual(['lease:db/orders.sql', 'Let CHV-9-2 edit db/orders.sql'])
    const before = two.typed.length
    await r.runner.act(r.ticket().id, card.id, 'lease:db/orders.sql')
    expect(edit()).toMatchObject({ decision: 'allow' })
    expect(prOf(r.ticket(), 2)).toMatchObject({ work: 'coding', flags: expect.objectContaining({ blocked: null }) })
    expect(r.ticket().leases).toEqual([expect.objectContaining({ path: 'db/orders.sql', to: 2, by: 'user' })])
    await r.flush()
    expect(two.typed.slice(before)).toContainEqual(expect.stringContaining('The user lets you edit db/orders.sql, which another PR owns.'))
  })

  it('applies the lease a user\'s answer implies, and not one it refuses (CHV-2864-4 and app.ts)', async () => {
    const { r, edit } = await twoAtWork()
    edit()
    await sleep(20)
    await r.as('CHV-9-2')('blocked', { reason: 'orders.sql belongs to CHV-9-1; may I edit it?' })
    await expect(r.runner.ticketAction({ ticket: 'CHV-9', action: 'answer', pr: 2, text: 'No, leave orders.sql to CHV-9-1' })).resolves.toMatch(/Done/)
    expect(edit()).toMatchObject({ decision: 'deny' })
    await r.as('CHV-9-2')('blocked', { reason: 'then how do I add the column?' })
    await r.runner.ticketAction({ ticket: 'CHV-9', action: 'answer', pr: 2, text: 'You make the orders.sql edits in CHV-9-2' })
    expect(edit()).toMatchObject({ decision: 'allow' })
    expect(r.ticket().leases).toEqual([expect.objectContaining({ path: 'db/orders.sql', to: 2, by: 'user' })])
  })

  it('offers the lease a blocked PR\'s own words ask for, with no refusal on record (after a restart)', async () => {
    const { r, edit } = await twoAtWork()
    await r.as('CHV-9-2')('blocked', { reason: 'tring\'s hook blocks Edit on db/orders.sql ("db/orders.sql belongs to CHV-9-1"). Needed: add db/orders.sql to CHV-9-2\'s files. src/routes/orders.ts is mine.' })
    const card = cardsFor(r.ticket()).find((c) => c.kind === 'blocked' && c.prIndex === 2)!
    expect(card.actions.filter((a) => a.id.startsWith('lease:')).map((a) => a.label)).toEqual(['Let CHV-9-2 edit db/orders.sql'])
    await r.runner.ticketAction({ ticket: 'CHV-9', action: 'answer', pr: 2, text: 'Agreed: CHV-9-2 makes the orders.sql edits.' })
    expect(edit()).toMatchObject({ decision: 'allow' })
  })

  it('lets the orchestrator give a PR a file the user said it may edit, card or not', async () => {
    const { r, edit } = await twoAtWork()
    expect(await r.runner.ticketAction({ ticket: 'CHV-9', action: 'lease', pr: 2, file: 'db/orders.sql' }))
      .toBe('CHV-9-2 may edit db/orders.sql now, alongside its owner; it has been told.')
    expect(edit()).toMatchObject({ decision: 'allow' })
    await expect(r.runner.ticketAction({ ticket: 'CHV-9', action: 'lease', pr: 2 })).rejects.toThrow(/needs pr and file/)
  })
})

describe('the stack engine after a restart', () => {
  it('starts the stuck clock again for work in flight, and lifts only the stuck flag tring set', async () => {
    const r = await approved()
    await r.flush()
    const id = r.ticket().id
    await r.store.update(id, (t) => { t.prs[0]!.flags.blocked = 'no activity for 10 minutes'; t.prs[1]!.flags.blocked = 'needs the DB password'; t.prs[1]!.work = 'coding' })
    r.advance(3_600_000)
    const again = new WorkflowRunner({
      store: r.store, settings: { get: () => r.settings }, git: fakeGit(), pm: r.pm,
      inbox: { list: () => [] }, quotaHigh: () => false, tileDir: path.join(r.dir, 'tiles'), url: 'http://127.0.0.1:7331',
      mcpScript: '/opt/tring/tring-mcp.js', node: '/usr/bin/node', now: () => 9_000_000,
    })
    await again.load()
    again.start()
    again.stop()
    await new Promise((res) => setTimeout(res, 20))
    const [one, two] = r.store.get(id)!.prs
    expect(one!.flags.blocked).toBeNull()
    expect(one!.lastActivity).toBe(9_000_000)
    expect(two!.flags.blocked).toBe('needs the DB password')
  })
})

describe('WorkflowRunner: questions up front, decisions during the build, the user\'s look at the end', () => {
  const question = {
    question: 'How are orders deleted?', why: 'it decides the schema', recommended: 0,
    choices: [{ label: 'Soft delete', note: 'a deleted_at column' }, { label: 'Hard delete' }],
  }

  it('puts the planner\'s ask_user on the ticket\'s card, types the answer back, and does not nag it while it waits', async () => {
    const r = await started()
    await r.flush()
    const planner = r.tile('CHV-9 planner')!
    expect(await r.as('CHV-9 planner')('ask_user', question)).toMatch(/Asked \(question 1\)/)
    await expect(r.as('CHV-9 planner')('ask_user', { ...question, question: 'And paging?' })).rejects.toThrow(/one at a time/)
    const card = r.runner.cardItems().find((c) => c.id.includes(':ask:'))!
    expect(card).toMatchObject({ kind: 'workflow', title: 'CHV-9 planning, question 1: How are orders deleted?' })
    expect(card.actions!.map((a) => a.label)).toEqual(['A. Soft delete', 'B. Hard delete', 'Other answer…', 'Enough questions: plan it'])
    // Waiting on the user owes tring nothing: no reminder however long it takes.
    r.advance(10 * 60_000); await r.flush()
    expect(planner.typed.some((t) => /no report from you/.test(t))).toBe(false)
    // The orchestrator answers it for the user with the choice's letter.
    expect(await r.runner.ticketAction({ ticket: 'CHV-9', action: 'answer', text: 'b' })).toMatch(/Answered/)
    await r.flush()
    expect(planner.typed.at(-1)).toMatch(/^The user answered question 1 \("How are orders deleted\?"\): B\. Hard delete/)
    expect(r.ticket().interview[0]!.answer).toBe('B. Hard delete')
  })

  it('hands the planning answers to every coder, and records a coder\'s own calls for the user', async () => {
    const r = await started()
    await r.as('CHV-9 planner')('ask_user', question)
    await r.runner.act(r.ticket().id, r.runner.cardItems().find((c) => c.id.includes(':ask:'))!.id, 'pick:A')
    await r.as('CHV-9 planner')('submit_plan', { plan })
    await r.runner.act(r.ticket().id, cardsFor(r.ticket()).find((c) => c.kind === 'plan')!.id, 'approve')
    await new Promise((res) => setTimeout(res, 50))
    await r.flush()
    const coder = r.tile('CHV-9-1')!
    expect(coder.typed.join('\n')).toContain('Decided with the user while planning (build to these):\n- How are orders deleted? → A. Soft delete')
    expect(coder.typed.join('\n')).toContain('you never ask the user anything')
    expect(await r.as('CHV-9-1')('record_decision', { decision: 'deleted_at is a timestamptz', why: 'the other timestamps are' })).toMatch(/Recorded/)
    expect(r.ticket().decisions).toEqual([expect.objectContaining({ pr: 1, decision: 'deleted_at is a timestamptz' })])
    expect(await r.runner.ticketStatus('CHV-9', { detail: 'full' })).toContain('Decided while building, CHV-9-1: deleted_at is a timestamptz (the other timestamps are)')
  })

  it('sends a change the user asks for after the review to the PR\'s coder, with what to do next', async () => {
    const r = await approved()
    await r.flush()
    await r.as('CHV-9-1')('report', { kind: 'tests_passing', sha: 'a1', evidence: 'ok' })
    await r.as('CHV-9-1 review')('submit_review', { findings: [], tests_passed: true, evidence: 'ok' })
    expect(r.ticket().prs[0]!.status).toBe('review-clean')
    expect(await r.runner.ticketAction({ ticket: 'CHV-9', action: 'tell', pr: 1, text: 'index orders.created_at' })).toMatch(/Queued as a change to CHV-9-1/)
    await r.flush()
    expect(r.tile('CHV-9-1')!.typed.at(-1)).toMatch(/^The user looked over the built work and asks for this change to CHV-9-1:\n\nindex orders\.created_at/)
    expect(r.ticket().prs[0]).toMatchObject({ status: 'coding', work: 'coding', changing: true })
  })
})

describe('WorkflowRunner: follow-ups after the ticket is done', () => {
  it('reopens a done ticket in its own tab: a follow-up branch off the fresh base, its lane\'s agent resumed', async () => {
    const fetched: string[] = []
    const r = await rig(fakeGit({ fetchBase: async (_repo: string, base: string) => { fetched.push(base); return { commits: 0, error: null } } }))
    await r.runner.startTicket({ key: 'CHV-9', title: 'Orders', text: 'show orders', source: 'goby', repos: [{ path: ROOT }] })
    await new Promise((res) => setTimeout(res, 50))
    await r.as('CHV-9 planner')('submit_plan', { plan })
    await r.runner.act(r.ticket().id, cardsFor(r.ticket()).find((c) => c.kind === 'plan')!.id, 'approve')
    await new Promise((res) => setTimeout(res, 50))
    // Built, pushed and merged by the user; the agents closed, their conversations kept.
    const close = (r.runner as unknown as { close(id: string, role: string, pr: number): Promise<void> }).close.bind(r.runner)
    for (const i of [1, 2]) await close(r.ticket().id, 'coder', i)
    await r.store.update(r.ticket().id, (t) => {
      t.phase = 'done'
      for (const p of t.prs) { p.status = 'merged'; p.work = 'idle'; p.coder = null; p.coderConversation = `00000000-0000-4000-8000-00000000000${p.index}` }
    })
    const said = await r.runner.ticketAction({ ticket: 'CHV-9', action: 'tell', pr: 2, text: 'Return 404 for a missing order' })
    expect(said).toMatch(/^Reopened CHV-9 for a follow-up, in its own tab\. CHV-9-3 is a follow-up PR in .* after CHV-9-2: branch bugfix\/CHV-9-return-404-for-a-missing-order off origin\/develop, in its own worktree\. Its lane's agent is resumed for it/)
    expect(said).toMatch(/opens its PR into develop; merging it is the user's/)
    await r.flush()
    expect(fetched).toContain('develop')
    const coder = r.tile('CHV-9-3')!
    expect(coder.command).toMatch(/--resume 00000000-0000-4000-8000-000000000002$/)
    // In the tab the ticket already has, not another project's.
    expect(r.pm.projects).toHaveLength(1)
    expect(coder.typed.join('\n')).toMatch(/CHV-9 was done \(CHV-9-2 is merged\), and the user asks for a follow-up:\n\nReturn 404 for a missing order/)
    expect(coder.typed.join('\n')).toMatch(/Its branch is bugfix\/CHV-9-return-404-for-a-missing-order, made from origin\/develop/)
    expect(r.ticket().phase).toBe('building')
    expect(r.runner.ticketViews()[0]!.repos[0]!.prs.find((p) => p.index === 3)).toMatchObject({ followUp: true, on: 'develop' })
  })

  it('routes a tell with no PR by its files, and says which repos it has when it cannot tell', async () => {
    const r = await approved()
    await r.store.update(r.ticket().id, (t) => { t.phase = 'done'; for (const p of t.prs) p.status = 'merged' })
    expect(await r.runner.ticketAction({ ticket: 'CHV-9', action: 'tell', text: 'tidy up', files: ['db/orders.sql'] })).toMatch(/CHV-9-3 is a follow-up PR .* after CHV-9-1/)
    await expect(r.runner.ticketAction({ ticket: 'CHV-9', action: 'tell' })).rejects.toThrow(/tell needs text/)
  })
})

describe('WorkflowRunner: reviewers\' comments', () => {
  const URL = 'https://bitbucket.org/matogen/api/pull-requests/7'
  async function withComments(contains = true) {
    let reads = 0
    const replies: Array<{ url: string; id: number; text: string; inline: boolean }> = []
    let comments = [
      { id: 5, author: 'Matthias', text: 'Missing null check', file: 'db/orders.sql', line: 3 },
      { id: 6, author: 'Ruan', text: '🤖 tring: an earlier reply of tring\'s', file: null, line: null },
    ]
    const forge = {
      pr: async () => null, open: async () => ({ error: 'no' }), retarget: async () => null,
      comments: async () => { reads++; return comments },
      reply: async (url: string, id: number, text: string, inline: boolean) => { replies.push({ url, id, text, inline }); return null },
    }
    const r = await rig(fakeGit({ contains: async () => contains, landed: async () => false }), forge as never)
    await r.runner.startTicket({ key: 'CHV-9', title: 'Orders', text: 'show orders', source: 'goby', repos: [{ path: ROOT }] })
    await new Promise((res) => setTimeout(res, 50))
    await r.as('CHV-9 planner')('submit_plan', { plan })
    await r.runner.act(r.ticket().id, cardsFor(r.ticket()).find((c) => c.kind === 'plan')!.id, 'approve')
    await new Promise((res) => setTimeout(res, 50))
    await r.store.update(r.ticket().id, (t) => { const p = t.prs[0]!; p.status = 'pushed'; p.prUrl = URL; p.pushedSha = 'a1'; p.commentsSince = 1_000_000 })
    return { r, replies, reads: () => reads, set: (c: typeof comments) => { comments = c } }
  }

  it('reads a pushed PR\'s comments every minute at first, hands the new ones to its agent, and never its own replies', async () => {
    const x = await withComments()
    await x.r.runner.pump()
    expect(x.reads()).toBe(1)
    expect(x.r.ticket().comments).toEqual([expect.objectContaining({ id: 5, pr: 1, by: 1, status: 'open', author: 'Matthias' })])
    // Queued for its agent, behind what it already had.
    await new Promise((res) => setTimeout(res, 50))
    const queued = [...(x.r.runner as unknown as { queues: Map<string, string[]> }).queues.values()].flat().join('\n')
    expect(queued).toMatch(/A reviewer commented on CHV-9-1's PR \(https:\/\/bitbucket\.org\/matogen\/api\/pull-requests\/7\)[\s\S]*Triage each one critically[\s\S]*#5 by Matthias on db\/orders\.sql:3:\n {4}Missing null check/)
    expect(queued).not.toContain('an earlier reply of tring')
    // Not again within the minute; again after it, and nothing new is handed twice.
    x.r.advance(30_000)
    await x.r.runner.pump()
    expect(x.reads()).toBe(1)
    x.r.advance(40_000)
    await x.r.runner.pump()
    expect(x.reads()).toBe(2)
    expect(x.r.ticket().comments).toHaveLength(1)
    // Long after the push: no more reads until it is pushed again.
    x.r.advance(4 * 60 * 60_000)
    await x.r.runner.pump()
    expect(x.reads()).toBe(2)
  })

  it('posts the agent\'s answers marked as tring\'s, checks a fix is on its branch, and puts a question to the user on a card', async () => {
    const x = await withComments(false)
    await x.r.runner.pump()
    const coder = x.r.as('CHV-9-1')
    await expect(coder('reply_review_comment', { id: 5, outcome: 'fixed', text: 'added it', commit: 'abc1234' })).rejects.toThrow(/abc1234 is not on your branch/)
    await expect(coder('reply_review_comment', { id: 99, outcome: 'replied', text: 'x' })).rejects.toThrow(/no review comment #99 is yours to answer; yours: #5/)
    expect(await coder('reply_review_comment', { id: 5, outcome: 'replied', text: 'The column is NOT NULL already.' })).toMatch(/Posted on the PR/)
    expect(x.replies).toEqual([{ url: URL, id: 5, text: '🤖 tring: The column is NOT NULL already.', inline: true }])
    expect(x.r.ticket().comments![0]!.status).toBe('replied')
    expect(x.r.runner.ticketViews()[0]!.repos[0]!.prs[0]!.comments).toBe('1 review comment: 1 replied')
    // A new one the agent cannot call: a card, nothing posted.
    x.set([{ id: 8, author: 'Matthias', text: 'Split this table?', file: null, line: null }])
    x.r.advance(5 * 60_000)
    await x.r.runner.pump()
    expect(await coder('reply_review_comment', { id: 8, outcome: 'ask_user', text: 'Split orders into two tables?' })).toMatch(/Asked the user/)
    expect(x.replies).toHaveLength(1)
    expect(cardsFor(x.r.ticket()).find((c) => c.kind === 'comment')).toMatchObject({ title: 'CHV-9-1: Matthias\'s review comment needs your call' })
    expect(await x.r.runner.ticketAction({ ticket: 'CHV-9', action: 'comment-reply', comment: 8, text: 'No, keep one table' })).toMatch(/Done/)
    expect(x.r.ticket().comments!.find((c) => c.id === 8)!.status).toBe('open')
  })

  it('says a fix is fixed in its commit, and that it goes up once reviewed', async () => {
    const x = await withComments(true)
    await x.r.runner.pump()
    await x.r.as('CHV-9-1')('reply_review_comment', { id: 5, outcome: 'fixed', text: 'Added the null check.', commit: 'abc12345ff' })
    expect(x.replies[0]!.text).toBe('🤖 tring: Fixed in abc12345, pushed once it is reviewed and tested. Added the null check.')
    expect(x.r.ticket().comments![0]).toMatchObject({ status: 'fixed', commit: 'abc12345ff' })
  })
})

describe('WorkflowRunner: worktrees sorted out without the user', () => {
  async function approvedWith(git: StackGit, p: Plan = plan, forge?: Partial<Pick<Forge, 'pr' | 'open' | 'retarget'>>) {
    const r = await rig(git, forge ?? { pr: async () => null })
    await r.runner.startTicket({ key: 'CHV-9', title: 'Orders', text: 'show orders', source: 'goby', repos: [{ path: ROOT }] })
    await new Promise((res) => setTimeout(res, 50))
    await r.as('CHV-9 planner')('submit_plan', { plan: p })
    await r.runner.act(r.ticket().id, cardsFor(r.ticket()).find((c) => c.kind === 'plan')!.id, 'approve')
    await new Promise((res) => setTimeout(res, 50))
    return r
  }
  const tooLong = (): never => { throw new Error('git worktree add failed: error: unable to create file intent/…/Intent.Metadata/x.config: Filename too long') }

  it('takes a worktree its coder made on the PR\'s branch, and starts the coder there', async () => {
    const hand = path.resolve('/hand/CHV-9-1')
    const asked: unknown[] = []
    const r = await approvedWith(fakeGit({
      adoptable: async (...a: unknown[]) => { asked.push(a); return { path: hand, head: 'h1', baseSha: 'b1' } },
      createWorktree: tooLong,
    }))
    expect(asked[0]).toEqual([ROOT, r.ticket().prs[0]!.branch, 'origin/develop'])
    expect(r.ticket().prs[0]).toMatchObject({ worktree: hand, baseSha: 'b1', headSha: 'h1', flags: expect.objectContaining({ blocked: null }) })
    expect(r.tile('CHV-9-1')!.cwd).toBe(hand)
    expect(r.ticket().log.some((l) => /took .*CHV-9-1 as its worktree/.test(l.text))).toBe(true)
  })

  it('never starts a coder without its own worktree, and tries again by itself before the user hears of it', async () => {
    let fail = true
    const r = await approvedWith(fakeGit({
      createWorktree: async () => (fail ? tooLong() : { path: path.resolve('/wt/CHV-9-1'), baseSha: 'base0' }),
    }))
    // Not in the tab's root folder, or anyone else's checkout: not at all.
    expect(r.tile('CHV-9-1')).toBeUndefined()
    expect(r.ticket().prs[0]!.flags.blocked).toMatch(/no worktree for CHV-9-1, after trying long paths, a short folder and the local base: .*Filename too long/)
    fail = false
    r.advance(5 * 60_000)
    await r.runner.pump()
    expect(r.ticket().prs[0]).toMatchObject({ worktree: path.resolve('/wt/CHV-9-1'), flags: expect.objectContaining({ blocked: null }) })
    expect(r.tile('CHV-9-1')!.cwd).toBe(path.resolve('/wt/CHV-9-1'))
  })

  it('tries the worktree again on Fresh context, before the fresh coder starts', async () => {
    let fail = true
    const r = await approvedWith(fakeGit({
      createWorktree: async () => (fail ? tooLong() : { path: path.resolve('/wt/CHV-9-1'), baseSha: 'base0' }),
    }))
    fail = false
    await r.runner.ticketAction({ ticket: 'CHV-9', action: 'fresh', pr: 1 })
    expect(r.ticket().prs[0]!.worktree).toBe(path.resolve('/wt/CHV-9-1'))
    expect(r.tile('CHV-9-1')!.cwd).toBe(path.resolve('/wt/CHV-9-1'))
  })

  it('lets a coder that made its own worktree say where it is, after the same checks', async () => {
    const hand = path.resolve('/hand/CHV-9-1')
    let ok = false
    const r = await approvedWith(fakeGit({
      adoptable: async (_repo: string, _branch: string, _from: string, at?: string) =>
        ok && at === hand ? { path: hand, head: 'h1', baseSha: 'b1' } : { error: `${at ?? 'nothing'} is not a worktree of ${ROOT} (git worktree list)` },
    }))
    // A coder from before this build, started with no worktree: what the hook says, and the way out.
    await r.store.update(r.ticket().id, (t) => { t.prs[0]!.worktree = null })
    const coder = r.tile('CHV-9-1')!
    expect(r.runner.gate(coder.id, 'Edit', { file_path: path.join(hand, 'db', 'orders.sql') })).toMatchObject({
      decision: 'deny', reason: expect.stringMatching(/no worktree yet.*call `use_worktree` with its path/s),
    })
    await expect(r.as('CHV-9-1')('use_worktree', { path: hand })).rejects.toThrow(/cannot take it as your worktree: .*is not a worktree of/)
    ok = true
    expect(await r.as('CHV-9-1')('use_worktree', { path: hand })).toMatch(/took .*CHV-9-1 as your worktree/)
    expect(r.ticket().prs[0]).toMatchObject({ worktree: hand, headSha: 'h1' })
    expect(r.runner.gate(coder.id, 'Edit', { file_path: path.join(hand, 'db', 'orders.sql') })).toMatchObject({ decision: 'allow' })
  })

  it('keeps a lane local when its repo has no remote, without asking anyone, and pushes it once there is one', async () => {
    let origin: string | null = null
    const pushed: unknown[] = []
    const opened: unknown[] = []
    const r = await approvedWith(fakeGit({
      originUrl: async () => origin,
      pushBranch: async (...a: unknown[]) => { pushed.push(a); return null },
    }), { ...plan, prs: [plan.prs[0]!], interfaces: [] }, {
      pr: async () => null, open: async (o) => { opened.push(o); return { url: 'https://bitbucket.org/matogen/api/pull-requests/9' } },
    })
    await r.store.update(r.ticket().id, (t) => {
      Object.assign(t.prs[0]!, { status: 'review-clean', work: 'idle', headSha: 'a1' })
      t.phase = 'integrating'
      t.integration['api'] = { status: 'passing', base: 'b0', tips: { 1: 'a1' }, sha: 'm1', conflict: null, evidence: 'ok' }
    })
    await r.runner.run(r.ticket().id, { type: 'tick' })
    await new Promise((res) => setTimeout(res, 50))
    expect(pushed).toEqual([])
    expect(r.ticket().prs[0]).toMatchObject({ status: 'review-clean', localOnly: true, pushAllowed: false, flags: expect.objectContaining({ blocked: null }) })
    expect(r.runner.ticketViews()[0]!.repos[0]!.prs[0]).toMatchObject({ localOnly: true })
    expect(cardsFor(r.ticket()).filter((c) => c.kind === 'blocked')).toEqual([])
    // Ticks after it push nothing either.
    await r.runner.run(r.ticket().id, { type: 'tick' })
    expect(pushed).toEqual([])
    origin = 'git@bitbucket.org:matogen/api.git'
    r.advance(31_000)
    await r.runner.pump()
    await new Promise((res) => setTimeout(res, 50))
    expect(pushed).toEqual([[ROOT, 'a1', r.ticket().prs[0]!.branch, null]])
    expect(opened).toHaveLength(1)
    expect(r.ticket().prs[0]).toMatchObject({ status: 'pushed', localOnly: false })
  })

  it('names branches short: a long title is cut, so its worktree paths stay short too', async () => {
    const long = { ...plan, prs: [{ ...plan.prs[0]!, title: 'Scaffold the ipcamera collector with config and health checks' }, plan.prs[1]!] }
    const r = await approvedWith(fakeGit(), long)
    expect(r.ticket().prs[0]!.branch).toBe('feature/CHV-9-1-scaffold-the-ipcamera-co')
  })
})

describe('WorkflowRunner: a ticket\'s card dismissed from the orchestrator', () => {
  it('leaves only the inbox: the ticket, its cards and ticket_status are as they were', async () => {
    const r = await started()
    await r.as('CHV-9 planner')('submit_plan', { plan })
    const card = cardsFor(r.ticket()).find((c) => c.kind === 'plan')!
    expect(r.runner.cardItems().map((i) => i.id)).toContain(card.id)
    const before = JSON.parse(JSON.stringify(r.ticket()))
    const status = r.runner.ticketStatus('CHV-9')
    expect(await r.runner.dismiss(r.ticket().id, card.id)).toBeNull()
    expect(r.runner.cardItems().map((i) => i.id)).not.toContain(card.id)
    // Not approved, not anything: the same ticket, its plan card still its own.
    const { dismissed, ...after } = r.ticket()
    expect(dismissed).toEqual({ [card.id]: expect.any(String) })
    expect(after).toEqual(before)
    expect(r.ticket().phase).toBe('awaiting-approval')
    expect(cardsFor(r.ticket()).map((c) => c.id)).toContain(card.id)
    expect(r.runner.ticketStatus('CHV-9')).toBe(status)
    // The tab's tile carries on as before: nothing was typed into it.
    await r.flush()
    expect(r.tile('CHV-9 planner')!.typed.join('\n')).not.toMatch(/approved|cancel/i)
  })

  it('stays dismissed across a restart, until the card says something new', async () => {
    const r = await started()
    await r.as('CHV-9 planner')('submit_plan', { plan })
    const card = cardsFor(r.ticket()).find((c) => c.kind === 'plan')!
    await r.runner.dismiss(r.ticket().id, card.id)
    // A new daemon, reading the same tickets.json.
    const store = new TicketStore(path.join(r.dir, 'tickets.json'), path.join(r.dir, 'tickets'))
    await store.load()
    const again = new WorkflowRunner({
      store, settings: { get: () => r.settings }, git: fakeGit(), pm: r.pm, inbox: { list: () => [] }, quotaHigh: () => false,
      tileDir: path.join(r.dir, 'tiles'), url: 'http://127.0.0.1:7331', mcpScript: '/opt/tring/tring-mcp.js', node: '/usr/bin/node',
    })
    await again.load()
    expect(again.cardItems().map((i) => i.id)).not.toContain(card.id)
    // A new plan (version 2) is news: its card shows again.
    await store.update(store.list()[0]!.id, (t) => { t.plan = { ...t.plan!, version: 2, summary: 'two PRs, revised' } })
    expect(again.cardItems().some((i) => cardsFor(store.list()[0]!).find((c) => c.kind === 'plan')!.id === i.id)).toBe(true)
  })

  it('says so for a card that is gone already, and remembers nothing for it', async () => {
    const r = await started()
    expect(await r.runner.dismiss(r.ticket().id, 'no-such-card')).toMatch(/gone already/)
    expect(r.ticket().dismissed).toBeUndefined()
  })
})
