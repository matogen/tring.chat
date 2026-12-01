import { describe, it, expect } from 'vitest'
import type { Plan, PlannedPr, Ticket } from '@tring/shared/workflow'
import { advice } from './workflow-advice.ts'
import {
  cardsFor, checklist, IDLE_CLOSE_MS, prOf, step, STALL_MS, STUCK_MS, STUCK_REASON, type Command, type EngineEnv, type EngineEvent, type StepResult,
} from '../src/workflow/engine.ts'

const repos = [
  { id: 'api', root: '/src/api', baseBranch: 'develop' },
  { id: 'web', root: '/src/web', baseBranch: 'develop' },
]

const planned = (over: Partial<PlannedPr> & Pick<PlannedPr, 'index'>): PlannedPr => ({
  repo: 'api', below: null, title: `PR ${over.index}`, scope: 'small', owns: [`pr${over.index}/**`], uses: [],
  tests: { add: ['t.test.ts'], run: ['npm test'] }, acceptance: ['works'], ...over,
})

/** Schema -> API in `api`; a page in `web` that codes against the API. */
const ordersPlan = (): Plan => ({
  version: 1, summary: 'orders', shared: [], deployOrder: null, addRepos: [], docs: { none: 'internal' }, advice: advice(),
  prs: [
    planned({ index: 1, title: 'Orders table', owns: ['db/**'] }),
    planned({ index: 2, below: 1, title: 'Orders API', owns: ['src/routes/**'], uses: ['OrdersTable'] }),
    planned({ index: 3, repo: 'web', title: 'Orders page', owns: ['src/orders/**'], uses: ['OrdersApi'] }),
  ],
  interfaces: [
    { name: 'OrdersTable', owner: 1, contract: 'orders(id, total)' },
    { name: 'OrdersApi', owner: 2, contract: 'GET /orders' },
  ],
})

function ticket(maxAgents: number): Ticket {
  return {
    id: 't1', key: 'CHV-1', localKey: 'CHV-1', title: 'Orders', text: 'show orders', source: 'pasted', repos,
    projectId: 'p1', phase: 'planning', plan: null, prs: [], maxAgents, log: [], createdAt: 0,
    amendments: [], baseMoved: {}, planErrors: [],
    strategy: null, combinedPr: false, integrationCheck: true, integration: {}, combined: {}, followUps: [],
    interview: [], decisions: [],
  }
}

interface RigOptions {
  review?: boolean; restack?: 'offer' | 'auto'; maxAgents?: number; plan?: Plan; integration?: boolean
  defaultStrategy?: 'auto' | 'independent' | 'stacked' | 'single'; combinedPr?: boolean
  /** How long lanes hold still before their integration check; 0 (at once) by default. */
  settleMs?: number
  /** tring's pushes are left for the test to answer. */
  holdPushes?: boolean
  /** tring merges stacked PRs into their lane (off unless asked for here). */
  autoMerge?: boolean
  /** tring's merges are left for the test to answer. */
  holdMerges?: boolean
}

function rig(o: RigOptions = {}) {
  let now = 1_000
  let t = ticket(o.maxAgents ?? 4)
  let quotaHigh = false
  const pushes: Array<{ pr: number; sha: string; base: string }> = []
  const merges: Array<{ pr: number; target: string }> = []
  const env = (): EngineEnv => ({
    now, quotaHigh,
    settings: {
      requireFreshReview: o.review ?? true, autoRestack: o.restack ?? 'offer', integrationCheck: o.integration ?? true,
      defaultStrategy: o.defaultStrategy ?? 'auto', combinedPr: o.combinedPr ?? false, autoMerge: o.autoMerge ?? false,
    },
    repoIdForPath: (p) => p.split('/').pop()!,
    integrationSettleMs: o.settleMs ?? 0,
  })
  const branchHead = (branch: string): string => {
    const owner = t.prs.find((p) => p.branch === branch)
    return owner?.headSha ?? `base:${branch}`
  }
  const r = {
    get t() { return t },
    /** What tring pushed, in order. */
    pushes,
    /** What tring merged, in order. */
    merges,
    set quota(high: boolean) { quotaHigh = high },
    advance(ms: number) { now += ms },
    send(e: EngineEvent): StepResult {
      const res = step(t, e, env())
      t = res.ticket
      // The git layer answers each new worktree with where it is and what it sits on.
      // and tring's own pushes go through (each one can start the next one up the lane).
      const queue = [...res.commands]
      for (let c = queue.shift(); c; c = queue.shift()) {
        if (c.do === 'createWorktree') {
          t = step(t, { type: 'worktree', pr: c.pr, path: `/wt/${c.pr}`, baseSha: branchHead(c.from) }, env()).ticket
        }
        if (c.do === 'pushLane' && !o.holdPushes) {
          pushes.push({ pr: c.pr, sha: c.sha, base: c.base })
          const next = step(t, { type: 'lanePushed', pr: c.pr, sha: c.sha, url: `https://bitbucket.org/acme/api/pull-requests/${c.pr}` }, env())
          t = next.ticket
          queue.push(...next.commands)
        }
        if (c.do === 'mergeLane' && !o.holdMerges) {
          merges.push({ pr: c.pr, target: c.target })
          const next = step(t, { type: 'laneMerged', pr: c.pr, into: c.into, head: c.into !== null ? `m-${c.target}` : null }, env())
          t = next.ticket
          queue.push(...next.commands)
        }
        if (c.do === 'prepareCombined' && !o.holdPushes) {
          const next = step(t, { type: 'combinedReady', repo: c.repo }, env())
          t = next.ticket
          queue.push(...next.commands)
        }
        if (c.do === 'pushCombined' && !o.holdPushes) {
          pushes.push({ pr: 0, sha: c.sha, base: `${c.repo}${c.expect ? ` over ${c.expect}` : ''}` })
          const next = step(t, { type: 'combinedPushed', repo: c.repo, sha: c.sha, url: `https://bitbucket.org/acme/${c.repo}/pull-requests/1` }, env())
          t = next.ticket
          queue.push(...next.commands)
        }
      }
      return res
    },
    card(kind: string, pr?: number) {
      return cardsFor(t).find((c) => c.kind === kind && (pr === undefined || c.prIndex === pr))
    },
    click(kind: string, action: string, opts: { pr?: number; text?: string; value?: number | string } = {}): StepResult {
      const c = r.card(kind, opts.pr)
      if (!c) throw new Error(`no ${kind} card${opts.pr ? ` for PR ${opts.pr}` : ''}`)
      return r.send({ type: 'action', cardId: c.id, action, ...(opts.text ? { text: opts.text } : {}), ...(opts.value !== undefined ? { value: opts.value } : {}) })
    },
    pr: (i: number) => prOf(t, i)!,
    approve(plan = o.plan ?? ordersPlan(), strategy?: string): StepResult {
      r.send({ type: 'start' })
      r.send({ type: 'planSubmitted', plan })
      return r.click('plan', 'approve', strategy ? { value: strategy } : {})
    },
    pass(i: number, sha: string): StepResult {
      return r.send({ type: 'report', pr: i, kind: 'tests_passing', sha, evidence: '12 passed', git: { head: sha, clean: true } })
    },
    /** A finding without a `proof` key gets one: the reviewer showed it. */
    review(i: number, findings: Array<{ severity: 'high' | 'medium' | 'low' | 'nit'; file?: string; summary: string; proof?: string | null; preExisting?: boolean }> = [], testsPassed = true): StepResult {
      const p = r.pr(i)
      return r.send({
        type: 'review', pr: i, testsPassed, evidence: testsPassed ? 'ok' : '1 failed',
        range: { base: p.baseSha ?? '', head: p.headSha ?? '' },
        findings: findings.map((f) => ({
          severity: f.severity, file: f.file ?? null, line: null, summary: f.summary,
          proof: 'proof' in f ? f.proof ?? null : 'npm test: 1 failed', preExisting: f.preExisting ?? false,
        })),
      })
    },
    /** The runner's side of a running integration check: merged as m-<repo>, then the integrator's verdict. */
    integrate(repo: string, status: 'passing' | 'failing' = 'passing', evidence = 'all 40 pass'): StepResult {
      if (t.integration[repo]?.status !== 'running') throw new Error(`no integration check running in ${repo}`)
      r.send({ type: 'integration', repo, result: { status: 'merged', sha: `m-${repo}`, base: 'b0' } })
      return r.send({ type: 'integration', repo, result: { status, sha: `m-${repo}`, evidence } })
    },
    /** Interface, tests, a clean review: the PR is review-clean at `sha`. */
    clean(i: number, sha: string) {
      r.send({ type: 'report', pr: i, kind: 'interface_ready' })
      r.pass(i, sha)
      if (r.pr(i).reviewing) r.review(i)
    },
  }
  return r
}

const kinds = (cs: Command[]): string[] => cs.map((c) => c.do)
const jobs = (cs: Command[]) => cs.flatMap((c) => (c.do === 'work' ? [{ pr: c.pr, job: c.job.kind }] : []))

describe('stack engine: planning', () => {
  it('starts with the planner', () => {
    const r = rig()
    expect(kinds(r.send({ type: 'start' }).commands)).toEqual(['startPlanner'])
  })

  it('keeps a bad plan\'s problems for submit_plan to answer with, queues nothing for the tile, and shows the user nothing', () => {
    const r = rig()
    r.send({ type: 'start' })
    const res = r.send({ type: 'planSubmitted', plan: { ...ordersPlan(), prs: [] } })
    expect(res.commands).toEqual([])
    expect(r.t.planErrors).toEqual([expect.stringMatching(/1 to 16 PRs/)])
    expect(r.t.phase).toBe('planning')
    expect(r.card('plan')).toBeUndefined()
  })

  it('puts a good plan on a card to approve, change or cancel, with the agents slider', () => {
    const r = rig()
    r.send({ type: 'start' })
    r.send({ type: 'planSubmitted', plan: ordersPlan() })
    expect(r.t.phase).toBe('awaiting-approval')
    expect(r.card('plan')!.actions.map((a) => a.id)).toEqual(['approve', 'revise', 'cancel', 'agents'])
    expect(r.card('plan')!.body).toContain('CHV-1-2 Orders API')
  })

  it('shows the planner\'s recommended strategy and its reasons on the plan card', () => {
    const r = rig()
    r.send({ type: 'start' })
    r.send({ type: 'planSubmitted', plan: ordersPlan() })
    const body = r.card('plan')!.body
    expect(body).toMatch(/Recommended: stacked PRs/)
    expect(body).toContain('coupling: the API reads the table')
    expect(body).toContain('Single PR: One PR with two commits, table then API.')
  })

  it('offers all three strategies with one Approve, marking the planner\'s pick and what would need a re-plan', () => {
    const r = rig()
    r.send({ type: 'start' })
    r.send({ type: 'planSubmitted', plan: ordersPlan() })
    const approve = r.card('plan')!.actions.find((a) => a.id === 'approve')!
    expect(approve.label).toBe('Approve plan')
    expect(approve.choices!.map((c) => [c.value, c.label, !!c.recommended, c.misfit])).toEqual([
      ['independent', 'Independent PRs', false, expect.stringMatching(/PR 2 sits on PR 1/)],
      ['stacked', 'Stacked PRs', true, null],
      ['single', 'Single PR', false, null],
    ])
    expect(approve.choices![2]!.note).toBe('One PR with two commits, table then API.')
    expect(approve.selected).toBe('stacked')
    expect(approve.option).toEqual({ id: 'combined', label: 'Final combined PR', for: 'independent', checked: false })
  })

  it('pre-selects the default from Settings, or the planner\'s pick under Auto, and keeps the user\'s pick across a re-plan', () => {
    const pick = (o: RigOptions) => {
      const r = rig(o)
      r.send({ type: 'start' })
      r.send({ type: 'planSubmitted', plan: ordersPlan() })
      return r
    }
    expect(pick({}).card('plan')!.actions[0]!.selected).toBe('stacked')
    const single = pick({ defaultStrategy: 'single', combinedPr: true })
    expect(single.card('plan')!.actions[0]).toMatchObject({ selected: 'single', option: expect.objectContaining({ checked: true }) })
    // The user picks independent, which needs a re-plan: the next plan comes back with it still picked.
    single.click('plan', 'approve', { value: 'independent:combined' })
    single.send({ type: 'planSubmitted', plan: { ...ordersPlan(), prs: ordersPlan().prs.map((p) => ({ ...p, below: null, uses: [] })), interfaces: [] } })
    expect(single.card('plan')!.actions[0]).toMatchObject({ selected: 'independent', choices: expect.arrayContaining([expect.objectContaining({ value: 'independent', misfit: null })]) })
  })

  it('approves with the pre-selected strategy when none is sent', () => {
    const r = rig({ defaultStrategy: 'single' })
    r.approve()
    expect(r.t.strategy).toBe('single')
  })

  it('asks the planner for changes in the user\'s words, which a change needs', () => {
    const r = rig()
    r.send({ type: 'start' })
    r.send({ type: 'planSubmitted', plan: ordersPlan() })
    expect(r.click('plan', 'revise').notice).toMatch(/needs a reason/)
    const res = r.click('plan', 'revise', { text: 'split the API in two' })
    expect(res.commands).toEqual([{ do: 'notePlanner', note: { kind: 'revise', text: 'split the API in two' } }])
    expect(r.t.phase).toBe('planning')
    r.send({ type: 'planSubmitted', plan: ordersPlan() })
    expect(r.card('plan')!.id).toMatch(/:plan:v2$/)
  })

  it('on approval closes the planner and starts only the PRs nothing holds back', () => {
    const r = rig()
    const res = r.approve()
    expect(r.t.phase).toBe('building')
    expect(res.commands).toEqual([
      { do: 'closePlanner' },
      { do: 'createWorktree', pr: 1, repo: 'api', branch: 'feature/CHV-1-1-orders-table', from: 'origin/develop' },
      { do: 'work', pr: 1, job: { kind: 'code' }, newTile: true },
    ])
    expect([r.pr(1).status, r.pr(2).status, r.pr(3).status]).toEqual(['coding', 'planned', 'planned'])
    expect(r.pr(1)).toMatchObject({ worktree: '/wt/1', baseSha: 'base:origin/develop' })
  })

  it('refuses a button that is no longer current, without changing anything', () => {
    const r = rig()
    r.send({ type: 'start' })
    r.send({ type: 'planSubmitted', plan: ordersPlan() })
    const card = r.card('plan')!
    r.send({ type: 'action', cardId: card.id, action: 'approve' })
    const before = r.t
    const again = r.send({ type: 'action', cardId: card.id, action: 'approve' })
    expect(again.notice).toMatch(/no longer current/)
    expect(again.commands).toEqual([])
    expect(r.t).toBe(before)
  })
})

describe('stack engine: who starts when', () => {
  it('starts a PR once the PRs it waits on have their interfaces, branched from the one below', () => {
    const r = rig()
    r.approve()
    const second = r.send({ type: 'report', pr: 1, kind: 'interface_ready' })
    expect(second.commands).toContainEqual({ do: 'createWorktree', pr: 2, repo: 'api', branch: 'feature/CHV-1-2-orders-api', from: 'feature/CHV-1-1-orders-table' })
    expect(r.pr(3).status).toBe('planned')
    const third = r.send({ type: 'report', pr: 2, kind: 'interface_ready' })
    expect(jobs(third.commands)).toEqual([{ pr: 3, job: 'code' }])
    expect(third.commands).toContainEqual(expect.objectContaining({ do: 'createWorktree', pr: 3, from: 'origin/develop' }))
  })

  it('runs no more agents than the ticket allows, and starts the next as one finishes', () => {
    const plan = { ...ordersPlan(), interfaces: [], prs: [1, 2, 3, 4, 5, 6].map((i) => planned({ index: i })) }
    const r = rig({ review: false, plan })
    expect(jobs(r.approve().commands).map((j) => j.pr)).toEqual([1, 2, 3, 4])
    expect(jobs(r.pass(2, 'a2').commands)).toEqual([{ pr: 5, job: 'code' }])
  })

  it('puts a waiting reviewer before a new coder', () => {
    const plan = { ...ordersPlan(), interfaces: [], prs: [1, 2, 3, 4, 5].map((i) => planned({ index: i })) }
    const r = rig({ plan })
    r.approve()
    const res = r.pass(1, 'a1')
    expect(kinds(res.commands)).toEqual(['review'])
    expect(r.pr(5).status).toBe('planned')
  })

  it('starts no new agent while usage is over the quota guard, and catches up after', () => {
    const r = rig()
    r.quota = true
    expect(jobs(r.approve().commands)).toEqual([])
    r.quota = false
    expect(jobs(r.send({ type: 'tick' }).commands)).toEqual([{ pr: 1, job: 'code' }])
  })

  it('takes the agents slider from 4 to 16, on the feature card', () => {
    const r = rig()
    r.approve()
    r.click('feature', 'agents', { value: 30 })
    expect(r.t.maxAgents).toBe(16)
    r.click('feature', 'agents', { value: 1 })
    expect(r.t.maxAgents).toBe(4)
  })

  it('starts nothing for a paused PR until it is resumed', () => {
    const r = rig()
    r.approve()
    r.send({ type: 'blocked', pr: 1, reason: 'need a decision' })
    r.click('blocked', 'pause', { pr: 1 })
    expect(r.pr(1).paused).toBe(true)
    r.click('feature', 'resume:1')
    expect(r.pr(1).paused).toBe(false)
  })
})

describe('stack engine: tests and the fresh review gate', () => {
  it('refuses a report on a dirty worktree or on a commit that is not HEAD', () => {
    const r = rig()
    r.approve()
    const dirty = r.send({ type: 'report', pr: 1, kind: 'tests_passing', sha: 'a1', evidence: 'ok', git: { head: 'a1', clean: false } })
    expect(dirty.commands).toEqual([{ do: 'note', pr: 1, note: { kind: 'rejected', why: expect.stringMatching(/uncommitted/) } }])
    const stale = r.send({ type: 'report', pr: 1, kind: 'tests_passing', sha: 'a1', evidence: 'ok', git: { head: 'b2', clean: true } })
    expect(stale.commands[0]).toMatchObject({ note: { kind: 'rejected', why: expect.stringMatching(/HEAD is b2/) } })
    expect(r.pr(1).status).toBe('coding')
  })

  it('sends passing work to a fresh reviewer, on exactly the range it sits on', () => {
    const r = rig()
    r.approve()
    const res = r.pass(1, 'a1')
    expect(res.commands).toContainEqual({ do: 'review', pr: 1, round: 1, range: { base: 'base:origin/develop', head: 'a1' }, recheck: [] })
    // Passing tests make PR 1's interface available, so PR 2 starts on it too.
    expect(jobs(res.commands)).toEqual([{ pr: 2, job: 'code' }])
    expect(r.pr(1)).toMatchObject({ status: 'in-review', reviewing: true, work: 'idle' })
  })

  it('holds the PR on high and medium findings only, each a card of its own', () => {
    const r = rig()
    r.approve()
    r.pass(1, 'a1')
    r.review(1, [{ severity: 'high', file: 'db/x.sql', summary: 'no index' }, { severity: 'nit', summary: 'naming' }])
    expect(r.pr(1).status).toBe('in-review')
    const findings = cardsFor(r.t).filter((c) => c.kind === 'finding')
    expect(findings.map((c) => c.body)).toEqual(['no index\n\nProof: npm test: 1 failed'])
    expect(findings[0]!.actions.map((a) => a.id)).toEqual(['fix', 'skip'])
    expect(r.card('review', 1)!.actions.map((a) => a.id)).toEqual(['fix-all'])
    expect(r.card('push', 1)).toBeUndefined()
  })

  it('holds the PR only on a finding the reviewer showed, and never on one already on the base', () => {
    const r = rig()
    r.approve()
    r.pass(1, 'a1')
    r.review(1, [
      { severity: 'high', summary: 'might race', proof: null },
      { severity: 'medium', file: 'db/legacy.sql', summary: 'the old index is missing', preExisting: true },
    ])
    expect(r.pr(1).status).toBe('review-clean')
    expect(r.pr(1).review!.findings.map((f) => [f.summary, f.holds])).toEqual([['might race', false], ['the old index is missing', false]])
    expect(r.t.followUps).toEqual([{ pr: 1, summary: 'db/legacy.sql: the old index is missing' }])
    expect(r.card('feature')!.body).toMatch(/Follow-ups[\s\S]*CHV-1-1: db\/legacy.sql: the old index is missing/)
  })

  it('needs a reason to skip, and is clean once every held finding is skipped', () => {
    const r = rig()
    r.approve()
    r.pass(1, 'a1')
    r.review(1, [{ severity: 'medium', summary: 'magic number' }])
    expect(r.click('finding', 'skip', { pr: 1 }).notice).toMatch(/needs a reason/)
    r.click('finding', 'skip', { pr: 1, text: 'it is the spec value' })
    expect(r.pr(1).status).toBe('review-clean')
  })

  it('sends Fix to the coder, then has a new reviewer re-check what was fixed', () => {
    const r = rig()
    r.approve()
    r.pass(1, 'a1')
    r.review(1, [{ severity: 'high', summary: 'no index' }])
    const fix = r.click('finding', 'fix', { pr: 1 })
    expect(fix.commands).toEqual([{ do: 'work', pr: 1, newTile: true, job: { kind: 'fix', findings: [expect.objectContaining({ summary: 'no index', resolution: 'fix-requested' })] } }])
    const id = r.pr(1).review!.findings[0]!.id
    r.send({ type: 'headMoved', pr: 1, sha: 'a2' })
    const recheck = r.send({ type: 'resolveFinding', pr: 1, finding: id, outcome: 'fixed', note: 'added the index' })
    expect(recheck.commands).toEqual([{ do: 'review', pr: 1, round: 2, range: { base: 'base:origin/develop', head: 'a2' }, recheck: [expect.objectContaining({ id, resolution: 'fixed' })] }])
    r.review(1)
    expect(r.pr(1).status).toBe('review-clean')
    expect(r.pr(1).review!.findings[0]!.resolution).toBe('verified')
  })

  it('lets the coder decline a finding with its reason, for the next reviewer to weigh', () => {
    const r = rig()
    r.approve()
    r.pass(1, 'a1')
    r.review(1, [{ severity: 'medium', summary: 'unused import' }])
    r.click('finding', 'fix', { pr: 1 })
    const id = r.pr(1).review!.findings[0]!.id
    const res = r.send({ type: 'resolveFinding', pr: 1, finding: id, outcome: 'declined', note: 'it is used by the generated code' })
    expect(res.commands[0]).toMatchObject({ do: 'review', recheck: [{ resolution: { declined: 'it is used by the generated code' } }] })
  })

  it('counts the reviewer\'s own failing test run as a high finding', () => {
    const r = rig()
    r.approve()
    r.pass(1, 'a1')
    r.review(1, [], false)
    expect(r.pr(1).review!.findings).toEqual([expect.objectContaining({ severity: 'high', holds: true, summary: expect.stringMatching(/tests fail/) })])
  })

  it('goes straight to review-clean when fresh reviews are switched off', () => {
    const r = rig({ review: false })
    r.approve()
    const res = r.pass(1, 'a1')
    expect(kinds(res.commands)).not.toContain('review')
    expect(r.pr(1).status).toBe('review-clean')
  })

  it('calls a PR stuck after three review rounds that each bring new held findings', () => {
    const r = rig()
    r.approve()
    r.pass(1, 'a1')
    for (let round = 1; round <= 3; round++) {
      r.review(1, [{ severity: 'high', summary: `problem ${round}` }])
      if (round < 3) {
        r.click('review', 'fix-all', { pr: 1 })
        const f = r.pr(1).review!.findings.find((x) => x.resolution === 'fix-requested')!
        r.send({ type: 'resolveFinding', pr: 1, finding: f.id, outcome: 'fixed', note: 'done' })
      }
    }
    expect(r.card('blocked', 1)!.body).toMatch(/3 review rounds/)
  })

  it('routes a finding in another PR\'s file to that PR, holding both until it is fixed', () => {
    const r = rig()
    r.approve()
    r.clean(1, 'a1')
    r.pass(2, 'b1')
    r.review(2, [{ severity: 'high', file: 'db/orders.sql', summary: 'the API needs a total column' }])
    const f = r.pr(2).review!.findings[0]!
    expect(f.routedTo).toBe(1)
    expect(jobs(r.click('finding', 'fix', { pr: 2 }).commands)).toEqual([{ pr: 1, job: 'fix' }])
    expect(r.send({ type: 'resolveFinding', pr: 2, finding: f.id, outcome: 'fixed', note: 'x' }).notice).toMatch(/is for PR 1/)
    const res = r.send({ type: 'resolveFinding', pr: 1, finding: f.id, outcome: 'fixed', note: 'added total' })
    expect(res.commands).toContainEqual(expect.objectContaining({ do: 'review', pr: 2, round: 2 }))
  })
})

describe('stack engine: restacks', () => {
  /** PR 1's interface is ready (so PR 2 is coding on it), and PR 1's agent is between jobs. */
  function stacked(o: RigOptions = {}) {
    const r = rig(o)
    r.approve()
    r.send({ type: 'report', pr: 1, kind: 'interface_ready' })
    r.pr(1).work = 'idle'
    return r
  }

  it('flags the PR above when the one below moves, tells it, and offers the restack', () => {
    const r = stacked()
    const base = r.pr(2).baseSha!
    const res = r.send({ type: 'headMoved', pr: 1, sha: 'a9' })
    expect(res.commands).toEqual([{ do: 'note', pr: 2, note: { kind: 'lowerMoved', lower: 1, from: base, to: 'a9' } }])
    expect(r.pr(2).flags.needsRestack).toBe(true)
    expect(r.card('restack', 2)!.actions.map((a) => a.id)).toEqual(['restack', 'later'])
  })

  it('rebases onto the new head from the old one, and records where it now sits', () => {
    const r = stacked()
    const old = r.pr(2).baseSha!
    r.send({ type: 'headMoved', pr: 1, sha: 'a9' })
    r.pr(2).work = 'idle' // between jobs
    const res = r.click('restack', 'restack', { pr: 2 })
    expect(res.commands).toContainEqual({ do: 'work', pr: 2, newTile: true, job: { kind: 'restack', onto: 'feature/CHV-1-1-orders-table', from: old, retarget: null } })
    r.send({ type: 'report', pr: 2, kind: 'restacked', sha: 'b9', evidence: 'ok', git: { head: 'b9', clean: true, diffChanged: false } })
    expect(r.pr(2)).toMatchObject({ baseSha: 'a9', headSha: 'b9', restack: null, flags: expect.objectContaining({ needsRestack: false }) })
  })

  it('carries an approved restack up the lane, one PR at a time', () => {
    const plan = ordersPlan()
    plan.prs.push(planned({ index: 4, below: 2, title: 'Orders export', owns: ['src/export/**'] }))
    const r = stacked({ plan })
    r.send({ type: 'report', pr: 2, kind: 'interface_ready' })
    r.send({ type: 'headMoved', pr: 1, sha: 'a9' })
    r.pr(2).work = 'idle' // between jobs
    r.click('restack', 'restack', { pr: 2 })
    const up = r.send({ type: 'report', pr: 2, kind: 'restacked', sha: 'b9', evidence: 'ok', git: { head: 'b9', clean: true } })
    expect(r.pr(4).restack).toMatchObject({ approved: true })
    expect(r.card('restack', 4)).toBeUndefined()
    expect(up.commands).toContainEqual(expect.objectContaining({ do: 'note', pr: 4, note: expect.objectContaining({ kind: 'lowerMoved' }) }))
  })

  it('restacks without asking when the setting says so', () => {
    const r = stacked({ restack: 'auto' })
    r.pr(2).work = 'idle' // between jobs
    const res = r.send({ type: 'headMoved', pr: 1, sha: 'a9' })
    expect(jobs(res.commands)).toEqual([{ pr: 2, job: 'restack' }])
    expect(r.card('restack', 2)).toBeUndefined()
  })

  it('keeps a review across a restack that left the PR\'s own diff alone, and drops it otherwise', () => {
    for (const changed of [false, true]) {
      const r = stacked({ restack: 'auto' })
      r.clean(2, 'b1')
      expect(r.pr(2).status).toBe('review-clean')
      r.send({ type: 'headMoved', pr: 1, sha: 'a9' })
      r.send({ type: 'report', pr: 2, kind: 'restacked', sha: 'b9', evidence: 'ok', git: { head: 'b9', clean: true, diffChanged: changed } })
      expect(r.pr(2).status).toBe(changed ? 'in-review' : 'review-clean')
    }
  })

  it('reviews only what a rebase changed in a clean PR, keeping its review, not the whole PR again', () => {
    const r = stacked({ restack: 'auto' })
    r.clean(2, 'b1')
    const before = { base: r.pr(2).baseSha!, head: 'b1' }
    r.send({ type: 'headMoved', pr: 1, sha: 'a9' })
    const res = r.send({ type: 'report', pr: 2, kind: 'restacked', sha: 'b9', evidence: 'ok', git: { head: 'b9', clean: true, diffChanged: true } })
    expect(res.commands).toContainEqual(expect.objectContaining({
      do: 'review', pr: 2, round: 2, restack: { before, after: { base: 'a9', head: 'b9' } },
    }))
    expect(r.pr(2).review?.round).toBe(1)
    r.review(2)
    expect(r.pr(2)).toMatchObject({ status: 'review-clean', restackReview: null, review: expect.objectContaining({ round: 2 }) })
  })

  it('compares a rebased PR with its head from before the rebase, though the head watcher saw the new one first (CHV-2864-14)', () => {
    const r = stacked({ restack: 'auto' })
    r.clean(2, 'b1')
    const before = { base: r.pr(2).baseSha!, head: 'b1' }
    r.send({ type: 'headMoved', pr: 1, sha: 'a9' })
    expect(r.pr(2)).toMatchObject({ work: 'restacking', restack: expect.objectContaining({ head: 'b1' }) })
    // The rebase lands; the watcher reports the new head before the agent reports.
    r.send({ type: 'headMoved', pr: 2, sha: 'b9' })
    const res = r.send({ type: 'report', pr: 2, kind: 'restacked', sha: 'b9', evidence: 'ok', git: { head: 'b9', clean: true, diffChanged: true } })
    expect(res.commands).toContainEqual(expect.objectContaining({ do: 'review', restack: { before, after: { base: 'a9', head: 'b9' } } }))
  })

  it('holds nothing when a reviewer could not run the tests at all, and says so', () => {
    const r = rig()
    r.approve()
    r.send({ type: 'report', pr: 1, kind: 'interface_ready' })
    r.pass(1, 'a1')
    const p = r.pr(1)
    r.send({ type: 'review', pr: 1, findings: [], testsPassed: false, testsRan: false, evidence: 'ng test needs a tsconfig this read-only tile cannot write', range: { base: p.baseSha ?? '', head: 'a1' } })
    expect(r.pr(1).status).toBe('review-clean')
    expect(r.pr(1).review!.findings).toEqual([expect.objectContaining({ id: '1.1.tests', severity: 'low', holds: false, summary: expect.stringMatching(/could not run the PR's tests/) })])
  })

  it('restacks a lane onto the PR below once its agent is done with it, not after every commit', () => {
    const r = rig({ restack: 'auto' })
    r.approve()
    r.send({ type: 'report', pr: 1, kind: 'interface_ready' })
    r.pr(2).work = 'idle' // between jobs
    // PR 1 is still coding: its head moves twice, and nothing is rebased onto it yet.
    expect(jobs(r.send({ type: 'headMoved', pr: 1, sha: 'a2' }).commands)).toEqual([])
    expect(jobs(r.send({ type: 'headMoved', pr: 1, sha: 'a3' }).commands)).toEqual([])
    expect(r.pr(2).restack).toMatchObject({ approved: true })
    // Done: one restack, onto where it ended up.
    expect(jobs(r.pass(1, 'a3').commands)).toContainEqual({ pr: 2, job: 'restack' })
  })

  it('puts a restack off for a few minutes with Later, then does it by itself', () => {
    const r = stacked()
    r.pr(2).work = 'idle' // between jobs
    r.send({ type: 'headMoved', pr: 1, sha: 'a9' })
    r.click('restack', 'later', { pr: 2 })
    expect(r.card('restack', 2)).toBeUndefined()
    expect(jobs(r.send({ type: 'tick' }).commands)).toEqual([])
    r.advance(STALL_MS + 1)
    expect(jobs(r.send({ type: 'tick' }).commands)).toEqual([{ pr: 2, job: 'restack' }])
    expect(r.t.log.map((l) => l.text)).toContain('restacking CHV-1-2: it was put off with Later')
  })

})

describe('stack engine: when things go wrong', () => {
  it('holds everything waiting on a failing PR at review, and lets it go once it passes', () => {
    const r = rig()
    r.approve()
    r.send({ type: 'report', pr: 1, kind: 'interface_ready' })
    r.send({ type: 'report', pr: 1, kind: 'tests_failing', evidence: '2 failed' })
    expect(r.pr(2).flags.baseFailing).toBe(true)
    expect(kinds(r.pass(2, 'b1').commands)).not.toContain('review')
    const res = r.pass(1, 'a1')
    expect(r.pr(2).flags.baseFailing).toBe(false)
    expect(res.commands.filter((c) => c.do === 'review').map((c) => (c as { pr: number }).pr)).toEqual([1, 2])
  })

  it('puts a blocked PR on a card: answer it, give it a fresh context, or pause it; never a nudge', () => {
    const r = rig()
    r.approve()
    r.send({ type: 'blocked', pr: 1, reason: 'conflict in src/app.ts, which PR 2 owns' })
    expect(r.card('blocked', 1)!.body).toMatch(/conflict/)
    expect(r.card('blocked', 1)!.actions.map((a) => a.id)).toEqual(['answer', 'fresh', 'pause'])
    expect(r.click('blocked', 'nudge', { pr: 1 }).notice).toMatch(/no longer current/)
    expect(r.click('blocked', 'fresh', { pr: 1 }).commands).toContainEqual({ do: 'freshCoder', pr: 1 })
  })

  it('shows an agent\'s blocked as a question to answer, and tring\'s own stall as stuck', () => {
    const r = rig()
    r.approve()
    r.send({ type: 'blocked', pr: 1, reason: 'Soft delete or hard delete?' })
    const asked = r.card('blocked', 1)!
    expect(asked.title).toMatch(/needs you$/)
    expect(asked.actions.find((a) => a.primary)!.id).toBe('answer')
    expect(r.click('blocked', 'answer', { pr: 1 }).notice).toMatch(/needs a reason/)
    const res = r.click('blocked', 'answer', { pr: 1, text: 'soft' })
    expect(res.commands).toContainEqual({ do: 'note', pr: 1, note: { kind: 'tell', text: 'soft' } })
    expect(r.pr(1)).toMatchObject({ work: 'coding', flags: expect.objectContaining({ blocked: null }) })
    // Back at work, so the stuck check watches it again: tring nudges, then a fresh agent, then the card.
    for (let i = 0; i < 3; i++) { r.advance(STUCK_MS + 1000); r.send({ type: 'tick' }) }
    expect(r.card('blocked', 1)).toBeUndefined()
    r.advance(STUCK_MS + 1000)
    r.send({ type: 'tick' })
    const stuck = r.card('blocked', 1)!
    expect(stuck.title).toMatch(/is stuck$/)
    expect(stuck.actions.find((a) => a.primary)!.id).toBe('fresh')
  })

  it('leaves a paused PR alone: no stuck card, no reopening on a restart, and a stale stall goes (CHV-2864-3)', () => {
    const r = rig()
    r.approve()
    r.send({ type: 'blocked', pr: 1, reason: 'x' })
    r.click('blocked', 'pause', { pr: 1 })
    r.advance(STUCK_MS + 1000)
    r.send({ type: 'tick' })
    expect(r.card('blocked', 1)).toBeUndefined()
    expect(r.pr(1).flags.blocked).toBeNull()
    // Flagged stuck by a build that watched paused PRs: the next tick or restart clears it, and nothing is reopened.
    r.t.prs[0]!.flags.blocked = STUCK_REASON
    r.send({ type: 'resumed' })
    expect(r.card('blocked', 1)).toBeUndefined()
    expect(r.t.log.map((l) => l.text)).not.toContain('restarted: reopened its agent')
    r.t.prs[0]!.flags.blocked = STUCK_REASON
    r.send({ type: 'tick' })
    expect(r.pr(1).flags.blocked).toBeNull()
    expect(r.t.log.filter((l) => l.text === STUCK_REASON)).toEqual([])
  })

  it('takes a PR whose findings all went elsewhere off fixing', () => {
    const r = rig()
    r.approve()
    r.t.prs[0]!.work = 'fixing'
    r.send({ type: 'tick' })
    expect(r.pr(1).work).toBe('idle')
  })

  it('nudges a quiet coder itself, twice, then gives it a fresh agent, and only then asks the user', () => {
    const r = rig()
    r.approve()
    r.advance(STUCK_MS - 1000)
    expect(r.send({ type: 'tick' }).commands).toEqual([])
    r.send({ type: 'activity', pr: 1 })
    const quiet = () => { r.advance(STUCK_MS + 1000); return r.send({ type: 'tick' }).commands.filter((c) => 'pr' in c && c.pr === 1) }
    expect(quiet()).toEqual([{ do: 'note', pr: 1, note: { kind: 'nudge' } }])
    expect(r.card('blocked', 1)).toBeUndefined()
    // Not before another ten quiet minutes.
    r.advance(60_000)
    expect(r.send({ type: 'tick' }).commands).toEqual([])
    expect(quiet()).toEqual([{ do: 'note', pr: 1, note: { kind: 'nudge' } }])
    expect(quiet()).toEqual([{ do: 'freshCoder', pr: 1 }])
    expect(r.card('blocked', 1)).toBeUndefined()
    expect(quiet()).toEqual([])
    expect(r.card('blocked', 1)!.body).toBe('no activity for 10 minutes, after tring nudged it 2 times and started a fresh agent')
    expect(r.t.log.filter((l) => l.text.startsWith('no activity')).map((l) => l.text)).toEqual([
      'no activity for 10 minutes: nudged it', 'no activity for 10 minutes: nudged it',
      'no activity for 10 minutes after 2 nudges: started a fresh agent',
      'no activity for 10 minutes, after tring nudged it 2 times and started a fresh agent',
    ])
  })

  it('starts the nudges afresh for each piece of work, and sends a fresh agent its fix again', () => {
    const r = rig()
    r.approve()
    const quiet = () => { r.advance(STUCK_MS + 1000); return r.send({ type: 'tick' }).commands }
    quiet(); quiet()
    // Its work moved on (a fix): two more nudges before a fresh agent.
    r.t.prs[0]!.status = 'in-review'
    r.t.prs[0]!.work = 'fixing'
    r.t.prs[0]!.review = { round: 1, reviewer: null, range: { base: 'a', head: 'b' }, findings: [
      { id: '1.1.1', severity: 'high', file: 'db/x.sql', line: 1, summary: 's', proof: 'p', holds: true, resolution: 'fix-requested', preExisting: false } as never,
    ] }
    expect(quiet().filter((c) => c.do === 'note')).toHaveLength(1)
    quiet()
    const fresh = quiet()
    expect(fresh[0]).toEqual({ do: 'freshCoder', pr: 1 })
    expect(fresh).toContainEqual(expect.objectContaining({ do: 'work', pr: 1, job: expect.objectContaining({ kind: 'fix' }) }))
  })
})

describe('stack engine: lanes, pushes and merges', () => {
  /** PR 1 and 2 review-clean; PR 3 waits on PR 2's interface and is clean too. */
  function allClean(o: RigOptions = {}) {
    const r = rig(o)
    r.approve()
    r.clean(1, 'a1')
    r.clean(2, 'b1')
    r.clean(3, 'c1')
    return r
  }

  it('tests each repo\'s units together once every one is clean: its base with each lane\'s top merged in', () => {
    const r = rig()
    r.approve()
    r.clean(1, 'a1')
    r.clean(2, 'b1')
    // api is clean through its top (PR 2); web's only unit is still being written.
    expect(r.t.integration['api']).toMatchObject({ status: 'running', tips: { 2: 'b1' } })
    expect(r.t.integration['web']).toBeUndefined()
    r.send({ type: 'report', pr: 3, kind: 'interface_ready' })
    r.pass(3, 'c1')
    expect(kinds(r.review(3).commands)).toContain('integrate')
    expect(r.t.integration['web']).toMatchObject({ status: 'running', tips: { 3: 'c1' } })
    expect(r.t.phase).toBe('integrating')
    expect(r.card('built')).toBeUndefined()
  })

  it('sends the integrate command with each tip\'s branch and head, and counts the integrator as an agent', () => {
    const r = rig({ maxAgents: 4 })
    r.approve()
    r.clean(1, 'a1')
    const res = (() => { r.send({ type: 'report', pr: 2, kind: 'interface_ready' }); r.pass(2, 'b1'); return r.review(2) })()
    // PR 2 still sits on where PR 1 was when it started: PR 1's head goes in too.
    expect(res.commands).toContainEqual({ do: 'integrate', repo: 'api', base: 'develop', tips: [
      { unit: 1, branch: 'feature/CHV-1-1-orders-table', sha: 'a1' }, { unit: 2, branch: 'feature/CHV-1-2-orders-api', sha: 'b1' },
    ] })
  })

  it('takes the integrator\'s verdict only for the merge it was given', () => {
    const r = allClean()
    r.send({ type: 'integration', repo: 'api', result: { status: 'merged', sha: 'm1', base: 'b0' } })
    expect(r.send({ type: 'integration', repo: 'api', result: { status: 'passing', sha: 'old', evidence: 'ok' } }).notice).toMatch(/not old/)
    r.send({ type: 'integration', repo: 'api', result: { status: 'passing', sha: 'm1', evidence: 'ok' } })
    expect(r.t.integration['api']!.status).toBe('passing')
    r.integrate('web')
    expect(r.pushes.map((p) => p.pr)).toEqual([1, 2, 3])
  })

  it('on a failure, sends it to the unit the user picks, whose fix is reviewed and tested together again', () => {
    const r = allClean()
    r.integrate('api', 'failing', 'orders.e2e: 2 failed')
    const card = r.card('integration')!
    expect(card.body).toContain('orders.e2e: 2 failed')
    expect(card.actions.map((a) => a.id)).toEqual(['route:1', 'route:2', 'retry', 'accept'])
    r.integrate('web')
    expect(r.card('built')).toBeUndefined()
    const res = r.click('integration', 'route:2')
    expect(jobs(res.commands)).toEqual([{ pr: 2, job: 'fix' }])
    expect(r.pr(2).status).toBe('in-review')
    expect(r.t.integration['api']!.status).toBe('waiting')
    r.send({ type: 'resolveFinding', pr: 2, finding: '2.i1', outcome: 'fixed', note: 'fixed the join' })
    r.pass(2, 'b2')
    r.review(2)
    expect(r.t.integration['api']).toMatchObject({ status: 'running', tips: { 2: 'b2' } })
  })

  it('runs a check again, or accepts a failure with a reason', () => {
    const r = allClean()
    r.integrate('api', 'failing')
    expect(kinds(r.click('integration', 'retry').commands)).toContain('integrate')
    r.integrate('api', 'failing')
    expect(r.click('integration', 'accept').notice).toMatch(/needs a reason/)
    r.click('integration', 'accept', { text: 'flaky e2e, tracked in CHV-10' })
    expect(r.t.integration['api']).toMatchObject({ status: 'passing', evidence: expect.stringMatching(/flaky e2e/) })
    r.integrate('web')
    expect(r.t.prs.every((p) => p.status === 'pushed')).toBe(true)
  })

  it('names a conflict between units, and runs it again on request', () => {
    const r = allClean()
    r.send({ type: 'integration', repo: 'api', result: { status: 'conflict', units: [1, 2], files: ['package-lock.json'] } })
    const card = r.card('integration')!
    expect(card.title).toMatch(/CHV-1-1 and CHV-1-2 conflict/)
    expect(card.body).toContain('package-lock.json')
    expect(kinds(r.click('integration', 'retry').commands)).toContain('integrate')
  })

  it('restacks onto a base that moved by itself, and tests again after any head moves', () => {
    const r = allClean()
    r.integrate('api')
    expect(jobs(r.send({ type: 'baseMoved', repo: 'api', commits: 2, conflict: false }).commands)).toEqual([{ pr: 1, job: 'restack' }])
    expect(r.t.log.at(-1)!.text).toBe("api's base moved (2 new): restacking CHV-1-1 and the lane on it onto it")
    r.send({ type: 'report', pr: 1, kind: 'restacked', sha: 'a2', evidence: 'ok', git: { head: 'a2', clean: true, diffChanged: false } })
    expect(r.t.baseMoved['api']).toEqual({ commits: 0, conflict: false })
    // The lane on it follows, and then the check runs again on the new tips.
    const up = r.send({ type: 'report', pr: 2, kind: 'restacked', sha: 'b2', evidence: 'ok', git: { head: 'b2', clean: true, diffChanged: false } })
    expect(kinds(up.commands)).toContain('integrate')
    r.integrate('api')
    r.send({ type: 'headMoved', pr: 2, sha: 'b9' })
    expect(r.card('built')).toBeUndefined()
  })

  it('waits for a repo\'s lanes to hold still before testing them together, and starts again when a tip moves', () => {
    const r = rig({ settleMs: 60_000 })
    r.approve()
    r.clean(1, 'a1')
    r.clean(2, 'b1')
    expect(r.t.integration['api']).toBeUndefined()
    expect(r.t.settling?.['api']).toMatchObject({ tips: { 2: 'b1' } })
    r.advance(30_000)
    expect(kinds(r.send({ type: 'tick' }).commands)).not.toContain('integrate')
    // A tip moves (a restack lands): the wait starts over, on the new tips.
    r.send({ type: 'headMoved', pr: 2, sha: 'b2' })
    expect(r.t.settling?.['api']).toMatchObject({ tips: { 2: 'b2' } })
    r.advance(45_000)
    expect(kinds(r.send({ type: 'tick' }).commands)).not.toContain('integrate')
    r.advance(15_000)
    expect(r.send({ type: 'tick' }).commands).toContainEqual(expect.objectContaining({ do: 'integrate', repo: 'api', tips: expect.arrayContaining([expect.objectContaining({ unit: 2, sha: 'b2' })]) }))
    expect(r.t.settling?.['api']).toBeUndefined()
  })

  it('passes a merge whose tree passed before without running it again', () => {
    const r = allClean()
    r.send({ type: 'integration', repo: 'api', result: { status: 'merged', sha: 'm1', base: 'b0', tree: 't1' } })
    r.send({ type: 'integration', repo: 'api', result: { status: 'passing', sha: 'm1', evidence: '709 passed' } })
    expect(r.t.integration['api']!.passed).toEqual(['t1'])
    // The lane is rebased (new heads, a new merge commit) and its code comes out the same.
    r.send({ type: 'baseMoved', repo: 'api', commits: 1, conflict: false })
    r.send({ type: 'report', pr: 1, kind: 'restacked', sha: 'a2', evidence: 'ok', git: { head: 'a2', clean: true, diffChanged: false } })
    r.send({ type: 'report', pr: 2, kind: 'restacked', sha: 'b2', evidence: 'ok', git: { head: 'b2', clean: true, diffChanged: false } })
    expect(r.t.integration['api']).toMatchObject({ status: 'running', passed: ['t1'] })
    r.send({ type: 'integration', repo: 'api', result: { status: 'merged', sha: 'm2', base: 'b0', tree: 't1' } })
    expect(r.t.integration['api']).toMatchObject({ status: 'passing', sha: 'm2', evidence: expect.stringMatching(/same tree \(t1\) passed before/) })
    // And the rebased lane goes up again, bottom up.
    expect(r.pushes.map((p) => `${p.pr}@${p.sha}`)).toEqual(['1@a1', '2@b1', '1@a2', '2@b2'])
  })

  it('leaves a passing check alone when a fetch finds the base where it was tested', () => {
    const r = allClean()
    r.integrate('api')
    r.t.prs.forEach((p) => { p.status = 'pushed' })
    r.send({ type: 'baseMoved', repo: 'api', commits: 3, conflict: false, head: 'b0' })
    expect(r.t.integration['api']!.status).toBe('passing')
    r.send({ type: 'baseMoved', repo: 'api', commits: 4, conflict: false, head: 'b5' })
    expect(r.t.integration['api']!.status).not.toBe('passing')
  })

  it('restacks a lane once for a base move, and never again after its rebase turned out a no-op (CHV-2864-16)', () => {
    // api has two lanes: 1 <- 2, and 5 on its own (like cypherview's 8 <- 9 … and 16).
    const plan = ordersPlan()
    plan.prs.push(planned({ index: 5, title: 'Translations', owns: ['i18n/**'] }))
    const r = rig({ restack: 'auto', settleMs: 60_000, plan })
    r.approve()
    r.clean(1, 'a1'); r.clean(2, 'b1'); r.clean(5, 'e1'); r.clean(3, 'c1')
    r.advance(60_001)
    r.send({ type: 'tick' })
    r.integrate('api')
    r.integrate('web')
    // The base moves under both lanes; 1's lane is busy, so its update waits for a safe point.
    r.pr(2).work = 'coding'
    const moved = r.send({ type: 'baseMoved', repo: 'api', commits: 2, conflict: false, units: [1, 5], head: 'base2' })
    expect(jobs(moved.commands)).toEqual([{ pr: 5, job: 'restack' }])
    expect(r.t.baseMoved['api']).toMatchObject({ commits: 2, units: [1] })
    // PR 5's rebase is a no-op: same head, now recorded as sitting on the new base.
    const head = r.pr(5).headSha!
    r.send({ type: 'report', pr: 5, kind: 'restacked', sha: head, evidence: 'Current branch is up to date', git: { head, clean: true, diffChanged: false, base: 'base2' } })
    expect(r.pr(5)).toMatchObject({ restack: null, baseSha: 'base2' })
    // Watchdog and settle ticks while 1's lane is still busy: PR 5 is never sent round again.
    const restacks: number[] = []
    for (let i = 0; i < 8; i++) {
      r.advance(Math.max(STALL_MS, 60_000) + 1)
      for (const c of r.send({ type: 'tick' }).commands) if (c.do === 'work' && c.job.kind === 'restack') restacks.push(c.pr)
    }
    expect(restacks).toEqual([])
    expect(r.t.log.filter((l) => l.pr === 5 && l.text.startsWith("api's base moved"))).toHaveLength(1)
    // 1's lane gets its one restack once it is free, and only then is the record cleared.
    r.pr(2).work = 'idle'
    expect(jobs(r.send({ type: 'tick' }).commands)).toEqual([{ pr: 1, job: 'restack' }])
    expect(r.t.baseMoved['api']).toEqual({ commits: 0, conflict: false })
  })

  it('does not restack a lane already recorded on the base it moved to, and rebases one with no recorded base from where it meets it', () => {
    const r = allClean({ restack: 'auto' })
    r.integrate('api')
    r.integrate('web')
    r.pr(1).baseSha = 'base2'
    expect(jobs(r.send({ type: 'baseMoved', repo: 'api', commits: 2, conflict: false, units: [1], head: 'base2' }).commands)).toEqual([])
    r.pr(3).baseSha = null
    const res = r.send({ type: 'baseMoved', repo: 'web', commits: 2, conflict: false, units: [3], head: 'base3' })
    // Not `--onto origin/develop origin/develop`: the runner works out the old base (git merge-base).
    expect(res.commands).toContainEqual(expect.objectContaining({ do: 'work', pr: 3, job: { kind: 'restack', onto: 'origin/develop', from: '', retarget: 'develop' } }))
  })

  it('records the base commit a lane was rebased onto, so the next base move is seen', () => {
    const r = allClean({ restack: 'auto' })
    r.integrate('api')
    r.send({ type: 'baseMoved', repo: 'api', commits: 2, conflict: false })
    r.send({ type: 'report', pr: 1, kind: 'restacked', sha: 'a2', evidence: 'ok', git: { head: 'a2', clean: true, diffChanged: false, base: 'base2' } })
    expect(r.pr(1).baseSha).toBe('base2')
  })

  it('pushes without it when the integration check is off', () => {
    const r = allClean({ integration: false })
    expect(r.t.integration).toEqual({})
    expect(r.pushes.map((p) => p.pr)).toEqual([1, 2, 3])
    expect(checklist(r.t)).not.toHaveProperty('tested together')
  })

  it('pushes a repo\'s lanes by itself once they pass together, bottom up, without waiting for other repos or a click', () => {
    const r = allClean({ holdPushes: true })
    const res = r.integrate('api')
    // api passes together: its lane goes up from the bottom; web is not tested together yet.
    expect(res.commands.filter((c) => c.do === 'pushLane')).toEqual([{ do: 'pushLane', pr: 1, sha: 'a1', base: 'develop' }])
    expect(r.t.log.map((l) => l.text)).toContain('pushing api: CHV-1-1, CHV-1-2 (reviewed and tested together)')
    const pushed = r.send({ type: 'lanePushed', pr: 1, sha: 'a1', url: 'https://bitbucket.org/acme/api/pull-requests/1' })
    expect(pushed.commands).toContainEqual({ do: 'pushLane', pr: 2, sha: 'b1', base: 'feature/CHV-1-1-orders-table' })
    expect(r.pr(1)).toMatchObject({ status: 'pushed', pushAllowed: false, pushedSha: 'a1', prUrl: 'https://bitbucket.org/acme/api/pull-requests/1' })
    expect(r.pr(3).pushAllowed).toBe(false)
    r.send({ type: 'lanePushed', pr: 2, sha: 'b1', url: 'https://bitbucket.org/acme/api/pull-requests/2' })
    const card = r.card('pushed')!
    expect(card.body).toContain('- CHV-1-1 `feature/CHV-1-1-orders-table` into `develop`: https://bitbucket.org/acme/api/pull-requests/1')
    expect(card.body).toContain('- CHV-1-2 `feature/CHV-1-2-orders-api` into `feature/CHV-1-1-orders-table`: https://bitbucket.org/acme/api/pull-requests/2')
  })

  it('says on the lane when tring could not push it, and never pushes past it', () => {
    const r = allClean({ holdPushes: true })
    r.integrate('api')
    const res = r.send({ type: 'lanePushed', pr: 1, sha: 'a1', error: 'feature/CHV-1-1-orders-table is not a branch CHV-1 created' })
    expect(res.commands.some((c) => c.do === 'pushLane')).toBe(false)
    expect(r.pr(1)).toMatchObject({ status: 'review-clean', work: 'idle', flags: expect.objectContaining({ blocked: expect.stringMatching(/^tring could not push/) }) })
    expect(r.card('blocked', 1)).toBeDefined()
  })

  it('pushes what is ready on the orchestrator\'s word, and says what is not', () => {
    const r = allClean({ holdPushes: true })
    expect(r.send({ type: 'pushNow' }).commands.some((c) => c.do === 'pushLane')).toBe(false)
    r.integrate('api')
    expect(r.send({ type: 'pushNow', pr: 3 }).notice).toBeNull()
    expect(r.pr(3).pushAllowed).toBe(true)
  })

  it('will not push a lane that would conflict with its moved base, and updates it by itself', () => {
    const r = allClean()
    r.integrate('api')
    r.integrate('web')
    const res = r.send({ type: 'baseMoved', repo: 'api', commits: 3, conflict: true })
    expect(r.card('built')).toBeUndefined()
    expect(res.commands).toContainEqual(expect.objectContaining({ do: 'work', pr: 1, job: expect.objectContaining({ kind: 'restack', onto: 'origin/develop' }) }))
    // Nothing for the user to press: an override at most, in the Manual menu.
    expect(r.card('feature')!.actions.filter((a) => !a.manual).map((a) => a.id)).toEqual(['cancel'])
  })

  it('waits for a safe point to update a lane, and rebases a pushed lane too (tring pushes it with a lease)', () => {
    const r = allClean()
    r.integrate('api')
    r.integrate('web')
    // PR 2 is at work: api's lane waits; web's pushed lane is rebased now.
    r.pr(2).work = 'coding'
    expect(jobs(r.send({ type: 'baseMoved', repo: 'api', commits: 2, conflict: false }).commands)).toEqual([])
    expect(r.pr(1).restack).toBeNull()
    expect(jobs(r.send({ type: 'baseMoved', repo: 'web', commits: 4, conflict: false }).commands)).toEqual([{ pr: 3, job: 'restack' }])
    // Free again: the next step updates it.
    r.pr(2).work = 'idle'
    expect(jobs(r.send({ type: 'tick' }).commands)).toEqual([{ pr: 1, job: 'restack' }])
  })

  it('resumes a paused PR that is handed work, and leaves one with nothing to do parked', () => {
    const r = allClean()
    r.send({ type: 'blocked', pr: 1, reason: 'x' })
    r.click('blocked', 'pause', { pr: 1 })
    r.send({ type: 'tick' })
    expect(r.pr(1).paused).toBe(true)
    expect(r.card('feature')!.actions.find((a) => a.id === 'resume:1')).toMatchObject({ manual: true })
    r.send({ type: 'baseMoved', repo: 'api', commits: 2, conflict: false })
    // A paused root holds its lane's update: still parked.
    expect(r.pr(1).paused).toBe(true)
    r.t.prs[0]!.restack = { from: 'x', approved: true, deferred: false }
    expect(jobs(r.send({ type: 'tick' }).commands)).toContainEqual({ pr: 1, job: 'restack' })
    expect(r.pr(1).paused).toBe(false)
    expect(r.t.log.map((l) => l.text)).toContain('resumed: it has a restack')
  })

  it('after a merge restacks the PR above onto the base and retargets its PR; all merged is done', () => {
    const r = allClean({ restack: 'auto' })
    r.integrate('api')
    r.integrate('web')
    const merged = r.click('feature', 'merged:1')
    expect(merged.commands).toContainEqual({ do: 'work', pr: 2, newTile: true, job: { kind: 'restack', onto: 'origin/develop', from: 'a1', retarget: 'develop' } })
    r.send({ type: 'merged', pr: 2 })
    expect(r.t.phase).not.toBe('done')
    r.send({ type: 'merged', pr: 3 })
    expect(r.t.phase).toBe('done')
  })

  it('after a stacked PR is merged into the one below, the PRs on it sit on that one', () => {
    const plan = ordersPlan()
    plan.prs.push(planned({ index: 4, below: 2, title: 'Orders export', owns: ['src/export/**'] }))
    const r = rig({ restack: 'auto', plan })
    r.approve()
    r.clean(1, 'a1'); r.clean(2, 'b1'); r.clean(4, 'd1'); r.clean(3, 'c1')
    r.integrate('api'); r.integrate('web')
    const res = r.send({ type: 'merged', pr: 2, into: 1 })
    expect(r.pr(2).mergedInto).toBe(1)
    expect(res.commands).toContainEqual(expect.objectContaining({ do: 'work', pr: 4, job: expect.objectContaining({ kind: 'restack', onto: 'feature/CHV-1-1-orders-table', from: 'b1' }) }))
    expect(r.t.log.map((l) => l.text)).toContain('merged into CHV-1-1')
  })

  it('pushes a pushed PR\'s restacked branch again once it is tested on the new base, to the same PR', () => {
    const r = allClean({ restack: 'auto' })
    r.integrate('api')
    r.integrate('web')
    r.click('feature', 'merged:1')
    r.send({ type: 'report', pr: 2, kind: 'restacked', sha: 'b2', evidence: 'ok', git: { head: 'b2', clean: true, diffChanged: false } })
    // The rebased branch is tested on the new base before it goes up.
    expect(r.pushes.at(-1)).toMatchObject({ pr: 3 })
    r.integrate('api')
    expect(r.pushes.at(-1)).toEqual({ pr: 2, sha: 'b2', base: 'develop' })
    expect(r.pr(2)).toMatchObject({ status: 'pushed', prUrl: 'https://bitbucket.org/acme/api/pull-requests/2', pushedSha: 'b2', flags: expect.objectContaining({ repush: false }) })
  })

  it('tests and reviews a pushed PR again when its branch changes outside a restack, then pushes it again', () => {
    const r = allClean()
    r.integrate('api')
    r.integrate('web')
    r.send({ type: 'headMoved', pr: 3, sha: 'c2' })
    expect(r.pr(3)).toMatchObject({ status: 'coding', review: null })
    r.pass(3, 'c2')
    r.review(3)
    r.integrate('web')
    expect(r.pushes.at(-1)).toEqual({ pr: 3, sha: 'c2', base: 'develop' })
  })

  it('logs a PR left to open by hand as such', () => {
    const r = allClean({ holdPushes: true })
    r.integrate('api')
    r.send({ type: 'lanePushed', pr: 1, sha: 'a1', url: 'https://bitbucket.org/w/r/pull-requests/new?source=x', byHand: true })
    expect(r.t.log.at(-1)!.text).toBe('pushed feature/CHV-1-1-orders-table (a1); open its PR: https://bitbucket.org/w/r/pull-requests/new?source=x')
  })

  it('changes an interface only when the user agrees, and tells every PR that uses it', () => {
    const r = rig()
    r.approve()
    r.send({ type: 'amendInterface', pr: 1, name: 'OrdersTable', contract: 'orders(id, total, currency)', why: 'multi-currency' })
    const res = r.click('amendment', 'approve', { pr: 1 })
    expect(r.t.plan!.interfaces[0]!.contract).toBe('orders(id, total, currency)')
    expect(r.t.plan!.version).toBe(2)
    expect(res.commands).toContainEqual({ do: 'note', pr: 2, note: { kind: 'interfaceChanged', name: 'OrdersTable', contract: 'orders(id, total, currency)' } })
  })

  it('ticks the checklist as the stack gets there', () => {
    const r = allClean()
    expect(checklist(r.t)).toEqual({
      'tests written': true, 'tests passing': true, 'review clean': true, 'docs updated': true, 'tested together': null, 'CI green': null,
    })
  })

  it('stops everything on cancel, typed not clicked, and takes no events after', () => {
    const r = rig()
    r.approve()
    const cancel = r.card('feature')!.actions.find((a) => a.id === 'cancel')!
    expect(cancel.confirm!.word).toBe('cancel')
    expect(cancel.confirm!.warning).toMatch(/^Cancelling CHV-1 stops its agents and closes their tiles[\s\S]*stay on this machine: Clean up… offers[\s\S]*Nothing of it was pushed\.[\s\S]*Type "cancel" and press Enter/)
    // A click, or any other word, cancels nothing.
    expect(r.click('feature', 'cancel').notice).toBe('type "cancel" to cancel the ticket')
    expect(r.click('feature', 'cancel', { text: 'yes' }).notice).toMatch(/type "cancel"/)
    expect(r.t.phase).toBe('building')
    expect(r.click('feature', 'cancel', { text: 'Cancel' }).commands).toEqual([{ do: 'closeAll' }])
    expect(r.t.phase).toBe('abandoned')
    expect(r.send({ type: 'report', pr: 1, kind: 'interface_ready' }).notice).toMatch(/abandoned/)
  })

  it('says on the cancel warning what was pushed, and stays on the remote', () => {
    const r = allClean()
    r.integrate('web')
    expect(r.card('feature')!.actions.find((a) => a.id === 'cancel')!.confirm!.warning).toContain('What was pushed stays on the remote, PRs open: CHV-1-3.')
  })

})

describe('stack engine: independent PRs', () => {
  /** Two api units that do not touch, and a web page coding against the table across repos. */
  const independentPlan = (): Plan => ({
    version: 1, summary: 'orders and audit', shared: [], deployOrder: null, addRepos: [], docs: { none: 'internal' },
    advice: advice('independent'),
    prs: [
      planned({ index: 1, title: 'Orders table', owns: ['db/**'] }),
      planned({ index: 2, title: 'Audit log', owns: ['src/audit/**'] }),
      planned({ index: 3, repo: 'web', title: 'Orders page', owns: ['src/orders/**'], uses: ['OrdersTable'] }),
    ],
    interfaces: [{ name: 'OrdersTable', owner: 1, contract: 'orders(id)' }],
  })
  function allClean(strategy = 'independent', o: RigOptions = {}) {
    const r = rig({ plan: independentPlan(), ...o })
    r.approve(undefined, strategy)
    r.clean(1, 'a1')
    r.clean(2, 'b1')
    r.clean(3, 'c1')
    return r
  }

  it('starts every unit off the base at once, as far as the agents allow', () => {
    const r = rig({ plan: independentPlan() })
    const res = r.approve(undefined, 'independent')
    expect(r.t.strategy).toBe('independent')
    expect(jobs(res.commands)).toEqual([{ pr: 1, job: 'code' }, { pr: 2, job: 'code' }])
    expect(res.commands.filter((c) => c.do === 'createWorktree').map((c) => (c as { from: string }).from)).toEqual(['origin/develop', 'origin/develop'])
  })

  it('sends a plan that does not fit back to the planner, saying why', () => {
    const r = rig()
    const res = r.approve(ordersPlan(), 'independent')
    expect(r.t.phase).toBe('planning')
    expect(r.t.strategy).toBe('independent')
    expect(res.commands).toEqual([{ do: 'notePlanner', note: { kind: 'revise', text: expect.stringMatching(/independent PRs[\s\S]*PR 2 sits on PR 1/) } }])
  })

  it('tests the units together, then pushes each against the base, in any order', () => {
    const r = allClean()
    expect(r.t.integration['api']).toMatchObject({ status: 'running', tips: { 1: 'a1', 2: 'b1' } })
    r.integrate('api')
    r.integrate('web')
    expect(r.pushes).toEqual([
      { pr: 1, sha: 'a1', base: 'develop' }, { pr: 2, sha: 'b1', base: 'develop' }, { pr: 3, sha: 'c1', base: 'develop' },
    ])
    const merged = r.click('feature', 'merged:2')
    expect(jobs(merged.commands)).toEqual([])
    expect(r.pr(1).restack).toBeNull()
  })

  it('turns down a test report made off the PR\'s own branch', () => {
    const r = rig()
    r.approve()
    const res = r.send({ type: 'report', pr: 1, kind: 'tests_passing', sha: 'a1', evidence: 'ok', git: { head: 'a1', clean: true, branch: 'develop' } })
    expect(res.commands).toContainEqual({ do: 'note', pr: 1, note: { kind: 'rejected', why: expect.stringMatching(/on develop, not your branch feature\/CHV-1-1-orders-table/) } })
    expect(r.pr(1).status).toBe('coding')
  })

  it('offers no second update while the one asked for waits on a busy coder', () => {
    const r = rig({ plan: independentPlan() })
    r.approve(undefined, 'independent')
    r.send({ type: 'baseMoved', repo: 'api', commits: 2, conflict: false })
    const update = () => r.card('feature')!.actions.find((a) => a.id === 'update:api')
    expect(update()).toMatchObject({ manual: true })
    // Both coders are still coding: the restacks wait for them.
    expect(jobs(r.click('feature', 'update:api').commands)).toEqual([])
    // The next base fetch still counts the commits, since nothing is rebased yet.
    r.send({ type: 'baseMoved', repo: 'api', commits: 2, conflict: false })
    expect(update()).toBeUndefined()
    // Once PR 1 is free (tested, then reviewed) its restack goes.
    r.pass(1, 'a1')
    expect(jobs(r.review(1).commands)).toContainEqual({ pr: 1, job: 'restack' })
  })

  it('updates only the unit that conflicts with a moved base', () => {
    const r = allClean()
    r.send({ type: 'baseMoved', repo: 'api', commits: 2, conflict: true, units: [2] })
    const res = r.click('feature', 'update:api')
    expect(jobs(res.commands)).toEqual([{ pr: 2, job: 'restack' }])
    expect(r.pr(1).restack).toBeNull()
  })

  it('stacks one unit on the other when they conflict, if the user says so', () => {
    const r = allClean()
    r.send({ type: 'integration', repo: 'api', result: { status: 'conflict', units: [1, 2], files: ['package.json'] } })
    const card = r.card('integration')!
    expect(card.actions.map((a) => a.id)).toEqual(['stack-on:2:1', 'retry'])
    const res = r.click('integration', 'stack-on:2:1')
    expect(r.t.plan!.prs.find((p) => p.index === 2)!.below).toBe(1)
    expect(res.commands).toContainEqual(expect.objectContaining({ do: 'work', pr: 2, job: expect.objectContaining({ kind: 'restack', onto: 'feature/CHV-1-1-orders-table' }) }))
  })

  it('with a final combined PR: units target a feature branch, then one PR takes it into the base', () => {
    const r = allClean('independent:combined')
    expect(r.t.combined['api']).toMatchObject({ branch: 'feature/CHV-1-orders', base: 'develop', units: [1, 2], status: 'local', onOrigin: false })
    // The feature branch goes to origin before any unit's, and the units target it.
    expect(r.integrate('api').commands[0]).toEqual({ do: 'prepareCombined', repo: 'api', from: 'develop' })
    expect(r.pushes).toEqual([{ pr: 1, sha: 'a1', base: 'feature/CHV-1-orders' }, { pr: 2, sha: 'b1', base: 'feature/CHV-1-orders' }])
    r.click('feature', 'merged:1')
    expect(r.card('push')).toBeUndefined()
    r.click('feature', 'merged:2')
    const final = r.card('push')!
    expect(final.title).toMatch(/final PR for api/)
    expect(r.click('push', 'open-final').commands).toEqual([{ do: 'openFinal', repo: 'api' }])
    r.send({ type: 'combinedOpened', repo: 'api', url: 'https://github.com/o/api/pull/9' })
    expect(r.t.combined['api']).toMatchObject({ status: 'pushed', prUrl: 'https://github.com/o/api/pull/9' })
    r.click('feature', 'merged-final:api')
    // web has a final PR of its own.
    expect(r.t.phase).not.toBe('done')
    r.integrate('web')
    r.click('feature', 'merged:3')
    r.click('push', 'open-final')
    r.send({ type: 'combinedOpened', repo: 'web', url: 'w9' })
    r.click('feature', 'merged-final:web')
    expect(r.t.phase).toBe('done')
  })

  it('stops a push when the feature branch could not be pushed, and tries again only when told', () => {
    const r = allClean('independent:combined', { holdPushes: true })
    r.integrate('api')
    const res = r.send({ type: 'combinedReady', repo: 'api', error: 'rejected' })
    expect(res.commands.some((c) => c.do === 'prepareCombined')).toBe(false)
    expect(r.pr(1).pushAllowed).toBe(false)
    expect(r.t.combined['api']).toMatchObject({ onOrigin: false, failed: 'rejected' })
    expect(r.t.log.at(-1)!.text).toMatch(/could not push feature\/CHV-1-orders: rejected/)
    expect(r.send({ type: 'tick' }).commands.some((c) => c.do === 'prepareCombined')).toBe(false)
    expect(r.send({ type: 'pushNow' }).commands).toContainEqual({ do: 'prepareCombined', repo: 'api', from: 'develop' })
  })

})

describe('stack engine: a single PR of agent commits', () => {
  function allClean() {
    const r = rig()
    r.approve(ordersPlan(), 'single')
    r.clean(1, 'a1')
    r.clean(2, 'b1')
    r.clean(3, 'c1')
    return r
  }
  /** The runner's side: assembled as s-<repo> (one commit per unit), then the integrator's verdict. */
  function assembled(r: ReturnType<typeof rig>, repo: string, units: number[], status: 'passing' | 'failing' = 'passing') {
    const sha = `s-${repo}-${r.t.log.length}`
    r.send({
      type: 'integration', repo,
      result: { status: 'merged', sha, base: 'b0', commits: units.map((u, n) => ({ unit: u, sha: n === units.length - 1 ? sha : `c${u}`, verified: true })) },
    })
    r.send({ type: 'integration', repo, result: { status, sha, evidence: 'all pass' } })
    return sha
  }

  it('keeps each unit on a local branch of its own, stacked where the plan says, and one PR per repo', () => {
    const r = rig()
    const res = r.approve(ordersPlan(), 'single')
    expect(r.t.strategy).toBe('single')
    expect(r.pr(1).branch).toBe('feature/CHV-1-1-orders-table')
    expect(res.commands).toContainEqual(expect.objectContaining({ do: 'createWorktree', pr: 1, branch: 'feature/CHV-1-1-orders-table', from: 'origin/develop' }))
    expect(r.t.combined['api']).toMatchObject({ branch: 'feature/CHV-1-orders', base: 'develop', units: [1, 2], status: 'local' })
    expect(r.t.combined['web']).toMatchObject({ units: [3] })
    r.send({ type: 'report', pr: 1, kind: 'interface_ready' })
    expect(r.t.prs.find((p) => p.index === 2)!.worktree).toBe('/wt/2')
  })

  it('assembles every unit of a repo, in order, from each one\'s own change', () => {
    const r = rig()
    r.approve(ordersPlan(), 'single')
    r.clean(1, 'a1')
    r.send({ type: 'report', pr: 2, kind: 'interface_ready' })
    r.pass(2, 'b1')
    const res = r.review(2)
    expect(res.commands).toContainEqual({
      do: 'integrate', repo: 'api', base: 'develop',
      tips: [{ unit: 1, branch: 'feature/CHV-1-1-orders-table', sha: 'a1' }, { unit: 2, branch: 'feature/CHV-1-2-orders-api', sha: 'b1' }],
      assemble: [
        { unit: 1, from: r.pr(1).baseSha, head: 'a1', message: 'Orders table\n\nsmall\n\nCHV-1-1' },
        { unit: 2, from: r.pr(2).baseSha, head: 'b1', message: 'Orders API\n\nsmall\n\nCHV-1-2' },
      ],
    })
  })

  it('pushes the whole repo as one PR once it is assembled and passes, and nothing per unit', () => {
    const r = allClean()
    const sha = assembled(r, 'api', [1, 2])
    expect(r.t.combined['api']!.commits.map((c) => c.unit)).toEqual([1, 2])
    // api goes up at once; web is not assembled yet.
    expect(r.pushes).toEqual([{ pr: 0, sha, base: 'api' }])
    expect(r.t.combined['api']).toMatchObject({ status: 'pushed', prUrl: 'https://bitbucket.org/acme/api/pull-requests/1', pushedSha: sha })
    expect(r.t.prs.filter((p) => p.index < 3).map((p) => p.status)).toEqual(['pushed', 'pushed'])
    expect(r.t.prs.some((p) => p.work === 'pushing')).toBe(false)
    expect(r.card('feature')!.actions.map((a) => a.id)).toContain('merged-final:api')
    expect(r.card('feature')!.actions.map((a) => a.id)).not.toContain('merged:1')
  })

  it('assembles again when the base moves, and updates the pushed PR with a lease on what it held', () => {
    const r = allClean()
    const first = assembled(r, 'api', [1, 2])
    assembled(r, 'web', [3])
    expect(jobs(r.send({ type: 'baseMoved', repo: 'api', commits: 1, conflict: false }).commands)).toEqual([{ pr: 1, job: 'restack' }])
    r.send({ type: 'report', pr: 1, kind: 'restacked', sha: 'a2', evidence: 'ok', git: { head: 'a2', clean: true, diffChanged: false } })
    expect(kinds(r.send({ type: 'report', pr: 2, kind: 'restacked', sha: 'b2', evidence: 'ok', git: { head: 'b2', clean: true, diffChanged: false } }).commands)).toContain('integrate')
    const second = assembled(r, 'api', [1, 2])
    expect(r.pushes.at(-1)).toEqual({ pr: 0, sha: second, base: `api over ${first}` })
  })

  it('on a clash with the base, rebases that unit; between units, stacks the later on the earlier', () => {
    const r = allClean()
    r.send({ type: 'integration', repo: 'web', result: { status: 'conflict', units: [3], files: ['app.ts'] } })
    const res = r.click('integration', 'rebase:3')
    expect(res.commands).toContainEqual(expect.objectContaining({ do: 'work', pr: 3, job: expect.objectContaining({ kind: 'restack', onto: 'origin/develop' }) }))
  })

  it('is done when every repo\'s single PR is merged', () => {
    const r = allClean()
    assembled(r, 'api', [1, 2])
    assembled(r, 'web', [3])
    r.click('feature', 'merged-final:api')
    expect(r.t.prs.filter((p) => p.index < 3).every((p) => p.status === 'merged')).toBe(true)
    expect(r.t.phase).not.toBe('done')
    r.click('feature', 'merged-final:web')
    expect(r.t.phase).toBe('done')
  })

})

describe('stack engine: after lanes merge (CHV-2864 teltonika)', () => {
  function pushedAll() {
    const r = rig({ restack: 'auto' })
    r.approve()
    r.clean(1, 'a1'); r.clean(2, 'b1'); r.clean(3, 'c1')
    r.integrate('api'); r.integrate('web')
    return r
  }

  it('drops a restack asked for just before a lane merged, and never restacks a merged lane', () => {
    const r = pushedAll()
    r.t.prs[2]!.restack = { from: 'c0', approved: true, deferred: false }
    r.send({ type: 'merged', pr: 3 })
    expect(r.pr(3)).toMatchObject({ status: 'merged', restack: null, flags: expect.objectContaining({ needsRestack: false }) })
    // One left over from before (as CHV-2864-2 had) goes at the next step.
    r.t.prs[2]!.restack = { from: 'c0', approved: true, deferred: false }
    expect(jobs(r.send({ type: 'tick' }).commands)).toEqual([])
    expect(r.pr(3).flags.needsRestack).toBe(false)
  })

  it('runs no check, and waits on none, for a repo whose lanes have all merged', () => {
    const r = pushedAll()
    r.send({ type: 'merged', pr: 3 })
    expect(r.t.integration['web']).toBeUndefined()
    expect(r.t.integration['api']).toMatchObject({ status: 'passing' })
    expect(checklist(r.t)['tested together']).toBe(true)
  })

  it('calls CI green from the open PRs only: unknown while the forge cannot say, red only for an open PR', () => {
    const r = pushedAll()
    expect(checklist(r.t)['CI green']).toBeNull()
    r.t.ci = { 1: 'green', 2: 'green', 3: 'red' }
    expect(checklist(r.t)['CI green']).toBe(false)
    // PR 3 merged with its old red build: it no longer counts.
    r.send({ type: 'merged', pr: 3 })
    expect(checklist(r.t)['CI green']).toBe(true)
    r.t.ci = { 1: 'green' }
    expect(checklist(r.t)['CI green']).toBeNull()
  })
})

describe('stack engine: memory and process pressure', () => {
  it('starts no more than tring\'s limit across tickets allows, and says what waits', () => {
    const r = rig({ maxAgents: 8, plan: { ...ordersPlan(), advice: advice('independent'), interfaces: [],
      prs: [1, 2, 3, 4].map((i) => planned({ index: i, title: `Unit ${i}`, owns: [`u${i}/**`] })) } })
    r.send({ type: 'start' })
    r.send({ type: 'planSubmitted', plan: { ...ordersPlan(), advice: advice('independent'), interfaces: [],
      prs: [1, 2, 3, 4].map((i) => planned({ index: i, title: `Unit ${i}`, owns: [`u${i}/**`] })) } })
    const env = (agents: number, checks = 2): EngineEnv => ({ now: 5_000, quotaHigh: false, repoIdForPath: (p) => p, global: { agents, checks }, settings: {
      requireFreshReview: true, autoRestack: 'auto', integrationCheck: true, defaultStrategy: 'auto', combinedPr: false } })
    const card = r.card('plan')!
    const res = step(r.t, { type: 'action', cardId: card.id, action: 'approve', value: 'independent' }, env(2))
    expect(jobs(res.commands)).toEqual([{ pr: 1, job: 'code' }, { pr: 2, job: 'code' }])
    expect(res.ticket.queued).toEqual({ prs: [3, 4], repos: [] })
    // Room frees elsewhere (the other tickets now leave room for four): the next step starts what waited.
    const next = step(res.ticket, { type: 'tick' }, env(4))
    expect(jobs(next.commands)).toEqual([{ pr: 3, job: 'code' }, { pr: 4, job: 'code' }])
    expect(next.ticket.queued).toBeNull()
  })

  it('runs no more integration checks at once than allowed, the rest queued', () => {
    const r = rig()
    r.approve()
    r.clean(1, 'a1'); r.clean(2, 'b1')
    r.send({ type: 'report', pr: 3, kind: 'interface_ready' })
    r.pass(3, 'c1')
    const t = r.t
    t.integration = {}
    const res = step(t, { type: 'tick' }, { now: 9_000, quotaHigh: false, repoIdForPath: (p) => p, global: { agents: 9, checks: 1 },
      settings: { requireFreshReview: true, autoRestack: 'auto', integrationCheck: true, defaultStrategy: 'auto', combinedPr: false } })
    expect(res.commands.filter((c) => c.do === 'integrate')).toHaveLength(1)
  })

  it('does not call a ticket that waits for room stalled', () => {
    const r = rig()
    r.send({ type: 'start' })
    r.send({ type: 'planSubmitted', plan: ordersPlan() })
    const env = (now: number): EngineEnv => ({ now, quotaHigh: false, repoIdForPath: (p) => p, global: { agents: 0, checks: 0 }, settings: {
      requireFreshReview: true, autoRestack: 'auto', integrationCheck: true, defaultStrategy: 'auto', combinedPr: false } })
    // Approved while tring's limit is reached elsewhere: nothing starts, and that is said, not a stall.
    let t = step(r.t, { type: 'action', cardId: r.card('plan')!.id, action: 'approve' }, env(10_000)).ticket
    expect(t.queued).toEqual({ prs: [1], repos: [] })
    t = step(t, { type: 'tick' }, env(10_000)).ticket
    t = step(t, { type: 'tick' }, env(10_000 + STALL_MS + 1)).ticket
    expect(t.stall ?? null).toBeNull()
    expect(cardsFor(t).some((c) => c.kind === 'stalled')).toBe(false)
  })

  it('closes a reviewed PR\'s idle agent after a while, and only then', () => {
    const r = rig()
    r.approve()
    r.clean(1, 'a1')
    r.t.prs[0]!.coder = { projectId: 'p1', slot: 2, claudeId: 'c' }
    const tick = (closeIdleAgents: boolean) => step(r.t, { type: 'tick' }, { now: r.t.prs[0]!.lastActivity + IDLE_CLOSE_MS + 1, quotaHigh: false,
      repoIdForPath: (p) => p, settings: { requireFreshReview: true, autoRestack: 'auto', integrationCheck: true, defaultStrategy: 'auto', combinedPr: false, closeIdleAgents } })
    expect(tick(false).commands).not.toContainEqual({ do: 'closeCoder', pr: 1 })
    const res = tick(true)
    expect(res.commands).toContainEqual({ do: 'closeCoder', pr: 1 })
    expect(res.ticket.log.at(-1)!.text).toBe('closed its idle agent to free memory; it is resumed when it has work')
    // Not one that is still coding.
    expect(res.commands).not.toContainEqual({ do: 'closeCoder', pr: 2 })
  })
})

describe('stack engine: tring merges stacked PRs into their lane', () => {
  /** api: 1 <- 2 <- 4, web: 3; all review-clean. */
  function lane(o: RigOptions = {}) {
    const plan = ordersPlan()
    plan.prs.push(planned({ index: 4, below: 2, title: 'Orders export', owns: ['src/export/**'] }))
    const r = rig({ restack: 'auto', autoMerge: true, plan, ...o })
    r.approve()
    r.clean(1, 'a1'); r.clean(2, 'b1'); r.clean(4, 'd1'); r.clean(3, 'c1')
    return r
  }

  it('merges a lane from the top down into the PR below, and leaves the bottom PR into the base to the user', () => {
    const r = lane()
    r.integrate('api')
    expect(r.merges).toEqual([{ pr: 4, target: 'feature/CHV-1-2-orders-api' }])
    expect(r.pr(4)).toMatchObject({ status: 'merged', mergedInto: 2 })
    // The lane below moved with the merge: tested together again (the same code), then the next one down.
    expect(r.pr(2)).toMatchObject({ headSha: 'm-feature/CHV-1-2-orders-api', pushedSha: 'm-feature/CHV-1-2-orders-api' })
    r.integrate('api')
    expect(r.merges.map((m) => m.pr)).toEqual([4, 2])
    expect(r.pr(1).status).toBe('pushed')
    r.integrate('api')
    expect(r.merges.map((m) => m.pr)).toEqual([4, 2])
    expect(r.t.log.map((l) => l.text)).toContain('merged CHV-1-4 into CHV-1-2')
  })

  it('asks for each merge once, though the merged lane\'s tile closes while it is under way', () => {
    const r = lane({ holdMerges: true })
    r.integrate('api')
    expect(r.pr(4).work).toBe('merging')
    const res = r.send({ type: 'tileClosed', role: 'coder', pr: 4 })
    expect(r.pr(4).work).toBe('merging')
    expect(res.commands.some((c) => c.do === 'mergeLane')).toBe(false)
  })

  it('tests a lane together with what was merged into it while another PR still sits on it (CHV-2864-5, 6 and 7)', () => {
    // 1 <- 2 and 1 <- 4: two PRs on the same one, like howen-driver's 6 and 7 on 5.
    const plan = ordersPlan()
    plan.prs.push(planned({ index: 4, below: 1, title: 'Orders export', owns: ['src/export/**'] }))
    const r = rig({ restack: 'auto', autoMerge: true, plan })
    r.approve()
    r.clean(1, 'a1'); r.clean(2, 'b1'); r.clean(4, 'd1'); r.clean(3, 'c1')
    r.integrate('api')
    expect(r.merges).toEqual([{ pr: 2, target: 'feature/CHV-1-1-orders-table' }])
    // 1 now holds 2 as well; 4 still sits on 1 as it was. The next check merges both, not 4 alone.
    expect(r.t.integration['api']).toMatchObject({ status: 'running', tips: { 1: 'm-feature/CHV-1-1-orders-table', 4: 'd1' } })
  })

  it('merges nothing whose PR is only a link to open one by hand', () => {
    const r = lane({ holdPushes: true })
    r.integrate('api')
    for (const [pr, sha] of [[1, 'a1'], [2, 'b1'], [4, 'd1']] as const) {
      r.send({ type: 'lanePushed', pr, sha, url: `https://bitbucket.org/acme/api/pull-requests/new?source=b${pr}`, byHand: true })
    }
    expect(r.t.prs.filter((p) => p.status === 'pushed').map((p) => p.index)).toEqual([1, 2, 4])
    expect(r.t.prs.some((p) => p.work === 'merging')).toBe(false)
  })

  it('merges nothing with the setting off, and nothing while a repo is not tested together', () => {
    const off = lane({ autoMerge: false })
    off.integrate('api')
    expect(off.merges).toEqual([])
    const r = lane()
    r.integrate('api', 'failing')
    expect(r.merges.filter((m) => m.pr === 4)).toEqual([])
  })

  it('says why it could not merge, and does not try again until the PR is pushed again', () => {
    const r = lane({ holdMerges: true })
    r.integrate('api')
    expect(r.pr(4).work).toBe('merging')
    r.send({ type: 'laneMerged', pr: 4, into: 2, error: 'develop is a main line: merging into it is the user\'s' })
    expect(r.pr(4)).toMatchObject({ status: 'pushed', work: 'idle', mergeFailed: expect.stringMatching(/main line/) })
    expect(r.send({ type: 'tick' }).commands.some((c) => c.do === 'mergeLane' && c.pr === 4)).toBe(false)
  })

  it('merges an independent PR into the ticket\'s feature branch, and leaves the final PR to the user', () => {
    const plan: Plan = {
      ...ordersPlan(), advice: advice('independent'), interfaces: [],
      prs: [planned({ index: 1, title: 'Orders table', owns: ['db/**'] }), planned({ index: 2, title: 'Audit', owns: ['audit/**'] })],
    }
    const r = rig({ autoMerge: true, plan })
    r.approve(plan, 'independent:combined')
    r.clean(1, 'a1'); r.clean(2, 'b1')
    r.integrate('api')
    expect(r.merges).toEqual([{ pr: 1, target: 'feature/CHV-1-orders' }])
    r.integrate('api')
    expect(r.merges).toEqual([{ pr: 1, target: 'feature/CHV-1-orders' }, { pr: 2, target: 'feature/CHV-1-orders' }])
    expect(r.card('push')!.title).toMatch(/final PR for api/)
  })
})

describe('stack engine: never idle without saying why', () => {
  /** PRs 1 and 2 (api) and 3 (web) review-clean. */
  function allClean(o: RigOptions = {}) {
    const r = rig(o)
    r.approve()
    r.clean(1, 'a1')
    r.clean(2, 'b1')
    r.clean(3, 'c1')
    return r
  }

  it('restacks a restack put off with Later once restacks are automatic, so "needs restack" always has an owner', () => {
    const r = rig({ restack: 'offer' })
    r.approve()
    r.send({ type: 'report', pr: 1, kind: 'interface_ready' })
    r.pr(1).work = 'idle'
    r.pr(2).work = 'idle'
    r.send({ type: 'headMoved', pr: 1, sha: 'a9' })
    r.click('restack', 'later', { pr: 2 })
    expect(r.pr(2).flags.needsRestack).toBe(true)
    const res = step(r.t, { type: 'tick' }, { now: 5_000, quotaHigh: false, repoIdForPath: (p) => p, settings: {
      requireFreshReview: true, autoRestack: 'auto', integrationCheck: true, defaultStrategy: 'auto', combinedPr: false } })
    expect(res.commands).toContainEqual(expect.objectContaining({ do: 'work', pr: 2, job: expect.objectContaining({ kind: 'restack' }) }))
  })

  it('restacks a PR on request though its card is hidden, and clears the flag where the lane is already on top', () => {
    const r = rig({ restack: 'offer' })
    r.approve()
    r.send({ type: 'report', pr: 1, kind: 'interface_ready' })
    r.pr(1).work = 'idle'
    r.pr(2).work = 'idle'
    r.send({ type: 'headMoved', pr: 1, sha: 'a9' })
    r.click('restack', 'later', { pr: 2 })
    expect(jobs(r.send({ type: 'restackNow', pr: 2 }).commands)).toEqual([{ pr: 2, job: 'restack' }])
    const s = rig({ restack: 'offer' })
    s.approve()
    s.send({ type: 'report', pr: 1, kind: 'interface_ready' })
    s.send({ type: 'headMoved', pr: 1, sha: 'a9' })
    s.send({ type: 'onTop', pr: 2, base: 'a9' })
    expect(s.pr(2)).toMatchObject({ restack: null, baseSha: 'a9', flags: expect.objectContaining({ needsRestack: false }) })
    expect(s.card('restack', 2)).toBeUndefined()
  })

  it('takes a restack report said again (after a restart) as already recorded, not as an error', () => {
    const r = rig({ restack: 'auto' })
    r.approve()
    r.send({ type: 'report', pr: 1, kind: 'interface_ready' })
    r.pr(1).work = 'idle'
    r.pr(2).work = 'idle'
    r.send({ type: 'headMoved', pr: 1, sha: 'a9' })
    // A no-op rebase: the head stays where it was, and the flag goes.
    const head = r.pr(2).headSha!
    expect(r.send({ type: 'report', pr: 2, kind: 'restacked', sha: head, evidence: 'Current branch is up to date', git: { head, clean: true, diffChanged: false } }).notice).toBeNull()
    expect(r.pr(2).flags.needsRestack).toBe(false)
    expect(r.send({ type: 'report', pr: 2, kind: 'restacked', sha: head, evidence: 'again', git: { head, clean: true } }).notice).toBeNull()
  })

  it('tests a repo together with a paused unit that is already review-clean', () => {
    const r = rig()
    r.approve()
    r.clean(1, 'a1')
    r.pr(1).paused = true
    r.clean(2, 'b1')
    expect(r.t.integration['api']).toMatchObject({ status: 'running' })
  })

  it('restacks a paused lane onto a moved base, resuming it for that', () => {
    const r = allClean()
    r.integrate('api')
    r.integrate('web')
    r.pr(1).paused = true
    expect(jobs(r.send({ type: 'baseMoved', repo: 'api', commits: 2, conflict: false, units: [1] }).commands)).toEqual([{ pr: 1, job: 'restack' }])
    expect(r.pr(1).paused).toBe(false)
  })

  it('moves a quiet ticket on by itself after a few minutes, and says what it did', () => {
    const r = rig()
    r.approve()
    r.clean(1, 'a1')
    // PR 2 says it is coding, but no agent is at work on it (a restart lost it).
    r.pr(2).work = 'idle'
    r.pr(3).paused = true
    r.pr(3).status = 'coding'
    r.pr(3).paused = false
    r.pr(3).work = 'idle'
    r.send({ type: 'tick' })
    expect(r.t.stall).toMatchObject({ since: expect.any(Number) })
    r.advance(STALL_MS + 1)
    const res = r.send({ type: 'tick' })
    expect(res.commands).toContainEqual(expect.objectContaining({ do: 'work', pr: 2, job: { kind: 'code' } }))
    expect(r.t.log.map((l) => l.text)).toContainEqual(expect.stringMatching(/^watchdog: CHV-1-2 was coding with no agent at work/))
    expect(r.t.stall).toBeNull()
  })

  it('raises one card saying why when it cannot move a quiet ticket on, and drops it once it moves', () => {
    const r = rig()
    r.approve()
    r.clean(1, 'a1')
    r.pr(2).work = 'idle'
    r.click('feature', 'agents', { value: 4 })
    r.pr(2).paused = true
    r.pr(3).paused = true
    r.send({ type: 'tick' })
    r.advance(STALL_MS + 1)
    r.send({ type: 'tick' })
    const card = r.card('stalled')!
    expect(card.title).toBe('CHV-1 is stalled: tring cannot move it on by itself')
    expect(card.body).toContain('CHV-1-2 is paused at coding: resume it to carry on.')
    expect(card.actions.map((a) => a.id)).toEqual(['resume:2', 'resume:3'])
    expect(r.t.log.at(-1)!.text).toMatch(/^watchdog: stalled: /)
    expect(cardsFor(r.t).filter((c) => c.kind === 'stalled')).toHaveLength(1)
    r.click('stalled', 'resume:2')
    expect(r.card('stalled')).toBeUndefined()
  })

  it('leaves a ticket alone while the user has a card to answer', () => {
    const r = allClean()
    r.integrate('api', 'failing')
    r.integrate('web')
    r.advance(STALL_MS + 1)
    r.send({ type: 'tick' })
    r.advance(STALL_MS + 1)
    r.send({ type: 'tick' })
    expect(r.card('stalled')).toBeUndefined()
    expect(r.t.stall ?? null).toBeNull()
  })

  it('says on one card what it pushed, once it is up', () => {
    const r = allClean()
    r.integrate('api')
    r.integrate('web')
    expect(r.card('pushed')!.title).toBe('CHV-1: 3 branch(es) pushed, waiting for review and merge')
    expect(cardsFor(r.t).filter((c) => c.kind === 'pushed')).toHaveLength(1)
    expect(r.card('stalled')).toBeUndefined()
  })

})

describe('stack engine: questions up front, decisions during the build, the user\'s look at the end', () => {
  const ask = (r: ReturnType<typeof rig>, question: string, recommended = 0) => r.send({
    type: 'ask', question, why: 'it decides the schema', recommended,
    choices: [{ label: 'Soft delete', note: 'a deleted_at column' }, { label: 'Hard delete' }],
  })

  it('puts the planner\'s questions to the user one at a time, each on its own card with a button per choice', () => {
    const r = rig()
    r.send({ type: 'start' })
    expect(ask(r, 'How are orders deleted?').notice).toBeNull()
    const card = r.card('ask')!
    expect(card.title).toBe('CHV-1 planning, question 1: How are orders deleted?')
    expect(card.body).toContain('**A.** Soft delete (recommended): a deleted_at column')
    expect(card.actions.map((a) => a.id)).toEqual(['pick:A', 'pick:B', 'other', 'enough'])
    expect(card.actions.find((a) => a.primary)!.id).toBe('pick:A')
    // One at a time, and no plan while one waits.
    expect(ask(r, 'And paging?').notice).toMatch(/still waiting for the user/)
    expect(r.send({ type: 'planSubmitted', plan: ordersPlan() }).notice).toMatch(/not answered your question 1/)
    expect(r.click('ask', 'pick:B').commands).toContainEqual({
      do: 'notePlanner', note: { kind: 'answer', n: 1, question: 'How are orders deleted?', answer: 'B. Hard delete', closed: false },
    })
    expect(r.card('ask')).toBeUndefined()
    ask(r, 'How are orders paged?', 1)
    expect(r.card('ask')!.id).toBe('t1:ask:2')
    expect(r.click('ask', 'other').notice).toMatch(/needs a reason/)
    r.click('ask', 'other', { text: 'cursor-based, 50 a page' })
    ask(r, 'Export to CSV?')
    const enough = r.click('ask', 'enough')
    expect(enough.commands).toContainEqual(expect.objectContaining({ do: 'notePlanner', note: expect.objectContaining({ kind: 'answer', closed: true }) }))
    expect(ask(r, 'One more?').notice).toMatch(/no more questions/)
    expect(r.t.interview.map((q) => q.answer)).toEqual(['B. Hard delete', 'cursor-based, 50 a page', 'left to the planner'])
    // The answers travel with the plan.
    r.send({ type: 'planSubmitted', plan: ordersPlan() })
    expect(r.card('plan')!.body).toContain('Decided with you while planning:\n- How are orders deleted? → B. Hard delete\n- How are orders paged? → cursor-based, 50 a page')
  })

  it('takes no question once the plan is in', () => {
    const r = rig()
    r.approve()
    expect(ask(r, 'Late?').notice).toMatch(/before the plan is submitted/)
  })

  /** Every PR reviewed, both repos passing together. */
  function built() {
    const r = rig()
    r.approve()
    r.clean(1, 'a1')
    r.send({ type: 'decision', pr: 2, decision: 'Totals round half up', why: 'the plan gives no rounding; the API rounds that way' })
    r.clean(2, 'b1')
    r.clean(3, 'c1')
    r.integrate('api')
    r.integrate('web')
    return r
  }

  it('shows the pushed work for the user to look over, with the agents\' own calls', () => {
    const r = rig()
    r.approve()
    r.clean(1, 'a1')
    expect(r.card('pushed')).toBeUndefined()
    const b = built()
    const card = b.card('pushed')!
    expect(card.body).toContain('- CHV-1-2 `feature/CHV-1-2-orders-api` into `feature/CHV-1-1-orders-table`')
    expect(card.body).toContain('- CHV-1-2: Totals round half up (the plan gives no rounding; the API rounds that way)')
    expect(card.actions).toEqual([{ id: 'change', label: 'Change…', needsText: true }])
    expect(b.t.log.some((l) => l.who === 'coder' && l.text.startsWith('decided: Totals round half up'))).toBe(true)
  })

  it('sends a change the user names to that PR\'s coder, then tests, reviews and restacks it again', () => {
    const r = built()
    expect(r.click('pushed', 'change', { text: 'make it faster' }).notice).toMatch(/say which PR/)
    const res = r.click('pushed', 'change', { text: 'CHV-1-1: add an index on orders.created_at' })
    expect(jobs(res.commands)).toEqual([{ pr: 1, job: 'change' }])
    expect(res.commands).toContainEqual(expect.objectContaining({ do: 'work', pr: 1, job: { kind: 'change', text: 'CHV-1-1: add an index on orders.created_at' } }))
    expect(r.pr(1)).toMatchObject({ status: 'coding', work: 'coding', review: null, changing: true, changes: [] })
    expect(r.t.phase).toBe('building')
    expect(r.card('built')).toBeUndefined()
    expect(r.card('push', 1)).toBeUndefined()
    // Its new head restacks the PR on it without a restack card.
    r.send({ type: 'headMoved', pr: 1, sha: 'a2' })
    expect(r.pr(2).restack).toMatchObject({ approved: true })
    expect(r.card('restack', 2)).toBeUndefined()
    // Tested and reviewed again.
    r.pass(1, 'a2')
    expect(r.pr(1).reviewing).toBe(true)
    r.review(1)
    expect(r.pr(1)).toMatchObject({ status: 'review-clean', changing: false })
  })

  it('takes the orchestrator\'s tell to a built PR as a change, and to one still building as a note', () => {
    const r = rig()
    r.approve()
    expect(r.send({ type: 'tell', pr: 1, text: 'use bigint ids' }).commands).toContainEqual({ do: 'note', pr: 1, note: { kind: 'tell', text: 'use bigint ids' } })
    const b = built()
    expect(jobs(b.send({ type: 'tell', pr: 3, text: 'show totals in bold' }).commands)).toEqual([{ pr: 3, job: 'change' }])
  })

  it('holds a change for a PR that is being reviewed until the review is in', () => {
    const r = rig()
    r.approve()
    r.send({ type: 'report', pr: 1, kind: 'interface_ready' })
    r.pass(1, 'a1')
    expect(r.pr(1).reviewing).toBe(true)
    expect(jobs(r.send({ type: 'tell', pr: 1, text: 'rename total to amount' }).commands)).toEqual([])
    expect(r.pr(1).changes).toEqual(['rename total to amount'])
    expect(jobs(r.review(1).commands)).toContainEqual({ pr: 1, job: 'change' })
  })
})

describe('stack engine: follow-ups after the ticket is done', () => {
  /** Every lane pushed and merged by the user: the ticket is done. Lane 3's agent was closed with its conversation kept. */
  function done(o: RigOptions = {}) {
    const r = rig({ restack: 'auto', autoMerge: true, ...o })
    r.approve()
    r.clean(1, 'a1')
    r.clean(2, 'b1')
    r.clean(3, 'c1')
    r.integrate('api')
    r.integrate('web')
    r.t.prs[2]!.coderConversation = 'conv-3'
    for (const i of [1, 2, 3]) r.send({ type: 'merged', pr: i })
    expect(r.t.phase).toBe('done')
    return r
  }

  it('reopens a done ticket for the user\'s change: a follow-up PR off the base, by the lane\'s agent resumed', () => {
    const r = done()
    const res = r.send({ type: 'tell', pr: 3, text: 'Fix the i18n key on the orders page' })
    expect(res.notice).toBeNull()
    expect(r.t.phase).toBe('building')
    const f = r.pr(4)
    expect(f.branch).toBe('bugfix/CHV-1-fix-the-i18n-key-on-the-orders-p')
    expect(f).toMatchObject({ coderConversation: 'conv-3', followUp: { of: 3, text: 'Fix the i18n key on the orders page' } })
    expect(r.t.plan!.prs.find((x) => x.index === 4)).toMatchObject({ repo: 'web', below: null, owns: ['**'] })
    expect(res.commands).toContainEqual({ do: 'createWorktree', pr: 4, repo: 'web', branch: f.branch, from: 'origin/develop' })
    expect(res.commands).toContainEqual({ do: 'work', pr: 4, newTile: true, job: { kind: 'followUp', text: 'Fix the i18n key on the orders page', of: 3, base: 'develop' } })
    expect(r.card('feature')!.body).toMatch(/Follow-up \(reopened after it was done\)[\s\S]*CHV-1-4 `bugfix\/CHV-1-fix-the-i18n-key-on-the-orders-p` into `develop` \(after CHV-1-3\)/)
  })

  it('pushes the follow-up into the base once reviewed and tested, never merges it, and is done again when the user does', () => {
    const r = done()
    r.send({ type: 'tell', pr: 3, text: 'Fix the i18n key' })
    r.pass(4, 'f1')
    r.review(4)
    r.integrate('web')
    expect(r.pushes.at(-1)).toEqual({ pr: 4, sha: 'f1', base: 'develop' })
    expect(r.pr(4).status).toBe('pushed')
    // Into develop: the user's to merge, whatever autoMerge says.
    expect(r.merges.filter((m) => m.pr === 4)).toEqual([])
    expect(r.t.phase).not.toBe('done')
    const res = r.send({ type: 'merged', pr: 4 })
    expect(r.t.phase).toBe('done')
    expect(kinds(res.commands)).toContain('closeAll')
  })

  it('closes a follow-up that needed no change without a PR, and the ticket is done again', () => {
    const r = done()
    r.send({ type: 'tell', pr: 3, text: 'Check the Worker env is set' })
    const base = r.pr(4).baseSha!
    r.pass(4, base)
    expect(r.pr(4).status).toBe('merged')
    expect(r.t.phase).toBe('done')
    expect(r.pushes.some((p) => p.pr === 4)).toBe(false)
  })

  it('routes words with no PR by files, PR keys or repo, and sends more words for a lane to its open follow-up', () => {
    const r = done()
    r.send({ type: 'tell', text: 'the route breaks', files: ['src/routes/orders.ts'] })
    expect(r.pr(4)).toMatchObject({ followUp: { of: 2 } })
    r.send({ type: 'tell', text: 'and CHV-1-1 needs an index on db/orders.sql' })
    // db/** is PR 1's, but api already has a follow-up open: same repo, a new one for lane 1.
    expect(r.pr(5)).toMatchObject({ followUp: { of: 1 } })
    // The orders page (web) by repo.
    r.send({ type: 'tell', repo: 'web', text: 'wrong colour' })
    expect(r.pr(6)).toMatchObject({ followUp: { of: 3 } })
    // More for web: to its open follow-up, not a fourth branch.
    r.send({ type: 'tell', repo: 'web', text: 'and the title' })
    expect(r.t.prs).toHaveLength(6)
    expect(r.t.log.at(-1)).toMatchObject({ pr: 6, who: 'user', text: 'told: and the title' })
    // Naming a merged lane that has a follow-up goes to the follow-up too.
    r.send({ type: 'tell', pr: 3, text: 'also the footer' })
    expect(r.t.prs).toHaveLength(6)
  })

  it('asks which PR or repo when it cannot tell, and a cancelled ticket still takes nothing', () => {
    const r = done()
    expect(r.send({ type: 'tell', text: 'something is off' }).notice).toMatch(/say which PR \(pr\) or repo \(repo\).*api \(CHV-1-1, CHV-1-2\); web \(CHV-1-3\)/)
    expect(r.send({ type: 'tell', repo: 'nope', text: 'x' }).notice).toMatch(/no repo nope/)
    expect(r.t.phase).toBe('done')
    r.t.phase = 'abandoned'
    expect(r.send({ type: 'tell', pr: 3, text: 'x' }).notice).toBe('the ticket is abandoned')
  })

  it('makes a follow-up for a merged lane while the rest of the ticket is still open', () => {
    const r = rig({ restack: 'auto' })
    r.approve()
    r.clean(1, 'a1')
    r.clean(2, 'b1')
    r.clean(3, 'c1')
    r.integrate('api')
    r.integrate('web')
    r.send({ type: 'merged', pr: 3 })
    expect(r.t.phase).not.toBe('done')
    r.send({ type: 'tell', pr: 3, text: 'tweak the page' })
    expect(r.pr(4)).toMatchObject({ followUp: { of: 3 }, status: 'coding' })
    expect(r.t.phase).toBe('building')
  })
})

describe('stack engine: reviewers\' comments on the ticket\'s PRs', () => {
  /** Every lane reviewed, tested together and pushed (PRs open on the forge); nothing merged. */
  function pushed() {
    const r = rig({ restack: 'auto' })
    r.approve()
    r.clean(1, 'a1')
    r.clean(2, 'b1')
    r.clean(3, 'c1')
    r.integrate('api')
    r.integrate('web')
    expect(r.pr(3).status).toBe('pushed')
    return r
  }
  const matthias = (id: number, text: string, file: string | null = 'src/orders/page.ts') => ({ id, author: 'Matthias', text, file, line: file ? 7 : null })
  const notes = (cs: Command[]) => cs.flatMap((c) => (c.do === 'note' ? [{ pr: c.pr, kind: c.note.kind }] : []))

  it('reads comments for a while once a PR is pushed, and hands each new one to its agent once', () => {
    const r = pushed()
    expect(r.pr(3).commentsSince).toBeGreaterThan(0)
    const first = r.send({ type: 'prComments', pr: 3, comments: [matthias(1, 'Null check missing'), matthias(2, 'Use const')] })
    expect(first.commands).toContainEqual({ do: 'note', pr: 3, note: { kind: 'reviewComments', url: r.pr(3).prUrl, on: 3, merged: false, comments: [matthias(1, 'Null check missing'), matthias(2, 'Use const')] } })
    expect(r.t.comments!.map((c) => [c.id, c.status, c.by])).toEqual([[1, 'open', 3], [2, 'open', 3]])
    // The same comments again: nothing new, nothing changes.
    expect(r.send({ type: 'prComments', pr: 3, comments: [matthias(1, 'Null check missing'), matthias(2, 'Use const')] }).notice).toBe('unchanged')
    const again = r.send({ type: 'prComments', pr: 3, comments: [matthias(1, 'Null check missing'), matthias(2, 'Use const'), matthias(4, 'Typo')] })
    expect(again.commands.flatMap((c) => c.do === 'note' && c.note.kind === 'reviewComments' ? c.note.comments.map((x) => x.id) : [])).toEqual([4])
  })

  it('records what the agent did with each, and shows it on the lane', () => {
    const r = pushed()
    r.send({ type: 'prComments', pr: 3, comments: [matthias(1, 'Null check missing'), matthias(2, 'Rename to fooBar')] })
    expect(r.send({ type: 'commentAnswered', pr: 3, id: 1, outcome: 'fixed', text: 'added the check', commit: 'c2' }).notice).toBeNull()
    expect(r.send({ type: 'commentAnswered', pr: 3, id: 2, outcome: 'replied', text: 'the name follows the API' }).notice).toBeNull()
    expect(r.send({ type: 'commentAnswered', pr: 3, id: 2, outcome: 'replied', text: 'again' }).notice).toBe('review comment #2 is already replied')
    expect(r.send({ type: 'commentAnswered', pr: 1, id: 1, outcome: 'fixed', text: 'x' }).notice).toMatch(/no review comment #1 is CHV-1-1's/)
    expect(r.card('feature')!.body).toContain('CHV-1-3 Orders page: pushed · 2 review comments: 1 fixed, 1 replied')
  })

  it('puts a comment the agent cannot call on a card, and passes the user\'s answer back to it', () => {
    const r = pushed()
    r.send({ type: 'prComments', pr: 3, comments: [matthias(1, 'Should orders be paginated?')] })
    r.send({ type: 'commentAnswered', pr: 3, id: 1, outcome: 'ask', text: 'Paginate the list, or keep it whole?' })
    const card = r.card('comment', 3)!
    expect(card.title).toBe('CHV-1-3: Matthias\'s review comment needs your call')
    expect(card.body).toContain('> Should orders be paginated?')
    expect(card.body).toContain('CHV-1-3\'s agent asks: Paginate the list, or keep it whole?')
    const res = r.click('comment', 'comment-reply:1', { pr: 3, text: 'Keep it whole: at most 50 orders' })
    expect(res.commands).toContainEqual({ do: 'note', pr: 3, note: { kind: 'tell', text: expect.stringMatching(/answer Matthias's review comment #1 with: Keep it whole: at most 50 orders/) } })
    expect(r.t.comments![0]!.status).toBe('open')
    expect(r.card('comment', 3)).toBeUndefined()
    r.send({ type: 'commentAnswered', pr: 3, id: 1, outcome: 'ask', text: 'still unsure' })
    r.click('comment', 'comment-leave:1', { pr: 3 })
    expect(r.t.comments![0]!.status).toBe('left')
  })

  it('keeps an agent with comments to triage open, and closes it once they are answered', () => {
    const r = pushed()
    r.send({ type: 'prComments', pr: 3, comments: [matthias(1, 'x')] })
    r.t.prs[2]!.coder = { projectId: 'p1', slot: 4, claudeId: 'c-3' }
    const tick = () => step(r.t, { type: 'tick' }, { now: r.t.prs[2]!.lastActivity + IDLE_CLOSE_MS + 1, quotaHigh: false, repoIdForPath: (x) => x,
      settings: { requireFreshReview: true, autoRestack: 'auto', integrationCheck: true, defaultStrategy: 'auto', combinedPr: false, closeIdleAgents: true } }).commands
    expect(kinds(tick())).not.toContain('closeCoder')
    r.send({ type: 'commentAnswered', pr: 3, id: 1, outcome: 'replied', text: 'intended' })
    expect(tick()).toContainEqual({ do: 'closeCoder', pr: 3 })
  })

  it('takes comments that come after a PR merged into a follow-up, reopening a done ticket', () => {
    const r = pushed()
    for (const i of [1, 2, 3]) r.send({ type: 'merged', pr: i })
    expect(r.t.phase).toBe('done')
    const res = r.send({ type: 'prComments', pr: 3, comments: [matthias(1, 'Null check missing')] })
    expect(res.notice).toBeNull()
    expect(r.t.phase).toBe('building')
    expect(r.pr(4)).toMatchObject({ followUp: { of: 3 }, branch: expect.stringMatching(/^bugfix\/CHV-1-triage-the-review-comments/) })
    expect(r.t.comments![0]).toMatchObject({ pr: 3, by: 4, status: 'open' })
    // The comments first, then where to work.
    expect(notes(res.commands)).toEqual([{ pr: 4, kind: 'reviewComments' }])
    expect(jobs(res.commands)).toEqual([{ pr: 4, job: 'followUp' }])
  })

  it('hands comments still being triaged to a follow-up when their PR merges, and is not done while one waits on the user', () => {
    const r = pushed()
    r.send({ type: 'prComments', pr: 3, comments: [matthias(1, 'x'), matthias(2, 'y')] })
    r.send({ type: 'commentAnswered', pr: 3, id: 2, outcome: 'ask', text: 'which?' })
    r.send({ type: 'merged', pr: 1 })
    r.send({ type: 'merged', pr: 2 })
    r.send({ type: 'merged', pr: 3 })
    expect(r.t.comments!.find((c) => c.id === 1)).toMatchObject({ by: 4, status: 'open' })
    expect(r.pr(4).followUp).toMatchObject({ of: 3 })
    r.send({ type: 'commentAnswered', pr: 4, id: 1, outcome: 'replied', text: 'fine as is' })
    // The follow-up needed no change: closed. Comment 2 still waits on the user: not done yet.
    r.pass(4, r.pr(4).baseSha!)
    expect(r.t.phase).not.toBe('done')
    r.click('comment', 'comment-leave:2', { pr: 3 })
    expect(r.t.phase).toBe('done')
  })
})
