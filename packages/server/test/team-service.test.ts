import { describe, it, expect } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ProjectInfo, SessionInfo } from '@tring/shared/protocol'
import type { Actor, TeamState } from '@tring/shared/team'
import { routeHook } from '../src/hook-route.ts'
import { Inbox, type Timers } from '../src/inbox.ts'
import { TeamStore } from '../src/team/store.ts'
import { DECISION_CARD, DONE_CARD, PLAN_CARD, Team, type Delivery, type TeamSession } from '../src/team/team.ts'
import { Deliverer, type DeliverySession } from '../src/team/deliver.ts'
import type { TilePlace } from '../src/team/discover.ts'

/** Timers run by hand. */
function manualTimers() {
  const due = new Map<number, () => void>()
  let n = 0
  const timers: Timers = {
    set: (fn) => { due.set(++n, fn); return n },
    clear: (h) => { due.delete(h as number) },
  }
  const flush = (): void => { for (const [k, fn] of [...due]) { due.delete(k); fn() } }
  return { timers, flush }
}

const orch: Actor = { kind: 'orchestrator', label: 'orchestrator' }

function sessionOf(id: string, slot: number, over: Partial<TeamSession> = {}): TeamSession {
  const s: TeamSession = {
    id, projectId: 'p1', slot, name: `tile${slot}`, claude: { id: `c-${id}` }, agentCwd: null, cwd: `/src/${id}`,
    promptedAt: 0, stoppedAt: 0, lastError: null, transcript: null,
    info: (): SessionInfo => ({
      id, projectId: 'p1', slot, name: s.name, title: null, cwd: s.cwd, command: null, color: null, status: 'idle', since: 0, exitCode: null,
    }),
    ...over,
  }
  return s
}

async function rig(on = true) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-team-svc-'))
  const store = new TeamStore(path.join(dir, 'team.json'), path.join(dir, 'workspaces'))
  await store.load()
  const settings = { superOrchestrator: on, maxAgents: 4 }
  const sessions = new Map<string, TeamSession>([['s1', sessionOf('s1', 0)], ['s2', sessionOf('s2', 1)]])
  const places = new Map<string, TilePlace | null>([
    // Both in the one linked worktree of fix/1: one derived workspace.
    ['/src/s1', { repo: 'shop', root: '/src/shop', branch: 'fix/1', worktree: '/src/shop.worktrees/fix-1', defaultBranch: 'trunk' }],
    ['/src/s2', { repo: 'shop', root: '/src/shop', branch: 'fix/1', worktree: '/src/shop.worktrees/fix-1', defaultBranch: 'trunk' }],
  ])
  const projects = (): ProjectInfo[] => [{ id: 'p1', name: 'Alpha', root: '/src', sessions: [...sessions.values()].map((s) => s.info()) }]
  /** The files each transcript has edited. */
  const edited = new Map<string, string[]>()
  /** Folders whose git lookup waits until the test lets it go. */
  const held = new Map<string, () => void>()
  const hold = new Set<string>()
  /** How often a transcript's edits were read. */
  const reads = { edits: 0 }
  const inbox = new Inbox(() => 1, () => 'card')
  const sent: TeamState[] = []
  const delivered: Delivery[] = []
  const { timers, flush } = manualTimers()
  let id = 0
  const team = new Team({
    store, settings: () => settings, projects, session: (x) => sessions.get(x), inbox, tickets: () => [],
    broadcast: (s) => sent.push(s), deliver: { enqueue: (d) => delivered.push(d) },
    place: async (d) => {
      if (hold.has(d)) await new Promise<void>((go) => held.set(d, go))
      return places.get(d) ?? null
    }, model: async () => null, opening: async () => null,
    edits: async (t) => { reads.edits++; return edited.get(t) ?? [] },
    now: () => 1000 + id, newId: () => `id${++id}`, timers,
  })
  /** Lets the background git and model reads land, then runs the debounce. */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 3; i++) { await new Promise((r) => setImmediate(r)); flush() }
  }
  // As start() does, without the git interval.
  team.changed()
  return { team, store, settings, sessions, places, edited, reads, hold, held, inbox, sent, delivered, settle }
}

describe('Team service: off means off', () => {
  it('broadcasts nothing, refuses ops and cards, and reads no git', async () => {
    const r = await rig(false)
    let reads = 0
    const team = new Team({
      store: r.store, settings: () => r.settings, projects: () => [], session: () => undefined, inbox: r.inbox, tickets: () => [],
      broadcast: (s) => r.sent.push(s), place: async () => { reads++; return null },
    })
    team.changed()
    r.team.changed()
    await r.settle()
    expect(r.sent).toEqual([])
    expect(r.team.state()).toBeNull()
    expect(r.team.apply({ op: 'createWorkspace', name: 'x', projectId: null }, { kind: 'user', label: 'you' }).error).toMatch(/off/)
    expect(await r.team.act(`${PLAN_CARD}w`, 'approve')).toMatch(/off/)
    expect(await r.team.git('anything')).toBeNull()
    await team.refreshGit()
    expect(reads).toBe(0)
    expect(r.inbox.list()).toEqual([])
    team.stop()
  })

  it('sends one enabled:false state when switched off, then nothing, and takes its cards away', async () => {
    const r = await rig()
    await r.settle()
    const ws = r.team.apply({ op: 'createWorkspace', name: 'W', projectId: 'p1' }, orch).id!
    r.team.apply({ op: 'requestDecision', workspaceId: ws, question: 'q?' }, orch)
    await r.settle()
    expect(r.inbox.list().map((i) => i.kind)).toEqual(['decision'])
    const before = r.sent.length
    r.settings.superOrchestrator = false
    r.team.changed()
    await r.settle()
    r.team.changed()
    await r.settle()
    expect(r.sent.slice(before)).toEqual([expect.objectContaining({ enabled: false, workspaces: [] })])
    expect(r.inbox.list()).toEqual([])
  })
})

describe('Team service: live state', () => {
  it('broadcasts discovered workspaces and agents once per change, debounced', async () => {
    const r = await rig()
    r.team.changed(); r.team.changed(); r.team.changed()
    await r.settle()
    const last = r.sent.at(-1)!
    expect(last.enabled).toBe(true)
    expect(last.workspaces).toEqual([expect.objectContaining({ name: 'fix/1', source: 'derived', sessionIds: ['s1', 's2'], projectName: 'Alpha' })])
    expect(last.agents.map((a) => [a.sessionId, a.repo, a.branch, a.workspaceId])).toEqual([
      ['s1', 'shop', 'fix/1', last.workspaces[0]!.id], ['s2', 'shop', 'fix/1', last.workspaces[0]!.id],
    ])
    const n = r.sent.length
    r.team.changed()
    await r.settle()
    expect(r.sent.length).toBe(n)
  })

  it('groups a tile by the linked worktree its agent edits, not the main checkout it started in', async () => {
    const r = await rig()
    const main: TilePlace = { repo: 'shop', root: '/src/shop', branch: 'hotfix/CHV-2844-logging', worktree: null, defaultBranch: 'trunk' }
    r.places.set('/src/s1', main)
    r.places.set('/src/s2', main)
    r.places.set('/src/shop-review/src', { repo: 'shop', root: '/src/shop', branch: 'review/reporting', worktree: '/src/shop-review', defaultBranch: 'trunk' })
    r.sessions.get('s1')!.transcript = '/t/s1.jsonl'
    r.sessions.get('s2')!.transcript = '/t/s2.jsonl'
    r.edited.set('/t/s1.jsonl', ['/src/shop-review/src/a.ts', '/src/shop-review/src/b.ts', 'relative.ts'])
    r.team.changed()
    await r.settle()
    await r.team.refreshGit()
    await r.settle()
    const ws = r.sent.at(-1)!.workspaces
    expect(ws.map((w) => [w.name, w.sessionIds])).toEqual([['review/reporting', ['s1']], ['tile1', ['s2']]])
    expect(ws.some((w) => w.name.includes('CHV-2844'))).toBe(false)
  })

  it('a worktree whose edits spread over many folders still holds the majority, and a seed does not count a hook edit twice', async () => {
    const r = await rig()
    const main: TilePlace = { repo: 'shop', root: '/src/shop', branch: 'trunk', worktree: null, defaultBranch: 'trunk' }
    const wt: TilePlace = { repo: 'shop', root: '/src/shop', branch: 'feature/pay', worktree: '/src/shop-pay', defaultBranch: 'trunk' }
    for (const id of ['s1', 's2']) r.places.set(`/src/${id}`, main)
    r.places.set('/src/shop/app', main)
    // Twenty edits over ten folders of the worktree, two each.
    for (let i = 0; i < 10; i++) r.places.set(`/src/shop-pay/m${i}`, wt)
    r.sessions.get('s1')!.transcript = '/t/s1.jsonl'
    r.edited.set('/t/s1.jsonl', Array.from({ length: 20 }, (_, i) => `/src/shop-pay/m${i % 10}/f${i}.ts`))
    // s2: one hook edit in the worktree, then a seed that has the same edit and one in its main checkout.
    r.sessions.get('s2')!.transcript = '/t/s2.jsonl'
    r.edited.set('/t/s2.jsonl', ['/src/shop-pay/m0/same.ts', '/src/shop/app/x.ts'])
    r.team.onHook('s2', 'PostToolUse', { tool_name: 'Edit', tool_input: { file_path: '/src/shop-pay/m0/same.ts' } })
    for (let i = 0; i < 3; i++) { await r.settle(); await r.team.refreshGit() }
    await r.settle()
    const ws = r.sent.at(-1)!.workspaces
    expect(ws.find((w) => w.sessionIds.includes('s1'))!.name).toBe('feature/pay')
    // One edit each side: no majority, so not the worktree's.
    expect(ws.find((w) => w.sessionIds.includes('s2'))!.name).toBe('tile1')
  })

  it('does not join a worktree while the folders holding most of its edits are not placed yet', async () => {
    const r = await rig()
    const main: TilePlace = { repo: 'shop', root: '/src/shop', branch: 'trunk', worktree: null, defaultBranch: 'trunk' }
    for (const id of ['s1', 's2']) r.places.set(`/src/${id}`, main)
    r.places.set('/src/shop/app', main)
    r.places.set('/src/shop-pay/m0', { repo: 'shop', root: '/src/shop', branch: 'feature/pay', worktree: '/src/shop-pay', defaultBranch: 'trunk' })
    // Nine edits in its main checkout, whose lookup is slow; one in a worktree, placed at once.
    r.hold.add('/src/shop/app')
    r.sessions.get('s1')!.transcript = '/t/s1.jsonl'
    r.edited.set('/t/s1.jsonl', [...Array.from({ length: 9 }, (_, i) => `/src/shop/app/f${i}.ts`), '/src/shop-pay/m0/a.ts'])
    const of = (): string => r.sent.at(-1)!.workspaces.find((w) => w.sessionIds.includes('s1'))!.name
    r.team.changed()
    for (let i = 0; i < 3; i++) await r.settle()
    expect(of()).toBe('tile0')
    r.held.get('/src/shop/app')!()
    for (let i = 0; i < 3; i++) await r.settle()
    expect(of()).toBe('tile0')
  })

  it('takes edits from the Edit/Write hooks and reads a transcript once, however often git is refreshed', async () => {
    const r = await rig()
    const main: TilePlace = { repo: 'shop', root: '/src/shop', branch: 'trunk', worktree: null, defaultBranch: 'trunk' }
    r.places.set('/src/s1', main)
    r.places.set('/src/s2', main)
    r.places.set('/src/shop/app', main)
    r.places.set('/src/shop-review/src', { repo: 'shop', root: '/src/shop', branch: 'review/reporting', worktree: '/src/shop-review', defaultBranch: 'trunk' })
    r.sessions.get('s1')!.transcript = '/t/s1.jsonl'
    // Forty edits in its main checkout, one in someone's worktree: not that worktree's.
    r.edited.set('/t/s1.jsonl', [...Array.from({ length: 40 }, (_, i) => `/src/shop/app/f${i}.ts`), '/src/shop-review/src/a.ts'])
    const names = (): string[][] => r.sent.at(-1)!.workspaces.map((w) => w.sessionIds)
    r.team.changed()
    await r.settle()
    for (let i = 0; i < 3; i++) { await r.team.refreshGit(); await r.settle() }
    expect(names()).toEqual([['s1'], ['s2']])
    expect(r.sent.at(-1)!.workspaces.some((w) => w.name === 'review/reporting')).toBe(false)
    expect(r.reads.edits).toBe(1)
    // Then it works in the worktree, by its hooks: past half of its edits, it is that worktree's.
    for (let i = 0; i < 45; i++) {
      r.team.onHook('s1', 'PostToolUse', { tool_name: i % 2 ? 'Write' : 'Edit', tool_input: { file_path: `/src/shop-review/src/g${i}.ts` } })
    }
    await r.settle()
    expect(r.sent.at(-1)!.workspaces.find((w) => w.sessionIds.includes('s1'))!.name).toBe('review/reporting')
    expect(r.reads.edits).toBe(1)
  })

  it('an op on a derived workspace stores it and rebroadcasts the board', async () => {
    const r = await rig()
    await r.settle()
    const ws = r.sent.at(-1)!.workspaces[0]!.id
    expect(r.team.apply({ op: 'createTask', workspaceId: ws, title: 'Refunds' }, { kind: 'user', label: 'you' }).error).toBeUndefined()
    await r.settle()
    const last = r.sent.at(-1)!
    expect(last.tasks).toEqual([expect.objectContaining({ key: 'T1', title: 'Refunds', workspaceId: ws })])
    expect(last.workspaces[0]).toMatchObject({ id: ws, counts: { backlog: 1 } })
    expect(r.store.get().workspaces.map((w) => w.id)).toEqual([ws])
  })

  it('a decision is a card; answering it posts a comment and queues the answer for the asking tile', async () => {
    const r = await rig()
    await r.settle()
    const ws = r.sent.at(-1)!.workspaces[0]!.id
    const agent: Actor = { kind: 'agent', sessionId: 's1', label: 'tile0' }
    const decision = r.team.apply({ op: 'requestDecision', workspaceId: ws, question: 'Which gateway?', options: ['A', 'B'] }, agent).id!
    await r.settle()
    const card = r.inbox.get(`${DECISION_CARD}${decision}`)!
    expect(card).toMatchObject({ kind: 'decision', sessionId: '' })
    expect(card.actions!.map((a) => a.id)).toEqual(['option:0', 'option:1', 'answer'])
    expect(r.sent.at(-1)!.agents.find((a) => a.sessionId === 's1')!.waiting).toBe('decision')
    expect(await r.team.act(card.id, 'answer')).toMatch(/answer/)
    expect(await r.team.act(card.id, 'option:1')).toBeNull()
    await r.settle()
    expect(r.inbox.get(card.id)).toBeUndefined()
    expect(r.store.get().decisions[0]).toMatchObject({ status: 'answered', answer: 'B' })
    expect(r.store.get().comments.at(-1)!.text).toContain('Answer: B')
    expect(r.delivered).toEqual([expect.objectContaining({
      why: 'decision', decisionId: decision, to: { kind: 'tile', sessionId: 's1', tile: expect.objectContaining({ slot: 0 }) },
    })])
    r.team.delivered(decision)
    expect(r.store.get().decisions[0]!.deliveredAt).not.toBeNull()
    expect(await r.team.act(card.id, 'option:0')).toMatch(/settled/)
  })

  it('a proposed plan is one card: approve makes it active; change sends it back to the orchestrator', async () => {
    const r = await rig()
    await r.settle()
    const ws = r.team.apply({ op: 'startWorkspace', name: 'ABC', projectId: 'p1', brief: 'b' }, orch).id!
    r.team.apply({ op: 'proposePlan', workspaceId: ws, tasks: [{ title: 'API', role: 'developer' }] }, orch)
    await r.settle()
    const card = r.inbox.get(`${PLAN_CARD}${ws}`)!
    expect(card).toMatchObject({ kind: 'team', title: 'Approve plan · ABC' })
    expect(card.message).toContain('**T1** API (developer)')
    expect(await r.team.act(card.id, 'change')).toMatch(/what to change/)
    expect(await r.team.act(card.id, 'change', 'add a tester')).toBeNull()
    expect(r.store.get().workspaces[0]!.phase).toBe('planning')
    expect(r.delivered.at(-1)).toMatchObject({ why: 'mention', to: { kind: 'lead' } })
    await r.settle()
    expect(r.inbox.get(card.id)).toBeUndefined()
    r.team.apply({ op: 'proposePlan', workspaceId: ws, tasks: [{ title: 'Tests', role: 'tester' }] }, orch)
    expect(await r.team.act(card.id, 'approve')).toBeNull()
    expect(r.store.get().workspaces[0]!.phase).toBe('active')
    expect(r.delivered.at(-1)).toMatchObject({ why: 'plan', to: { kind: 'lead' } })
  })

  it('delivers @mentions to the tiles they name, never the author, and assignments to the assignee', async () => {
    const r = await rig()
    await r.settle()
    const ws = r.sent.at(-1)!.workspaces[0]!.id
    r.team.apply({ op: 'setRole', workspaceId: ws, sessionId: 's2', role: 'tester' }, orch)
    await r.settle()
    const a1: Actor = { kind: 'agent', sessionId: 's1', label: 'tile0' }
    r.team.apply({ op: 'comment', workspaceId: ws, taskId: null, text: '@tester and @tile0 and @slot-1 and @user' }, a1)
    expect(r.delivered.map((d) => d.to)).toEqual([expect.objectContaining({ kind: 'tile', sessionId: 's2' })])
    const t = r.team.apply({ op: 'createTask', workspaceId: ws, title: 'x' }, orch).id!
    r.team.apply({ op: 'assignTask', taskId: t, sessionId: 's2' }, orch)
    expect(r.delivered.at(-1)).toMatchObject({ why: 'assignment', taskId: t, to: { kind: 'tile', sessionId: 's2' } })
  })

  it('"@developer T7" reaches only T7\'s agent; a bare @developer reaches every developer', async () => {
    const r = await rig()
    r.sessions.get('s1')!.name = 'developer T1'
    r.sessions.get('s2')!.name = 'developer T7'
    await r.settle()
    const ws = r.sent.at(-1)!.workspaces[0]!.id
    r.team.apply({ op: 'setRole', workspaceId: ws, sessionId: 's1', role: 'developer' }, orch)
    r.team.apply({ op: 'setRole', workspaceId: ws, sessionId: 's2', role: 'developer' }, orch)
    await r.settle()
    const said = (text: string): string[] => {
      r.delivered.length = 0
      r.team.apply({ op: 'comment', workspaceId: ws, taskId: null, text }, orch)
      return r.delivered.filter((d) => d.why === 'mention').map((d) => (d.to.kind === 'tile' ? d.to.sessionId! : 'orchestrator'))
    }
    // The whole tile name.
    expect(said('@developer T7 one more item for Part B.')).toEqual(['s2'])
    expect(said('@developer T1, thanks.')).toEqual(['s1'])
    // A whole name only: "@developer T10" is not "developer T1", and the longest name wins.
    r.sessions.get('s2')!.name = 'developer T10'
    await r.settle()
    expect(said('@developer T10 please')).toEqual(['s2'])
    expect(said('@developer T1 please')).toEqual(['s1'])
    // A role and a task key: that task's assignee, whatever its tile is called.
    r.sessions.get('s1')!.name = 'tile0'
    r.sessions.get('s2')!.name = 'tile1'
    const t = r.team.apply({ op: 'createTask', workspaceId: ws, title: 'Bug 5' }, orch).id!
    r.team.apply({ op: 'assignTask', taskId: t, sessionId: 's2' }, orch)
    await r.settle()
    expect(said('@developer T1 is the key here')).toEqual(['s2'])
    // Only a bare role broadcasts.
    expect(said('@developer please all check in')).toEqual(['s1', 's2'])
    expect(said('@slot-0 and @orchestrator')).toEqual(['s1', 'orchestrator'])
  })

  it('a git commit a tile runs is activity in its workspace; a branch change between reads too', async () => {
    const r = await rig()
    await r.settle()
    const ws = r.sent.at(-1)!.workspaces[0]!.id
    r.team.onHook('s1', 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'git add -A && git commit -m "Add refunds"' } })
    expect(r.store.get().activity[0]).toMatchObject({ kind: 'commit', workspaceId: ws, sessionId: 's1', text: 'tile0 committed: Add refunds' })
    r.team.onHook('s1', 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'git status' } })
    expect(r.store.get().activity[0]!.kind).toBe('commit')
    await r.team.refreshGit()
    r.places.set('/src/s1', { repo: 'shop', root: '/src/shop', branch: 'fix/2', worktree: '/src/shop.worktrees/fix-1', defaultBranch: 'trunk' })
    await r.team.refreshGit()
    expect(r.store.get().activity[0]).toMatchObject({ kind: 'branch-changed', workspaceId: ws, text: 'tile0 moved from fix/1 to fix/2' })
  })

  it('reports a tile\'s tool failure as a note, not an error of the tile or its workspace', async () => {
    const r = await rig()
    r.sessions.get('s1')!.lastError = 'Bash failed: boom'
    await r.settle()
    const last = r.sent.at(-1)!
    expect(last.agents.find((a) => a.sessionId === 's1')).toMatchObject({ error: null, note: 'Bash failed: boom' })
    expect(last.workspaces[0]).toMatchObject({ errors: 0 })
    expect(last.workspaces[0]!.status).not.toBe('error')
  })
})

describe('Inbox.syncTeam', () => {
  it('keeps the board cards to the list given and leaves every other card alone', () => {
    const inbox = new Inbox(() => 1, () => 'r1')
    const added: string[] = []
    inbox.onAdded = (i) => added.push(i.id)
    inbox.syncWorkflow([{ id: 't1:plan', sessionId: '', kind: 'workflow', createdAt: 0 }], false)
    inbox.reply('s1', 'done')
    inbox.syncTeam([{ id: `${DECISION_CARD}x`, sessionId: '', kind: 'decision', createdAt: 0 }], false)
    inbox.syncTeam([{ id: `${DECISION_CARD}x`, sessionId: '', kind: 'decision', createdAt: 0 }, { id: `${PLAN_CARD}w`, sessionId: '', kind: 'team', createdAt: 0 }])
    expect(added).toEqual(['r1', `${PLAN_CARD}w`])
    inbox.syncTeam([])
    expect(inbox.list().map((i) => i.kind).sort()).toEqual(['reply', 'workflow'])
  })
})

describe('Team service: a team agent reports to the orchestrator, not the user', () => {
  const agent: Actor = { kind: 'agent', sessionId: 's1', label: 'tile0' }
  /** s1 has T1; s2 is an ordinary tile in the same derived workspace. */
  async function team() {
    const r = await rig()
    await r.settle()
    const ws = r.sent.at(-1)!.workspaces[0]!.id
    const t1 = r.team.apply({ op: 'createTask', workspaceId: ws, title: 'Bug 3' }, orch).id!
    r.team.apply({ op: 'createTask', workspaceId: ws, title: 'Bug 4' }, orch)
    r.team.apply({ op: 'assignTask', taskId: t1, sessionId: 's1' }, orch)
    await r.settle()
    r.delivered.length = 0
    return { ...r, ws, t1 }
  }
  const wakes = (d: Delivery[]): Delivery[] => d.filter((x) => x.why === 'wake')

  it('its Stop with no question raises no card and logs activity; with the board unchanged it wakes no one', async () => {
    const r = await team()
    expect(r.team.teamAgent('s1')).toBe(true)
    const said = 'My plan does not clash with T1. Committed in 9cc68f5; T1 stays in review. Nothing is needed from you.'
    r.team.onHook('s1', 'Stop', { last_assistant_message: said })
    await routeHook({
      inbox: r.inbox, session: { id: 's1', hook() {}, setClaude() {} }, event: 'Stop', payload: { last_assistant_message: said },
      signal: new AbortController().signal, teamAgent: r.team.teamAgent('s1'),
    })
    await new Promise((res) => setTimeout(res, 1600))
    await r.settle()
    expect(r.inbox.list().filter((i) => i.kind === 'reply')).toEqual([])
    expect(r.store.get().activity[0]).toMatchObject({ kind: 'agent-stopped', workspaceId: r.ws })
    expect(wakes(r.delivered)).toEqual([])
  })

  it('agents acknowledging each other: turn after turn on the same board wakes no one', async () => {
    const r = await team()
    r.team.onHook('s1', 'Stop', { last_assistant_message: 'Thanks, noted. I will keep T1 as it is.' })
    r.team.onHook('s2', 'Stop', { last_assistant_message: 'Acknowledged.' })
    await r.settle()
    r.team.onHook('s1', 'Stop', { last_assistant_message: 'Sounds good.' })
    await r.settle()
    expect(wakes(r.delivered)).toEqual([])
  })

  it('a Stop after its agent moved the board wakes the orchestrator, with what it said', async () => {
    const r = await team()
    r.team.apply({ op: 'moveTask', taskId: r.t1, column: 'in-progress', index: 0 }, agent)
    r.team.onHook('s1', 'Stop', { last_assistant_message: 'Started T1: reproducing the bug.' })
    expect(wakes(r.delivered)).toEqual([])
    await r.settle()
    expect(wakes(r.delivered)).toEqual([expect.objectContaining({ to: { kind: 'lead' }, workspaceId: r.ws, taskId: r.t1 })])
    const text = wakes(r.delivered)[0]!.text
    expect(text).toContain('tile0 finished a turn on T1 (in-progress)')
    expect(text).toContain('Unassigned backlog: T2')
    expect(text).toContain('Agents: ')
  })

  it('a Stop that ends with a question wakes the orchestrator though the board is unchanged', async () => {
    const r = await team()
    r.team.onHook('s1', 'Stop', { last_assistant_message: 'Should I also fix the rounding in T2?' })
    await r.settle()
    expect(wakes(r.delivered)).toHaveLength(1)
    expect(wakes(r.delivered)[0]!.text).toContain('It ends with a question')
  })

  it('a burst of events in one window goes as one wake, with the board as it is at the end', async () => {
    const r = await team()
    r.team.apply({ op: 'moveTask', taskId: r.t1, column: 'review', index: 0 }, agent)
    r.team.onHook('s1', 'Stop', { last_assistant_message: 'T1 is ready for review.' })
    r.team.onHook('s2', 'Stop', { last_assistant_message: 'Noted.' })
    r.team.apply({ op: 'moveTask', taskId: r.t1, column: 'done', index: 0 }, agent)
    expect(wakes(r.delivered)).toEqual([])
    await r.settle()
    expect(wakes(r.delivered)).toHaveLength(1)
    const text = wakes(r.delivered)[0]!.text
    expect(text).toContain('tile0 moved T1 Bug 3 to review.')
    expect(text).toContain('tile0 moved T1 Bug 3 to done.')
    expect(text).toContain('In review: none.')
  })

  it('"Orchestrator manages this team" off: nothing in that workspace wakes anyone', async () => {
    const r = await team()
    expect(r.team.apply({ op: 'updateWorkspace', workspaceId: r.ws, managed: false }, { kind: 'user', label: 'you' }).error).toBeUndefined()
    r.team.apply({ op: 'moveTask', taskId: r.t1, column: 'review', index: 0 }, agent)
    r.team.onHook('s1', 'Stop', { last_assistant_message: 'Should I start T2?' })
    await r.settle()
    expect(wakes(r.delivered)).toEqual([])
    // On again: the next news wakes it.
    r.team.apply({ op: 'updateWorkspace', workspaceId: r.ws, managed: true }, { kind: 'user', label: 'you' })
    r.team.apply({ op: 'moveTask', taskId: r.t1, column: 'done', index: 0 }, agent)
    await r.settle()
    expect(wakes(r.delivered)).toHaveLength(1)
  })

  it('a wake still gathering is dropped when the team is switched off before it goes', async () => {
    const r = await team()
    r.team.apply({ op: 'moveTask', taskId: r.t1, column: 'review', index: 0 }, agent)
    r.team.apply({ op: 'updateWorkspace', workspaceId: r.ws, managed: false }, { kind: 'user', label: 'you' })
    await r.settle()
    expect(wakes(r.delivered)).toEqual([])
  })

  it('an ordinary tile is not a team agent: its Stop keeps the "done" card and wakes no one', async () => {
    const r = await team()
    expect(r.team.teamAgent('s2')).toBe(false)
    r.team.onHook('s2', 'Stop', { last_assistant_message: 'Done.' })
    expect(wakes(r.delivered)).toEqual([])
  })

  it('a Stop paused on its own background work wakes no one', async () => {
    const r = await team()
    r.team.onHook('s1', 'Stop', { last_assistant_message: 'Waiting for the build.', background_tasks: [{ id: 'b1', type: 'monitor', status: 'running' }] } as never)
    expect(wakes(r.delivered)).toEqual([])
  })

  it('"Notify me when team agents finish" gives the card back', async () => {
    const r = await team()
    ;(r.settings as { notifyTeamFinished?: boolean }).notifyTeamFinished = true
    expect(r.team.teamAgent('s1')).toBe(false)
  })

  it('request_decision still raises a card', async () => {
    const r = await team()
    r.team.apply({ op: 'requestDecision', workspaceId: r.ws, taskId: r.t1, question: 'Ship behind a flag?' }, agent)
    await r.settle()
    expect(r.inbox.list().map((i) => i.kind)).toEqual(['decision'])
  })

  it('moving a task to review or done wakes the orchestrator with the backlog; its own moves do not', async () => {
    const r = await team()
    r.team.apply({ op: 'moveTask', taskId: r.t1, column: 'review', index: 0 }, agent)
    await r.settle()
    expect(wakes(r.delivered)).toEqual([expect.objectContaining({ taskId: r.t1, replaces: `wake:${r.ws}` })])
    expect(wakes(r.delivered)[0]!.text).toMatch(/tile0 moved T1 Bug 3 to review\..*In review: T1\. Unassigned backlog: T2\./)
    r.team.apply({ op: 'moveTask', taskId: r.t1, column: 'in-progress', index: 0 }, agent)
    r.team.apply({ op: 'moveTask', taskId: r.t1, column: 'done', index: 0 }, orch)
    await r.settle()
    expect(wakes(r.delivered)).toHaveLength(1)
  })

  it('a task moving to review wakes the team lead, never the user\'s orchestrator', async () => {
    const r = await team()
    r.team.apply({ op: 'moveTask', taskId: r.t1, column: 'review', index: 0 }, agent)
    await r.settle()
    expect(wakes(r.delivered)).toEqual([expect.objectContaining({ to: { kind: 'lead' }, taskId: r.t1 })])
    expect(r.delivered.filter((d) => d.to.kind === 'orchestrator')).toEqual([])
  })

  it('the user\'s orchestrator conversation gets no "[tring team]" turn: every team event is typed into the lead', async () => {
    const r = await team()
    // Every kind of team news: a turn that moved the board, a review, a question, @orchestrator, a decision answered.
    r.team.apply({ op: 'moveTask', taskId: r.t1, column: 'in-progress', index: 0 }, agent)
    r.team.onHook('s1', 'Stop', { last_assistant_message: 'Started T1.' })
    await r.settle()
    r.team.apply({ op: 'moveTask', taskId: r.t1, column: 'review', index: 0 }, agent)
    r.team.onHook('s1', 'Stop', { last_assistant_message: 'T1 is ready. Shall I take T2?' })
    r.team.apply({ op: 'comment', workspaceId: r.ws, taskId: r.t1, text: '@orchestrator T1 is in review' }, agent)
    const x = r.team.apply({ op: 'requestDecision', workspaceId: r.ws, question: 'Flag?' }, orch).id!
    r.team.apply({ op: 'answerDecision', decisionId: x, answer: 'yes' }, { kind: 'user', label: 'you' })
    await r.settle()
    const news = r.delivered.filter((d) => d.text.startsWith('[tring team]'))
    expect(news.length).toBeGreaterThanOrEqual(4)
    // Through the real queue: the user's orchestrator and the lead are both idle and free.
    const fake = (id: string): DeliverySession & { typed: string[] } => ({
      id, projectId: '', slot: -1, claude: { id: `c-${id}` }, tracker: { status: 'idle', since: 0 }, typed: [],
      agentUp: () => true, write: () => {},
    })
    const user = fake('orchestrator')
    const lead = fake('lead')
    const d = new Deliverer({
      session: () => undefined, at: () => undefined, orchestrator: () => user, lead: () => lead, inbox: { list: () => [] },
      type: (s, text) => (s as typeof user).typed.push(text), now: () => 1e9,
    })
    for (const item of news) { d.enqueue(item); for (let i = 0; i < 10; i++) d.tick() }
    expect(user.typed).toEqual([])
    expect(lead.typed.length).toBe(news.length)
  })

  it('the lead\'s own words are not a board move: an agent\'s new task, then its Stop, still wakes it', async () => {
    const r = await team()
    r.team.apply({ op: 'createTask', workspaceId: r.ws, title: 'Found another bug' }, agent)
    // The lead's reply to an earlier wake lands meanwhile.
    r.team.typed({ to: { kind: 'lead' }, why: 'wake', workspaceId: r.ws, taskId: null, text: 'x' })
    r.team.leadSaid('Nothing to do.')
    r.team.onHook('s1', 'Stop', { last_assistant_message: 'Logged T3 for the bug I found.' })
    await r.settle()
    expect(wakes(r.delivered)).toHaveLength(1)
    expect(wakes(r.delivered)[0]!.text).toContain('Unassigned backlog: T2, T3.')
  })

  it('where the orchestrator does not manage the team, @orchestrator and its decisions\' answers go to the user\'s orchestrator', async () => {
    const r = await team()
    r.team.apply({ op: 'updateWorkspace', workspaceId: r.ws, managed: false }, { kind: 'user', label: 'you' })
    r.team.apply({ op: 'comment', workspaceId: r.ws, taskId: null, text: '@orchestrator which task next?' }, agent)
    const x = r.team.apply({ op: 'requestDecision', workspaceId: r.ws, question: 'Flag?' }, orch).id!
    r.team.apply({ op: 'answerDecision', decisionId: x, answer: 'yes' }, { kind: 'user', label: 'you' })
    expect(r.delivered.filter((d) => d.why === 'mention' || d.why === 'decision').map((d) => d.to.kind)).toEqual(['orchestrator', 'orchestrator'])
  })

  it('the lead\'s reply goes into the Activity of the workspace it was told about', async () => {
    const r = await team()
    r.team.apply({ op: 'moveTask', taskId: r.t1, column: 'review', index: 0 }, agent)
    await r.settle()
    r.team.typed(wakes(r.delivered)[0]!)
    r.team.leadSaid('Gave T1 to the reviewer.\nNothing else to do.')
    expect(r.store.get().activity[0]).toMatchObject({ workspaceId: r.ws, kind: 'note', text: 'team lead: Gave T1 to the reviewer.' })
  })

  it('a team whose every task is done is one card for the user, until dismissed', async () => {
    const r = await team()
    const t2 = r.store.get().tasks.find((t) => t.key === 'T2')!.id
    r.team.apply({ op: 'moveTask', taskId: r.t1, column: 'done', index: 0 }, agent)
    await r.settle()
    expect(r.inbox.list().filter((i) => i.id.startsWith(DONE_CARD))).toEqual([])
    r.team.apply({ op: 'moveTask', taskId: t2, column: 'done', index: 0 }, agent)
    await r.settle()
    const card = r.inbox.get(`${DONE_CARD}${r.ws}`)!
    expect(card).toMatchObject({ kind: 'team', title: 'Team done · fix/1' })
    expect(card.message).toContain('All 2 tasks reviewed and done.')
    expect(await r.team.act(card.id, 'dismiss')).toBeNull()
    await r.settle()
    expect(r.inbox.get(card.id)).toBeUndefined()
  })

  it('counts agents as the limit does: one whose every task is done frees its place', async () => {
    const r = await team()
    r.team.apply({ op: 'moveTask', taskId: r.t1, column: 'review', index: 0 }, agent)
    await r.settle()
    // s1 on T1 in review, s2 holding no task: both count.
    expect(wakes(r.delivered).at(-1)!.text).toContain('Agents: 2 of 4.')
    r.team.apply({ op: 'moveTask', taskId: r.t1, column: 'done', index: 0 }, agent)
    await r.settle()
    expect(wakes(r.delivered).at(-1)!.text).toContain('Agents: 1 of 4.')
  })
})
