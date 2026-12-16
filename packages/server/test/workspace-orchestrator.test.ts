import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ProjectInfo, SessionInfo } from '@tring/shared/protocol'
import type { SessionStatus } from '@tring/shared/status'
import { Inbox, type Timers } from '../src/inbox.ts'
import { OrchestratorTools, type ToolDeps, type ToolSession } from '../src/orchestrator-tools.ts'
import { DENIED, INSTRUCTIONS, SCOPED_PRE_ALLOWED, TEAM_INSTRUCTIONS, workspaceInstructions } from '../src/orchestrator-agent.ts'
import type { Session } from '../src/session.ts'
import { TeamStore } from '../src/team/store.ts'
import { DECISION_CARD, PLAN_CARD, Team, type Delivery, type TeamSession } from '../src/team/team.ts'
import { Deliverer, type DeliverySession } from '../src/team/deliver.ts'
import { TeamFlow, WORKSPACE_ORCHESTRATOR } from '../src/team/orchestrate.ts'
import type { TilePlace } from '../src/team/discover.ts'
import { folderOf, WorkspaceAgents } from '../src/workspace-agents.ts'

const REPO = path.resolve('/src/shop')

type Tile = ToolSession & TeamSession & { tracker: { status: SessionStatus; since: number } }

/** A tring with one team workspace ("Refunds", plan approved) and a second one ("Other"). */
async function rig(opts: { deleted?: (id: string) => void } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-wsorch-'))
  const store = new TeamStore(path.join(dir, 'team.json'), path.join(dir, 'workspaces'))
  await store.load()
  const settings = { superOrchestrator: true, maxAgents: 4 }
  const projects: ProjectInfo[] = [{ id: 'p0', name: 'Home', root: '/src', sessions: [] }]
  const tiles = new Map<string, Tile>()
  let n = 0
  const create = (projectId: string, spec: { cwd: string; command: string; name: string | null }): Tile | null => {
    const p = projects.find((x) => x.id === projectId)!
    const id = `t${++n}`
    const slot = p.sessions.length
    const info = (): SessionInfo => ({ id, projectId, slot, name: spec.name, title: null, cwd: spec.cwd, command: spec.command, color: null, status: t.tracker.status, since: 0, exitCode: null })
    const t = {
      id, projectId, slot, name: spec.name, title: null, cwd: spec.cwd, agentCwd: null, transcript: null, command: spec.command,
      claude: null, lastMessage: null, stoppedAt: 0, promptedAt: 0, tracker: { status: 'idle' as SessionStatus, since: 0 }, lastError: null,
      recentText: () => 'the agent\'s screen', write: () => {}, prompted: () => {}, info,
    } as Tile
    tiles.set(id, t)
    p.sessions.push(info())
    return t
  }
  // The team lead is up; its wakes wait for `flush` (the half-minute gathering, run at once).
  const pending: Array<() => void> = []
  const timers: Timers = { set: (fn) => { pending.push(fn); return pending.length }, clear: () => {} }
  const delivered: Delivery[] = []
  const team = new Team({
    store, settings: () => settings, projects: () => projects, session: (id) => tiles.get(id), inbox: new Inbox(), tickets: () => [],
    broadcast: () => {}, timers, place: async () => null, model: async () => null,
    deliver: { enqueue: (d) => delivered.push(d) }, orchestratorUp: () => true,
    ...(opts.deleted ? { deleted: opts.deleted } : {}),
  })
  const flush = (): void => { for (const fn of pending.splice(0)) fn() }
  const flow = new TeamFlow({
    team,
    pm: {
      list: () => projects,
      createProject: (name, root) => { const id = `p${projects.length}`; projects.push({ id, name, root, sessions: [] }); return id },
      create, findSession: (id) => tiles.get(id),
    },
    worktree: async (_repo, branch) => ({ dir: path.join(`${REPO}.worktrees`, branch.replace(/\//g, '-')), note: 'Added.' }),
    baseOf: async () => 'develop',
    promptWhenReady: async () => ({ typed: true, note: '' }),
    deliver: { enqueue: () => {} },
    place: async (p) => (path.resolve(p) === REPO ? { repo: 'shop', root: REPO, branch: 'develop', worktree: null, defaultBranch: 'develop' } satisfies TilePlace : null),
  })
  const deps: ToolDeps = {
    pm: {
      list: () => projects, activeProjectId: 'p0', findSession: (id) => tiles.get(id),
      findProject: (ref) => projects.find((p) => p.id === ref || p.name === ref), create: () => null,
    },
    inbox: new Inbox(),
    team: flow,
  }
  const tools = new OrchestratorTools(deps)
  await flow.call('start_workspace', { name: 'Refunds', ticket_key: 'ABC-12', brief: 'Refunds in ZAR.', repos: [{ path: REPO }] })
  const ws = team.state()!.workspaces.find((w) => w.name === 'Refunds')!
  await flow.call('propose_plan', { workspace: ws.id, tasks: [{ title: 'Endpoint', role: 'developer' }, { title: 'Tests', role: 'tester' }] })
  await team.act(`${PLAN_CARD}${ws.id}`, 'approve')
  const orch = { kind: 'orchestrator' as const, label: 'orchestrator' }
  const other = team.run({ op: 'createWorkspace', name: 'Other', projectId: 'p0' }, orch).id!
  team.run({ op: 'createTask', workspaceId: other, title: 'Secret' }, orch)
  team.run({ op: 'comment', workspaceId: other, taskId: null, text: 'over there' }, orch)
  /** As the Workspace Orchestrator of Refunds calls: the relay's --workspace header (http.ts). */
  const scoped = (name: string, args: Record<string, unknown> = {}) => tools.call(name, args, undefined, 'orchestrator', ws.id)
  flush()
  delivered.length = 0
  return { dir, team, flow, tools, ws, other, tiles, projects, scoped, orch, delivered, flush }
}

describe('a Workspace Orchestrator\'s tools are its workspace\'s only', () => {
  it('lists the board and its own tiles, never another workspace\'s or a new one, and names no workspace', async () => {
    const r = await rig()
    const names = r.tools.list(r.ws.id).map((t) => t.name)
    expect(names.sort()).toEqual(['add_note', 'answer_comment', 'assign_task', 'comment', 'create_task', 'get_task', 'list_tasks',
      'propose_plan', 'read_session', 'request_decision', 'session_history', 'update_task', 'workspace_context'])
    for (const t of r.tools.list(r.ws.id)) {
      const schema = t.inputSchema as { properties: Record<string, unknown>; required?: string[] }
      expect(schema.properties['workspace']).toBeUndefined()
      expect(schema.required ?? []).not.toContain('workspace')
    }
    // The Super-Orchestrator's own list is untouched.
    expect(r.tools.list().map((t) => t.name)).toContain('list_workspaces')
    // Every tool it is given without asking is one it has.
    for (const allowed of SCOPED_PRE_ALLOWED) expect(names).toContain(allowed.replace('mcp__tring__', ''))
  })

  it('works its own board with no workspace named, as the workspace orchestrator', async () => {
    const r = await rig()
    expect(await r.scoped('create_task', { title: 'Small fix' })).toMatch(/T3/)
    const t3 = r.team.board().tasks.find((t) => t.title === 'Small fix')!
    expect(t3.workspaceId).toBe(r.ws.id)
    expect(t3.createdBy).toEqual(WORKSPACE_ORCHESTRATOR)
    await r.scoped('comment', { task: 'T3', text: '@developer please' })
    expect(r.team.board().comments.at(-1)).toMatchObject({ workspaceId: r.ws.id, author: WORKSPACE_ORCHESTRATOR })
    const ctx = await r.scoped('workspace_context')
    expect(ctx).toContain('Small fix')
    expect(ctx).not.toContain('Secret')
    expect(await r.scoped('list_tasks')).not.toContain('Secret')
  })

  it('refuses tools that reach past it: listing or starting workspaces, any tile, prompting, tickets', async () => {
    const r = await rig()
    for (const name of ['list_workspaces', 'start_workspace', 'list_sessions', 'find_work', 'send_prompt', 'create_session', 'wait_for', 'start_ticket']) {
      await expect(r.scoped(name, {})).rejects.toThrow(/not a Workspace Orchestrator tool/)
    }
  })

  it('refuses another workspace however it is named, its tasks and its comments', async () => {
    const r = await rig()
    await expect(r.scoped('list_tasks', { workspace: 'Other' })).rejects.toThrow(/Refunds's only/)
    await expect(r.scoped('create_task', { workspace: r.other, title: 'x' })).rejects.toThrow(/Refunds's only/)
    // Its own, named anyway, is fine.
    expect(await r.scoped('list_tasks', { workspace: 'abc-12' })).toContain('Endpoint')
    const foreignTask = r.team.board().tasks.find((t) => t.workspaceId === r.other)!
    await expect(r.scoped('get_task', { task: foreignTask.id })).rejects.toThrow(/no task/)
    await expect(r.scoped('update_task', { task: foreignTask.id, column: 'done' })).rejects.toThrow(/no task/)
    const foreignComment = r.team.board().comments.find((c) => c.workspaceId === r.other)!
    await expect(r.scoped('answer_comment', { comment: foreignComment.id, text: 'hi' })).rejects.toThrow(/no comment .* in Refunds/)
    expect(r.team.board().tasks.find((t) => t.id === foreignTask.id)!.column).toBe('backlog')
  })

  it('reads only its own workspace\'s tiles', async () => {
    const r = await rig()
    await r.scoped('assign_task', { task: 'T1' })
    const mine = [...r.tiles.values()][0]!
    expect(await r.scoped('read_session', { session: `slot-${mine.slot}` })).toContain('the agent\'s screen')
    const outsider = [...r.tiles.values()].length
    r.projects[0]!.sessions.push({ id: 'stranger', projectId: 'p0', slot: 9, name: 'stranger', title: null, cwd: '/x', command: null, color: null, status: 'idle', since: 0, exitCode: null })
    await expect(r.scoped('read_session', { session: 'stranger' })).rejects.toThrow(/no tile "stranger" in Refunds/)
    await expect(r.scoped('read_session', { session: 'p0/9' })).rejects.toThrow(/no tile/)
    expect(outsider).toBe(1)
  })
})

describe('the Workspace Orchestrator beside the team lead', () => {
  it('never double-assigns: a task the lead gave an agent is refused to it, and the other way round', async () => {
    const r = await rig()
    // The lead (an unscoped orchestrator call) assigns T1; the Workspace Orchestrator then tries the same.
    await r.flow.call('assign_task', { workspace: r.ws.id, task: 'T1' })
    await expect(r.scoped('assign_task', { task: 'T1' })).rejects.toThrow(/still running/)
    // And the other way: it assigns T2 at the user's word; the lead's own try is refused.
    await r.scoped('assign_task', { task: 'T2' })
    await expect(r.flow.call('assign_task', { workspace: r.ws.id, task: 'T2' })).rejects.toThrow(/still running/)
    expect(r.tiles.size).toBe(2)
  })

  it('is told to leave the backlog to the lead while the lead manages the team', () => {
    const text = workspaceInstructions('Refunds')
    expect(text).toMatch(/Workspace Orchestrator for "Refunds"/)
    expect(text).toMatch(/do not assign backlog tasks on your own initiative/)
    expect(text).toMatch(/only when the\s+user asks you to/)
    // TRING.md's Super-Orchestrator rules, kept: it delegates, never pushes or opens a PR unasked, and the voice rules.
    expect(text).toMatch(/You never do the work yourself/)
    expect(text).toMatch(/Nothing is pushed and no pull request is opened without the user asking/)
    expect(TEAM_INSTRUCTIONS).toMatch(/Nothing is pushed and no pull request is opened\s+without the user asking/)
    expect(text).toMatch(/## Voice calls/)
    expect(text).not.toMatch(/list_sessions|start_workspace|list_workspaces/)
    expect(INSTRUCTIONS).toMatch(/You never do the work yourself/)
  })
})

describe('the Workspace Orchestrator acts for the user: the lead hears of it, and answers come back to it', () => {
  it('a task it moves to review wakes the team lead, as the user\'s move would', async () => {
    const r = await rig()
    await r.scoped('update_task', { task: 'T1', column: 'review' })
    r.flush()
    expect(r.delivered).toEqual([expect.objectContaining({ to: { kind: 'lead' }, why: 'wake', workspaceId: r.ws.id })])
    expect(r.delivered[0]!.text).toMatch(/workspace orchestrator moved T1 Endpoint to review/)
  })

  it('a task it gives a member with no agent running wakes the lead to start it', async () => {
    const r = await rig()
    const member = r.team.board().workspaces.find((w) => w.id === r.ws.id)!.roster![0]!
    await r.scoped('update_task', { task: 'T2', assignee: member.name })
    r.flush()
    expect(r.delivered.some((d) => d.to.kind === 'lead' && /start .* with assign_task/.test(d.text))).toBe(true)
  })

  it('the answer to its decision goes to its own conversation, not the lead\'s or the Super-Orchestrator\'s', async () => {
    const r = await rig()
    await r.scoped('request_decision', { question: 'Ship in ZAR only?', options: ['yes', 'no'] })
    const x = r.team.board().decisions.at(-1)!
    expect(await r.team.act(`${DECISION_CARD}${x.id}`, 'option:0')).toBeNull()
    const answer = r.delivered.find((d) => d.why === 'decision')!
    expect(answer.to).toEqual({ kind: 'workspace', workspaceId: r.ws.id })
  })

  it('an agent\'s reply to its comment reaches it by @workspace-orchestrator', async () => {
    const r = await rig()
    await r.scoped('comment', { task: 'T1', text: 'Which currency?' })
    const mine = r.team.board().comments.at(-1)!
    await r.flow.call('answer_comment', { comment: mine.id, text: 'ZAR' })
    expect(r.team.board().comments.at(-1)!.text).toBe('@workspace-orchestrator ZAR')
    expect(r.delivered.some((d) => d.why === 'mention' && d.to.kind === 'workspace' && d.to.workspaceId === r.ws.id)).toBe(true)
  })

  it('never takes a task from an agent still on it, by reassigning either', async () => {
    const r = await rig()
    await r.flow.call('assign_task', { workspace: r.ws.id, task: 'T1' })
    await expect(r.scoped('update_task', { task: 'T1', assignee: 'nobody' })).rejects.toThrow(/still running; the user unassigns it/)
    const member = r.team.board().workspaces.find((w) => w.id === r.ws.id)!.roster![1]!
    await expect(r.scoped('update_task', { task: 'T1', assignee: member.name })).rejects.toThrow(/still running/)
    // The Super-Orchestrator's own reassigning is as it was.
    expect(await r.flow.call('update_task', { workspace: r.ws.id, task: 'T1', assignee: 'nobody' })).toMatch(/nobody/)
  })

  it('the deliverer types into its conversation only while it runs; until then it waits', () => {
    const typed: string[] = []
    let up: DeliverySession | null = null
    const d = new Deliverer({
      session: () => undefined, at: () => undefined, orchestrator: () => null, inbox: { list: () => [] },
      workspaceAgent: (id) => (id === 'w1' ? up : null), type: (_s, text) => typed.push(text), now: () => 10_000, quietMs: 0,
    })
    d.enqueue({ to: { kind: 'workspace', workspaceId: 'w1' }, why: 'decision', workspaceId: 'w1', taskId: null, text: 'answer' })
    d.tick()
    expect(typed).toEqual([])
    up = { id: 's', projectId: '', slot: -1, claude: { id: 'c1' }, tracker: { status: 'idle', since: 0 }, agentUp: () => true, write: () => {} }
    d.tick()
    expect(typed).toEqual(['answer'])
  })
})

describe('deleting a workspace ends its Workspace Orchestrator', () => {
  it('the team says so once the delete went through', async () => {
    const gone: string[] = []
    const r = await rig({ deleted: (id) => gone.push(id) })
    r.team.run({ op: 'deleteWorkspace', workspaceId: r.other }, { kind: 'user', label: 'you' })
    expect(gone).toEqual([r.other])
  })
})

describe('WorkspaceAgents', () => {
  let dir = ''
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

  function agents(names: Record<string, string>, commands: string[], sessions: Session[] = []) {
    return new WorkspaceAgents({
      root: path.join(dir, 'workspace-orchestrators'),
      agent: {
        url: 'http://127.0.0.1:7331', token: 't', scrollback: 100, idleMs: 1000,
        mcpScript: path.join(dir, 'tring-mcp.js'), node: process.execPath,
        spawn: (o) => {
          commands.push(`${o.name}: ${o.command}`)
          const s = { id: o.id, tracker: { status: 'idle' }, claude: null, tick: () => {}, dispose: () => {} } as unknown as Session
          sessions.push(s)
          return s
        },
      },
      name: (id) => names[id] ?? null,
      trustLike: path.join(dir, 'orchestrator'),
    })
  }

  it('is made the first time its tab opens, once, scoped to the workspace', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'tring-wsagents-'))
    const commands: string[] = []
    const a = agents({ w1: 'Refunds' }, commands)
    expect(a.info()).toEqual([])
    const [x, y] = await Promise.all([a.open('w1'), a.open('w1')])
    expect(x).toBe(y)
    expect(commands).toEqual(['Workspace orchestrator: Refunds: claude --strict-mcp-config --mcp-config tring-mcp.json'])
    const ws = path.join(dir, 'workspace-orchestrators', 'w1')
    const args = JSON.parse(readFileSync(path.join(ws, 'tring-mcp.json'), 'utf8')).mcpServers.tring.args as string[]
    expect(args.slice(-2)).toEqual(['--workspace', 'w1'])
    expect(args).not.toContain('--as')
    expect(readFileSync(path.join(ws, 'TRING.md'), 'utf8')).toBe(workspaceInstructions('Refunds'))
    const settings = JSON.parse(readFileSync(path.join(ws, '.claude', 'settings.json'), 'utf8'))
    expect(settings.permissions).toEqual({ defaultMode: 'default', allow: SCOPED_PRE_ALLOWED, deny: DENIED })
    // Starting agents and asking the user still ask first.
    expect(SCOPED_PRE_ALLOWED).not.toContain('mcp__tring__assign_task')
    expect(a.info()).toEqual([expect.objectContaining({ workspaceId: 'w1', enabled: true, error: null })])
    expect(a.find(x!.session!.id)).toBe(x!.session)
    expect(a.workspaceOf(x!.session!.id)).toBe('w1')
    a.dispose()
  })

  it('is not made for a workspace that does not exist, or an id that is no folder name', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'tring-wsagents-'))
    const commands: string[] = []
    const a = agents({ w1: 'Refunds', '../evil': 'x' }, commands)
    await expect(a.open('nope')).rejects.toThrow(/no such workspace/)
    await expect(a.open('../evil')).rejects.toThrow(/no such workspace/)
    expect(folderOf('../evil')).toBeNull()
    expect(folderOf('w-1_a')).toBe('w-1_a')
    expect(commands).toEqual([])
  })

  it('resumes its conversation after a restart of tring', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'tring-wsagents-'))
    const commands: string[] = []
    const sessions: Session[] = []
    const first = agents({ w1: 'Refunds' }, commands, sessions)
    await first.open('w1')
    // Claude Code reports its conversation (SessionStart): it is saved in the workspace's folder.
    const s = sessions[0] as unknown as { claude: unknown; onClaudeChange: () => void }
    s.claude = { id: '11111111-2222-3333-4444-555555555555', transcript: null }
    s.onClaudeChange()
    await new Promise((r) => setTimeout(r, 50))
    first.dispose()
    // tring starts again: nothing runs until the tab opens, then it resumes.
    const again = agents({ w1: 'Refunds' }, commands)
    expect(again.info()).toEqual([])
    await again.open('w1')
    expect(commands.at(-1)).toBe('Workspace orchestrator: Refunds: claude --strict-mcp-config --mcp-config tring-mcp.json --resume 11111111-2222-3333-4444-555555555555')
    again.dispose()
  })

  it('a delete while it is still starting ends what started; Restart before it ever ran starts it once', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'tring-wsagents-'))
    const commands: string[] = []
    const a = agents({ w1: 'Refunds', w2: 'Other' }, commands)
    const opening = a.open('w1')
    const ending = a.end('w1')
    await opening
    await ending
    expect(a.info()).toEqual([])
    expect(existsSync(path.join(dir, 'workspace-orchestrators', 'w1'))).toBe(false)
    await a.restart('w2', false)
    expect(commands.filter((c) => c.startsWith('Workspace orchestrator: Other'))).toHaveLength(1)
    a.dispose()
  })

  it('ends, and its folder goes, when its workspace is deleted', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'tring-wsagents-'))
    const commands: string[] = []
    const disposed: string[] = []
    const a = new WorkspaceAgents({
      root: path.join(dir, 'workspace-orchestrators'),
      agent: {
        url: 'http://127.0.0.1:7331', token: null, scrollback: 100, idleMs: 1000, mcpScript: path.join(dir, 'tring-mcp.js'), node: process.execPath,
        spawn: (o) => {
          commands.push(o.command ?? '')
          return { id: o.id, tracker: { status: 'idle' }, claude: null, tick: () => {}, dispose: () => disposed.push(o.id) } as unknown as Session
        },
      },
      name: () => 'Refunds',
      trustLike: path.join(dir, 'orchestrator'),
    })
    const agent = await a.open('w1')
    const id = agent!.session!.id
    const folder = path.join(dir, 'workspace-orchestrators', 'w1')
    expect(existsSync(folder)).toBe(true)
    await a.end('w1')
    expect(disposed).toEqual([id])
    expect(existsSync(folder)).toBe(false)
    expect(a.find(id)).toBeUndefined()
    expect(a.info()).toEqual([])
  })
})
