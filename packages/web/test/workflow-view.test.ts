import { describe, it, expect } from 'vitest'
import { DEFAULT_WORKFLOW } from '@tring/shared/workflow'
import { pickerLabel, pickerValue, workflowControls } from '../src/workflow-view.ts'

const on = { ...DEFAULT_WORKFLOW, multiPr: true }

describe('Settings → Workflow', () => {
  it('shows only the switch while the workflow is off', () => {
    const controls = workflowControls(DEFAULT_WORKFLOW)
    expect(controls.map((c) => c.key)).toEqual(['multiPr', 'superOrchestrator', 'parkIdleMinutes', 'parkAwayMinutes', 'autoTrustTiles', 'wakeAtOnce'])
    expect(controls[0]).toMatchObject({ kind: 'toggle', value: false, disabled: false, label: 'Multi-PR workflow' })
  })

  it('shows its options once it is on, the later ones greyed', () => {
    const controls = workflowControls(on)
    expect(controls.map((c) => c.key)).toEqual([
      'multiPr', 'superOrchestrator', 'parkIdleMinutes', 'parkAwayMinutes', 'autoTrustTiles', 'wakeAtOnce', 'defaultStrategy', 'combinedPr', 'requireFreshReview', 'autoRestack', 'maxAgents', 'integrationCheck', 'maxActiveAgents', 'maxChecks', 'closeIdleAgents', 'reapOrphans', 'autoMerge',
      'models', 'models', 'models', 'models', 'maxPrLines', 'testFirst',
    ])
    const later = controls.filter((c) => c.later).map((c) => c.key)
    expect(later).toEqual(['maxPrLines', 'testFirst'])
    for (const c of controls) expect(c.disabled).toBe(c.later)
  })

  it('offers "Notify me when team agents finish", off by default, only with the Super-Orchestrator on', () => {
    expect(workflowControls({ ...DEFAULT_WORKFLOW, superOrchestrator: false }).some((c) => c.key === 'notifyTeamFinished')).toBe(false)
    const c = workflowControls({ ...DEFAULT_WORKFLOW, superOrchestrator: true }).find((x) => x.key === 'notifyTeamFinished')!
    expect(c).toMatchObject({ kind: 'toggle', value: false, label: 'Notify me when team agents finish' })
  })

  it('offers the agents slider from 4 to 16 at its current value', () => {
    const slider = workflowControls({ ...on, maxAgents: 9 }).find((c) => c.key === 'maxAgents')!
    expect(slider).toMatchObject({ kind: 'slider', min: 4, max: 16, value: 9 })
  })

  it('offers a model and an effort for each agent role, the Claude Code default first', () => {
    const models = workflowControls({ ...on, models: { ...on.models, reviewer: { model: 'opus', effort: 'xhigh' } } })
      .filter((c) => c.key === 'models')
    expect(models.map((c) => [c.role, c.label])).toEqual([
      ['planner', 'Planner'], ['coder', 'Coders'], ['reviewer', 'Reviewers'], ['integrator', 'Integration checks'],
    ])
    expect(models[2]).toMatchObject({ kind: 'model', value: { model: 'opus', effort: 'xhigh' } })
    expect(models[0]!.options!.map((o) => o.value)).toEqual(['', 'fable', 'opus', 'sonnet', 'haiku'])
    expect(models[0]!.efforts!.map((o) => o.value)).toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('offers restacking as a choice between offering and doing it', () => {
    const choice = workflowControls({ ...on, autoRestack: 'auto' }).find((c) => c.key === 'autoRestack')!
    expect(choice).toMatchObject({ kind: 'choice', value: 'auto' })
    expect(choice.options?.map((o) => o.value)).toEqual(['offer', 'auto'])
  })
})

import type { InboxItem } from '@tring/shared/protocol'
import { cardSignature, orderCards, workflowCard } from '../src/workflow-view.ts'

const item = (over: Partial<InboxItem>): InboxItem => ({ id: 'x', sessionId: '', kind: 'workflow', createdAt: 0, ...over })

describe('the plan card\'s strategy picker', () => {
  const plan = {
    id: 't1:plan:v1', sessionId: '', kind: 'workflow' as const, createdAt: 0, ticketId: 't1', title: 'Plan', message: 'x',
    actions: [
      {
        id: 'approve', label: 'Approve plan', primary: true, selected: 'stacked',
        choices: [
          { value: 'independent', label: 'Independent PRs', note: 'needs a re-plan', misfit: 'PR 2 sits on PR 1.' },
          { value: 'stacked', label: 'Stacked PRs', recommended: true, note: 'two PRs', misfit: null },
          { value: 'single', label: 'Single PR', note: 'one PR', misfit: null },
        ],
        option: { id: 'combined', label: 'Final combined PR', for: 'independent', checked: false },
      },
      { id: 'revise', label: 'Change…', needsText: true },
    ],
  }

  it('shows the picker above the buttons, the recommendation marked, the pre-selected one picked', () => {
    const v = workflowCard(plan)
    expect(v.picker).toMatchObject({ action: 'approve', selected: 'stacked' })
    expect(v.picker!.choices.map((c) => c.label)).toEqual(['Independent PRs (re-plans)', 'Stacked PRs ★ recommended', 'Single PR'])
    expect(v.buttons.map((b) => b.id)).toEqual(['approve', 'revise'])
  })

  it('says Approve plan, or Re-plan as … for a pick the plan does not fit', () => {
    const p = workflowCard(plan).picker!
    expect(pickerLabel(p, 'stacked')).toBe('Approve plan')
    expect(pickerLabel(p, 'independent')).toBe('Re-plan as independent PRs')
  })

  it('sends the pick, with the final PR only for independent PRs', () => {
    const p = workflowCard(plan).picker!
    expect(pickerValue(p, 'stacked', true)).toBe('stacked')
    expect(pickerValue(p, 'independent', false)).toBe('independent')
    expect(pickerValue(p, 'independent', true)).toBe('independent:combined')
  })
})

describe('workflow cards', () => {
  it('puts each ticket\'s feature card first, and leaves every other card where it was', () => {
    const order = orderCards([
      item({ id: 'perm', kind: 'permission', createdAt: 1 }),
      item({ id: 'plan', createdAt: 2 }),
      item({ id: 'feat', kind: 'feature', createdAt: 3 }),
      item({ id: 'reply', kind: 'reply', createdAt: 4 }),
    ])
    expect(order.map((i) => i.id)).toEqual(['feat', 'perm', 'plan', 'reply'])
  })

  it('turns actions into buttons that say what they need first', () => {
    const v = workflowCard(item({
      title: 'Plan for CHV-9: 3 PR(s)', message: '**CHV-9-1** table',
      actions: [
        { id: 'approve', label: 'Approve', primary: true },
        { id: 'revise', label: 'Change…', needsText: true },
        { id: 'agents', label: 'Agents', needsValue: { min: 4, max: 16, value: 6 } },
        { id: 'resume:3', label: 'Resume CHV-9-3', manual: true },
      ],
    }))
    expect(v).toEqual({
      pinned: false, heading: 'Plan for CHV-9: 3 PR(s)', body: '**CHV-9-1** table', picker: null,
      buttons: [
        { id: 'approve', label: 'Approve', primary: true, input: 'none', keyed: false, manual: false },
        { id: 'revise', label: 'Change…', primary: false, input: 'text', keyed: false, manual: false },
        { id: 'agents', label: 'Agents', primary: false, input: 'value', keyed: false, manual: false, min: 4, max: 16, value: 6 },
        // An override of what tring does by itself: in the Manual menu, never on a digit key.
        { id: 'resume:3', label: 'Resume CHV-9-3', primary: false, input: 'none', keyed: false, manual: true },
      ],
    })
    expect(workflowCard(item({ kind: 'feature', title: 'CHV-9 Orders' })).pinned).toBe(true)
  })

  it('asks for Cancel ticket to be typed under its warning, never on a click or a digit key', () => {
    const confirm = { word: 'cancel', warning: 'Cancelling CHV-9 stops its agents.' }
    const v = workflowCard(item({ kind: 'feature', actions: [{ id: 'cancel', label: 'Cancel ticket', confirm }] }))
    expect(v.buttons).toEqual([{ id: 'cancel', label: 'Cancel ticket', primary: false, input: 'confirm', confirm, keyed: false, manual: false }])
  })

  it('changes its signature when what the card shows changes, and only then', () => {
    const a = item({ title: 't', message: 'building · 10 %', actions: [] })
    expect(cardSignature(a)).toBe(cardSignature({ ...a, createdAt: 99 }))
    expect(cardSignature(a)).not.toBe(cardSignature({ ...a, message: 'building · 20 %' }))
    expect(cardSignature(a)).not.toBe(cardSignature({ ...a, actions: [{ id: 'push', label: 'Push' }] }))
  })
})

import type { TicketView } from '@tring/shared/workflow'
import { tabBadges, ticketTileLabels, workRows, workTitle } from '../src/workflow-view.ts'

const pr = (over: Partial<TicketView['repos'][number]['prs'][number]> & { index: number }): TicketView['repos'][number]['prs'][number] => ({
  key: `CHV-9-${over.index}`, title: `PR ${over.index}`, status: 'planned', on: 'develop', branch: 'b', prUrl: null, work: 'idle',
  reviewing: false, queued: false, needsRestack: false, blocked: null, paused: false, slot: null, ...over,
})
const view = (prs: TicketView['repos'][number]['prs'], over: Partial<TicketView> = {}, repo: Partial<TicketView['repos'][number]> = {}): TicketView => ({
  id: 't1', localKey: 'CHV-9', title: 'Orders', projectId: 'p1', phase: 'building', done: 1, total: 3, strategy: 'stacked',
  repos: [
    { id: 'api', baseBranch: 'develop', prs, integration: null, combined: null, ...repo },
    { id: 'web', baseBranch: 'develop', prs: [], integration: null, combined: null },
  ],
  ...over,
})

describe('the stack rail and tab badge', () => {
  it('badges a ticket\'s tab with how many PRs are reviewed of all', () => {
    expect(tabBadges([view([])])).toEqual({ p1: '1/3' })
    expect(tabBadges([{ ...view([]), total: 0, phase: 'planning' }])).toEqual({ p1: 'planning' })
  })

  it('draws a row per repo with PRs, bottom up, each with its status and what holds it', () => {
    const rows = workRows(view([
      pr({ index: 1, status: 'review-clean', slot: 2 }),
      pr({ index: 2, status: 'coding', on: 'CHV-9-1', work: 'coding', needsRestack: true, slot: 3 }),
      pr({ index: 3, status: 'planned', on: 'CHV-9-2', queued: true }),
      pr({ index: 4, status: 'in-review', reviewing: true, blocked: 'conflict in a.ts' }),
    ]))
    expect(rows).toHaveLength(1)
    expect(rows[0]!.repo).toBe('api')
    expect(rows[0]!.chips.map((c) => [c.key, c.label, c.marks, c.slot])).toEqual([
      ['CHV-9-1', 'review clean', [], 2],
      ['CHV-9-2', 'coding', ['needs restack'], 3],
      ['CHV-9-3', 'queued', [], null],
      ['CHV-9-4', 'being reviewed', ['stuck: conflict in a.ts'], null],
    ])
    expect(rows[0]!.chips[1]!.on).toBe('CHV-9-1')
  })

  it('says a PR waits on the peer it asked, not on the user', () => {
    const [row] = workRows(view([
      pr({ index: 3, status: 'review-clean' }),
      pr({ index: 4, status: 'coding', on: 'CHV-9-3', work: 'coding', waitingOn: 'CHV-9-3' }),
    ]))
    expect(row!.chips.map((c) => [c.key, c.label, c.marks])).toEqual([
      ['CHV-9-3', 'review clean', []],
      ['CHV-9-4', 'waiting on CHV-9-3', []],
    ])
  })

  it('joins a stack\'s units bottom up, and leaves independent ones side by side on the base', () => {
    const stacked = workRows(view([pr({ index: 1 }), pr({ index: 2, on: 'CHV-9-1' }), pr({ index: 3 })]))[0]!
    expect(stacked.shape).toBe('stack')
    expect(stacked.chips.map((c) => c.joined)).toEqual([false, true, false])
    const side = workRows(view([pr({ index: 1 }), pr({ index: 2 })], { strategy: 'independent' }))[0]!
    expect(side.shape).toBe('side')
    expect(side.chips.map((c) => c.joined)).toEqual([false, false])
  })

  it('draws a single PR as one chip of commits, each a unit, with its branch', () => {
    const row = workRows(view([pr({ index: 1, status: 'review-clean' }), pr({ index: 2, on: 'CHV-9-1', status: 'coding' })], { strategy: 'single' }, {
      combined: { branch: 'feature/CHV-9-orders', status: 'local', prUrl: null, commits: [{ unit: 1, verified: true }, { unit: 2, verified: false }] },
    }))[0]!
    expect(row.shape).toBe('single')
    expect(row.combined).toEqual({ branch: 'feature/CHV-9-orders', label: 'not pushed yet', prUrl: null })
    expect(row.chips.map((c) => [c.key, c.verified])).toEqual([['CHV-9-1', true], ['CHV-9-2', false]])
  })

  it('ends each row with its integration check, and a final PR when there is one', () => {
    const row = workRows(view([pr({ index: 1 })], { strategy: 'independent' }, {
      integration: { status: 'failing', sha: 'abc' },
      combined: { branch: 'feature/CHV-9-orders', status: 'pushed', prUrl: 'https://x/pr/9', commits: [] },
    }))[0]!
    expect(row.integration).toEqual({ state: 'failing', label: 'fails together', slot: null })
    expect(row.combined).toEqual({ branch: 'feature/CHV-9-orders', label: 'final PR open', prUrl: 'https://x/pr/9' })
    expect(workRows(view([pr({ index: 1 })]))[0]!.integration).toBeNull()
  })

  it('opens the tile at work on a PR: its reviewer\'s while it is reviewed, else its coder\'s; nothing when neither is open', () => {
    const chips = workRows(view([
      pr({ index: 1, status: 'coding', work: 'coding', slot: 2 }),
      pr({ index: 2, status: 'in-review', reviewing: true, slot: 3, reviewSlot: 7 }),
      pr({ index: 3, status: 'review-clean', slot: null, reviewSlot: 8 }),
      pr({ index: 4, status: 'planned' }),
    ]))[0]!.chips
    expect(chips.map((c) => c.slot)).toEqual([2, 7, 8, null])
    const row = workRows(view([pr({ index: 1 })], {}, { integration: { status: 'running', sha: 'm1', slot: 9 } }))[0]!
    expect(row.integration).toMatchObject({ state: 'running', slot: 9 })
    // Waiting for room under tring's limits: said so.
    const queued = workRows(view([pr({ index: 1 })], {}, { integration: { status: 'waiting', sha: null, slot: null, queued: true } }))[0]!
    expect(queued.integration).toMatchObject({ state: 'waiting', label: 'queued to test together' })
  })

  it('names a ticket\'s tiles for the picker by PR number and title, the planner and others keeping their own', () => {
    const labels = ticketTileLabels(view([
      pr({ index: 1, title: 'Orders table', slot: 2 }),
      pr({ index: 2, title: 'Orders API', slot: 3, reviewSlot: 5 }),
    ], {}, { integration: { status: 'running', sha: 'm1', slot: 6 } }))
    expect([...labels.entries()]).toEqual([[2, '1 Orders table'], [3, '2 Orders API'], [5, '2 review: Orders API'], [6, 'api: testing together']])
    expect(labels.has(1)).toBe(false)
  })

  it('titles the work view with the ticket, its strategy and its phase', () => {
    expect(workTitle(view([], { strategy: 'single', phase: 'awaiting-approval' }))).toBe('CHV-9 · single PR · awaiting approval')
    expect(workTitle(view([], { strategy: null, phase: 'planning' }))).toBe('CHV-9 · planning')
    expect(workTitle(view([], { strategy: 'stacked', phase: 'integrating', ready: true }))).toBe('CHV-9 · stacked PRs · ready to push')
  })
})

describe('workflow cards: what a digit key presses', () => {
  it('never the plan\'s approval or Cancel ticket, which take a click', () => {
    const v = workflowCard(item({
      id: 't1:plan:v1',
      actions: [
        { id: 'approve', label: 'Approve plan', primary: true, choices: [{ value: 'stacked', label: 'Stacked PRs' }, { value: 'single', label: 'Single PR' }], selected: 'stacked' },
        { id: 'revise', label: 'Change…', needsText: true },
        { id: 'cancel', label: 'Cancel ticket' },
        { id: 'agents', label: 'Agents', needsValue: { min: 4, max: 16, value: 4 } },
      ],
    }))
    expect(v.buttons.map((b) => [b.id, b.keyed])).toEqual([['approve', false], ['revise', false], ['cancel', false], ['agents', false]])
  })

  it('still the plain buttons of other cards', () => {
    const v = workflowCard(item({ id: 't1:finding', actions: [{ id: 'fix', label: 'Fix it' }, { id: 'skip', label: 'Skip…', needsText: true }] }))
    expect(v.buttons.map((b) => [b.id, b.keyed])).toEqual([['fix', true], ['skip', false]])
  })

  it('a planning question\'s choices, 1 for A and on, but never "Enough questions", which ends the interview', () => {
    const v = workflowCard(item({
      id: 't1:ask:1',
      actions: [
        { id: 'pick:A', label: 'A. Soft delete', primary: true }, { id: 'pick:B', label: 'B. Hard delete' },
        { id: 'other', label: 'Other answer…', needsText: true }, { id: 'enough', label: 'Enough questions: plan it' },
      ],
    }))
    expect(v.buttons.filter((b) => b.keyed).map((b) => b.id)).toEqual(['pick:A', 'pick:B'])
  })

  it('never what pushes, opens the final PR or cleans up', () => {
    const v = workflowCard(item({ id: 't1:push', actions: ['push', 'push-single', 'open-final', 'cleanup', 'later'].map((id) => ({ id, label: id })) }))
    expect(v.buttons.filter((b) => b.keyed).map((b) => b.id)).toEqual(['later'])
    // The built card's pushes, by their verb.
    const built = workflowCard(item({ id: 't1:built:1.a1', actions: ['push-all', 'push-stack:1', 'push-single:api', 'pick:A'].map((id) => ({ id, label: id })) }))
    expect(built.buttons.filter((b) => b.keyed).map((b) => b.id)).toEqual(['pick:A'])
  })
})
