import { describe, it, expect } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ProjectInfo, SessionInfo, SessionStatus } from '@tring/shared/protocol'
import type { Actor, TaskColumn, TeamTask, Workspace } from '@tring/shared/team'
import { rosterRoles } from '@tring/shared/workflow'
import { Inbox, type Timers } from '../src/inbox.ts'
import { apply, emptyBoard, type BoardState } from '../src/team/board.ts'
import { deriveRoster, NAMES, pickName, seatRoster, withRosters, memberBusy } from '../src/team/roster.ts'
import { TeamStore } from '../src/team/store.ts'
import { Team, type Delivery, type TeamSession } from '../src/team/team.ts'
import type { TilePlace } from '../src/team/discover.ts'
import { insertMention, mentionOptions } from '../../web/src/super/mention-model.ts'

const orch: Actor = { kind: 'orchestrator', label: 'orchestrator' }
const user: Actor = { kind: 'user', label: 'you' }

describe('roster: names and seats', () => {
  it('seats one member per role, each with a different name, the same for the same workspace', () => {
    const a = seatRoster('ws-1', ['developer', 'developer', 'code-reviewer', 'tester'])
    expect(a.map((m) => m.role)).toEqual(['developer', 'developer', 'code-reviewer', 'tester'])
    expect(a.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
    expect(new Set(a.map((m) => m.name.toLowerCase())).size).toBe(4)
    for (const m of a) expect(NAMES).toContain(m.name)
    expect(seatRoster('ws-1', ['developer', 'developer', 'code-reviewer', 'tester'])).toEqual(a)
    expect(a.every((m) => m.tile === null)).toBe(true)
  })

  it('never hands out a name the team already has, in any case, even past the list', () => {
    const taken = NAMES.slice(0, NAMES.length - 1).map((n) => n.toUpperCase())
    expect(pickName('w', taken)).toBe(NAMES.at(-1))
    const all = pickName('w', NAMES)
    expect(NAMES).not.toContain(all)
    expect(all).toMatch(/^[A-Za-z]+2$/)
  })

  it('reads the roster setting as roles, one per member', () => {
    expect(rosterRoles('developer, developer, Code Reviewer,tester')).toEqual(['developer', 'developer', 'code-reviewer', 'tester'])
    expect(rosterRoles(' , ;; ')).toEqual([])
  })
})

/** A board with one tab's tiles known to it, as Team gives the board. */
const tiles: Record<string, { projectId: string; slot: number; sessionId: string; claude: null; name: string }> = {
  s1: { projectId: 'p1', slot: 1, sessionId: 's1', claude: null, name: 'tile1' },
  s2: { projectId: 'p1', slot: 2, sessionId: 's2', claude: null, name: 'tile2' },
  // A new tile in slot 1, after s1 was closed.
  s9: { projectId: 'p1', slot: 1, sessionId: 's9', claude: null, name: 'tile9' },
}
function board(gone = new Set<string>()) {
  let state: BoardState = emptyBoard()
  let n = 0
  const ctx = {
    tile: (id: string) => tiles[id] ?? null,
    rosterRoles: ['developer', 'developer', 'code-reviewer'],
    gone: (t: { sessionId: string | null }) => gone.has(t.sessionId ?? ''),
  }
  const run = (op: Parameters<typeof apply>[1], actor: Actor = orch) => {
    const r = apply(state, op, actor, 1000, () => `id${++n}`, ctx)
    if (!r.error) state = r.state
    return r
  }
  const ws = run({ op: 'startWorkspace', name: 'Refunds', projectId: 'p1', brief: '' }).id!
  run({ op: 'updateWorkspace', workspaceId: ws, phase: 'active' })
  const roster = () => state.workspaces.find((w) => w.id === ws)!.roster!
  const task = (id: string): TeamTask => state.tasks.find((t) => t.id === id)!
  return { run, ws, roster, task, get state() { return state } }
}

describe('board: the roster', () => {
  it('start_workspace seats the team the setting names, and says who is on it', () => {
    const b = board()
    expect(b.roster().map((m) => m.role)).toEqual(['developer', 'developer', 'code-reviewer'])
    expect(b.state.activity.at(-1)!.text).toMatch(/^started workspace Refunds with \S+ \(developer\), \S+ \(developer\), \S+ \(code-reviewer\)$/)
  })

  it('adds, renames, re-roles and removes members, names unique in any case', () => {
    const b = board()
    const [first] = b.roster()
    const id = b.run({ op: 'addMember', workspaceId: b.ws, role: 'Tester', name: 'Tom' }).id!
    expect(b.roster().at(-1)).toMatchObject({ id, name: 'Tom', role: 'tester', tile: null })
    expect(b.run({ op: 'addMember', workspaceId: b.ws, role: 'tester', name: first!.name.toUpperCase() }).error).toMatch(/already has a member called/)
    expect(b.run({ op: 'addMember', workspaceId: b.ws, role: 'tester', name: 'Bob; rm -rf' }).error).toMatch(/letters/)
    expect(b.run({ op: 'updateMember', workspaceId: b.ws, memberId: id, name: 'Thomas', role: 'security reviewer' }).error).toBeUndefined()
    expect(b.roster().at(-1)).toMatchObject({ name: 'Thomas', role: 'security-reviewer' })
    // Not while it holds unfinished work.
    const t = b.run({ op: 'createTask', workspaceId: b.ws, title: 'Audit' }).id!
    b.run({ op: 'assignMember', taskId: t, memberId: id }, user)
    expect(b.run({ op: 'removeMember', workspaceId: b.ws, memberId: id }).error).toBe('Thomas holds T1; reassign it first')
    b.run({ op: 'moveTask', taskId: t, column: 'done', index: 0 })
    expect(b.run({ op: 'removeMember', workspaceId: b.ws, memberId: id }).error).toBeUndefined()
    expect(b.roster().map((m) => m.id)).not.toContain(id)
    expect(b.task(t).member).toBeNull()
  })

  it('a seat with no agent takes a task without one; a seat running a tile gives it that tile', () => {
    const b = board()
    const [maya, sipho] = b.roster()
    const t1 = b.run({ op: 'createTask', workspaceId: b.ws, title: 'Refunds API' }).id!
    b.run({ op: 'assignMember', taskId: t1, memberId: maya!.id }, user)
    expect(b.task(t1)).toMatchObject({ member: maya!.id, assignee: null })
    // The orchestrator starts Sipho in s2 for T2: the seat now runs there.
    const t2 = b.run({ op: 'createTask', workspaceId: b.ws, title: 'Refunds UI' }).id!
    b.run({ op: 'assignTask', taskId: t2, sessionId: 's2', memberId: sipho!.id })
    expect(b.roster()[1]!.tile).toMatchObject({ sessionId: 's2' })
    expect(b.task(t2)).toMatchObject({ member: sipho!.id, assignee: { sessionId: 's2' } })
    // Further work for Sipho goes to that tile at once.
    const t3 = b.run({ op: 'createTask', workspaceId: b.ws, title: 'Refunds docs' }).id!
    b.run({ op: 'assignMember', taskId: t3, memberId: sipho!.id }, user)
    expect(b.task(t3)).toMatchObject({ member: sipho!.id, assignee: { sessionId: 's2' } })
    expect(b.state.activity[0]!.text).toBe(`assigned T3 to ${sipho!.name} (developer)`)
  })

  it('propose_plan may name a member per task, and refuses one the team does not have', () => {
    const b = board()
    const [maya] = b.roster()
    expect(b.run({ op: 'proposePlan', workspaceId: b.ws, tasks: [{ title: 'A', member: maya!.name.toLowerCase() }, { title: 'B' }] }).error).toBeUndefined()
    expect(b.state.tasks.map((t) => [t.title, t.member ?? null, t.assignee])).toEqual([['A', maya!.id, null], ['B', null, null]])
    expect(b.run({ op: 'proposePlan', workspaceId: b.ws, tasks: [{ title: 'C', member: 'Nobody' }] }).error).toMatch(/has no member Nobody/)
  })
})

describe('board: reassignment', () => {
  it('claim_task takes over from an assignee that has exited, logged; never from a live one', () => {
    const gone = new Set<string>()
    const b = board(gone)
    const t = b.run({ op: 'createTask', workspaceId: b.ws, title: 'Bug 7' }).id!
    b.run({ op: 'assignTask', taskId: t, sessionId: 's1' })
    const s2: Actor = { kind: 'agent', sessionId: 's2', label: 'tile2' }
    expect(b.run({ op: 'claimTask', taskId: t }, s2).error).toBe('T1 is assigned to tile1 (slot 1), which is still running')
    gone.add('s1')
    expect(b.run({ op: 'claimTask', taskId: t }, s2).error).toBeUndefined()
    expect(b.task(t)).toMatchObject({ assignee: { sessionId: 's2' }, column: 'in-progress' })
    expect(b.state.activity.map((e) => e.text)).toContain('tile2 took over T1 from tile1 (slot 1), which has exited')
  })

  it('the user and the orchestrator can move a task to another member or tile', () => {
    const b = board()
    const [maya, sipho] = b.roster()
    const t = b.run({ op: 'createTask', workspaceId: b.ws, title: 'Bug 7' }).id!
    b.run({ op: 'assignMember', taskId: t, memberId: maya!.id }, user)
    b.run({ op: 'assignMember', taskId: t, memberId: sipho!.id }, orch)
    expect(b.task(t).member).toBe(sipho!.id)
    b.run({ op: 'assignTask', taskId: t, sessionId: 's1' }, user)
    expect(b.task(t)).toMatchObject({ member: null, assignee: { sessionId: 's1' } })
  })
})

describe('migration: a team workspace saved before rosters', () => {
  const old = (): BoardState => {
    const w = {
      id: 'w1', name: 'Old', projectId: 'p1', source: 'team', derivedKey: null, ticketId: null, ticketKey: null, brief: '', repos: [],
      tiles: [{ projectId: 'p1', slot: 3, sessionId: 'x3', claude: null, name: 'code-reviewer T5' }], detached: [], phase: 'active', maxAgents: 4,
      roles: { 'p1:1': 'developer', 'p1:3': 'code-reviewer' }, createdBy: orch, createdAt: 0, updatedAt: 0,
    } as unknown as Workspace
    const t = (id: string, slot: number | null, role: string | null, createdAt: number) => ({
      id, workspaceId: 'w1', key: id.toUpperCase(), title: id, description: '', column: 'in-progress', order: 0, priority: 'medium', role,
      assignee: slot === null ? null : { projectId: 'p1', slot, sessionId: `x${slot}`, claude: null, name: `developer ${id}` },
      blockedReason: null, report: null, createdBy: orch, createdAt, updatedAt: createdAt, startedAt: null, completedAt: null,
    }) as TeamTask
    const manual = { ...w, id: 'w2', name: 'Mine', source: 'manual', roles: {}, tiles: [] } as Workspace
    return { ...emptyBoard(), workspaces: [w, manual], tasks: [t('t1', 1, null, 1), t('t2', 2, 'tester', 2), t('t3', null, null, 3)] }
  }

  it('gives it a member per role\'d or task-holding tile, in its role, and its tasks their member; nothing else changes', () => {
    const s = withRosters(old())
    const roster = s.workspaces[0]!.roster!
    expect(roster.map((m) => [m.role, m.tile?.slot])).toEqual([['developer', 1], ['tester', 2], ['code-reviewer', 3]])
    expect(new Set(roster.map((m) => m.name)).size).toBe(3)
    expect(s.tasks.map((t) => t.member ?? null)).toEqual(['m1', 'm2', null])
    expect(s.tasks.map((t) => t.assignee?.slot ?? null)).toEqual([1, 2, null])
    // A user's own board gets none; one that has a roster is left as it is.
    expect(s.workspaces[1]!.roster).toBeUndefined()
    expect(withRosters(s)).toBe(s)
    expect(deriveRoster(old().workspaces[0]!, old().tasks).roster).toEqual(roster)
  })

  it('is done once, as the board is loaded', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-roster-'))
    const file = path.join(dir, 'team.json')
    await writeFile(file, JSON.stringify({ version: 1, ...old() }))
    const store = new TeamStore(file, path.join(dir, 'workspaces'))
    const s = await store.load()
    expect(s.workspaces[0]!.roster!.map((m) => m.role)).toEqual(['developer', 'tester', 'code-reviewer'])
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

/** The service: one team workspace started from the setting, two tiles attached. */
async function service() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-roster-svc-'))
  const store = new TeamStore(path.join(dir, 'team.json'), path.join(dir, 'workspaces'))
  await store.load()
  const status = new Map<string, SessionStatus>([['s1', 'idle'], ['s2', 'idle']])
  const sessionOf = (id: string, slot: number, claude = `c-${id}`): TeamSession => ({
    id, projectId: 'p1', slot, name: `tile${slot}`, claude: { id: claude }, agentCwd: null, cwd: `/src/${id}`,
    promptedAt: 0, stoppedAt: 0, lastError: null, transcript: null,
    info: (): SessionInfo => ({ id, projectId: 'p1', slot, name: `tile${slot}`, title: null, cwd: `/src/${id}`, command: null, color: null, status: status.get(id)!, since: 0, exitCode: null }),
  })
  const sessions = new Map([['s1', sessionOf('s1', 1)], ['s2', sessionOf('s2', 2)]])
  const place = (d: string): TilePlace => ({ repo: d.slice(5), root: d, branch: 'main', worktree: null, defaultBranch: 'main' })
  const projects = (): ProjectInfo[] => [{ id: 'p1', name: 'Alpha', root: '/src', sessions: [...sessions.values()].map((s) => s.info()) }]
  const delivered: Delivery[] = []
  const { timers, flush } = manualTimers()
  let n = 0
  const team = new Team({
    store, settings: () => ({ superOrchestrator: true, maxAgents: 4, teamRoster: 'developer, code-reviewer' }), projects, session: (x) => sessions.get(x),
    inbox: new Inbox(), tickets: () => [], broadcast: () => {}, deliver: { enqueue: (d) => delivered.push(d) },
    place: async (d) => place(d), model: async () => null, opening: async () => null, edits: async () => [],
    now: () => 1000, newId: () => `id${++n}`, timers,
  })
  const settle = async (): Promise<void> => { for (let i = 0; i < 3; i++) { await new Promise((r) => setImmediate(r)); flush() } }
  team.changed()
  await settle()
  const ws = team.run({ op: 'startWorkspace', name: 'Refunds', projectId: 'p1', brief: '' }, orch).id!
  team.run({ op: 'updateWorkspace', workspaceId: ws, phase: 'active' }, orch)
  for (const sessionId of ['s1', 's2']) team.run({ op: 'attachTile', workspaceId: ws, sessionId }, orch)
  await settle()
  const roster = () => team.board().workspaces.find((w) => w.id === ws)!.roster!
  /** A tile resumed in place: the same slot and conversation, a new session id. */
  const resume = (old: string, now: string): void => {
    const was = sessions.get(old)!
    sessions.delete(old)
    status.set(now, 'idle')
    sessions.set(now, sessionOf(now, was.slot, was.claude!.id))
    team.changed()
  }
  return { team, ws, roster, delivered, status, settle, resume }
}

describe('Team: a named team', () => {
  it('start_workspace seats the setting\'s roster; the agent view names the member a tile runs', async () => {
    const r = await service()
    const [dev, rev] = r.roster()
    expect([dev!.role, rev!.role]).toEqual(['developer', 'code-reviewer'])
    const t = r.team.run({ op: 'createTask', workspaceId: r.ws, title: 'Refunds API' }, orch).id!
    r.team.run({ op: 'assignTask', taskId: t, sessionId: 's1', memberId: dev!.id }, orch)
    await r.settle()
    expect(r.team.state()!.agents.find((a) => a.sessionId === 's1')!.member).toBe(dev!.name)
    expect(r.team.state()!.agents.find((a) => a.sessionId === 's2')!.member).toBeNull()
  })

  it('"@Name" in any case reaches the tile running that member, and no other', async () => {
    const r = await service()
    const [dev] = r.roster()
    const t = r.team.run({ op: 'createTask', workspaceId: r.ws, title: 'Refunds API' }, orch).id!
    r.team.run({ op: 'assignTask', taskId: t, sessionId: 's1', memberId: dev!.id }, orch)
    await r.settle()
    r.delivered.length = 0
    r.team.run({ op: 'comment', workspaceId: r.ws, taskId: null, text: `@${dev!.name.toLowerCase()} please add the ZAR rounding` }, user)
    expect(r.delivered.filter((d) => d.why === 'mention').map((d) => (d.to.kind === 'tile' ? d.to.sessionId : d.to.kind))).toEqual(['s1'])
  })

  it('each mention the comment box offers reaches the agent it names', async () => {
    const r = await service()
    const [dev, rev] = r.roster()
    for (const [sessionId, m] of [['s1', dev!], ['s2', rev!]] as const) {
      const t = r.team.run({ op: 'createTask', workspaceId: r.ws, title: m.role }, orch).id!
      r.team.run({ op: 'assignTask', taskId: t, sessionId, memberId: m.id }, orch)
    }
    await r.settle()
    const state = r.team.state()!
    const options = mentionOptions(state, state.workspaces.find((w) => w.id === r.ws)!)
    expect(options.map((o) => o.handle)).toEqual([dev!.name, rev!.name, 'slot-1', 'slot-2', 'orchestrator'])
    const reached = (handle: string): string[] => {
      r.delivered.length = 0
      const { text } = insertMention('Over to @', 9, handle)
      r.team.run({ op: 'comment', workspaceId: r.ws, taskId: null, text: `${text}for the ZAR rounding.` }, user)
      return r.delivered.filter((d) => d.why === 'mention').map((d) => (d.to.kind === 'tile' ? d.to.sessionId! : d.to.kind))
    }
    expect(reached(dev!.name)).toEqual(['s1'])
    expect(reached(rev!.name)).toEqual(['s2'])
    expect(reached('slot-1')).toEqual(['s1'])
    expect(reached('slot-2')).toEqual(['s2'])
    // A team its orchestrator manages hears @orchestrator through its lead.
    expect(reached('orchestrator')).toEqual(['lead'])
  })

  it('a member given a task with no agent running wakes the orchestrator to start it', async () => {
    const r = await service()
    const [, rev] = r.roster()
    const t = r.team.run({ op: 'createTask', workspaceId: r.ws, title: 'Review refunds' }, orch).id!
    r.delivered.length = 0
    expect(r.team.apply({ op: 'assignMember', taskId: t, memberId: rev!.id }, user).error).toBeUndefined()
    await r.settle()
    const wake = r.delivered.find((d) => d.why === 'wake')!
    expect(wake.text).toContain(`you gave T1 Review refunds to ${rev!.name} (code-reviewer), who has no agent running: start ${rev!.name} with assign_task (member "${rev!.name}").`)
  })

  it('a task whose agent has exited can be claimed by another member\'s agent', async () => {
    const r = await service()
    const t = r.team.run({ op: 'createTask', workspaceId: r.ws, title: 'Bug 7' }, orch).id!
    r.team.run({ op: 'assignTask', taskId: t, sessionId: 's1' }, orch)
    const s2: Actor = { kind: 'agent', sessionId: 's2', label: 'tile2' }
    expect(r.team.run({ op: 'claimTask', taskId: t }, s2).error).toMatch(/still running/)
    r.status.set('s1', 'exited')
    r.team.changed()
    await r.settle()
    expect(r.team.run({ op: 'claimTask', taskId: t }, s2).error).toBeUndefined()
    expect(r.team.board().tasks.find((x) => x.id === t)!.assignee).toMatchObject({ sessionId: 's2' })
  })
})

describe('T5\'s review of T9: a seat is its agent, not its slot', () => {
  it('a new tile in a slot a member once ran in is not that member', () => {
    const gone = new Set<string>()
    const b = board(gone)
    const [maya, sipho] = b.roster()
    const t1 = b.run({ op: 'createTask', workspaceId: b.ws, title: 'A' }).id!
    b.run({ op: 'assignTask', taskId: t1, sessionId: 's1', memberId: maya!.id })
    b.run({ op: 'moveTask', taskId: t1, column: 'done', index: 0 })
    // Maya's tile in slot 1 is closed; Sipho is opened in the now-free slot 1.
    gone.add('s1')
    const t2 = b.run({ op: 'createTask', workspaceId: b.ws, title: 'B' }).id!
    b.run({ op: 'assignTask', taskId: t2, sessionId: 's9', memberId: sipho!.id })
    expect(b.task(t2).member).toBe(sipho!.id)
    // A plain assignment or claim by that tile is Sipho's, never Maya's.
    const t3 = b.run({ op: 'createTask', workspaceId: b.ws, title: 'C' }).id!
    b.run({ op: 'assignTask', taskId: t3, sessionId: 's9' })
    expect(b.task(t3).member).toBe(sipho!.id)
    const t4 = b.run({ op: 'createTask', workspaceId: b.ws, title: 'D' }).id!
    expect(b.run({ op: 'claimTask', taskId: t4 }, { kind: 'agent', sessionId: 's9', label: 'tile9' }).error).toBeUndefined()
    expect(b.task(t4).member).toBe(sipho!.id)
  })

  it('binding a tile to a member unbinds it from any other', () => {
    const b = board()
    const [maya, sipho] = b.roster()
    const t1 = b.run({ op: 'createTask', workspaceId: b.ws, title: 'A' }).id!
    b.run({ op: 'assignTask', taskId: t1, sessionId: 's1', memberId: maya!.id })
    const t2 = b.run({ op: 'createTask', workspaceId: b.ws, title: 'B' }).id!
    b.run({ op: 'assignTask', taskId: t2, sessionId: 's1', memberId: sipho!.id })
    expect(b.roster().map((m) => m.tile?.sessionId ?? null).slice(0, 2)).toEqual([null, 's1'])
  })

  it('unassigning by tile, or "nobody", clears the member too', () => {
    const b = board()
    const [maya] = b.roster()
    const t = b.run({ op: 'createTask', workspaceId: b.ws, title: 'A' }).id!
    b.run({ op: 'assignMember', taskId: t, memberId: maya!.id }, user)
    b.run({ op: 'assignTask', taskId: t, sessionId: null }, orch)
    expect(b.task(t)).toMatchObject({ member: null, assignee: null })
    expect(b.run({ op: 'removeMember', workspaceId: b.ws, memberId: maya!.id }).error).toBeUndefined()
  })

  it('a task waiting for its member is that member\'s: another tile cannot claim it', () => {
    const b = board()
    const [maya] = b.roster()
    const t = b.run({ op: 'createTask', workspaceId: b.ws, title: 'A' }).id!
    b.run({ op: 'assignMember', taskId: t, memberId: maya!.id }, user)
    expect(b.run({ op: 'claimTask', taskId: t }, { kind: 'agent', sessionId: 's2', label: 'tile2' }).error)
      .toBe(`T1 waits for ${maya!.name} (developer); ask for it to be reassigned first`)
  })

  it('a name must be one an @mention can carry, and not a role', () => {
    const b = board()
    expect(b.run({ op: 'addMember', workspaceId: b.ws, role: 'tester', name: 'Tester' }).error).toBe('Tester is a role; give the member a personal name')
    expect(b.run({ op: 'addMember', workspaceId: b.ws, role: 'tester', name: 'Developer' }).error).toMatch(/is a role/)
    for (const name of ['Mary Ann', 'Zoë', "O'Neil"]) expect(b.run({ op: 'addMember', workspaceId: b.ws, role: 'tester', name }).error).toMatch(/an @mention can reach it/)
    expect(b.run({ op: 'addMember', workspaceId: b.ws, role: 'tester', name: 'Mary-Ann' }).error).toBeUndefined()
  })
})

describe('T5\'s review of T9: the service', () => {
  it('a tile resumed in place (new session, same conversation) is still the member at work', async () => {
    const r = await service()
    const [dev] = r.roster()
    const t = r.team.run({ op: 'createTask', workspaceId: r.ws, title: 'Refunds API' }, orch).id!
    r.team.run({ op: 'assignTask', taskId: t, sessionId: 's1', memberId: dev!.id }, orch)
    // Its SessionStart says which conversation it runs.
    r.team.onHook('s1', 'SessionStart', { session_id: 'c-s1' } as never)
    expect(r.roster()[0]!.tile).toMatchObject({ sessionId: 's1', claude: 'c-s1' })
    // Resumed in place: slot 1, a new session, the same conversation.
    r.resume('s1', 's1b')
    await r.settle()
    expect(r.team.state()!.agents.find((a) => a.sessionId === 's1b')!.member).toBe(dev!.name)
    // So its task is still its own: no other agent takes it over.
    expect(r.team.run({ op: 'claimTask', taskId: t }, { kind: 'agent', sessionId: 's2', label: 'tile2' }).error).toMatch(/still running/)
  })

  it('a member whose tile was detached from the workspace takes a task as a seat with no agent; the tile is not pulled back', async () => {
    const r = await service()
    const [dev] = r.roster()
    const t1 = r.team.run({ op: 'createTask', workspaceId: r.ws, title: 'A' }, orch).id!
    r.team.run({ op: 'assignTask', taskId: t1, sessionId: 's1', memberId: dev!.id }, orch)
    r.team.run({ op: 'moveTask', taskId: t1, column: 'done', index: 0 }, orch)
    r.team.run({ op: 'detachTile', workspaceId: r.ws, sessionId: 's1' }, user)
    await r.settle()
    const t2 = r.team.run({ op: 'createTask', workspaceId: r.ws, title: 'B' }, orch).id!
    expect(r.team.apply({ op: 'assignMember', taskId: t2, memberId: dev!.id }, user).error).toBeUndefined()
    expect(r.team.board().tasks.find((x) => x.id === t2)).toMatchObject({ member: dev!.id, assignee: null })
    expect(r.team.memberOf(r.ws, 's1')).toBe(false)
  })

  it('giving a seat a task before the plan is approved wakes nobody', async () => {
    const r = await service()
    r.team.run({ op: 'updateWorkspace', workspaceId: r.ws, phase: 'planning' }, orch)
    const [, rev] = r.roster()
    const t = r.team.run({ op: 'createTask', workspaceId: r.ws, title: 'Review' }, orch).id!
    r.delivered.length = 0
    r.team.apply({ op: 'assignMember', taskId: t, memberId: rev!.id }, user)
    expect(r.delivered.filter((d) => d.why === 'wake')).toEqual([])
  })
})

describe('memberBusy', () => {
  const t = (key: string, column: TaskColumn, member: string | null = 'm1') => ({ id: key, key, column, member })
  it('only a task in progress, or the agent mid-turn, holds a member', () => {
    expect(memberBusy([t('T1', 'in-progress')], 'm1', 'Amara', null, 'idle')).toBe('Amara is still on T1 (in progress)')
    for (const column of ['backlog', 'review', 'blocked', 'done'] as const) {
      expect(memberBusy([t('T1', column)], 'm1', 'Amara', null, 'idle'), column).toBeNull()
    }
    expect(memberBusy([], 'm1', 'Amara', null, 'busy')).toBe("Amara's agent is mid-turn")
    for (const s of ['idle', 'done', null] as const) expect(memberBusy([], 'm1', 'Amara', null, s)).toBeNull()
  })
  it('the StarLexis case: T1 done, T4 and T7 only suggested, T3 the one being given', () => {
    const tasks = [t('T1', 'done'), t('T4', 'backlog'), t('T7', 'backlog'), t('T3', 'backlog')]
    expect(memberBusy(tasks, 'm1', 'Amara', 'T3', 'idle')).toBeNull()
  })
  it('not the task being given, and not someone else\'s', () => {
    expect(memberBusy([t('T3', 'in-progress')], 'm1', 'Amara', 'T3', 'idle')).toBeNull()
    expect(memberBusy([t('T2', 'in-progress', 'm2')], 'm1', 'Amara', null, 'idle')).toBeNull()
  })
})
