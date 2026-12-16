import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ProjectInfo, SessionInfo } from '@tring/shared/protocol'
import type { SessionStatus } from '@tring/shared/status'
import { Inbox, type Timers } from '../src/inbox.ts'
import { OrchestratorTools, TOOLS, ToolError, type ToolDeps, type ToolSession } from '../src/orchestrator-tools.ts'
import {
  INSTRUCTIONS, OrchestratorAgent, PRE_ALLOWED, TEAM_INSTRUCTIONS, TEAM_PRE_ALLOWED, workspaceSettings,
} from '../src/orchestrator-agent.ts'
import type { Session } from '../src/session.ts'
import { TeamStore } from '../src/team/store.ts'
import { PLAN_CARD, Team, type Delivery, type TeamSession } from '../src/team/team.ts'
import { TEAM_FLOW_TOOLS, TeamFlow } from '../src/team/orchestrate.ts'
import { ORCHESTRATOR_BOARD_TOOLS } from '../src/team/tools.ts'
import { roleBrief } from '../src/team/brief.ts'
import type { TilePlace } from '../src/team/discover.ts'

const noTimers: Timers = { set: () => 0, clear: () => {} }
const REPO = path.resolve('/src/shop')
const API = path.resolve('/src/api')

type Tile = ToolSession & TeamSession & { tracker: { status: SessionStatus; since: number } }

/** A tring with tabs that open, tiles that start, and git that answers from a table. */
async function rig(on = true) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-team-orch-'))
  const store = new TeamStore(path.join(dir, 'team.json'), path.join(dir, 'workspaces'))
  await store.load()
  const settings = { superOrchestrator: on, maxAgents: 4 }
  const projects: ProjectInfo[] = [{ id: 'p0', name: 'Home', root: '/src', sessions: [] }]
  const tiles = new Map<string, Tile>()
  let n = 0
  const created: Array<{ projectId: string; cwd: string; command: string; name: string | null }> = []
  const create = (projectId: string, spec: { cwd: string; command: string; name: string | null }): Tile | null => {
    const p = projects.find((x) => x.id === projectId)!
    if (p.sessions.length >= 2) return null
    created.push({ projectId, ...spec })
    const id = `t${++n}`
    const slot = p.sessions.length
    const info = (): SessionInfo => ({ id, projectId, slot, name: spec.name, title: null, cwd: spec.cwd, command: spec.command, color: null, status: t.tracker.status, since: 0, exitCode: null })
    const t = {
      id, projectId, slot, name: spec.name, title: null, cwd: spec.cwd, agentCwd: null, transcript: null, command: spec.command,
      claude: null, lastMessage: null, stoppedAt: 0, promptedAt: 0, tracker: { status: 'idle' as SessionStatus, since: 0 }, lastError: null,
      recentText: () => '', write: () => {}, prompted: () => {}, info,
    } as Tile
    tiles.set(id, t)
    p.sessions.push(info())
    return t
  }
  const places = new Map<string, TilePlace>([
    [REPO, { repo: 'shop', root: REPO, branch: 'develop', worktree: null, defaultBranch: 'develop' }],
    [API, { repo: 'api', root: API, branch: 'main', worktree: null, defaultBranch: 'main' }],
  ])
  const worktrees: Array<{ repo: string; branch: string; base: string }> = []
  const typed: Array<{ id: string; text: string }> = []
  const delivered: Delivery[] = []
  let ready = true
  const team = new Team({
    store, settings: () => settings, projects: () => projects, session: (id) => tiles.get(id), inbox: new Inbox(), tickets: () => [],
    broadcast: () => {}, timers: noTimers, place: async () => null, model: async () => null,
  })
  const flow = new TeamFlow({
    team,
    pm: {
      list: () => projects,
      createProject: (name, root) => { const id = `p${projects.length}`; projects.push({ id, name, root, sessions: [] }); return id },
      create, findSession: (id) => tiles.get(id),
    },
    worktree: async (repo, branch, base) => {
      worktrees.push({ repo, branch, base })
      return { dir: path.join(`${repo}.worktrees`, branch.replace(/\//g, '-')), note: `Added a worktree for ${branch}.` }
    },
    baseOf: async (repo) => (repo === REPO ? 'develop' : 'origin/main'),
    promptWhenReady: async (s, text) => {
      if (!ready) return { typed: false, note: 'Claude Code did not report it was ready within 30s.' }
      typed.push({ id: s.id, text })
      return { typed: true, note: '' }
    },
    deliver: { enqueue: (d) => delivered.push(d) },
    place: async (p) => places.get(path.resolve(p)) ?? null,
  })
  const call = (name: string, args: Record<string, unknown>) => flow.call(name, args)
  const orch = { kind: 'orchestrator' as const, label: 'orchestrator' }
  return {
    team, flow, call, settings, projects, tiles, created, worktrees, typed, delivered, orch,
    notReady: () => { ready = false },
  }
}

async function started(r: Awaited<ReturnType<typeof rig>>) {
  await r.call('start_workspace', { name: 'Refunds', ticket_key: 'ABC-12', brief: 'Refunds in ZAR.', repos: [{ path: REPO }, { path: API, base: 'release/2' }] })
  const ws = r.team.state()!.workspaces.find((w) => w.source === 'team')!
  return ws
}

describe('orchestrator tool list', () => {
  const deps = (team: ToolDeps['team']): ToolDeps => ({ pm: { list: () => [], activeProjectId: null, findSession: () => undefined, findProject: () => undefined, create: () => null }, inbox: new Inbox(), team })

  it('is exactly today\'s while the Super-Orchestrator is off, and adds the team flow while on', async () => {
    const r = await rig(false)
    expect(JSON.stringify(new OrchestratorTools(deps(r.flow)).list())).toBe(JSON.stringify(TOOLS))
    expect(JSON.stringify(new OrchestratorTools(deps(null)).list())).toBe(JSON.stringify(TOOLS))
    r.settings.superOrchestrator = true
    const names = new OrchestratorTools(deps(r.flow)).list().map((t) => t.name)
    expect(names).toEqual([...TOOLS, ...TEAM_FLOW_TOOLS, ...ORCHESTRATOR_BOARD_TOOLS].map((t) => t.name))
    for (const want of ['list_workspaces', 'start_workspace', 'propose_plan', 'assign_task', 'workspace_context', 'comment', 'answer_comment']) expect(names).toContain(want)
  })

  it('refuses team tools while off', async () => {
    const r = await rig(false)
    await expect(new OrchestratorTools(deps(r.flow)).call('list_workspaces', {})).rejects.toThrow(/off/)
  })
})

describe('start_workspace', () => {
  it('refuses a path that is not a git repository', async () => {
    const r = await rig()
    await expect(r.call('start_workspace', { name: 'X', brief: '', repos: [{ path: path.resolve('/tmp/plain') }] })).rejects.toThrow(/not a git repository/)
    await expect(r.call('start_workspace', { name: 'X', brief: '', repos: [{ path: 'relative' }] })).rejects.toThrow(/absolute/)
    await expect(r.call('start_workspace', { name: 'X', brief: '', repos: [] })).rejects.toThrow(/repos/)
    expect(r.projects).toHaveLength(1)
  })

  it('opens a tab, one feature-branch worktree per repo from its base, and a team workspace in planning', async () => {
    const r = await rig()
    const text = await r.call('start_workspace', { name: 'Refunds', ticket_key: 'ABC-12', brief: 'Refunds in ZAR.', repos: [{ path: REPO }, { path: API, base: 'release/2' }] })
    expect(r.worktrees).toEqual([
      { repo: REPO, branch: 'feature/abc-12', base: 'develop' },
      { repo: API, branch: 'feature/abc-12', base: 'release/2' },
    ])
    expect(r.projects[1]).toMatchObject({ name: 'ABC-12 Refunds', root: path.join(`${REPO}.worktrees`, 'feature-abc-12') })
    const ws = r.team.board().workspaces[0]!
    expect(ws).toMatchObject({ source: 'team', phase: 'planning', projectId: r.projects[1]!.id, ticketKey: 'ABC-12', brief: 'Refunds in ZAR.', createdBy: r.orch })
    expect(ws.repos.map((x) => [x.repo, x.branch, x.baseBranch])).toEqual([['shop', 'feature/abc-12', 'develop'], ['api', 'feature/abc-12', 'release/2']])
    expect(text).toMatch(/Next: propose_plan/)
  })
})

describe('plan and assignment', () => {
  it('a plan is backlog tasks awaiting approval with one card; assign_task is refused until it is approved', async () => {
    const r = await rig()
    const ws = await started(r)
    await r.call('propose_plan', { workspace: 'Refunds', tasks: [{ title: 'Endpoint', role: 'developer', priority: 'high' }, { title: 'Tests', role: 'tester' }] })
    expect(r.team.board().workspaces[0]!.phase).toBe('awaiting-approval')
    expect(r.team.board().tasks.map((t) => [t.key, t.column, t.role])).toEqual([['T1', 'backlog', 'developer'], ['T2', 'backlog', 'tester']])
    r.team.state()
    await expect(r.call('assign_task', { workspace: ws.id, task: 'T1' })).rejects.toThrow(/not approved/)
    expect(r.created).toEqual([])
    expect(await r.team.act(`${PLAN_CARD}${ws.id}`, 'approve')).toBeNull()
    expect(r.team.board().workspaces[0]!.phase).toBe('active')
  })

  it('opens a tile in the workspace tab and worktree, records assignee and role, and types the role brief', async () => {
    const r = await rig()
    const ws = await started(r)
    await r.call('propose_plan', { workspace: ws.id, tasks: [{ title: 'Endpoint', description: 'POST /refunds', role: 'developer' }] })
    await r.team.act(`${PLAN_CARD}${ws.id}`, 'approve')
    const text = await r.call('assign_task', { workspace: 'abc-12', task: 'T1', model: 'claude-opus-5-5', prompt: 'Start with the happy path.' })
    expect(r.created).toEqual([{ projectId: ws.projectId, cwd: path.join(`${REPO}.worktrees`, 'feature-abc-12'), command: 'claude --model claude-opus-5-5', name: 'developer T1' }])
    const tile = [...r.tiles.values()][0]!
    const board = r.team.board()
    expect(board.tasks[0]!.assignee).toMatchObject({ sessionId: tile.id, slot: 0 })
    expect(board.workspaces[0]!.roles).toEqual({ [`${ws.projectId}:0`]: 'developer' })
    expect(r.typed).toHaveLength(1)
    expect(r.typed[0]!.text).toContain('You are the developer on T1 in the tring workspace "Refunds" (ticket ABC-12)')
    expect(r.typed[0]!.text).toContain('Start with the happy path.')
    // The brief carries the assignment, so it is not queued a second time.
    expect(r.delivered).toEqual([])
    expect(text).toMatch(/Its brief is typed in/)
    await expect(r.call('assign_task', { workspace: ws.id, task: 'T1', model: 'x; rm -rf /' })).rejects.toThrow(/not a model/)
  })

  it('is refused once the workspace runs its agent limit', async () => {
    const r = await rig()
    const ws = await started(r)
    await r.call('propose_plan', { workspace: ws.id, tasks: [{ title: 'A' }, { title: 'B' }] })
    await r.team.act(`${PLAN_CARD}${ws.id}`, 'approve')
    r.team.run({ op: 'updateWorkspace', workspaceId: ws.id, maxAgents: 1 }, r.orch)
    await r.call('assign_task', { workspace: ws.id, task: 'T1', role: 'Tester' })
    await expect(r.call('assign_task', { workspace: ws.id, task: 'T2' })).rejects.toThrow(/already runs 1 agent on unfinished tasks, its limit/)
    expect(r.created).toHaveLength(1)
    expect(r.team.board().tasks[0]!.role).toBe('tester')
  })

  it('an agent whose task is done frees its place under the limit, though its tile stays open', async () => {
    const r = await rig()
    const ws = await started(r)
    await r.call('propose_plan', { workspace: ws.id, tasks: [{ title: 'A' }, { title: 'B' }, { title: 'C' }] })
    await r.team.act(`${PLAN_CARD}${ws.id}`, 'approve')
    r.team.run({ op: 'updateWorkspace', workspaceId: ws.id, maxAgents: 1 }, r.orch)
    await r.call('assign_task', { workspace: ws.id, task: 'T1' })
    const t1 = r.team.board().tasks.find((t) => t.key === 'T1')!
    r.team.run({ op: 'moveTask', taskId: t1.id, column: 'review', index: 0 }, r.orch)
    // In review it may still need fixes: it still counts.
    await expect(r.call('assign_task', { workspace: ws.id, task: 'T2' })).rejects.toThrow(/its limit/)
    r.team.run({ op: 'moveTask', taskId: t1.id, column: 'done', index: 0 }, r.orch)
    await r.call('assign_task', { workspace: ws.id, task: 'T2' })
    expect(r.created).toHaveLength(2)
    await expect(r.call('assign_task', { workspace: ws.id, task: 'T3' })).rejects.toThrow(/already runs 1 agent on unfinished tasks/)
  })

  it('refuses a done task, a task a running agent holds, and another workspace\'s task', async () => {
    const r = await rig()
    const ws = await started(r)
    await r.call('propose_plan', { workspace: ws.id, tasks: [{ title: 'A' }, { title: 'B' }] })
    await r.team.act(`${PLAN_CARD}${ws.id}`, 'approve')
    await r.call('assign_task', { workspace: ws.id, task: 'T1' })
    await expect(r.call('assign_task', { workspace: ws.id, task: 'T1' })).rejects.toThrow(/still running; ask the user to unassign it first/)
    const t2 = r.team.board().tasks.find((t) => t.key === 'T2')!
    r.team.run({ op: 'moveTask', taskId: t2.id, column: 'done', index: 0 }, r.orch)
    await expect(r.call('assign_task', { workspace: ws.id, task: 'T2' })).rejects.toThrow(/T2 is done/)
    const other = r.team.run({ op: 'createWorkspace', name: 'Other', projectId: 'p0' }, r.orch).id!
    const foreign = r.team.run({ op: 'createTask', workspaceId: other, title: 'x' }, r.orch).id!
    await expect(r.call('assign_task', { workspace: ws.id, task: foreign })).rejects.toThrow(/no task/)
    expect(r.created).toHaveLength(1)
  })

  it('queues the brief when Claude Code is not ready in time', async () => {
    const r = await rig()
    const ws = await started(r)
    await r.call('propose_plan', { workspace: ws.id, tasks: [{ title: 'A' }] })
    await r.team.act(`${PLAN_CARD}${ws.id}`, 'approve')
    r.notReady()
    expect(await r.call('assign_task', { workspace: ws.id, task: 'T1' })).toMatch(/not typed yet: Claude Code did not report it was ready within 30s. It will be typed once Claude Code is ready/)
    expect(r.delivered).toEqual([expect.objectContaining({ why: 'assignment', to: expect.objectContaining({ kind: 'tile', sessionId: 't1' }) })])
  })

  it('works a workspace\'s board by name: tasks, comments and context', async () => {
    const r = await rig()
    const ws = await started(r)
    await r.call('create_task', { workspace: ws.id, title: 'Spike' })
    await r.call('comment', { workspace: 'Refunds', task: 'T1', text: 'start here' })
    const comment = r.team.board().comments[0]!
    expect(comment.author).toEqual(r.orch)
    await r.call('answer_comment', { comment: comment.id, text: 'noted' })
    expect(r.team.board().comments[1]!.text).toBe('@orchestrator noted')
    expect(await r.call('workspace_context', { workspace: ws.id })).toContain('**T1** [backlog] Spike')
    expect(await r.call('list_workspaces', {})).toMatch(/\*\*Refunds\*\* \(id .*\) — team, planning, tab ABC-12 Refunds/)
    await expect(r.call('list_tasks', { workspace: 'nope' })).rejects.toThrow(ToolError)
  })
})

describe('role brief', () => {
  it('says where, what, the role\'s duties and the team rules', () => {
    const text = roleBrief({
      workspace: 'Refunds', ticketKey: 'ABC-12', brief: 'Refunds in ZAR.', task: { key: 'T2', title: 'Tests', description: 'Cover refunds' },
      role: 'tester', dir: '/w', branch: 'feature/abc-12', extra: null,
    })
    for (const want of ['You are the tester on T2', 'You work in /w on the branch feature/abc-12', 'Your task: T2 Tests', 'Cover refunds',
      'Write and run the tests', 'Refunds in ZAR.', 'Call team_context first', 'request_decision', 'ralph or team',
      'Never push, open pull requests or merge unless the user asked you to.']) expect(text).toContain(want)
    expect(roleBrief({ workspace: 'W', ticketKey: null, brief: '', task: { key: 'T1', title: 'x', description: '' }, role: 'poet', dir: '/w', branch: null, extra: null }))
      .not.toContain('Your role:')
  })
})

describe('orchestrator workspace while the Super-Orchestrator is on', () => {
  it('adds the TRING.md section and the board permissions only while on; starting work still asks', async () => {
    expect(workspaceSettings()).toEqual({ permissions: { defaultMode: 'default', allow: PRE_ALLOWED, deny: expect.any(Array) } })
    const allow = (workspaceSettings(false, true) as { permissions: { allow: string[] } }).permissions.allow
    expect(allow).toEqual([...PRE_ALLOWED, ...TEAM_PRE_ALLOWED])
    expect(allow).not.toContain('mcp__tring__start_workspace')
    expect(allow).not.toContain('mcp__tring__assign_task')
    expect(TEAM_INSTRUCTIONS).toMatch(/start_workspace[\s\S]*propose_plan[\s\S]*assign_task/)
    expect(TEAM_INSTRUCTIONS).toMatch(/ralph/)
    expect(TEAM_INSTRUCTIONS).toMatch(/Nothing is pushed/)
    for (const on of [false, true]) {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-agent-team-'))
      const agent = new OrchestratorAgent({
        dir: path.join(dir, 'o'), statePath: path.join(dir, 'a.json'), url: 'http://x', token: null, scrollback: 10, idleMs: 100,
        mcpScript: path.join(dir, 'tring-mcp.js'), node: process.execPath, superOrchestrator: () => on,
        spawn: (o) => ({ id: o.id, tracker: { status: 'idle' }, claude: null, tick: () => {}, dispose: () => {} }) as unknown as Session,
      })
      await agent.setEnabled(true)
      expect(readFileSync(path.join(dir, 'o', 'TRING.md'), 'utf8')).toBe(on ? INSTRUCTIONS + TEAM_INSTRUCTIONS : INSTRUCTIONS)
      agent.dispose()
    }
  })
})

describe('a named team (T9)', () => {
  async function planned(r: Awaited<ReturnType<typeof rig>>, tasks: Array<Record<string, unknown>>) {
    const ws = await started(r)
    await r.call('propose_plan', { workspace: ws.id, tasks })
    await r.team.act(`${PLAN_CARD}${ws.id}`, 'approve')
    const roster = r.team.board().workspaces.find((w) => w.id === ws.id)!.roster!
    return { ws, roster }
  }

  it('start_workspace seats the default team and names it; no agent runs yet', async () => {
    const r = await rig()
    const text = await r.call('start_workspace', { name: 'Refunds', ticket_key: 'ABC-12', brief: '', repos: [{ path: REPO }] })
    const roster = r.team.board().workspaces[0]!.roster!
    expect(roster.map((m) => m.role)).toEqual(['developer', 'developer', 'code-reviewer', 'tester'])
    expect(text).toContain(`Its team: ${roster.map((m) => `${m.name} (${m.role})`).join(', ')}. No agent runs until a member is given a task.`)
    expect(r.created).toEqual([])
  })

  it('assign_task by member opens a tile under its name, in its role, and binds the seat', async () => {
    const r = await rig()
    const { ws, roster } = await planned(r, [{ title: 'Endpoint' }])
    const maya = roster[0]!
    const text = await r.call('assign_task', { workspace: ws.id, task: 'T1', member: maya.name.toUpperCase() })
    expect(r.created[0]).toMatchObject({ name: `${maya.name} (developer)` })
    const tile = [...r.tiles.values()][0]!
    const board = r.team.board()
    expect(board.tasks[0]).toMatchObject({ member: maya.id, assignee: { sessionId: tile.id } })
    expect(board.workspaces[0]!.roster!.find((m) => m.id === maya.id)!.tile).toMatchObject({ sessionId: tile.id })
    expect(r.typed[0]!.text).toContain(`You are ${maya.name}, the developer on T1`)
    expect(text).toContain(`assigned T1 to ${maya.name} as developer`)
  })

  it('a member whose agent is idle takes its next task in its own tile; one still at work is refused', async () => {
    const r = await rig()
    const { ws, roster } = await planned(r, [{ title: 'A' }, { title: 'B' }, { title: 'C' }])
    const maya = roster[0]!
    await r.call('assign_task', { workspace: ws.id, task: 'T1', member: maya.name })
    r.team.run({ op: 'moveTask', taskId: r.team.board().tasks[0]!.id, column: 'in-progress', index: 0 }, r.orch)
    await expect(r.call('assign_task', { workspace: ws.id, task: 'T2', member: maya.name })).rejects.toThrow(`${maya.name} is still on T1 (in progress)`)
    r.team.run({ op: 'moveTask', taskId: r.team.board().tasks[0]!.id, column: 'done', index: 0 }, r.orch)
    expect(await r.call('assign_task', { workspace: ws.id, task: 'T2', member: maya.name })).toContain(`Gave T2 to ${maya.name} (developer), whose agent is idle in slot 0`)
    expect(r.created).toHaveLength(1)
    expect(r.team.board().tasks[1]).toMatchObject({ member: maya.id, assignee: { slot: 0 } })
    await expect(r.call('assign_task', { workspace: ws.id, task: 'T3', member: 'Nobody' })).rejects.toThrow(/has no member Nobody; its team: /)
  })

  describe('who is busy: only work in progress, or an agent mid-turn', () => {
    /** Maya's agent running T1, which is then put in `column`; T2 is the next one for her. */
    async function mayaWith(column: 'backlog' | 'in-progress' | 'review' | 'blocked' | 'done') {
      const r = await rig()
      const { ws, roster } = await planned(r, [{ title: 'A' }, { title: 'B' }, { title: 'C' }, { title: 'D' }])
      const maya = roster[0]!
      await r.call('assign_task', { workspace: ws.id, task: 'T1', member: maya.name })
      const t1 = r.team.board().tasks[0]!.id
      if (column === 'blocked') r.team.run({ op: 'moveTask', taskId: t1, column: 'blocked', index: 0, blockedReason: 'waits on keys' }, r.orch)
      else if (column !== 'backlog') r.team.run({ op: 'moveTask', taskId: t1, column, index: 0 }, r.orch)
      return { r, ws, maya, give: () => r.call('assign_task', { workspace: ws.id, task: 'T2', member: maya.name }) }
    }

    it('in progress: refused, naming the task', async () => {
      const { give, maya } = await mayaWith('in-progress')
      await expect(give()).rejects.toThrow(`${maya.name} is still on T1 (in progress); give T2 to another member, or wait until ${maya.name} is free`)
    })

    for (const column of ['backlog', 'review', 'blocked', 'done'] as const) {
      it(`${column}: not busy, the next task goes to her own tile`, async () => {
        const { r, give, maya } = await mayaWith(column)
        expect(r.team.board().tasks[0]!.column).toBe(column)
        expect(await give()).toContain(`Gave T2 to ${maya.name} (developer), whose agent is idle in slot 0`)
        expect(r.created).toHaveLength(1)
      })
    }

    it('only suggested in the backlog (the plan named her, nobody assigned it): not busy', async () => {
      const r = await rig()
      const { ws, roster } = await planned(r, [{ title: 'A' }, { title: 'B' }, { title: 'C' }])
      const maya = roster[0]!
      // The plan named her for T2 and T3; neither is work she is doing.
      for (const id of r.team.board().tasks.slice(1).map((t) => t.id)) r.team.run({ op: 'assignMember', taskId: id, memberId: maya.id }, r.orch)
      await r.call('assign_task', { workspace: ws.id, task: 'T1', member: maya.name })
      r.team.run({ op: 'moveTask', taskId: r.team.board().tasks[0]!.id, column: 'done', index: 0 }, r.orch)
      expect(await r.call('assign_task', { workspace: ws.id, task: 'T3', member: maya.name })).toContain(`Gave T3 to ${maya.name}`)
    })

    it('mid-turn: refused until her agent is idle again', async () => {
      const { r, give, maya } = await mayaWith('review')
      const tile = [...r.tiles.values()][0]!
      tile.tracker.status = 'busy'
      await expect(give()).rejects.toThrow(`${maya.name}'s agent is mid-turn`)
      tile.tracker.status = 'idle'
      expect(await give()).toContain(`Gave T2 to ${maya.name}`)
    })

    it('a task that leaves in-progress frees her at once: nothing is remembered', async () => {
      const { r, give, maya } = await mayaWith('in-progress')
      await expect(give()).rejects.toThrow(`${maya.name} is still on T1`)
      r.team.run({ op: 'moveTask', taskId: r.team.board().tasks[0]!.id, column: 'review', index: 0 }, r.orch)
      expect(await give()).toContain(`Gave T2 to ${maya.name}`)
    })
  })

  it('idle seats never count toward the agent limit; only running agents do', async () => {
    const r = await rig()
    const { ws, roster } = await planned(r, [{ title: 'A' }, { title: 'B' }])
    expect(roster).toHaveLength(4)
    r.team.run({ op: 'updateWorkspace', workspaceId: ws.id, maxAgents: 1 }, r.orch)
    // Four seats, no agents: room for one.
    await r.call('assign_task', { workspace: ws.id, task: 'T1', member: roster[0]!.name })
    await expect(r.call('assign_task', { workspace: ws.id, task: 'T2', member: roster[1]!.name })).rejects.toThrow(/already runs 1 agent/)
  })

  it('propose_plan passes each task\'s suggested member on', async () => {
    const r = await rig()
    const ws = await started(r)
    const roster = r.team.board().workspaces.find((w) => w.id === ws.id)!.roster!
    await r.call('propose_plan', { workspace: ws.id, tasks: [{ title: 'Review', member: roster[2]!.name }] })
    expect(r.team.board().tasks[0]!.member).toBe(roster[2]!.id)
  })

  it('update_task reassigns by member name or slot, within the workspace, and says to whom', async () => {
    const r = await rig()
    const { ws, roster } = await planned(r, [{ title: 'A' }])
    const text = await r.call('update_task', { workspace: ws.id, task: 'T1', assignee: roster[1]!.name })
    expect(text).toBe(`T1 is in backlog, assigned to ${roster[1]!.name} (developer).`)
    expect(r.team.board().tasks[0]!.member).toBe(roster[1]!.id)
    await expect(r.call('update_task', { workspace: ws.id, task: 'T1', assignee: 'slot-9' })).rejects.toThrow(/no member or agent "slot-9" in Refunds/)
    expect(await r.call('update_task', { workspace: ws.id, task: 'T1', assignee: 'nobody' })).toBe('T1 is in backlog, assigned to nobody.')
  })
})

describe('a named team: T5\'s review', () => {
  it('a member whose tile was detached from the workspace gets a new tile from assign_task, not a refusal', async () => {
    const r = await rig()
    const ws = await started(r)
    await r.call('propose_plan', { workspace: ws.id, tasks: [{ title: 'A' }, { title: 'B' }] })
    await r.team.act(`${PLAN_CARD}${ws.id}`, 'approve')
    const maya = r.team.board().workspaces.find((w) => w.id === ws.id)!.roster![0]!
    await r.call('assign_task', { workspace: ws.id, task: 'T1', member: maya.name })
    const first = [...r.tiles.values()][0]!
    r.team.run({ op: 'moveTask', taskId: r.team.board().tasks[0]!.id, column: 'done', index: 0 }, r.orch)
    r.team.run({ op: 'detachTile', workspaceId: ws.id, sessionId: first.id }, { kind: 'user', label: 'you' })
    await r.call('assign_task', { workspace: ws.id, task: 'T2', member: maya.name })
    expect(r.created).toHaveLength(2)
    expect(r.team.board().tasks[1]).toMatchObject({ member: maya.id, assignee: { sessionId: [...r.tiles.values()][1]!.id } })
  })

  it('update_task to nobody clears the member as well', async () => {
    const r = await rig()
    const ws = await started(r)
    await r.call('propose_plan', { workspace: ws.id, tasks: [{ title: 'A' }] })
    await r.team.act(`${PLAN_CARD}${ws.id}`, 'approve')
    const maya = r.team.board().workspaces.find((w) => w.id === ws.id)!.roster![0]!
    await r.call('update_task', { workspace: ws.id, task: 'T1', assignee: maya.name })
    await r.call('update_task', { workspace: ws.id, task: 'T1', assignee: 'nobody' })
    expect(r.team.board().tasks[0]).toMatchObject({ member: null, assignee: null })
  })
})
