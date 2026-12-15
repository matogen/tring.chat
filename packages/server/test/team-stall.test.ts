import { describe, it, expect } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { InboxItem, ProjectInfo, SessionInfo, SessionStatus } from '@tring/shared/protocol'
import type { Actor, AgentView, TeamState, TeamTask, WorkspaceView } from '@tring/shared/team'
import { Inbox, type Timers } from '../src/inbox.ts'
import { TeamStore } from '../src/team/store.ts'
import { Team, type Delivery, type TeamSession } from '../src/team/team.ts'
import { STALL_CARD, stallOf, StallWatch, type Stall } from '../src/team/stall.ts'
import type { TilePlace } from '../src/team/discover.ts'

const orch: Actor = { kind: 'orchestrator', label: 'orchestrator' }
const SEC = 1000

describe('stallOf', () => {
  const view = (over: Partial<WorkspaceView> = {}): WorkspaceView => ({
    id: 'w', name: 'W', source: 'team', phase: 'active', maxAgents: 4, sessionIds: ['s1', 's2'], approvals: 0,
    ...over,
  } as WorkspaceView)
  const task = (key: string, column: TeamTask['column'], sessionId: string | null = null, over: Partial<TeamTask> = {}): TeamTask => ({
    id: key, workspaceId: 'w', key, title: `task ${key}`, column, order: Number(key.slice(1)),
    assignee: sessionId ? { projectId: 'p1', slot: 1, sessionId, claude: null, name: null } : null, blockedReason: null,
    ...over,
  } as TeamTask)
  const agent = (sessionId: string, over: Partial<AgentView> = {}): AgentView => ({
    sessionId, name: sessionId === 's1' ? 'developer T1' : 'code-reviewer T5', slot: 1, claude: true, status: 'idle',
    parked: false, waiting: null, role: null, taskIds: [], workspaceId: 'w', ...over,
  } as AgentView)

  it('is a stall when tasks are left, nobody works and nothing waits on the user', () => {
    const s = stallOf(view(), [task('T1', 'in-progress', 's1'), task('T2', 'backlog')], [agent('s1', { taskIds: ['T1'] }), agent('s2')])!
    expect(s.reason).toBe('T1 in progress, assignee not working; 1 unassigned in backlog')
    expect(s.detail).toContain('- In progress: T1 task T1 (developer T1: idle)')
    expect(s.detail).toContain('- Backlog: T2 task T2 (unassigned)')
    expect(s.detail).toContain('Unassigned backlog: T2.')
    expect(s.detail).toContain('Agents: 2 of 4.')
  })

  it('is no stall when every task is done, or every open one is blocked with its reason', () => {
    expect(stallOf(view(), [task('T1', 'done', 's1')], [agent('s1', { taskIds: ['T1'] })])).toBeNull()
    expect(stallOf(view(), [task('T1', 'done'), task('T2', 'blocked', null, { blockedReason: 'needs the API key' })], [agent('s1')])).toBeNull()
    expect(stallOf(view(), [], [agent('s1')])).toBeNull()
  })

  it('is no stall while an agent works, or the user is waited on', () => {
    const tasks = [task('T1', 'backlog')]
    expect(stallOf(view(), tasks, [agent('s1', { status: 'busy' })])).toBeNull()
    expect(stallOf(view({ approvals: 1 }), tasks, [agent('s1', { waiting: 'permission' })])).toBeNull()
    expect(stallOf(view({ phase: 'done' }), tasks, [agent('s1')])).toBeNull()
  })

  it('names a review waiting on a reviewer nobody runs, and says whether one is idle', () => {
    const tasks = [task('T1', 'review', 's1')]
    const none = stallOf(view(), tasks, [agent('s1', { taskIds: ['T1'] })])!
    expect(none.reason).toBe('T1 in review, no reviewer at work')
    expect(none.detail).toContain('Waiting for review: T1; no code-reviewer is running.')
    const idle = stallOf(view(), tasks, [agent('s1', { taskIds: ['T1'] }), agent('s2', { role: 'code-reviewer' })])!
    expect(idle.detail).toContain('Waiting for review: T1; the reviewer (code-reviewer T5: idle) is not at work.')
  })

  it('says each assignee\'s state, and who sits idle on finished tasks only', () => {
    const tasks = [task('T1', 'in-progress', 's1'), task('T2', 'done', 's2'), task('T3', 'in-progress', 'gone')]
    const s = stallOf(view(), tasks, [agent('s1', { taskIds: ['T1'], status: 'exited' }), agent('s2', { taskIds: ['T2'] })])!
    expect(s.detail).toContain('T1 task T1 (developer T1: exited)')
    expect(s.detail).toContain('T3 task T3 (slot 1: no live tile)')
    expect(s.detail).toContain('Agents: 0 of 4. Idle on finished tasks only (their places are free): code-reviewer T5.')
  })
})

describe('StallWatch', () => {
  const stall = (sig = 'a'): Map<string, Stall> => new Map([['w', { reason: 'r', detail: 'd', sig }]])

  it('waits out the debounce, wakes once, then escalates to the card once', () => {
    const w = new StallWatch({ debounceMs: 90 * SEC, escalateMs: 600 * SEC })
    expect(w.update(0, stall(), true)).toMatchObject({ wake: [], cards: [] })
    expect(w.update(60 * SEC, stall(), true).stalled.size).toBe(0)
    expect(w.update(90 * SEC, stall(), true)).toMatchObject({ wake: ['w'], cards: [] })
    expect(w.update(300 * SEC, stall(), true)).toMatchObject({ wake: [], cards: [] })
    expect(w.update(690 * SEC, stall(), true)).toMatchObject({ wake: [], cards: ['w'] })
    expect(w.update(2000 * SEC, stall(), true)).toMatchObject({ wake: [], cards: ['w'] })
  })

  it('wakes again when the stall changes, and forgets it once it clears', () => {
    const w = new StallWatch({ debounceMs: 90 * SEC })
    w.update(0, stall('a'), true)
    expect(w.update(100 * SEC, stall('a'), true).wake).toEqual(['w'])
    expect(w.update(130 * SEC, stall('b'), true).wake).toEqual(['w'])
    w.update(140 * SEC, new Map(), true)
    expect(w.update(150 * SEC, stall('b'), true).stalled.size).toBe(0)
  })

  it('goes straight to the card when there is no orchestrator, and a dismissed card stays away for this stall', () => {
    const w = new StallWatch({ debounceMs: 90 * SEC })
    w.update(0, stall(), false)
    expect(w.update(90 * SEC, stall(), false)).toMatchObject({ wake: [], cards: ['w'] })
    expect(w.dismiss('w')).toBe(true)
    expect(w.update(200 * SEC, stall(), false).cards).toEqual([])
    w.update(210 * SEC, new Map(), false)
    w.update(220 * SEC, stall(), false)
    expect(w.update(320 * SEC, stall(), false).cards).toEqual(['w'])
  })
})

/** Timers run by hand. */
function manualTimers() {
  const due = new Map<number, () => void>()
  let n = 0
  const timers: Timers = { set: (fn) => { due.set(++n, fn); return n }, clear: (h) => { due.delete(h as number) } }
  const flush = (): void => { for (const [k, fn] of [...due]) { due.delete(k); fn() } }
  return { timers, flush }
}

/** Two tiles in one derived workspace, s1 holding the tasks; a clock moved by hand. */
async function rig() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-stall-'))
  const store = new TeamStore(path.join(dir, 'team.json'), path.join(dir, 'workspaces'))
  await store.load()
  const clock = { t: 1_000_000 }
  const status = new Map<string, SessionStatus>([['s1', 'idle'], ['s2', 'idle']])
  const sessionOf = (id: string, slot: number): TeamSession => ({
    id, projectId: 'p1', slot, name: `tile${slot}`, claude: { id: `c-${id}` }, agentCwd: null, cwd: `/src/${id}`,
    promptedAt: 0, stoppedAt: 0, lastError: null, transcript: null,
    info: (): SessionInfo => ({ id, projectId: 'p1', slot, name: `tile${slot}`, title: null, cwd: `/src/${id}`, command: null, color: null, status: status.get(id)!, since: 0, exitCode: null }),
  })
  const sessions = new Map([['s1', sessionOf('s1', 0)], ['s2', sessionOf('s2', 1)]])
  const place: TilePlace = { repo: 'shop', root: '/src/shop', branch: 'fix/1', worktree: '/src/shop.worktrees/fix-1', defaultBranch: 'trunk' }
  const projects = (): ProjectInfo[] => [{ id: 'p1', name: 'Alpha', root: '/src', sessions: [...sessions.values()].map((s) => s.info()) }]
  const inbox = new Inbox(() => clock.t, () => 'card')
  const added: InboxItem[] = []
  inbox.onAdded = (i) => added.push(i)
  const sent: TeamState[] = []
  const delivered: Delivery[] = []
  const settings = { superOrchestrator: true, maxAgents: 4 }
  let up = true
  const { timers, flush } = manualTimers()
  let n = 0
  const team = new Team({
    store, settings: () => settings, projects, session: (x) => sessions.get(x), inbox, tickets: () => [],
    broadcast: (s) => sent.push(s), deliver: { enqueue: (d) => delivered.push(d) }, orchestratorUp: () => up,
    place: async () => place, model: async () => null, opening: async () => null, edits: async () => [],
    now: () => clock.t, newId: () => `id${++n}`, timers, stall: { debounceMs: 90 * SEC, escalateMs: 600 * SEC },
  })
  const settle = async (): Promise<void> => { for (let i = 0; i < 3; i++) { await new Promise((r) => setImmediate(r)); flush() } }
  /** The watchdog's clock tick, `s` seconds on. */
  const after = async (s: number): Promise<void> => { clock.t += s * SEC; team.changed(); await settle() }
  team.changed()
  await settle()
  const ws = sent.at(-1)!.workspaces[0]!.id
  const view = (): WorkspaceView => sent.at(-1)!.workspaces.find((w) => w.id === ws)!
  const stallWakes = (): Delivery[] => delivered.filter((d) => d.why === 'wake' && d.replaces === `stall:${ws}`)
  const cards = (): InboxItem[] => inbox.list().filter((i) => i.id.startsWith(STALL_CARD))
  const task = (title: string): string => team.apply({ op: 'createTask', workspaceId: ws, title }, orch).id!
  return { team, store, status, inbox, added, delivered, ws, view, stallWakes, cards, task, after, settle, setUp: (v: boolean) => { up = v } }
}

describe('Team: the stall watchdog', () => {
  it('all agents idle with backlog tasks: stalled after the debounce, one wake listing the backlog', async () => {
    const r = await rig()
    r.task('Bug 2')
    r.task('Bug 4')
    await r.after(0)
    await r.after(60)
    expect(r.stallWakes()).toEqual([])
    expect(r.view().status).not.toBe('stalled')
    await r.after(31)
    expect(r.view()).toMatchObject({ status: 'stalled', stall: '2 unassigned in backlog' })
    expect(r.stallWakes()).toHaveLength(1)
    const text = r.stallWakes()[0]!.text
    expect(text).toMatch(/^\[tring team\] fix\/1: stall: 2 unassigned in backlog\./)
    expect(text).toContain('Unassigned backlog: T1, T2.')
    expect(text).toContain('Agents: 2 of 4.')
    await r.after(120)
    expect(r.stallWakes()).toHaveLength(1)
    expect(r.cards()).toEqual([])
  })

  it('all tasks done: no stall', async () => {
    const r = await rig()
    const t1 = r.task('Bug 2')
    r.team.apply({ op: 'moveTask', taskId: t1, column: 'done', index: 0 }, orch)
    await r.after(0)
    await r.after(600)
    expect(r.stallWakes()).toEqual([])
    expect(r.view().status).not.toBe('stalled')
  })

  it('only the user is waited on: no stall, and the workspace waits on you', async () => {
    const r = await rig()
    r.task('Bug 2')
    r.team.apply({ op: 'requestDecision', workspaceId: r.ws, question: 'Ship behind a flag?' }, orch)
    await r.after(0)
    await r.after(600)
    expect(r.stallWakes()).toEqual([])
    expect(r.view().status).toBe('waiting')
    expect(r.cards()).toEqual([])
  })

  it('a review task with an idle developer and no reviewer: a stall naming it', async () => {
    const r = await rig()
    const t1 = r.task('Bug 2')
    r.team.apply({ op: 'assignTask', taskId: t1, sessionId: 's1' }, orch)
    r.team.apply({ op: 'moveTask', taskId: t1, column: 'review', index: 0 }, orch)
    await r.after(0)
    await r.after(91)
    expect(r.view().stall).toBe('T1 in review, no reviewer at work')
    const text = r.stallWakes()[0]!.text
    expect(text).toContain('- In review: T1 Bug 2 (tile0: idle)')
    expect(text).toContain('Waiting for review: T1; no code-reviewer is running.')
  })

  it('an orchestrator that does not act: exactly one inbox card, announced once, gone when work resumes', async () => {
    const r = await rig()
    r.task('Bug 2')
    await r.after(0)
    await r.after(91)
    expect(r.stallWakes()).toHaveLength(1)
    await r.after(300)
    expect(r.cards()).toEqual([])
    await r.after(301)
    expect(r.cards()).toEqual([expect.objectContaining({ kind: 'team', title: 'Workspace stalled · fix/1' })])
    for (let i = 0; i < 5; i++) await r.after(60)
    expect(r.cards()).toHaveLength(1)
    expect(r.added.filter((i) => i.id.startsWith(STALL_CARD))).toHaveLength(1)
    expect(r.stallWakes()).toHaveLength(1)
    // Someone starts work: the stall and its card go.
    r.status.set('s1', 'busy')
    await r.after(1)
    expect(r.cards()).toEqual([])
    expect(r.view().status).toBe('working')
  })

  it('with the orchestrator agent off, the card comes at the debounce, and Dismiss puts it away', async () => {
    const r = await rig()
    r.setUp(false)
    r.task('Bug 2')
    await r.after(0)
    await r.after(91)
    expect(r.stallWakes()).toEqual([])
    const [card] = r.cards()
    expect(card!.message).toContain('The orchestrator agent is off.')
    expect(await r.team.act(card!.id, 'dismiss')).toBeNull()
    await r.settle()
    await r.after(60)
    expect(r.cards()).toEqual([])
  })

  it('a normal hand-off between turns, under the debounce: nothing', async () => {
    const r = await rig()
    r.task('Bug 2')
    await r.after(0)
    await r.after(60)
    r.status.set('s1', 'busy')
    await r.after(20)
    r.status.set('s1', 'idle')
    await r.after(60)
    expect(r.stallWakes()).toEqual([])
    expect(r.view().status).not.toBe('stalled')
  })
})
