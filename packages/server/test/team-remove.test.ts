import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ProjectInfo, SessionInfo } from '@tring/shared/protocol'
import type { SessionStatus } from '@tring/shared/status'
import type { Actor } from '@tring/shared/team'
import { Inbox, type Timers } from '../src/inbox.ts'
import type { ToolSession } from '../src/orchestrator-tools.ts'
import { TeamStore } from '../src/team/store.ts'
import { PLAN_CARD, Team, type TeamSession } from '../src/team/team.ts'
import { TeamFlow } from '../src/team/orchestrate.ts'
import { closeRemoval } from '../src/team/remove.ts'
import type { TilePlace } from '../src/team/discover.ts'
import type { Proc } from '../src/workflow/reaper.ts'

const noTimers: Timers = { set: () => 0, clear: () => {} }
const USER: Actor = { kind: 'user', label: 'you' }
const REPO = path.resolve('/src/shop')

type Tile = ToolSession & TeamSession & { tracker: { status: SessionStatus; since: number }; pid: number }

/**
 * A tring whose tiles have a shell with a Claude Code under it (a process
 * table), whose tabs close, and whose deleted workspace's tiles are closed by
 * the real closer (team/remove.ts). `git` makes start_workspace add real
 * worktrees in `repo`.
 */
async function rig(git?: { repo: string }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-team-remove-'))
  const store = new TeamStore(path.join(dir, 'team.json'), path.join(dir, 'workspaces'))
  await store.load()
  const settings = { superOrchestrator: true, maxAgents: 4 }
  const projects: ProjectInfo[] = [{ id: 'p0', name: 'Home', root: '/src', sessions: [] }]
  const tiles = new Map<string, Tile>()
  const asleep = new Map<string, Array<{ slot: number; name: string | null; claude: { id: string } | null }>>()
  let n = 0
  const create = (projectId: string, spec: { cwd: string; command: string; name: string | null }, at?: number): Tile | null => {
    const p = projects.find((x) => x.id === projectId)!
    const id = `t${++n}`
    const slot = at ?? Math.max(0, ...p.sessions.map((s) => s.slot + 1))
    const info = (): SessionInfo => ({ id, projectId, slot, name: spec.name, title: null, cwd: spec.cwd, command: spec.command, color: null, status: t.tracker.status, since: 0, exitCode: null })
    const t = {
      id, projectId, slot, name: spec.name, title: null, cwd: spec.cwd, agentCwd: null, transcript: null, command: spec.command,
      claude: null, lastMessage: null, stoppedAt: 0, promptedAt: 0, tracker: { status: 'idle' as SessionStatus, since: 0 }, lastError: null,
      recentText: () => '', write: () => {}, prompted: () => {}, info, pid: 1000 + n,
    } as Tile
    tiles.set(id, t)
    p.sessions.push(info())
    return t
  }
  /** Each tile's shell, with its Claude Code (and an MCP server under that). */
  const procs = (): Proc[] => [...tiles.values()].flatMap((t) => [
    { pid: t.pid, ppid: 1, started: '0', name: 'pwsh.exe' },
    { pid: t.pid + 5000, ppid: t.pid, started: '0', name: 'claude.exe' },
    { pid: t.pid + 9000, ppid: t.pid + 5000, started: '0', name: 'node.exe' },
  ])
  /** Runs while the closer lists processes: what the user does in those seconds. */
  const hooks: { listing?: () => Promise<void> | void } = {}
  const killedTrees: number[] = []
  const closedTiles: string[] = []
  const deletedTabs: string[] = []
  const forgotten: Array<{ projectId: string; slots: number[] }> = []
  const killTile = (id: string): void => {
    const t = tiles.get(id)
    if (!t) return
    tiles.delete(id)
    closedTiles.push(id)
    const p = projects.find((x) => x.id === t.projectId)!
    p.sessions = p.sessions.filter((s) => s.id !== id)
  }
  /** Each tab's tiles as they are now: their status too. */
  const live = (): ProjectInfo[] => {
    for (const p of projects) p.sessions = [...tiles.values()].filter((t) => t.projectId === p.id).map((t) => t.info())
    return projects
  }
  const team = new Team({
    store, settings: () => settings, projects: live, session: (id) => tiles.get(id), inbox: new Inbox(), tickets: () => [],
    broadcast: () => {}, timers: noTimers, place: async () => null, model: async () => null,
    asleep: (projectId) => asleep.get(projectId) ?? [],
    close: (removal) => closeRemoval(removal, {
      shellPid: (id) => tiles.get(id)?.pid ?? null,
      kill: killTile,
      forget: (projectId, slots) => {
        forgotten.push({ projectId, slots })
        asleep.set(projectId, (asleep.get(projectId) ?? []).filter((a) => !slots.includes(a.slot)))
      },
      liveAt: (projectId, slot, claude) => [...tiles.values()].find((t) => t.projectId === projectId && t.slot === slot && !!claude && t.claude?.id === claude)?.id ?? null,
      tabSlots: (projectId) => [...[...tiles.values()].filter((t) => t.projectId === projectId).map((t) => t.slot), ...(asleep.get(projectId) ?? []).map((a) => a.slot)],
      deleteProject: (id) => { deletedTabs.push(id); const i = projects.findIndex((p) => p.id === id); if (i >= 0) projects.splice(i, 1) },
      processes: async () => { await hooks.listing?.(); return procs() },
      killTree: async (pid) => { killedTrees.push(pid) },
    }),
  })
  const root = git?.repo ?? REPO
  const flow = new TeamFlow({
    team,
    pm: {
      list: () => projects,
      createProject: (name, r) => { const id = `p${projects.length}`; projects.push({ id, name, root: r, sessions: [] }); return id },
      create, findSession: (id) => tiles.get(id),
    },
    worktree: async (repo, branch, base) => {
      const at = path.join(`${repo}.worktrees`, branch.replace(/\//g, '-'))
      if (git) execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', branch, at, base], { stdio: 'ignore' })
      return { dir: at, note: `Added a worktree for ${branch}.` }
    },
    baseOf: async () => (git ? 'main' : 'develop'),
    promptWhenReady: async () => ({ typed: true, note: '' }),
    place: async (p) => (path.resolve(p) === path.resolve(root) ? { repo: 'shop', root, branch: 'main', worktree: null, defaultBranch: 'main' } satisfies TilePlace : null),
  })
  const call = (name: string, args: Record<string, unknown>) => flow.call(name, args)
  /** The closer runs in the background: lets it finish. */
  const settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)) }
  return { team, flow, call, projects, tiles, create, asleep, killedTrees, closedTiles, deletedTabs, forgotten, settle, root, hooks }
}

/** A team workspace whose plan is approved and whose orchestrator has given T1 and T2 to two agents. */
async function staffed(r: Awaited<ReturnType<typeof rig>>) {
  await r.call('start_workspace', { name: 'Refunds', ticket_key: 'ABC-12', brief: 'Refunds in ZAR.', repos: [{ path: r.root }] })
  const ws = r.team.board().workspaces.find((w) => w.source === 'team')!
  await r.call('propose_plan', { workspace: ws.id, tasks: [{ title: 'Endpoint', role: 'developer' }, { title: 'Tests', role: 'tester' }] })
  await r.team.act(`${PLAN_CARD}${ws.id}`, 'approve')
  await r.call('assign_task', { workspace: ws.id, task: 'T1' })
  await r.call('assign_task', { workspace: ws.id, task: 'T2' })
  const agents = [...r.tiles.values()].filter((t) => t.projectId === ws.projectId)
  expect(agents).toHaveLength(2)
  return { ws, agents }
}

describe('deleting a workspace', () => {
  it('closes exactly the agent tiles its orchestrator started, ending each Claude Code\'s process tree, and removes its tab', async () => {
    const r = await rig()
    const { ws, agents } = await staffed(r)
    expect(r.team.board().workspaces[0]!.spawned?.map((t) => t.sessionId)).toEqual(agents.map((a) => a.id))
    expect(r.team.removal(ws.id)).toMatchObject({ tiles: agents.map((a) => ({ sessionId: a.id, busy: false })), tab: { id: ws.projectId }, kept: 0 })

    expect(r.team.apply({ op: 'deleteWorkspace', workspaceId: ws.id }, USER).error).toBeUndefined()
    await r.settle()
    expect(r.closedTiles.sort()).toEqual(agents.map((a) => a.id).sort())
    // Claude Code and what it started (taskkill /T), not the shell: the tile's own close ends that.
    expect(r.killedTrees.sort()).toEqual(agents.map((a) => a.pid + 5000).sort())
    expect(r.deletedTabs).toEqual([ws.projectId])
    expect(r.projects.map((p) => p.id)).toEqual(['p0'])
    expect(r.team.board().workspaces).toEqual([])
  })

  it('leaves tiles the user started or attached, and keeps the tab while one of theirs is in it', async () => {
    const r = await rig()
    const { ws, agents } = await staffed(r)
    // One the user opened in the workspace's own tab, and one of theirs from another tab attached to it.
    const own = r.create(ws.projectId!, { cwd: '/src', command: 'claude', name: 'mine' })!
    const home = r.create('p0', { cwd: '/src', command: 'claude', name: 'home' })!
    expect(r.team.apply({ op: 'attachTile', workspaceId: ws.id, sessionId: own.id }, USER).error).toBeUndefined()
    expect(r.team.apply({ op: 'attachTile', workspaceId: ws.id, sessionId: home.id }, USER).error).toBeUndefined()
    expect(r.team.removal(ws.id)).toMatchObject({ tab: null, kept: 1 })

    expect(r.team.apply({ op: 'deleteWorkspace', workspaceId: ws.id }, USER).error).toBeUndefined()
    await r.settle()
    expect(r.closedTiles.sort()).toEqual(agents.map((a) => a.id).sort())
    expect(r.killedTrees).not.toContain(own.pid + 5000)
    expect(r.killedTrees).not.toContain(home.pid + 5000)
    expect([...r.tiles.keys()].sort()).toEqual([own.id, home.id].sort())
    expect(r.deletedTabs).toEqual([])
    const said = r.team.board().activity.find((e) => e.kind === 'agent-stopped')!
    expect(said.text).toMatch(/its tab stays: 1 other tile in it/)
  })

  it('never closes a tile in a slot the agent left, now running something the user started', async () => {
    const r = await rig()
    const { ws, agents } = await staffed(r)
    // The user closed T1's tile and opened their own in its slot.
    const gone = agents[0]!
    r.tiles.delete(gone.id)
    const p = r.projects.find((x) => x.id === ws.projectId)!
    p.sessions = p.sessions.filter((s) => s.id !== gone.id)
    const theirs = r.create(ws.projectId!, { cwd: '/src', command: 'claude', name: 'mine' }, gone.slot)!
    expect(theirs.slot).toBe(gone.slot)
    r.team.changed()
    expect(r.team.removal(ws.id)!.tiles.map((t) => t.sessionId)).toEqual([agents[1]!.id])
  })

  it('closes nothing of a derived workspace: its tiles are the user\'s', async () => {
    const r = await rig()
    const a = r.create('p0', { cwd: '/src', command: 'claude', name: 'a' })!
    r.team.changed()
    const derived = r.team.state()!.workspaces.find((w) => w.source === 'derived' && w.sessionIds.includes(a.id))!
    expect(derived).toBeTruthy()
    expect(derived.removal).toEqual({ tiles: [], tab: null, kept: 0 })
    expect(r.team.apply({ op: 'deleteWorkspace', workspaceId: derived.id }, USER).error).toBeUndefined()
    await r.settle()
    expect(r.closedTiles).toEqual([])
    expect(r.killedTrees).toEqual([])
    expect(r.deletedTabs).toEqual([])
    expect(r.tiles.has(a.id)).toBe(true)
  })

  it('closes nothing of a manual workspace the user made from their own tiles', async () => {
    const r = await rig()
    const a = r.create('p0', { cwd: '/src', command: 'claude', name: 'a' })!
    const id = r.team.apply({ op: 'createWorkspace', name: 'Mine', projectId: 'p0' }, USER).id!
    expect(r.team.apply({ op: 'attachTile', workspaceId: id, sessionId: a.id }, USER).error).toBeUndefined()
    expect(r.team.apply({ op: 'deleteWorkspace', workspaceId: id }, USER).error).toBeUndefined()
    await r.settle()
    expect(r.closedTiles).toEqual([])
    expect(r.deletedTabs).toEqual([])
  })

  it('a busy agent needs the user to confirm stopping it', async () => {
    const r = await rig()
    const { ws, agents } = await staffed(r)
    agents[1]!.tracker.status = 'busy'
    r.team.changed()
    const refused = r.team.apply({ op: 'deleteWorkspace', workspaceId: ws.id }, USER)
    expect(refused.error).toMatch(/tester T2 is still at work: confirm stopping it/)
    await r.settle()
    expect(r.closedTiles).toEqual([])
    expect(r.team.board().workspaces).toHaveLength(1)

    expect(r.team.apply({ op: 'deleteWorkspace', workspaceId: ws.id, busyOk: true }, USER).error).toBeUndefined()
    await r.settle()
    expect(r.closedTiles.sort()).toEqual(agents.map((a) => a.id).sort())
  })

  it('notes each conversation in the Activity, to resume later', async () => {
    const r = await rig()
    const { ws, agents } = await staffed(r)
    // Their SessionStart told the board their conversations.
    agents.forEach((a, i) => { a.claude = { id: `conv-${i}`, cwd: '/src' }; r.team.onHook(a.id, 'SessionStart', { session_id: `conv-${i}` }) })
    expect(r.team.board().workspaces[0]!.spawned?.map((t) => t.claude)).toEqual(['conv-0', 'conv-1'])
    r.team.apply({ op: 'deleteWorkspace', workspaceId: ws.id }, USER)
    const said = r.team.board().activity.find((e) => e.kind === 'agent-stopped')!
    expect(said.workspaceId).toBeNull()
    expect(said.text).toContain('developer T1 (conversation conv-0)')
    expect(said.text).toContain('tester T2 (conversation conv-1)')
    expect(said.text).toMatch(/claude --resume/)
    expect(said.text).toMatch(/removed its tab ABC-12 Refunds/)
  })

  it('forgets its agents in a tab not opened since the restart, by their conversation', async () => {
    const r = await rig()
    const { ws, agents } = await staffed(r)
    agents.forEach((a, i) => { a.claude = { id: `conv-${i}`, cwd: '/src' }; r.team.onHook(a.id, 'SessionStart', { session_id: `conv-${i}` }) })
    // A restart: the tab's tiles are records until it is opened.
    const p = r.projects.find((x) => x.id === ws.projectId)!
    r.asleep.set(p.id, agents.map((a, i) => ({ slot: a.slot, name: a.name, claude: { id: `conv-${i}` } })))
    for (const a of agents) r.tiles.delete(a.id)
    p.sessions = []
    r.team.changed()
    expect(r.team.removal(ws.id)).toMatchObject({ tiles: [{ sessionId: null, claude: 'conv-0' }, { sessionId: null, claude: 'conv-1' }], tab: { id: p.id } })
    r.team.apply({ op: 'deleteWorkspace', workspaceId: ws.id }, USER)
    await r.settle()
    expect(r.forgotten).toEqual([{ projectId: p.id, slots: agents.map((a) => a.slot) }])
    expect(r.killedTrees).toEqual([])
    expect(r.deletedTabs).toEqual([p.id])
  })

  it('closes no tile of a new workspace before its orchestrator opens one, though the user gave theirs a task', async () => {
    const r = await rig()
    await r.call('start_workspace', { name: 'Refunds', ticket_key: 'ABC-12', brief: 'Refunds in ZAR.', repos: [{ path: r.root }] })
    const ws = r.team.board().workspaces[0]!
    expect(ws.spawned).toEqual([])
    await r.call('propose_plan', { workspace: ws.id, tasks: [{ title: 'Endpoint' }] })
    await r.team.act(`${PLAN_CARD}${ws.id}`, 'approve')
    // The user's own tile in the team's tab, given T1 on the board.
    const mine = r.create(ws.projectId!, { cwd: '/src', command: 'claude', name: 'mine' })!
    r.team.changed()
    expect(r.team.apply({ op: 'attachTile', workspaceId: ws.id, sessionId: mine.id }, USER).error).toBeUndefined()
    expect(r.team.apply({ op: 'assignTask', taskId: r.team.board().tasks[0]!.id, sessionId: mine.id }, USER).error).toBeUndefined()
    expect(r.team.removal(ws.id)).toEqual({ tiles: [], tab: null, kept: 1 })
    r.team.apply({ op: 'deleteWorkspace', workspaceId: ws.id }, USER)
    await r.settle()
    expect(r.closedTiles).toEqual([])
    expect(r.deletedTabs).toEqual([])
  })

  it('keeps the tab when the user opens a tile in it while its agents are being ended', async () => {
    const r = await rig()
    const { ws } = await staffed(r)
    let theirs: Tile | null = null
    r.hooks.listing = () => { theirs = r.create(ws.projectId!, { cwd: '/src', command: 'claude', name: 'mine' }) }
    r.team.apply({ op: 'deleteWorkspace', workspaceId: ws.id }, USER)
    await r.settle()
    expect(r.closedTiles).toHaveLength(2)
    expect(r.tiles.has(theirs!.id)).toBe(true)
    expect(r.deletedTabs).toEqual([])
  })

  it('closes an agent of a tab opened again since the restart, live, by its conversation', async () => {
    const r = await rig()
    const { ws, agents } = await staffed(r)
    agents.forEach((a, i) => { a.claude = { id: `conv-${i}`, cwd: '/src' }; r.team.onHook(a.id, 'SessionStart', { session_id: `conv-${i}` }) })
    const p = r.projects.find((x) => x.id === ws.projectId)!
    r.asleep.set(p.id, agents.map((a, i) => ({ slot: a.slot, name: a.name, claude: { id: `conv-${i}` } })))
    const back = agents.map((a) => { r.tiles.delete(a.id); return a })
    p.sessions = []
    r.team.changed()
    expect(r.team.removal(ws.id)!.tiles.every((t) => t.sessionId === null)).toBe(true)
    // The user opens the tab before the board has recomputed: its tiles come back live, same slots and conversations.
    const woke = back.map((a, i) => { const t = r.create(p.id, { cwd: '/src', command: 'claude', name: a.name }, a.slot)!; t.claude = { id: `conv-${i}`, cwd: '/src' }; return t })
    r.asleep.delete(p.id)
    r.team.apply({ op: 'deleteWorkspace', workspaceId: ws.id }, USER)
    await r.settle()
    expect(r.closedTiles.sort()).toEqual(woke.map((t) => t.id).sort())
    expect(r.killedTrees.sort()).toEqual(woke.map((t) => t.pid + 5000).sort())
    expect(r.deletedTabs).toEqual([p.id])
  })

  it('follows an agent to its new conversation (a /clear), so a restart still finds it', async () => {
    const r = await rig()
    const { ws, agents } = await staffed(r)
    const a = agents[0]!
    a.claude = { id: 'first', cwd: '/src' }
    r.team.onHook(a.id, 'SessionStart', { session_id: 'first' })
    a.claude = { id: 'second', cwd: '/src' }
    r.team.onHook(a.id, 'SessionStart', { session_id: 'second' })
    expect(r.team.board().workspaces[0]!.spawned?.find((t) => t.sessionId === a.id)?.claude).toBe('second')
    // Restarted: a new session id in the same slot, resuming the conversation it ran last.
    r.tiles.delete(a.id)
    const back = r.create(ws.projectId!, { cwd: '/src', command: 'claude', name: a.name }, a.slot)!
    back.claude = { id: 'second', cwd: '/src' }
    r.team.changed()
    expect(r.team.removal(ws.id)!.tiles.map((t) => t.sessionId)).toContain(back.id)
  })

  it('a screen cannot mark a tile as the workspace\'s own', async () => {
    const r = await rig()
    const { ws } = await staffed(r)
    const mine = r.create('p0', { cwd: '/src', command: 'claude', name: 'mine' })!
    expect(r.team.run({ op: 'spawnedTile', workspaceId: ws.id, sessionId: mine.id }, USER).error).toMatch(/only the orchestrator/)
  })
})

describe('deleting a workspace with real git worktrees', () => {
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })

  it('leaves its worktrees, branches and their uncommitted changes as they are', async () => {
    const repo = path.join(await mkdtemp(path.join(os.tmpdir(), 'tring-remove-git-')), 'shop')
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    git(repo, 'config', 'user.email', 'test@example.com')
    git(repo, 'config', 'user.name', 'test')
    writeFileSync(path.join(repo, 'README.md'), 'shop\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'init')
    const r = await rig({ repo })
    const { ws } = await staffed(r)
    const tree = r.team.board().workspaces[0]!.repos[0]!.worktree!
    writeFileSync(path.join(tree, 'WIP.md'), 'not committed\n')
    const before = { worktrees: git(repo, 'worktree', 'list', '--porcelain'), branches: git(repo, 'branch', '--list') }

    expect(r.team.apply({ op: 'deleteWorkspace', workspaceId: ws.id }, USER).error).toBeUndefined()
    await r.settle()
    expect(r.deletedTabs).toEqual([ws.projectId])
    expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(before.worktrees)
    expect(git(repo, 'branch', '--list')).toBe(before.branches)
    expect(before.branches).toContain('feature/abc-12')
    expect(existsSync(tree)).toBe(true)
    expect(readFileSync(path.join(tree, 'WIP.md'), 'utf8')).toBe('not committed\n')
    expect(git(tree, 'status', '--porcelain')).toContain('WIP.md')
  })
})
