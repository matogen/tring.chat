import { describe, it, expect } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ProjectInfo, SessionInfo } from '@tring/shared/protocol'
import type { Actor } from '@tring/shared/team'
import { Inbox, type Timers } from '../src/inbox.ts'
import { TeamStore } from '../src/team/store.ts'
import { Team, type Delivery, type TeamSession } from '../src/team/team.ts'
import type { TilePlace } from '../src/team/discover.ts'

const orch: Actor = { kind: 'orchestrator', label: 'orchestrator' }
const user: Actor = { kind: 'user', label: 'you' }

/** Timers run by hand. */
function manualTimers() {
  const due = new Map<number, () => void>()
  let n = 0
  const timers: Timers = { set: (fn) => { due.set(++n, fn); return n }, clear: (h) => { due.delete(h as number) } }
  const flush = (): void => { for (const [k, fn] of [...due]) { due.delete(k); fn() } }
  return { timers, flush }
}

/**
 * Two team workspaces in one tab: Payments with s1 and s2, Search with s3.
 * s1 and s3 are both developers; s4 is a tile in no workspace of anyone's.
 */
async function rig() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-scope-'))
  const store = new TeamStore(path.join(dir, 'team.json'), path.join(dir, 'workspaces'))
  await store.load()
  const sessionOf = (id: string, slot: number): TeamSession => ({
    id, projectId: 'p1', slot, name: `tile${slot}`, claude: { id: `c-${id}` }, agentCwd: null, cwd: `/src/${id}`,
    promptedAt: 0, stoppedAt: 0, lastError: null, transcript: null,
    info: (): SessionInfo => ({ id, projectId: 'p1', slot, name: `tile${slot}`, title: null, cwd: `/src/${id}`, command: null, color: null, status: 'idle', since: 0, exitCode: null }),
  })
  const sessions = new Map(['s1', 's2', 's3', 's4'].map((id, i) => [id, sessionOf(id, i + 1)]))
  // Each in a folder of its own: four derived workspaces until the team boards take them.
  const place = (d: string): TilePlace => ({ repo: d.slice(5), root: d, branch: 'main', worktree: null, defaultBranch: 'main' })
  const projects = (): ProjectInfo[] => [{ id: 'p1', name: 'Alpha', root: '/src', sessions: [...sessions.values()].map((s) => s.info()) }]
  const delivered: Delivery[] = []
  const { timers, flush } = manualTimers()
  let n = 0
  const team = new Team({
    store, settings: () => ({ superOrchestrator: true, maxAgents: 4 }), projects, session: (x) => sessions.get(x), inbox: new Inbox(), tickets: () => [],
    broadcast: () => {}, deliver: { enqueue: (d) => delivered.push(d) },
    place: async (d) => place(d), model: async () => null, opening: async () => null, edits: async () => [],
    now: () => 1000, newId: () => `id${++n}`, timers,
  })
  const settle = async (): Promise<void> => { for (let i = 0; i < 3; i++) { await new Promise((r) => setImmediate(r)); flush() } }
  team.changed()
  await settle()
  const board = (name: string, tiles: string[], roles: Record<string, string>): string => {
    const ws = team.run({ op: 'startWorkspace', name, projectId: 'p1', brief: '' }, orch).id!
    team.apply({ op: 'updateWorkspace', workspaceId: ws, phase: 'active' }, orch)
    for (const sessionId of tiles) {
      team.apply({ op: 'attachTile', workspaceId: ws, sessionId }, orch)
      if (roles[sessionId]) team.apply({ op: 'setRole', workspaceId: ws, sessionId, role: roles[sessionId]! }, orch)
    }
    return ws
  }
  const payments = board('Payments', ['s1', 's2'], { s1: 'developer', s2: 'code-reviewer' })
  const search = board('Search', ['s3'], { s3: 'developer' })
  await settle()
  const task = (ws: string, title: string): string => team.apply({ op: 'createTask', workspaceId: ws, title }, orch).id!
  return { team, store, delivered, payments, search, task, settle }
}

describe('Team: a workspace\'s tasks and mentions stay with its own agents (T10)', () => {
  it('lists only its own tiles as its agents', async () => {
    const r = await rig()
    const ws = r.team.state()!.workspaces
    expect(ws.find((w) => w.id === r.payments)!.sessionIds.sort()).toEqual(['s1', 's2'])
    expect(ws.find((w) => w.id === r.search)!.sessionIds).toEqual(['s3'])
    expect(r.team.memberOf(r.payments, 's1')).toBe(true)
    expect(r.team.memberOf(r.payments, 's3')).toBe(false)
  })

  it('refuses to assign another workspace\'s agent, saying whose it is and what to do instead', async () => {
    const r = await rig()
    const t1 = r.task(r.payments, 'Refunds')
    const err = r.team.apply({ op: 'assignTask', taskId: t1, sessionId: 's3' }, user).error
    expect(err).toBe('tile3 is not in Payments (it is Search\'s): only Payments\'s own agents can take its tasks. ' +
      'Attach the tile to Payments first, or use assign_task for a new agent.')
    expect(r.store.get().tasks.find((t) => t.id === t1)!.assignee).toBeNull()
    // The orchestrator is held to it too; its own agent is fine.
    expect(r.team.run({ op: 'assignTask', taskId: t1, sessionId: 's3' }, orch).error).toMatch(/not in Payments/)
    expect(r.team.apply({ op: 'assignTask', taskId: t1, sessionId: 's1' }, user).error).toBeUndefined()
    expect(r.store.get().tasks.find((t) => t.id === t1)!.assignee).toMatchObject({ sessionId: 's1' })
  })

  it('refuses a tile in no workspace until it is attached', async () => {
    const r = await rig()
    const t1 = r.task(r.payments, 'Refunds')
    expect(r.team.apply({ op: 'assignTask', taskId: t1, sessionId: 's4' }, user).error).toMatch(/^tile4 is not in Payments: /)
    r.team.apply({ op: 'attachTile', workspaceId: r.payments, sessionId: 's4' }, user)
    expect(r.team.apply({ op: 'assignTask', taskId: t1, sessionId: 's4' }, user).error).toBeUndefined()
  })

  it('does not let another workspace\'s agent claim its task', async () => {
    const r = await rig()
    const t1 = r.task(r.payments, 'Refunds')
    const other: Actor = { kind: 'agent', sessionId: 's3', label: 'tile3' }
    expect(r.team.apply({ op: 'claimTask', taskId: t1 }, other).error).toMatch(/not in Payments/)
    expect(r.team.apply({ op: 'claimTask', taskId: t1 }, { kind: 'agent', sessionId: 's1', label: 'tile1' }).error).toBeUndefined()
  })

  it('an @role mention reaches its own developer, never the other workspace\'s developer', async () => {
    const r = await rig()
    r.delivered.length = 0
    r.team.apply({ op: 'comment', workspaceId: r.payments, taskId: null, text: '@developer please pick up the refunds bug' }, orch)
    const tiles = r.delivered.filter((d) => d.why === 'mention').map((d) => (d.to.kind === 'tile' ? d.to.sessionId : 'orchestrator'))
    expect(tiles).toEqual(['s1'])
  })
})

describe('Team: who is a member is one answer for server and screen (T10 review)', () => {
  it('attaching a tile to a second workspace moves it: one workspace\'s member, the one its screen lists it under', async () => {
    const r = await rig()
    r.team.apply({ op: 'attachTile', workspaceId: r.payments, sessionId: 's3' }, { kind: 'user', label: 'you' })
    await r.settle()
    const listed = r.team.state()!.workspaces.filter((w) => w.sessionIds.includes('s3')).map((w) => w.id)
    expect(listed).toEqual([r.payments])
    expect([r.payments, r.search].filter((ws) => r.team.memberOf(ws, 's3'))).toEqual([r.payments])
    // So Search can no longer give it a task.
    const t = r.task(r.search, 'Ranking')
    expect(r.team.apply({ op: 'assignTask', taskId: t, sessionId: 's3' }, { kind: 'user', label: 'you' }).error).toMatch(/is not in Search \(it is Payments's\)/)
  })
})

describe('Team: a tile is not moved away from unfinished work (T10 review)', () => {
  it('refuses to attach a tile elsewhere while it holds an unfinished task, and allows it once that is done', async () => {
    const r = await rig()
    const t = r.task(r.search, 'Ranking')
    r.team.apply({ op: 'assignTask', taskId: t, sessionId: 's3' }, { kind: 'user', label: 'you' })
    expect(r.team.apply({ op: 'attachTile', workspaceId: r.payments, sessionId: 's3' }, { kind: 'user', label: 'you' }).error)
      .toBe('tile3 (slot 3) still holds T1 in Search; hand it over (or finish) first')
    expect(r.team.memberOf(r.search, 's3')).toBe(true)
    r.team.apply({ op: 'moveTask', taskId: t, column: 'done', index: 0 }, { kind: 'user', label: 'you' })
    expect(r.team.apply({ op: 'attachTile', workspaceId: r.payments, sessionId: 's3' }, { kind: 'user', label: 'you' }).error).toBeUndefined()
  })
})
