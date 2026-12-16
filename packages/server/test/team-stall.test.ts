import { describe, it, expect } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { InboxItem, ProjectInfo, SessionInfo, SessionStatus } from '@tring/shared/protocol'
import type { Actor, AgentView, TeamState, TeamTask, WorkspaceView } from '@tring/shared/team'
import { Inbox, type Timers } from '../src/inbox.ts'
import { TeamStore } from '../src/team/store.ts'
import { LEAD_OFF_CARD, Team, type Delivery, type TeamSession } from '../src/team/team.ts'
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

  it('watches only a board the orchestrator runs, once its plan is approved', () => {
    const tasks = [task('T1', 'backlog')]
    expect(stallOf(view(), tasks, [agent('s1')])).not.toBeNull()
    for (const source of ['manual', 'derived', 'ticket'] as const) expect(stallOf(view({ source }), tasks, [agent('s1')])).toBeNull()
    expect(stallOf(view({ phase: 'planning' }), tasks, [agent('s1')])).toBeNull()
  })

  it('is the same stall, whatever its agents do, until a task moves', () => {
    const tasks = [task('T1', 'in-progress', 's1')]
    const a = stallOf(view(), tasks, [agent('s1', { taskIds: ['T1'] })])!
    expect(stallOf(view(), tasks, [agent('s1', { taskIds: ['T1'], parked: true })])!.sig).toBe(a.sig)
    expect(stallOf(view(), [task('T1', 'review', 's1')], [agent('s1', { taskIds: ['T1'] })])!.sig).not.toBe(a.sig)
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
  const none = new Map<string, Stall>()
  const cards = (t: { cards: Map<string, Stall> }): string[] => [...t.cards.keys()]
  const watch = () => new StallWatch({ debounceMs: 90 * SEC, escalateMs: 600 * SEC, rewakeMs: [300 * SEC, 900 * SEC], graceMs: 900 * SEC })

  it('waits out the debounce, wakes, backs off before waking again, and escalates to the card once', () => {
    const w = watch()
    expect(w.update(0, stall(), true).wake).toEqual([])
    expect(w.update(60 * SEC, stall(), true).stalled.size).toBe(0)
    expect(w.update(90 * SEC, stall(), true).wake).toEqual(['w'])
    expect(w.update(300 * SEC, stall(), true).wake).toEqual([])
    // 5 min after the first wake, then 15 after that.
    expect(w.update(390 * SEC, stall(), true).wake).toEqual(['w'])
    const t = w.update(690 * SEC, stall(), true)
    expect([t.wake, cards(t)]).toEqual([[], ['w']])
    expect(w.update(1290 * SEC, stall(), true).wake).toEqual(['w'])
    expect(cards(w.update(2000 * SEC, stall(), true))).toEqual(['w'])
  })

  it('an agent nudged into one turn that says it waits, then idles: the same stall, no new wake within the back-off', () => {
    const w = watch()
    w.update(0, stall(), true)
    expect(w.update(90 * SEC, stall(), true).wake).toEqual(['w'])
    // Busy for a turn: no stall, then the same board stalled again.
    expect(w.update(120 * SEC, none, true).stalled.size).toBe(0)
    const back = w.update(180 * SEC, stall(), true)
    expect(back.stalled.has('w')).toBe(true)
    expect(back.wake).toEqual([])
    for (let t = 200; t < 390; t += 30) expect(w.update(t * SEC, t % 60 ? none : stall(), true).wake).toEqual([])
    expect(w.update(390 * SEC, stall(), true).wake).toEqual(['w'])
  })

  it('a task moving is news: a new stall, with its own debounce and wake', () => {
    const w = watch()
    w.update(0, stall('a'), true)
    expect(w.update(90 * SEC, stall('a'), true).wake).toEqual(['w'])
    expect(w.update(100 * SEC, stall('b'), true).stalled.size).toBe(0)
    expect(w.update(190 * SEC, stall('b'), true).wake).toEqual(['w'])
  })

  it('forgets a stall that stays cleared past the grace', () => {
    const w = watch()
    w.update(0, stall(), true)
    w.update(90 * SEC, stall(), true)
    w.update(100 * SEC, none, true)
    w.update(1000 * SEC, none, true)
    expect(w.update(1010 * SEC, stall(), true).stalled.size).toBe(0)
    expect(w.update(1100 * SEC, stall(), true).wake).toEqual(['w'])
  })

  it('goes straight to the card when there is no orchestrator, keeps it through a brief clear, and a dismissed card stays away for this stall', () => {
    const w = watch()
    w.update(0, stall(), false)
    expect(cards(w.update(90 * SEC, stall(), false))).toEqual(['w'])
    expect(cards(w.update(100 * SEC, none, false))).toEqual(['w'])
    expect(w.dismiss('w')).toBe(true)
    expect(cards(w.update(200 * SEC, stall(), false))).toEqual([])
    w.update(210 * SEC, stall('b'), false)
    expect(cards(w.update(320 * SEC, stall('b'), false))).toEqual(['w'])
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
async function rig(o: { leadDown?: string; agentUp?: boolean; startTask?: (workspaceId: string, key: string) => Promise<string> } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-stall-'))
  const store = new TeamStore(path.join(dir, 'team.json'), path.join(dir, 'workspaces'))
  await store.load()
  const clock = { t: 1_000_000 }
  const status = new Map<string, SessionStatus>([['s1', 'idle'], ['s2', 'idle']])
  const exitCode = new Map<string, number | null>()
  const sessionOf = (id: string, slot: number): TeamSession => ({
    id, projectId: 'p1', slot, name: `tile${slot}`, claude: { id: `c-${id}` }, agentCwd: null, cwd: `/src/${id}`,
    promptedAt: 0, stoppedAt: 0, lastError: null, transcript: null,
    info: (): SessionInfo => ({ id, projectId: 'p1', slot, name: `tile${slot}`, title: null, cwd: `/src/${id}`, command: null, color: null, status: status.get(id)!, since: 0, exitCode: exitCode.get(id) ?? null }),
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
  const started: string[] = []
  // A lead that comes up when started, the way index.ts starts it.
  const lead = { down: () => (up ? null : o.leadDown ?? 'The team lead is off.'), start: async () => { started.push('lead'); up = true; return null } }
  const { timers, flush } = manualTimers()
  let n = 0
  const team = new Team({
    store, settings: () => settings, projects, session: (x) => sessions.get(x), inbox, tickets: () => [],
    broadcast: (s) => sent.push(s), deliver: { enqueue: (d) => delivered.push(d) }, orchestratorUp: () => up,
    lead, agentUp: () => o.agentUp ?? false, ...(o.startTask ? { startTask: o.startTask } : {}),
    place: async () => place, model: async () => null, opening: async () => null, edits: async () => [],
    now: () => clock.t, newId: () => `id${++n}`, timers, stall: { debounceMs: 90 * SEC, escalateMs: 600 * SEC, rewakeMs: [300 * SEC, 900 * SEC], graceMs: 900 * SEC },
  })
  const settle = async (): Promise<void> => { for (let i = 0; i < 3; i++) { await new Promise((r) => setImmediate(r)); flush() } }
  /** The watchdog's clock tick, `s` seconds on. */
  const after = async (s: number): Promise<void> => { clock.t += s * SEC; team.changed(); await settle() }
  team.changed()
  await settle()
  const ws = team.run({ op: 'startWorkspace', name: 'Reliability', projectId: 'p1', brief: 'Fix the tiles.' }, orch).id!
  team.apply({ op: 'updateWorkspace', workspaceId: ws, phase: 'active' }, orch)
  for (const sessionId of ['s1', 's2']) team.apply({ op: 'attachTile', workspaceId: ws, sessionId }, orch)
  await settle()
  const view = (): WorkspaceView => sent.at(-1)!.workspaces.find((w) => w.id === ws)!
  const stallWakes = (): Delivery[] => delivered.filter((d) => d.why === 'wake' && d.text.includes(': stall: '))
  const cards = (): InboxItem[] => inbox.list().filter((i) => i.id.startsWith(STALL_CARD))
  const task = (title: string): string => team.apply({ op: 'createTask', workspaceId: ws, title }, orch).id!
  return { team, store, status, exitCode, inbox, added, delivered, started, ws, view, stallWakes, cards, task, after, settle, setUp: (v: boolean) => { up = v } }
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
    expect(text).toMatch(/^\[tring team\] Reliability: stall: 2 unassigned in backlog\./)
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
    expect(r.cards()).toEqual([expect.objectContaining({ kind: 'team', title: 'Workspace stalled · Reliability' })])
    for (let i = 0; i < 5; i++) await r.after(60)
    expect(r.cards()).toHaveLength(1)
    expect(r.added.filter((i) => i.id.startsWith(STALL_CARD))).toHaveLength(1)
    // Woken at the debounce, and again only on the back-off: 5 min later.
    expect(r.stallWakes()).toHaveLength(2)
    // Someone starts work: the stall goes at once; its card through a turn's grace, then goes too.
    r.status.set('s1', 'busy')
    await r.after(1)
    expect(r.view().status).toBe('working')
    expect(r.cards()).toHaveLength(1)
    await r.after(91)
    expect(r.cards()).toEqual([])
    expect(r.added.filter((i) => i.id.startsWith(STALL_CARD))).toHaveLength(1)
  })

  it('with the orchestrator agent off, the card comes at the debounce, and Dismiss puts it away', async () => {
    const r = await rig()
    r.setUp(false)
    r.task('Bug 2')
    await r.after(0)
    await r.after(91)
    expect(r.stallWakes()).toEqual([])
    const [card] = r.cards()
    expect(card!.message).toContain('No one is assigning its tasks: The team lead is off.')
    expect(await r.team.act(card!.id, 'dismiss')).toBeNull()
    await r.settle()
    await r.after(60)
    expect(r.cards()).toEqual([])
  })

  it('a manual board with open tasks and nobody at work is never stalled', async () => {
    const r = await rig()
    const user: Actor = { kind: 'user', label: 'you' }
    const mine = r.team.apply({ op: 'createWorkspace', name: 'My list', projectId: 'p1' }, user).id!
    r.team.apply({ op: 'createTask', workspaceId: mine, title: 'Someday' }, user)
    r.setUp(false)
    await r.after(0)
    await r.after(600)
    expect(r.cards()).toEqual([])
    expect(r.team.state()!.workspaces.find((w) => w.id === mine)!.status).not.toBe('stalled')
  })

  it('an agent nudged into a one-turn reply on the same board: no second wake within the back-off', async () => {
    const r = await rig()
    const t1 = r.task('Bug 2')
    r.team.apply({ op: 'assignTask', taskId: t1, sessionId: 's1' }, orch)
    r.team.apply({ op: 'moveTask', taskId: t1, column: 'in-progress', index: 0 }, orch)
    await r.after(0)
    await r.after(91)
    expect(r.stallWakes()).toHaveLength(1)
    for (let i = 0; i < 4; i++) {
      r.status.set('s1', 'busy')
      await r.after(20)
      r.status.set('s1', 'idle')
      await r.after(40)
    }
    expect(r.stallWakes()).toHaveLength(1)
    expect(r.view().status).toBe('stalled')
  })

  it('an exited agent\'s error outranks the stall in the header', async () => {
    const r = await rig()
    r.task('Bug 2')
    r.status.set('s1', 'exited')
    r.exitCode.set('s1', 1)
    await r.after(0)
    await r.after(91)
    expect(r.view().status).toBe('error')
    expect(r.stallWakes()).toHaveLength(1)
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

describe('Team: no team lead to take an approved plan', () => {
  /** A workspace the orchestrator just made, with a plan waiting for the user. */
  async function planned(o: Parameters<typeof rig>[0] = {}) {
    const r = await rig(o)
    const ws = r.team.run({ op: 'startWorkspace', name: 'STARLEXIS - QCL', projectId: 'p1', brief: 'Build it.' }, orch).id!
    r.team.apply({ op: 'proposePlan', workspaceId: ws, tasks: [{ title: 'Research' }, { title: 'Build' }, { title: 'Test' }] }, orch)
    await r.settle()
    const leadOff = (): InboxItem[] => r.inbox.list().filter((i) => i.id.startsWith(LEAD_OFF_CARD))
    const approve = async (): Promise<void> => { expect(r.team.apply({ op: 'approvePlan', workspaceId: ws }, { kind: 'user', label: 'you' }).error).toBeUndefined(); await r.settle() }
    return { ...r, qcl: ws, leadOff, approve }
  }

  it('with the lead up, the approval goes to the lead, and no card', async () => {
    const r = await planned()
    await r.approve()
    expect(r.delivered.filter((d) => d.why === 'plan')).toEqual([expect.objectContaining({ to: { kind: 'lead' }, text: '[tring team] The plan for STARLEXIS - QCL is approved: assign its tasks.' })])
    expect(r.leadOff()).toEqual([])
  })

  it('with the lead down and the orchestrator up, the approval goes to the orchestrator conversation at once', async () => {
    const r = await planned({ agentUp: true, leadDown: 'The team lead is stuck on Claude Code\'s "trust this folder?" prompt.' })
    r.setUp(false)
    await r.approve()
    const [d] = r.delivered.filter((x) => x.why === 'plan')
    expect(d).toMatchObject({ to: { kind: 'orchestrator' }, workspaceId: r.qcl })
    expect(d!.text).toMatch(/^\[tring team\] The plan for STARLEXIS - QCL is approved: assign its tasks\./)
    expect(d!.text).toContain('trust this folder')
    expect(d!.text).toContain('assign_task')
    expect(d!.text).toContain('Unassigned backlog: T1, T2, T3. Agents: 0 of 4.')
    expect(r.store.get().activity.some((a) => a.workspaceId === r.qcl && /orchestrator was asked to assign/.test(a.text))).toBe(true)
    expect(r.leadOff()).toEqual([])
  })

  it('with no one up, the user gets a card right away, saying why, and "Turn on team lead" starts it and hands it the board', async () => {
    const r = await planned({ leadDown: 'The orchestrator agent is off, and the team lead runs only while it is on.' })
    r.setUp(false)
    await r.approve()
    // Not the stall watch's debounce: the card is there now.
    const [card] = r.leadOff()
    expect(card).toMatchObject({ kind: 'team', title: 'Plan approved · STARLEXIS - QCL · no one to assign it' })
    expect(card!.message).toContain('The orchestrator agent is off, and the team lead runs only while it is on.')
    expect(card!.actions?.map((a) => a.id)).toEqual(['lead-on', 'dismiss'])
    // Also kept for the lead: one that comes back by itself takes it without the user.
    expect(r.delivered.filter((d) => d.why === 'plan')).toEqual([expect.objectContaining({ to: { kind: 'lead' }, replaces: `plan:${r.qcl}` })])
    expect(await r.team.act(card!.id, 'lead-on')).toBeNull()
    await r.settle()
    expect(r.started).toEqual(['lead'])
    const wake = r.delivered.filter((d) => d.to.kind === 'lead').at(-1)
    // It replaces the queued approval rather than adding a second "assign".
    expect(wake).toMatchObject({ replaces: `plan:${r.qcl}` })
    expect(wake!.text).toContain('the user turned the team lead on')
    expect(wake!.text).toContain('Unassigned backlog: T1, T2, T3.')
    expect(r.leadOff()).toEqual([])
  })

  it('a team the user took off the orchestrator: the card says so, and the button gives it back', async () => {
    const r = await planned({ agentUp: true })
    r.team.apply({ op: 'updateWorkspace', workspaceId: r.qcl, managed: false }, { kind: 'user', label: 'you' })
    await r.approve()
    // Not routed to the orchestrator: the user said it does not manage this team.
    expect(r.delivered.filter((d) => d.why === 'plan')).toEqual([])
    const [card] = r.leadOff()
    expect(card!.message).toContain('"Orchestrator manages this team" is off for this workspace')
    expect(await r.team.act(card!.id, 'lead-on')).toBeNull()
    await r.settle()
    expect(r.store.get().workspaces.find((w) => w.id === r.qcl)!.managed).toBe(true)
    // The lead was up all along: nothing to start, only the board to hand it.
    expect(r.started).toEqual([])
    expect(r.delivered.some((d) => d.to.kind === 'lead' && d.text.includes('turned the team lead on'))).toBe(true)
  })

  it('a lead that comes back by itself: the card goes, and its approval was already waiting for it', async () => {
    const r = await planned()
    r.setUp(false)
    await r.approve()
    expect(r.leadOff()).toHaveLength(1)
    r.setUp(true)
    r.team.changed()
    await r.settle()
    expect(r.leadOff()).toEqual([])
    expect(r.delivered.some((d) => d.to.kind === 'lead' && d.why === 'plan')).toBe(true)
  })

  it('the stall card says why the lead is off and offers to turn it on', async () => {
    const r = await rig({ leadDown: 'The team lead\'s Claude Code exited.' })
    r.setUp(false)
    r.task('Bug 2')
    await r.after(0)
    await r.after(91)
    const [card] = r.cards()
    expect(card!.message).toContain('No one is assigning its tasks: The team lead\'s Claude Code exited.')
    expect(card!.actions?.map((a) => a.id)).toEqual(['lead-on', 'dismiss'])
    expect(await r.team.act(card!.id, 'lead-on')).toBeNull()
    await r.settle()
    expect(r.started).toEqual(['lead'])
    expect(r.cards()).toEqual([])
    expect(r.delivered.some((d) => d.to.kind === 'lead' && d.text.includes('Unassigned backlog: T1.'))).toBe(true)
  })

  it('a lead that cannot start: the button says why', async () => {
    const r = await planned()
    r.setUp(false)
    await r.approve()
    const [card] = r.leadOff()
    ;(r.team as unknown as { d: { lead: { start(): Promise<string | null> } } }).d.lead.start = async () => 'the tring MCP relay is missing'
    expect(await r.team.act(card!.id, 'lead-on')).toBe('the tring MCP relay is missing')
  })
})

describe('Team: an approved plan starts its first task itself', () => {
  async function approved(o: Parameters<typeof rig>[0] = {}, managed = true) {
    const r = await rig(o)
    const ws = r.team.run({ op: 'startWorkspace', name: 'StarLexis AI Jira ticket planner', projectId: 'p1', brief: 'Plan it.' }, orch).id!
    r.team.apply({ op: 'proposePlan', workspaceId: ws, tasks: [{ title: 'Research' }, { title: 'Build' }, { title: 'Test' }] }, orch)
    if (!managed) r.team.apply({ op: 'updateWorkspace', workspaceId: ws, managed: false }, { kind: 'user', label: 'you' })
    await r.settle()
    expect(r.team.apply({ op: 'approvePlan', workspaceId: ws }, { kind: 'user', label: 'you' }).error).toBeUndefined()
    await r.settle()
    const notes = (): string[] => r.store.get().activity.filter((a) => a.workspaceId === ws && a.kind === 'note').map((a) => a.text)
    return { ...r, ws, notes }
  }

  it('starts the first task in plan order, and tells the lead the rest are its own', async () => {
    const started: string[] = []
    const r = await approved({ startTask: async (w, key) => { started.push(`${w}:${key}`); return 'Opened slot 1.' } })
    expect(started).toEqual([`${r.ws}:T1`])
    expect(r.notes()).toContain('plan approved: tring started T1 Research. Opened slot 1.')
    const [plan] = r.delivered.filter((d) => d.why === 'plan')
    expect(plan).toMatchObject({ to: { kind: 'lead' } })
    expect(plan!.text).toContain('tring is starting T1 Research itself; assign the next tasks while under the limit, in order and as their dependencies allow.')
  })

  it('starts it even with no lead and no orchestrator up: the approval never waits on a conversation', async () => {
    const started: string[] = []
    const r = await rig({ startTask: async (_w, key) => { started.push(key); return 'ok' } })
    r.setUp(false)
    const ws = r.team.run({ op: 'startWorkspace', name: 'STARLEXIS - QCL', projectId: 'p1', brief: '' }, orch).id!
    r.team.apply({ op: 'proposePlan', workspaceId: ws, tasks: [{ title: 'A' }, { title: 'B' }] }, orch)
    r.team.apply({ op: 'approvePlan', workspaceId: ws }, { kind: 'user', label: 'you' })
    await r.settle()
    expect(started).toEqual(['T1'])
  })

  it('a team the user took off the orchestrator is left to the user: nothing started', async () => {
    const started: string[] = []
    await approved({ startTask: async (_w, key) => { started.push(key); return 'ok' } }, false)
    expect(started).toEqual([])
  })

  it('a start that fails says why in the workspace activity, and the lead is still told to assign', async () => {
    const r = await approved({ startTask: async () => { throw new Error("its tab is closed") } })
    expect(r.notes()).toContain("plan approved, but tring could not start T1 Research: its tab is closed")
    expect(r.delivered.some((d) => d.why === 'plan' && d.to.kind === 'lead')).toBe(true)
  })
})

describe('Team: a member who finishes takes their next planned task', () => {
  /** A plan whose T1 and T3 the plan gave to the same member, T2 to another; T1 already started. */
  async function handing(o: { managed?: boolean } = {}) {
    const started: string[] = []
    const r = await rig({ startTask: async (_w, key) => { started.push(key); return 'Gave it to their agent.' } })
    const ws = r.team.run({ op: 'startWorkspace', name: 'StarLexis', projectId: 'p1', brief: '' }, orch).id!
    const [amara, jonas] = r.store.get().workspaces.find((w) => w.id === ws)!.roster!
    r.team.apply({ op: 'proposePlan', workspaceId: ws, tasks: [
      { title: 'Scaffold', member: amara!.name }, { title: 'Design', member: jonas!.name }, { title: 'Projects', member: amara!.name },
    ] }, orch)
    if (o.managed === false) r.team.apply({ op: 'updateWorkspace', workspaceId: ws, managed: false }, { kind: 'user', label: 'you' })
    r.team.apply({ op: 'approvePlan', workspaceId: ws }, { kind: 'user', label: 'you' })
    await r.settle()
    const id = (key: string): string => r.store.get().tasks.find((t) => t.workspaceId === ws && t.key === key)!.id
    const move = async (key: string, column: TeamTask['column']): Promise<void> => {
      r.team.apply({ op: 'moveTask', taskId: id(key), column, index: 0 }, orch)
      await r.after(1)
    }
    return { r, ws, amara: amara!, started, move }
  }

  it('T1 done: tring gives T3, the next one the plan named the same member for, skipping the other member\'s T2', async () => {
    const { r, ws, amara, started, move } = await handing()
    expect(started).toEqual(['T1'])
    await move('T1', 'done')
    expect(started).toEqual(['T1', 'T3'])
    expect(r.store.get().activity.some((a) => a.workspaceId === ws && a.text === `${amara.name} finished their task: tring gave them T3 Projects. Gave it to their agent.`)).toBe(true)
  })

  it('review, blocked or in progress is not finished: nothing is handed over', async () => {
    const { started, move } = await handing()
    await move('T1', 'review')
    await move('T1', 'in-progress')
    expect(started).toEqual(['T1'])
  })

  it('a member still on another task in progress is not handed a third', async () => {
    const { started, move } = await handing()
    await move('T3', 'in-progress')
    await move('T1', 'done')
    expect(started).toEqual(['T1'])
  })

  it('a team the user took off the orchestrator: nothing is started or handed over', async () => {
    const { started, move } = await handing({ managed: false })
    await move('T1', 'done')
    expect(started).toEqual([])
  })
})
