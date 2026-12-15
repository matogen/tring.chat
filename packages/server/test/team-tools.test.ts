import { describe, it, expect, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ProjectInfo, SessionInfo } from '@tring/shared/protocol'
import { createHandler } from '../src/http.ts'
import { Inbox, type Timers } from '../src/inbox.ts'
import { ProjectManager } from '../src/project-manager.ts'
import { ToolError } from '../src/orchestrator-tools.ts'
import { TeamStore } from '../src/team/store.ts'
import { Team, type TeamSession } from '../src/team/team.ts'
import { TILE_TOOLS, TileTools } from '../src/team/tools.ts'
import { installTeamMcp, teamMcpStatus, uninstallTeamMcp, type ClaudeRun } from '../src/team/mcp-install.ts'

const noTimers: Timers = { set: () => 0, clear: () => {} }

function session(id: string, slot: number, name: string): TeamSession {
  return {
    id, projectId: 'p1', slot, name, claude: { id: `c-${id}` }, agentCwd: null, cwd: `/src/${id}`, promptedAt: 0, stoppedAt: 0,
    lastError: null, transcript: null,
    info: (): SessionInfo => ({ id, projectId: 'p1', slot, name, title: null, cwd: `/src/${id}`, command: null, color: null, status: 'idle', since: 0, exitCode: null }),
  }
}

async function rig(on = true) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-team-tools-'))
  const store = new TeamStore(path.join(dir, 'team.json'), path.join(dir, 'workspaces'))
  await store.load()
  const settings = { superOrchestrator: on, maxAgents: 4 }
  const sessions = new Map([['s1', session('s1', 0, 'api')], ['s2', session('s2', 1, 'web')], ['lone', session('lone', 2, 'lone')]])
  const projects = (): ProjectInfo[] => [{ id: 'p1', name: 'Alpha', root: '/src', sessions: [...sessions.values()].map((s) => s.info()) }]
  const team = new Team({
    store, settings: () => settings, projects, session: (id) => sessions.get(id), inbox: new Inbox(), tickets: () => [],
    broadcast: () => {}, timers: noTimers, place: async () => null, model: async () => null,
  })
  const ws = team.apply({ op: 'createWorkspace', name: 'Refunds', projectId: 'p1', brief: 'Refunds in ZAR.' }, { kind: 'user', label: 'you' }).id!
  team.apply({ op: 'attachTile', workspaceId: ws, sessionId: 's1' }, { kind: 'user', label: 'you' })
  team.apply({ op: 'attachTile', workspaceId: ws, sessionId: 's2' }, { kind: 'user', label: 'you' })
  team.apply({ op: 'setRole', workspaceId: ws, sessionId: 's2', role: 'tester' }, { kind: 'user', label: 'you' })
  team.changed()
  const tools = new TileTools({ team, session: (id) => sessions.get(id) })
  return { team, tools, ws, settings, sessions }
}

describe('tile team tools', () => {
  it('lists the tools only while on, and only for a tile tring knows', async () => {
    const r = await rig()
    expect(r.tools.list('s1').map((t) => t.name)).toEqual([
      'team_context', 'list_tasks', 'get_task', 'create_task', 'update_task', 'claim_task', 'report_progress', 'comment',
      'request_decision', 'add_note', 'handover',
    ])
    expect(r.tools.list('nobody')).toEqual([])
    expect(r.tools.list(null)).toEqual([])
    r.settings.superOrchestrator = false
    expect(r.tools.list('s1')).toEqual([])
    expect(() => r.tools.call('s1', 'team_context', {})).toThrow(/off/)
  })

  it('works the board as the tile: create, claim, move, report, comment, decide, note, hand over', async () => {
    const r = await rig()
    const call = (name: string, args: Record<string, unknown> = {}, who = 's1') => r.tools.call(who, name, args)
    expect(call('create_task', { title: 'Refund endpoint', role: 'developer', priority: 'high' })).toMatch(/Created T1/)
    expect(call('claim_task', { task: 't1' })).toMatch(/T1 is yours and in in-progress/)
    expect(() => call('update_task', { task: 'T1', column: 'blocked' })).toThrow(/reason/)
    expect(call('update_task', { task: 'T1', column: 'blocked', blocked_reason: 'no gateway keys' })).toBe('T1 is in blocked.')
    expect(call('update_task', { task: 'T1', column: 'review' })).toBe('T1 is in review.')
    call('report_progress', { task: 'T1', note: 'endpoint done', percent: 80 })
    call('comment', { task: 'T1', text: '@tester please check refunds' })
    expect(call('request_decision', { question: 'Partial refunds too?', options: ['Yes', 'No'], task: 'T1' })).toMatch(/Asked the user \(decision /)
    call('add_note', { kind: 'discovery', text: 'gateway caps at 10/s' })
    const board = r.team.board()
    const t = board.tasks[0]!
    expect(t).toMatchObject({ column: 'review', assignee: { slot: 0 }, report: { percent: 80, by: { kind: 'agent', sessionId: 's1', label: 'api' } } })
    expect(board.comments[0]).toMatchObject({ author: { kind: 'agent', label: 'api' }, mentions: ['tester'] })
    const detail = call('get_task', { task: 'T1' })
    expect(detail).toContain('# T1 Refund endpoint')
    expect(detail).toContain('@tester please check refunds')
    expect(detail).toContain('Partial refunds too? — open')
    expect(call('list_tasks', { column: 'review' })).toContain('**T1** [review] Refund endpoint')
    expect(call('handover', { task: 'T1', summary: 'API done', to_role: 'tester' })).toMatch(/back in the backlog/)
    expect(() => call('get_task', { task: 'T9' })).toThrow(ToolError)
    // Another workspace's task, by its id, is refused.
    const other = r.team.apply({ op: 'createWorkspace', name: 'Other', projectId: null }, { kind: 'user', label: 'you' }).id!
    const foreign = r.team.apply({ op: 'createTask', workspaceId: other, title: 'Secret' }, { kind: 'user', label: 'you' }).id!
    expect(() => call('get_task', { task: foreign })).toThrow(/no task/)
    expect(() => call('claim_task', { task: foreign })).toThrow(/no task/)
    expect(r.team.board().tasks.find((t) => t.id === foreign)!.assignee).toBeNull()
  })

  it('team_context gives the workspace, role, brief, memory, board, decisions, comments and the rules', async () => {
    const r = await rig()
    r.tools.call('s1', 'create_task', { title: 'Endpoint' })
    r.tools.call('s1', 'add_note', { kind: 'requirement', text: 'only ZAR' })
    r.tools.call('s1', 'request_decision', { question: 'Which gateway?' })
    r.tools.call('s1', 'comment', { text: 'starting' })
    r.team.changed()
    const md = r.tools.call('s2', 'team_context', {})
    for (const want of ['# Workspace: Refunds', 'role tester', 'Refunds in ZAR.', 'requirement: only ZAR', '**T1** [backlog] Endpoint',
      'Which gateway? (asked by api)', 'api, ', 'starting', 'Never push']) expect(md).toContain(want)
  })

  it('a tile in no workspace is told so, and its board tools are refused', async () => {
    const r = await rig()
    // Discovery would place it in a derived workspace; take it out of that one.
    const derived = r.team.state()!.workspaces.find((w) => w.sessionIds.includes('lone'))!
    r.team.apply({ op: 'detachTile', workspaceId: derived.id, sessionId: 'lone' }, { kind: 'user', label: 'you' })
    r.team.changed()
    expect(r.tools.call('lone', 'team_context', {})).toMatch(/in no Super-Orchestrator workspace/)
    expect(() => r.tools.call('lone', 'list_tasks', {})).toThrow(/no workspace/)
  })
})

describe('team tools over HTTP', () => {
  const rigs: Array<{ pm: ProjectManager; server: Server }> = []
  afterEach(async () => {
    for (const x of rigs.splice(0)) { await x.pm.dispose(); await new Promise((res) => x.server.close(res)) }
  })

  async function serve(tools: TileTools, mcp?: Parameters<typeof createHandler>[0]['team'] extends infer T ? T extends { mcp?: infer M } ? M : never : never) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-team-http-'))
    const pm = await ProjectManager.open({ url: 'http://127.0.0.1:0', scrollback: 50, idleMs: 150, statePath: path.join(dir, 'projects.json'), tickMs: 40 })
    const handler = createHandler({
      pm, webRoot: path.join(dir, 'dist'), token: 'secret',
      team: { git: async () => null, tools: (s) => tools.list(s), call: (s, n, a) => tools.call(s, n, a), ...(mcp ? { mcp } : {}) },
    })
    const server = createServer((req, res) => void handler(req, res))
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    rigs.push({ pm, server })
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`
  }

  it('lists and calls as the tile named by x-tring-session, behind the token', async () => {
    const r = await rig()
    const base = await serve(r.tools)
    const auth = { authorization: 'Bearer secret' }
    expect((await fetch(`${base}/api/team/tools`)).status).toBe(401)
    const listed = await (await fetch(`${base}/api/team/tools`, { headers: { ...auth, 'x-tring-session': 's1' } })).json() as { tools: unknown[] }
    expect(listed.tools).toHaveLength(TILE_TOOLS.length)
    expect(await (await fetch(`${base}/api/team/tools`, { headers: auth })).json()).toEqual({ tools: [] })
    const call = (name: string, args: unknown, session = 's1') => fetch(`${base}/api/team/call`, {
      method: 'POST', headers: { ...auth, 'x-tring-session': session, 'content-type': 'application/json' }, body: JSON.stringify({ name, arguments: args }),
    }).then((x) => x.json() as Promise<{ text: string; isError: boolean }>)
    expect(await call('create_task', { title: 'Over HTTP' })).toEqual({ text: 'Created T1 in Refunds\'s backlog.', isError: false })
    expect(r.team.board().tasks[0]!.createdBy).toEqual({ kind: 'agent', sessionId: 's1', label: 'api' })
    expect(await call('create_task', { title: '' })).toEqual({ text: 'a title is required', isError: true })
    expect((await call('team_context', {}, 'stranger')).isError).toBe(true)
  })

  it('reports, installs and uninstalls the tring-team MCP server', async () => {
    const r = await rig()
    let installed = false
    const base = await serve(r.tools, {
      status: async () => ({ installed, error: null }),
      install: async () => { installed = true; return { installed, error: null } },
      uninstall: async () => ({ installed: true, error: 'claude mcp remove failed: nope' }),
    })
    const auth = { authorization: 'Bearer secret', 'content-type': 'application/json' }
    expect(await (await fetch(`${base}/api/team/mcp`, { headers: auth })).json()).toEqual({ installed: false, error: null })
    const post = (action: string) => fetch(`${base}/api/team/mcp`, { method: 'POST', headers: auth, body: JSON.stringify({ action }) })
    expect(await (await post('install')).json()).toEqual({ installed: true, error: null })
    const bad = await post('uninstall')
    expect(bad.status).toBe(500)
    expect(await bad.json()).toMatchObject({ error: 'claude mcp remove failed: nope' })
    expect((await post('explode')).status).toBe(400)
  })
})

describe('tring-team MCP install', () => {
  function fakeClaude(start = false) {
    let installed = start
    const calls: string[][] = []
    const run: ClaudeRun = async (args) => {
      calls.push(args)
      if (args[1] === 'get') return { code: installed ? 0 : 1, out: installed ? 'tring-team: user' : 'No MCP server found' }
      if (args[1] === 'add') { installed = true; return { code: 0, out: 'Added' } }
      if (args[1] === 'remove') { installed = false; return { code: 0, out: 'Removed' } }
      return { code: 1, out: '' }
    }
    return { run, calls }
  }

  it('adds it in user scope through claude mcp, never by editing files, and removes it again', async () => {
    const c = fakeClaude()
    expect(await teamMcpStatus(c.run)).toEqual({ installed: false, error: null })
    expect(await installTeamMcp('/bin/node', '/opt/tring/dist/tring-mcp.js', c.run)).toEqual({ installed: true, error: null })
    expect(c.calls).toContainEqual(['mcp', 'add', '--scope', 'user', 'tring-team', '--', '/bin/node', '/opt/tring/dist/tring-mcp.js', '--api', 'team'])
    expect(await uninstallTeamMcp(c.run)).toEqual({ installed: false, error: null })
    expect(c.calls).toContainEqual(['mcp', 'remove', '--scope', 'user', 'tring-team'])
  })

  it('re-adds over an old install, and says why when it cannot', async () => {
    const c = fakeClaude(true)
    await installTeamMcp('/bin/node', '/x/tring-mcp.js', c.run)
    expect(c.calls.map((a) => a[1])).toEqual(['get', 'remove', 'add', 'get'])
    expect((await installTeamMcp('/bin/node', null, c.run)).error).toMatch(/not built/)
    expect(await teamMcpStatus(async () => null)).toEqual({ installed: false, error: expect.stringMatching(/not found/) })
  })
})

describe('tring-mcp --api team outside a tile', () => {
  it('answers tools/list with no tools and never an error', async () => {
    const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'mcp-cli.ts')
    const env = { ...process.env }
    delete env['TRING_SESSION_ID']
    delete env['TRING_URL']
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', script, '--api', 'team'], { env, stdio: ['pipe', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.on('data', (c: Buffer) => { out += c.toString() })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} })}\n`)
    const end = Date.now() + 10_000
    while (out.split('\n').filter(Boolean).length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 25))
    child.kill()
    const replies = out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { id: number; result: Record<string, unknown> })
    expect(replies.find((x) => x.id === 1)!.result).toEqual({ tools: [] })
    expect(replies.find((x) => x.id === 2)!.result['serverInfo']).toEqual({ name: 'tring-team', version: '1' })
  }, 15_000)
})
