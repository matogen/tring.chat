import { describe, it, expect, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import type { ServerMessage } from '@tring/shared/protocol'
import type { WorkspaceGit } from '@tring/shared/team'
import { ProjectManager } from '../src/project-manager.ts'
import { createOriginCheck, upgradeGuard } from '../src/security.ts'
import { Hub } from '../src/ws.ts'
import { Inbox } from '../src/inbox.ts'
import { createHandler } from '../src/http.ts'
import { TeamStore } from '../src/team/store.ts'
import { DECISION_CARD, Team } from '../src/team/team.ts'

const sameOrigin = createOriginCheck()

interface Rig {
  pm: ProjectManager
  server: Server
  hub: Hub
  team: Team
  inbox: Inbox
  settings: { superOrchestrator: boolean; maxAgents: number }
  port: number
  dir: string
}

const rigs: Rig[] = []
afterEach(async () => {
  for (const r of rigs.splice(0)) {
    r.team.stop()
    r.hub.dispose()
    await r.pm.dispose()
    await new Promise((res) => r.server.close(res))
  }
})

/** The daemon's wiring in small: a hub and an HTTP handler sharing one Team. */
async function rig(on: boolean): Promise<Rig> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-team-ws-'))
  const pm = await ProjectManager.open({
    url: 'http://127.0.0.1:0', scrollback: 50, idleMs: 150, statePath: path.join(dir, 'projects.json'), tickMs: 40,
  })
  const inbox = new Inbox()
  const store = new TeamStore(path.join(dir, 'team.json'), path.join(dir, 'workspaces'))
  await store.load()
  const settings = { superOrchestrator: on, maxAgents: 4 }
  let hub: Hub | null = null
  const team = new Team({
    store, settings: () => settings, projects: () => pm.list(), session: (id) => pm.findSession(id), inbox,
    tickets: () => [], broadcast: (s) => hub?.broadcastTeam(s), debounceMs: 20,
  })
  const handler = createHandler({ pm, webRoot: path.join(dir, 'dist'), token: null, inbox, team: { git: (id) => team.git(id) } })
  const server = createServer((req, res) => void handler(req, res))
  hub = new Hub({ pm, snapshotMs: 60, token: null, inbox, team })
  inbox.onChange = ((prev) => () => { prev?.(); team.changed() })(inbox.onChange)
  hub.attach(new WebSocketServer({ server, verifyClient: upgradeGuard(sameOrigin) }))
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
  const r = { pm, server, hub, team, inbox, settings, port: (server.address() as { port: number }).port, dir }
  rigs.push(r)
  team.changed()
  return r
}

function connect(port: number): Promise<{ ws: WebSocket; got: ServerMessage[] }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  const got: ServerMessage[] = []
  ws.on('message', (raw: Buffer, isBinary: boolean) => { if (!isBinary) got.push(JSON.parse(raw.toString()) as ServerMessage) })
  return new Promise((res) => ws.on('open', () => { ws.send(JSON.stringify({ type: 'hello' })); res({ ws, got }) }))
}

async function waitFor(fn: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('timed out')
}

const teams = (got: ServerMessage[]) => got.filter((m): m is Extract<ServerMessage, { type: 'team' }> => m.type === 'team')
const errors = (got: ServerMessage[]) => got.filter((m): m is Extract<ServerMessage, { type: 'error' }> => m.type === 'error')

describe('team over the WebSocket', () => {
  it('sends the board on hello, applies an op from a screen and rebroadcasts it to every screen', async () => {
    const r = await rig(true)
    const a = await connect(r.port)
    const b = await connect(r.port)
    await waitFor(() => teams(a.got).length > 0 && teams(b.got).length > 0)
    expect(teams(a.got)[0]!.state.enabled).toBe(true)
    a.ws.send(JSON.stringify({ type: 'team', op: { op: 'createWorkspace', name: 'Refunds', projectId: null } }))
    await waitFor(() => teams(b.got).some((m) => m.state.workspaces.some((w) => w.name === 'Refunds')))
    const ws = teams(b.got).at(-1)!.state.workspaces.find((w) => w.name === 'Refunds')!
    expect(ws).toMatchObject({ source: 'manual', createdBy: { kind: 'user', label: 'you' } })
    a.ws.send(JSON.stringify({ type: 'team', op: { op: 'createTask', workspaceId: ws.id, title: '' } }))
    a.ws.send(JSON.stringify({ type: 'team', op: { op: 'logActivity', workspaceId: null, kind: 'commit', text: 'forged' } }))
    await waitFor(() => errors(a.got).length === 2)
    expect(errors(a.got).map((e) => e.message)).toEqual(['a title is required', 'malformed team op'])
    a.ws.close(); b.ws.close()
  })

  it('answers a decision card from the inbox through Team', async () => {
    const r = await rig(true)
    const a = await connect(r.port)
    await waitFor(() => teams(a.got).length > 0)
    const ws = r.team.apply({ op: 'createWorkspace', name: 'W', projectId: null }, { kind: 'user', label: 'you' }).id!
    const id = r.team.apply({ op: 'requestDecision', workspaceId: ws, question: 'Ship it?', options: ['Yes', 'No'] }, { kind: 'orchestrator', label: 'orchestrator' }).id!
    await waitFor(() => !!r.inbox.get(`${DECISION_CARD}${id}`))
    a.ws.send(JSON.stringify({ type: 'action', itemId: `${DECISION_CARD}${id}`, actionId: 'option:0' }))
    await waitFor(() => teams(a.got).some((m) => m.state.decisions.some((x) => x.id === id && x.status === 'answered')))
    await waitFor(() => !r.inbox.get(`${DECISION_CARD}${id}`))
    expect(r.team.board().decisions[0]!.answer).toBe('Yes')
    a.ws.close()
  })

  it('off: no team message at all, and ops are refused', async () => {
    const r = await rig(false)
    const a = await connect(r.port)
    a.ws.send(JSON.stringify({ type: 'team', op: { op: 'createWorkspace', name: 'x', projectId: null } }))
    await waitFor(() => errors(a.got).length > 0)
    expect(errors(a.got)[0]!.message).toMatch(/off/)
    await new Promise((res) => setTimeout(res, 100))
    expect(teams(a.got)).toEqual([])
    expect(a.got.some((m) => m.type === 'inbox' && m.items.length > 0)).toBe(false)
    a.ws.close()
  })
})

describe('GET /api/team/workspaces/:id/git', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })

  it('reads branch, commits, ahead/behind against the base and uncommitted files; a bad path says why', async () => {
    const r = await rig(true)
    const repo = path.join(r.dir, 'shop')
    await mkdir(repo)
    git(repo, 'init', '-q', '-b', 'trunk')
    git(repo, 'config', 'user.email', 't@example.com')
    git(repo, 'config', 'user.name', 'Tester')
    git(repo, 'config', 'commit.gpgsign', 'false')
    await writeFile(path.join(repo, 'a.txt'), 'one\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'first')
    git(repo, 'checkout', '-q', '-b', 'feature/refunds')
    await writeFile(path.join(repo, 'b.txt'), 'two\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'add refunds')
    await writeFile(path.join(repo, 'a.txt'), 'one\nmore\n')

    const ws = r.team.apply({
      op: 'startWorkspace', name: 'Refunds', projectId: null, brief: '',
      repos: [
        { repo: 'shop', root: repo, branch: null, worktree: null, baseBranch: 'trunk' },
        { repo: 'missing', root: path.join(r.dir, 'nope'), branch: null, worktree: null, baseBranch: null },
      ],
    }, { kind: 'orchestrator', label: 'orchestrator' }).id!
    r.team.changed()
    const base = `http://127.0.0.1:${r.port}`
    let body: WorkspaceGit | null = null
    for (let i = 0; i < 50 && !body; i++) {
      const res = await fetch(`${base}/api/team/workspaces/${ws}/git`)
      if (res.status === 200) body = await res.json() as WorkspaceGit
      else await new Promise((res2) => setTimeout(res2, 20))
    }
    expect(body).not.toBeNull()
    const [shop, missing] = body!.repos
    expect(shop).toMatchObject({ repo: 'shop', branch: 'feature/refunds', ahead: 1, behind: 0, error: null })
    expect(shop!.commits.map((c) => c.subject)).toEqual(['add refunds', 'first'])
    expect(shop!.uncommitted).toEqual([{ path: 'a.txt', added: 1, removed: 0 }])
    expect(missing!.error).toBeTruthy()
    expect((await fetch(`${base}/api/team/workspaces/nope/git`)).status).toBe(404)
  })
})
