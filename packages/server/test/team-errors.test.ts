import { describe, it, expect } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ProjectInfo, SessionInfo, SessionStatus } from '@tring/shared/protocol'
import type { Actor, AgentView, TeamState, TeamTask, WorkspaceView } from '@tring/shared/team'
import { Inbox, type Timers } from '../src/inbox.ts'
import { TeamStore } from '../src/team/store.ts'
import { Team, type Delivery, type TeamSession } from '../src/team/team.ts'
import { errorOf, ErrorWatch } from '../src/team/errors.ts'
import { NO_CONVERSATION } from '../src/type-prompt.ts'
import type { TilePlace } from '../src/team/discover.ts'

const orch: Actor = { kind: 'orchestrator', label: 'orchestrator' }
const user: Actor = { kind: 'user', label: 'you' }
const MIN = 60_000

const agent = (over: Partial<AgentView> = {}): AgentView => ({
  sessionId: 's1', name: 'developer T7', slot: 1, claude: true, status: 'idle', exitCode: null, parked: false, waiting: null,
  role: 'developer', taskIds: ['T7'], workspaceId: 'w', error: null, note: null, ...over,
} as AgentView)
const exited = (over: Partial<AgentView> = {}): AgentView => agent({ status: 'exited', exitCode: 1, error: 'exited with code 1', ...over })
const task = (id: string, column: TeamTask['column']): TeamTask => ({ id, workspaceId: 'w', key: id, column } as TeamTask)

describe('errorOf', () => {
  it('is a real non-zero exit, or a resume that found no conversation; never a tool failure', () => {
    expect(errorOf(exited())).toEqual({ kind: 'exited', reason: 'exited with code 1' })
    expect(errorOf(agent({ status: 'exited', exitCode: 0 }))).toBeNull()
    expect(errorOf(agent({ note: 'Bash failed: Exit code 1' }))).toBeNull()
    expect(errorOf(agent({ claude: false, note: `${NO_CONVERSATION} abc` }))).toEqual({ kind: 'no-conversation', reason: `${NO_CONVERSATION} abc` })
    // Claude Code runs in it again: the failed resume is over.
    expect(errorOf(agent({ claude: true, note: `${NO_CONVERSATION} abc` }))).toBeNull()
  })
})

describe('ErrorWatch', () => {
  const shown = (t: { agents: AgentView[] }): Array<string | null> => t.agents.map((a) => a.error)

  it('a team agent that exited is the orchestrator\'s first: woken once, shown only after the grace', () => {
    const w = new ErrorWatch({ graceMs: 5 * MIN })
    const tasks = [task('T7', 'in-progress')]
    const t0 = w.update(0, [exited()], tasks, true)
    expect(shown(t0)).toEqual([null])
    expect(t0.raised).toEqual([expect.objectContaining({ sessionId: 's1', reason: 'exited with code 1' })])
    expect(t0.log).toEqual([])
    expect(w.update(4 * MIN, [exited()], tasks, true)).toMatchObject({ raised: [], log: [] })
    const t5 = w.update(5 * MIN, [exited()], tasks, true)
    expect(shown(t5)).toEqual(['exited with code 1'])
    expect(t5.log).toEqual([expect.objectContaining({ kind: 'agent-error', text: 'developer T7: exited with code 1. It needs you: restart, resume or dismiss it.' })])
    // Shown once in Activity, not on every look.
    expect(w.update(6 * MIN, [exited()], tasks, true).log).toEqual([])
  })

  it('an error followed by the agent running again clears, and is one resolved line in Activity', () => {
    const w = new ErrorWatch({ graceMs: 0 })
    const tasks = [task('T7', 'in-progress')]
    expect(shown(w.update(0, [exited()], tasks, true))).toEqual(['exited with code 1'])
    const back = w.update(1, [agent({ status: 'busy' })], tasks, true)
    expect(shown(back)).toEqual([null])
    expect(back.log).toEqual([expect.objectContaining({ kind: 'agent-recovered', text: 'developer T7: exited with code 1, resolved (it runs again)' })])
    // A failed resume, then Claude Code reporting in: shown at once, then gone.
    const lost = agent({ claude: false, note: `${NO_CONVERSATION} abc` })
    expect(shown(w.update(2, [lost], tasks, true))).toEqual([`${NO_CONVERSATION} abc`])
    expect(shown(w.update(3, [agent({ status: 'busy' })], tasks, true))).toEqual([null])
  })

  it('a transient error that resolves before the grace never shows, and is only a resolved line', () => {
    const w = new ErrorWatch({ graceMs: 5 * MIN })
    const tasks = [task('T7', 'in-progress')]
    w.update(0, [exited()], tasks, true)
    const t = w.update(MIN, [agent()], tasks, true)
    expect(shown(t)).toEqual([null])
    expect(t.log.map((l) => l.kind)).toEqual(['agent-recovered'])
  })

  it('a done or reviewed task\'s agent error does not count', () => {
    const w = new ErrorWatch({ graceMs: 0 })
    for (const column of ['done', 'review'] as const) {
      const t = w.update(0, [exited({ sessionId: column })], [task('T7', column)], true)
      expect(shown(t)).toEqual([null])
      expect(t.raised).toEqual([])
    }
    // It moves on while shown: gone, logged once.
    const w2 = new ErrorWatch({ graceMs: 0 })
    expect(shown(w2.update(0, [exited()], [task('T7', 'in-progress')], true))).toEqual(['exited with code 1'])
    const moved = w2.update(1, [exited()], [task('T7', 'done')], true)
    expect(shown(moved)).toEqual([null])
    expect(moved.log).toEqual([expect.objectContaining({ text: 'developer T7: exited with code 1, resolved (its tasks moved on)' })])
    expect(w2.update(2, [exited()], [task('T7', 'done')], true).log).toEqual([])
  })

  it('an exited tile whose conversation runs in another tile holds nothing up', () => {
    const w = new ErrorWatch({ graceMs: 0 })
    const tasks = [task('T7', 'in-progress')]
    const ids = new Map([['s1', 'c-7'], ['s9', 'c-7']])
    expect(shown(w.update(0, [exited()], tasks, true, ids))).toEqual(['exited with code 1'])
    const resumed = w.update(1, [exited(), agent({ sessionId: 's9', taskIds: [] })], tasks, true, ids)
    expect(shown(resumed)).toEqual([null, null])
    expect(resumed.log).toEqual([expect.objectContaining({ text: 'developer T7: exited with code 1, resolved (its conversation runs in another tile)' })])
    // Another exited tile holding the same conversation is no resume.
    expect(shown(new ErrorWatch({ graceMs: 0 }).update(0, [exited(), exited({ sessionId: 's9' })], tasks, true, ids))).toEqual(['exited with code 1', 'exited with code 1'])
  })

  it('shows at once with the orchestrator off, or for a tile outside any team', () => {
    expect(shown(new ErrorWatch().update(0, [exited()], [task('T7', 'in-progress')], false))).toEqual(['exited with code 1'])
    const lone = exited({ role: null, taskIds: [], workspaceId: null })
    const t = new ErrorWatch().update(0, [lone], [], true)
    expect(shown(t)).toEqual(['exited with code 1'])
    expect(t.raised).toEqual([])
  })

  it('a manual dismiss clears it until the tile has another error', () => {
    const w = new ErrorWatch({ graceMs: 0 })
    const tasks = [task('T7', 'in-progress')]
    w.update(0, [exited()], tasks, true)
    expect(w.dismiss('s1')).toMatchObject({ kind: 'agent-recovered', text: 'developer T7: exited with code 1, dismissed by you' })
    expect(w.dismiss('s1')).toBeNull()
    const t = w.update(1, [exited()], tasks, true)
    expect(shown(t)).toEqual([null])
    expect(t.log).toEqual([])
    // Its resume then fails: a new error, shown.
    expect(shown(w.update(2, [agent({ claude: false, note: `${NO_CONVERSATION} abc` })], tasks, true))).toEqual([`${NO_CONVERSATION} abc`])
  })
})

function manualTimers(): { timers: Timers; flush: () => void } {
  const due = new Map<number, () => void>()
  let n = 0
  const timers: Timers = { set: (fn) => { due.set(++n, fn); return n }, clear: (h) => { due.delete(h as number) } }
  const flush = (): void => { for (const [k, fn] of [...due]) { due.delete(k); fn() } }
  return { timers, flush }
}

/** Two tiles in one team workspace; tiles can exit, be replaced (a respawn has a new id) and lose their resume. */
async function rig() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-errors-'))
  const store = new TeamStore(path.join(dir, 'team.json'), path.join(dir, 'workspaces'))
  await store.load()
  const clock = { t: 1_000_000 }
  const status = new Map<string, SessionStatus>()
  const exitCode = new Map<string, number | null>()
  const sessions = new Map<string, TeamSession>()
  const add = (id: string, slot: number): TeamSession => {
    status.set(id, 'idle')
    const s: TeamSession = {
      id, projectId: 'p1', slot, name: `tile${slot}`, claude: { id: `c-${slot}` }, agentCwd: null, cwd: `/src/${id}`,
      promptedAt: 0, stoppedAt: 0, lastError: null, transcript: null,
      info: (): SessionInfo => ({ id, projectId: 'p1', slot, name: `tile${slot}`, title: null, cwd: `/src/${id}`, command: null, color: null, status: status.get(id)!, since: 0, exitCode: exitCode.get(id) ?? null }),
    }
    sessions.set(id, s)
    return s
  }
  add('s1', 0)
  add('s2', 1)
  const place: TilePlace = { repo: 'shop', root: '/src/shop', branch: 'fix/1', worktree: '/src/shop.worktrees/fix-1', defaultBranch: 'trunk' }
  const projects = (): ProjectInfo[] => [{ id: 'p1', name: 'Alpha', root: '/src', sessions: [...sessions.values()].map((s) => s.info()) }]
  const inbox = new Inbox(() => clock.t, () => 'card')
  const sent: TeamState[] = []
  const delivered: Delivery[] = []
  const { timers, flush } = manualTimers()
  let n = 0
  const team = new Team({
    store, settings: () => ({ superOrchestrator: true, maxAgents: 4 }), projects, session: (x) => sessions.get(x), inbox, tickets: () => [],
    broadcast: (s) => sent.push(s), deliver: { enqueue: (d) => delivered.push(d) }, orchestratorUp: () => true,
    place: async () => place, model: async () => null, opening: async () => null, edits: async () => [],
    now: () => clock.t, newId: () => `id${++n}`, timers, errors: { graceMs: 5 * MIN },
  })
  const settle = async (): Promise<void> => { for (let i = 0; i < 3; i++) { await new Promise((r) => setImmediate(r)); flush() } }
  const after = async (min: number): Promise<void> => { clock.t += min * MIN; team.changed(); await settle() }
  team.changed()
  await settle()
  const ws = team.run({ op: 'startWorkspace', name: 'Reliability', projectId: 'p1', brief: 'Fix the tiles.' }, orch).id!
  team.apply({ op: 'updateWorkspace', workspaceId: ws, phase: 'active' }, orch)
  for (const sessionId of ['s1', 's2']) team.apply({ op: 'attachTile', workspaceId: ws, sessionId }, orch)
  await settle()
  const state = (): TeamState => sent.at(-1)!
  const view = (): WorkspaceView => state().workspaces.find((w) => w.id === ws)!
  const agentOf = (id: string): AgentView | undefined => state().agents.find((a) => a.sessionId === id)
  const task = (title: string, sessionId: string): string => {
    const id = team.apply({ op: 'createTask', workspaceId: ws, title }, orch).id!
    team.apply({ op: 'assignTask', taskId: id, sessionId }, orch)
    team.apply({ op: 'moveTask', taskId: id, column: 'in-progress', index: 0 }, orch)
    return id
  }
  const exit = (id: string, code: number): void => { status.set(id, 'exited'); exitCode.set(id, code) }
  const activity = (): string[] => state().activity.filter((e) => e.kind === 'agent-error' || e.kind === 'agent-recovered').map((e) => e.text).reverse()
  return { team, sessions, status, exitCode, add, delivered, ws, view, agentOf, task, exit, activity, after, settle }
}

describe('Team: error badges', () => {
  it('the header counts only unresolved errors; an exited agent whose task is done never counts', async () => {
    const r = await rig()
    const t1 = r.task('Bug 2', 's1')
    const t2 = r.task('Bug 4', 's2')
    r.team.apply({ op: 'moveTask', taskId: t2, column: 'done', index: 0 }, orch)
    r.exit('s1', 1)
    r.exit('s2', 1)
    await r.after(0)
    // The orchestrator's to handle first: woken, nothing red yet.
    expect(r.view()).toMatchObject({ errors: 0 })
    expect(r.view().status).not.toBe('error')
    expect(r.delivered.filter((d) => d.why === 'wake' && d.text.includes('tile0 exited')).at(-1)!.text).toContain('tile0 exited with code 1 on T1. Resume its conversation in a new tile with create_session (resume), or give T1 to a new agent with assign_task')
    await r.after(5)
    expect(r.view()).toMatchObject({ errors: 1, status: 'error' })
    expect(r.agentOf('s1')!.error).toBe('exited with code 1')
    expect(r.agentOf('s2')!.error).toBeNull()
    // Its task moves on: no badge, and the agent shows no red.
    r.team.apply({ op: 'moveTask', taskId: t1, column: 'review', index: 0 }, orch)
    await r.after(0)
    expect(r.view()).toMatchObject({ errors: 0 })
    expect(r.agentOf('s1')!.error).toBeNull()
    expect(r.activity()).toContain('tile0: exited with code 1, resolved (its tasks moved on)')
  })

  it('an agent that exits after its task is blocked or done has finished: no wake, no badge, ever', async () => {
    const r = await rig()
    const t1 = r.task('Bug 2', 's1')
    const t2 = r.task('Bug 4', 's2')
    r.team.apply({ op: 'moveTask', taskId: t1, column: 'blocked', index: 0, blockedReason: 'handed over' }, orch)
    r.team.apply({ op: 'moveTask', taskId: t2, column: 'done', index: 0 }, orch)
    r.exit('s1', 1)
    r.exit('s2', 1)
    await r.after(0)
    expect(r.delivered.filter((d) => d.why === 'wake' && /exited/.test(d.text))).toEqual([])
    await r.after(10)
    expect(r.view()).toMatchObject({ errors: 0 })
    expect(r.agentOf('s1')!.error).toBeNull()
    expect(r.agentOf('s2')!.error).toBeNull()
    expect(r.activity().filter((l) => /needs you/.test(l))).toEqual([])
  })

  it('an agent exited, then its resume failed: exactly one error for the user, cleared when Claude Code runs again', async () => {
    const r = await rig()
    r.task('Bug 2', 's1')
    r.exit('s1', 1)
    await r.after(0)
    // Restarted with --resume: a new tile in slot 0 that holds the same conversation, and the resume finds nothing.
    r.sessions.delete('s1')
    const s3 = r.add('s3', 0)
    s3.claude = null
    s3.lastError = `${NO_CONVERSATION} c-0`
    await r.after(0)
    expect(r.view()).toMatchObject({ errors: 1, status: 'error' })
    expect(r.agentOf('s3')!.error).toBe(`${NO_CONVERSATION} c-0`)
    expect(r.activity()).toEqual([
      'tile0: exited with code 1, resolved (its tile was restarted or closed)',
      `tile0: ${NO_CONVERSATION} c-0. It needs you: restart, resume or dismiss it.`,
    ])
    await r.after(10)
    expect(r.view().errors).toBe(1)
    // A new conversation reports in: resolved.
    s3.claude = { id: 'c-new' }
    s3.lastError = null
    await r.after(0)
    expect(r.view()).toMatchObject({ errors: 0 })
    expect(r.activity().at(-1)).toBe(`tile0: ${NO_CONVERSATION} c-0, resolved (it runs again)`)
  })

  it('the orchestrator resumes it in a new tile, or gives its task to a new agent: never shown to the user', async () => {
    const r = await rig()
    r.task('Bug 2', 's1')
    r.task('Bug 4', 's2')
    r.exit('s1', 1)
    r.exit('s2', 1)
    await r.after(0)
    // s1's conversation (c-0) is resumed in a new tile; T2 goes to a new agent in s4.
    r.add('s3', 5).claude = { id: 'c-0' }
    r.add('s4', 6)
    r.team.apply({ op: 'attachTile', workspaceId: r.ws, sessionId: 's4' }, orch)
    r.team.apply({ op: 'assignTask', taskId: r.team.board().tasks.find((t) => t.key === 'T2')!.id, sessionId: 's4' }, orch)
    await r.after(1)
    await r.after(10)
    expect(r.view().errors).toBe(0)
    expect(r.agentOf('s1')!.error).toBeNull()
    expect(r.agentOf('s2')!.error).toBeNull()
    expect(r.activity()).toEqual([
      'tile0: exited with code 1, resolved (its conversation runs in another tile)',
      'tile1: exited with code 1, resolved (its tasks moved on)',
    ])
  })

  it('a tool failure never raises the badge', async () => {
    const r = await rig()
    r.task('Bug 2', 's1')
    r.sessions.get('s1')!.lastError = 'Bash failed: Exit code 1'
    await r.after(10)
    expect(r.view().errors).toBe(0)
    expect(r.agentOf('s1')).toMatchObject({ error: null, note: 'Bash failed: Exit code 1' })
    expect(r.activity()).toEqual([])
  })

  it('a manual dismiss clears the badge and stays in Activity', async () => {
    const r = await rig()
    r.task('Bug 2', 's1')
    r.exit('s1', 1)
    await r.after(0)
    await r.after(5)
    expect(r.view().errors).toBe(1)
    expect(r.team.apply({ op: 'dismissError', sessionId: 's1' }, user)).toEqual({})
    await r.settle()
    expect(r.view()).toMatchObject({ errors: 0 })
    expect(r.view().status).not.toBe('error')
    expect(r.agentOf('s1')!.error).toBeNull()
    expect(r.activity().at(-1)).toBe('tile0: exited with code 1, dismissed by you')
    await r.after(30)
    expect(r.view().errors).toBe(0)
  })
})
