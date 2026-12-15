import { describe, it, expect } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ProjectInfo, SessionInfo } from '@tring/shared/protocol'
import type { Actor, TeamState } from '@tring/shared/team'
import { Inbox, type Timers } from '../src/inbox.ts'
import { TeamStore } from '../src/team/store.ts'
import { DECISION_CARD, PLAN_CARD, Team, type Delivery, type TeamSession } from '../src/team/team.ts'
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
    ['/src/s1', { repo: 'shop', root: '/src/shop', branch: 'fix/1', worktree: null, defaultBranch: 'trunk' }],
    ['/src/s2', { repo: 'shop', root: '/src/shop', branch: 'fix/1', worktree: null, defaultBranch: 'trunk' }],
  ])
  const projects = (): ProjectInfo[] => [{ id: 'p1', name: 'Alpha', root: '/src', sessions: [...sessions.values()].map((s) => s.info()) }]
  const inbox = new Inbox(() => 1, () => 'card')
  const sent: TeamState[] = []
  const delivered: Delivery[] = []
  const { timers, flush } = manualTimers()
  let id = 0
  const team = new Team({
    store, settings: () => settings, projects, session: (x) => sessions.get(x), inbox, tickets: () => [],
    broadcast: (s) => sent.push(s), deliver: { enqueue: (d) => delivered.push(d) },
    place: async (d) => places.get(d) ?? null, model: async () => null,
    now: () => 1000 + id, newId: () => `id${++id}`, timers,
  })
  /** Lets the background git and model reads land, then runs the debounce. */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 3; i++) { await new Promise((r) => setImmediate(r)); flush() }
  }
  // As start() does, without the git interval.
  team.changed()
  return { team, store, settings, sessions, places, inbox, sent, delivered, settle }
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
    expect(r.delivered.at(-1)).toMatchObject({ why: 'mention', to: { kind: 'orchestrator' } })
    await r.settle()
    expect(r.inbox.get(card.id)).toBeUndefined()
    r.team.apply({ op: 'proposePlan', workspaceId: ws, tasks: [{ title: 'Tests', role: 'tester' }] }, orch)
    expect(await r.team.act(card.id, 'approve')).toBeNull()
    expect(r.store.get().workspaces[0]!.phase).toBe('active')
    expect(r.delivered.at(-1)).toMatchObject({ why: 'plan', to: { kind: 'orchestrator' } })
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

  it('a git commit a tile runs is activity in its workspace; a branch change between reads too', async () => {
    const r = await rig()
    await r.settle()
    const ws = r.sent.at(-1)!.workspaces[0]!.id
    r.team.onHook('s1', 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'git add -A && git commit -m "Add refunds"' } })
    expect(r.store.get().activity[0]).toMatchObject({ kind: 'commit', workspaceId: ws, sessionId: 's1', text: 'tile0 committed: Add refunds' })
    r.team.onHook('s1', 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'git status' } })
    expect(r.store.get().activity[0]!.kind).toBe('commit')
    await r.team.refreshGit()
    r.places.set('/src/s1', { repo: 'shop', root: '/src/shop', branch: 'fix/2', worktree: null, defaultBranch: 'trunk' })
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
