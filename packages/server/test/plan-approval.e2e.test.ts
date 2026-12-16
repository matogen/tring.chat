import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import type { TeamState } from '@tring/shared/team'
import { TRUST_PROMPT, trustKey } from '../src/claude-trust.ts'

/**
 * End to end, on a tring of its own: the daemon from this checkout, its own
 * config folder and port, a scratch git repository, and Claude Code's state
 * (CLAUDE_CONFIG_DIR) in a temp folder seeded from nothing but the user's
 * onboarding answers. Never the user's tring config or ~/.claude.json.
 *
 * The flow the user hit: start_workspace, propose_plan, the "Approve plan"
 * card clicked, and then nothing. Here no orchestrator agent and no team
 * lead run at all, the worst case, and the plan's first task must still get
 * an agent tile, in the workspace's new worktree, whose real Claude Code
 * never stops on "Is this a project you created or one you trust?".
 *
 * Nothing is sent to Claude: the temp config has no tring hooks, so the tile
 * never reports in and its brief is never typed. Skipped where Claude Code is
 * not installed. Run alone: `npm run test:e2e`.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const TSX = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const hasClaude = ((): boolean => {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

/** How long the first task may take to get its tile after the click. */
const START_MS = 20_000
/** How long the tile's Claude Code is watched for the trust prompt. */
const WATCH_MS = 45_000

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })
}

async function until<T>(what: string, ms: number, probe: () => Promise<T | null | undefined | false> | T | null | undefined | false): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await probe()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out after ${ms / 1000}s waiting for ${what}`)
    await sleep(250)
  }
}

describe.skipIf(!hasClaude)('e2e: an approved plan starts work on its own, in a tile that never asks to trust its folder', () => {
  let base = ''
  let daemon: ChildProcess | null = null
  let log = ''
  let url = ''
  let token = ''
  let claudeState = ''
  let ws: WebSocket | null = null
  let team: TeamState | null = null
  const inbox: Array<{ id: string; message?: string }> = []
  let realBefore: string[] = []

  const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const res = await fetch(`${url}/api/orchestrator/call`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name, arguments: args }),
    })
    const body = await res.json() as { text: string; isError: boolean }
    if (body.isError) throw new Error(`${name}: ${body.text}`)
    return body.text
  }

  const realProjects = (): string[] => {
    try {
      return Object.keys((JSON.parse(readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')) as { projects?: object }).projects ?? {})
    } catch {
      return []
    }
  }

  beforeAll(async () => {
    realBefore = realProjects()
    base = mkdtempSync(path.join(os.tmpdir(), 'tring-e2e-'))
    const tringDir = path.join(base, 'tring')
    const claudeDir = path.join(base, 'claude')
    mkdirSync(tringDir)
    mkdirSync(claudeDir)
    writeFileSync(path.join(tringDir, 'workflow.json'), JSON.stringify({ superOrchestrator: true }))
    // Onboarding done and the user's theme, so Claude Code goes straight to its
    // folder check; no project of theirs, so nothing here is trusted yet.
    let seed: Record<string, unknown> = { hasCompletedOnboarding: true }
    try {
      const real = JSON.parse(readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')) as Record<string, unknown>
      seed = { hasCompletedOnboarding: real['hasCompletedOnboarding'] ?? true, ...(real['theme'] ? { theme: real['theme'] } : {}) }
    } catch { /* a machine with no Claude Code state yet */ }
    claudeState = path.join(claudeDir, '.claude.json')
    writeFileSync(claudeState, JSON.stringify({ ...seed, projects: {} }, null, 2))

    // The scratch repository the workspace is started on.
    const repo = path.join(base, 'qcl')
    mkdirSync(repo)
    const git = (...a: string[]): void => { execFileSync('git', a, { cwd: repo, stdio: 'ignore' }) }
    git('init', '-b', 'main')
    git('config', 'user.email', 'e2e@tring.test')
    git('config', 'user.name', 'tring e2e')
    writeFileSync(path.join(repo, 'README.md'), '# QCL\n')
    git('add', '.')
    git('commit', '-m', 'init')

    const port = await freePort()
    token = randomBytes(16).toString('hex')
    url = `http://127.0.0.1:${port}`
    daemon = spawn(process.execPath, [TSX, 'packages/server/src/index.ts', '--port', String(port), '--no-open', '--token', token], {
      cwd: ROOT,
      env: { ...process.env, TRING_CONFIG_DIR: tringDir, CLAUDE_CONFIG_DIR: claudeDir, TRING_NO_OPEN: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    daemon.stdout!.on('data', (d: Buffer) => { log += d.toString() })
    daemon.stderr!.on('data', (d: Buffer) => { log += d.toString() })
    await until('the daemon', 60_000, async () => {
      try {
        return (await fetch(`${url}/api/sessions`, { headers: { authorization: `Bearer ${token}` } })).ok
      } catch {
        return false
      }
    })

    // A screen, as the user's: the team state and the inbox, and the card's button.
    ws = new WebSocket(url.replace(/^http/, 'ws'), { headers: { origin: url } })
    ws.on('message', (raw) => {
      let m: { type?: string; state?: TeamState; items?: Array<{ id: string; message?: string }> }
      try { m = JSON.parse(raw.toString()) } catch { return }
      if (m.type === 'team' && m.state) team = m.state
      if (m.type === 'inbox' && m.items) inbox.splice(0, inbox.length, ...m.items)
    })
    await new Promise<void>((resolve, reject) => { ws!.once('open', () => resolve()); ws!.once('error', reject) })
    ws.send(JSON.stringify({ type: 'hello', token }))
    await until('the first team state', 10_000, () => team)
  }, 120_000)

  afterAll(async () => {
    ws?.close()
    if (daemon?.pid) {
      // The daemon and every shell and Claude Code it started.
      if (process.platform === 'win32') {
        try { execFileSync('taskkill', ['/pid', String(daemon.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* gone already */ }
      } else {
        daemon.kill('SIGTERM')
      }
    }
    await sleep(1500)
    for (let i = 0; i < 10 && base && existsSync(base); i++) {
      try { rmSync(base, { recursive: true, force: true }) } catch { await sleep(500) }
    }
  }, 30_000)

  it('start_workspace, propose_plan, Approve plan: T1 gets an agent tile within seconds, with no assign_task from anyone', async () => {
    const repo = path.join(base, 'qcl')
    const started = await call('start_workspace', { name: 'StarLexis AI Jira ticket planner', brief: 'Plan the planner.', repos: [{ path: repo }] })
    const id = /\(id ([^)]+)\)/.exec(started)?.[1]
    expect(id, started).toBeTruthy()
    await call('propose_plan', { workspace: id, tasks: [
      { title: 'Research the Jira API', role: 'researcher' },
      { title: 'Build the planner', role: 'developer' },
      { title: 'Test the planner', role: 'tester' },
    ] })
    const card = await until('the Approve plan card', 10_000, () => inbox.find((i) => i.id === `team-plan:${id}`))

    const clicked = Date.now()
    ws!.send(JSON.stringify({ type: 'action', itemId: card.id, actionId: 'approve' }))

    // No orchestrator agent, no team lead, no assign_task: tring starts T1 itself.
    const t1 = await until('T1 to get an agent tile', START_MS, () => {
      const t = team?.tasks.find((x) => x.workspaceId === id && x.key === 'T1')
      return t?.assignee?.sessionId ? t : null
    })
    const took = Date.now() - clicked
    console.log(`e2e: T1 assigned to slot ${t1.assignee!.slot} (${t1.assignee!.name}) ${took} ms after Approve plan`)
    expect(took).toBeLessThan(START_MS)
    // Only the first: the rest, in order and as their dependencies allow, are the lead's.
    expect(team!.tasks.filter((x) => x.workspaceId === id && x.assignee).map((x) => x.key)).toEqual(['T1'])
    const ws0 = team!.workspaces.find((w) => w.id === id)!
    expect(ws0.phase).toBe('active')

    // Its tile runs in the workspace's new worktree, beside the repository.
    const sessions = (await (await fetch(`${url}/api/sessions`, { headers: { authorization: `Bearer ${token}` } })).json()) as { sessions: Array<{ id: string; cwd: string; name: string | null }> }
    const tile = sessions.sessions.find((s) => s.id === t1.assignee!.sessionId)!
    expect(tile, JSON.stringify(sessions)).toBeTruthy()
    const worktree = ws0.repos[0]!.worktree!
    expect(path.resolve(tile.cwd).toLowerCase()).toBe(path.resolve(worktree).toLowerCase())
    expect(worktree.toLowerCase()).toContain('qcl.worktrees')

    // Trusted for Claude Code before it started, in the temp state only.
    const state = JSON.parse(readFileSync(claudeState, 'utf8')) as { projects: Record<string, { hasTrustDialogAccepted?: boolean }> }
    expect(state.projects[trustKey(worktree)]?.hasTrustDialogAccepted).toBe(true)

    // Its real Claude Code comes up at its prompt, and never shows the trust dialog on the way.
    let screen = ''
    const end = Date.now() + WATCH_MS
    let up = false
    while (Date.now() < end) {
      screen = await call('read_session', { session: tile.id, lines: 60 })
      expect(screen, `the trust prompt showed in the tile:\n${screen}`).not.toMatch(TRUST_PROMPT)
      if (/Claude Code v\d/.test(screen)) { up = true; break }
      await sleep(500)
    }
    console.log(`e2e: the tile's screen once Claude Code was up:\n${screen.split('\n').filter((l) => l.trim()).slice(0, 8).join('\n')}`)
    expect(up, `Claude Code never came up in the tile:\n${screen}\n--- daemon log ---\n${log}`).toBe(true)
    // A few more looks after it is up: a dialog drawn late would show here.
    for (let i = 0; i < 4; i++) {
      await sleep(500)
      expect(await call('read_session', { session: tile.id, lines: 60 })).not.toMatch(TRUST_PROMPT)
    }

    // The user's own Claude Code state was never touched: none of this run's folders is in it.
    expect(realProjects().filter((k) => !realBefore.includes(k) && k.toLowerCase().includes(path.basename(base).toLowerCase()))).toEqual([])
  }, 120_000)

  it('T1 done: the same member\'s next task goes to their existing tile by itself, though the plan also named them on backlog tasks', async () => {
    const repo = path.join(base, 'qcl')
    const started = await call('start_workspace', { name: 'StarLexis handover', brief: 'Hand work on.', repos: [{ path: repo }] })
    const id = /\(id ([^)]+)\)/.exec(started)?.[1]
    // "Its team: Amara (developer), Jonas (developer), …": the first two members.
    const team0 = /Its team: ([^.]+)\./.exec(started)?.[1]?.split(', ').map((m) => m.replace(/ \(.*\)$/, ''))
    expect(team0?.length, started).toBeGreaterThanOrEqual(2)
    const [amara, jonas] = team0 as [string, string]
    // The plan names Amara for T1, T3 and T4 (only suggestions until assigned), Jonas for T2.
    await call('propose_plan', { workspace: id, tasks: [
      { title: 'Scaffold', role: 'developer', member: amara },
      { title: 'Design system', role: 'developer', member: jonas },
      { title: 'Projects and specs', role: 'developer', member: amara },
      { title: 'Review screen', role: 'developer', member: amara },
    ] })
    const card = await until('the Approve plan card', 10_000, () => inbox.find((i) => i.id === `team-plan:${id}`))
    ws!.send(JSON.stringify({ type: 'action', itemId: card.id, actionId: 'approve' }))
    const task = (key: string) => team?.tasks.find((x) => x.workspaceId === id && x.key === key)
    const t1 = await until('T1 to get Amara\'s tile', START_MS, () => task('T1')?.assignee?.sessionId ? task('T1') : null)
    const tile = t1!.assignee!.sessionId!
    console.log(`e2e: T1 started in ${t1!.assignee!.name} (slot ${t1!.assignee!.slot})`)
    const tilesBefore = (await (await fetch(`${url}/api/sessions`, { headers: { authorization: `Bearer ${token}` } })).json() as { sessions: unknown[] }).sessions.length

    // Amara's agent finishes T1 (what its update_task would do).
    await call('update_task', { workspace: id, task: 'T1', column: 'done' })
    const done = Date.now()
    const t3 = await until('T3 to go to Amara\'s existing tile', START_MS, () => task('T3')?.assignee?.sessionId ? task('T3') : null)
    console.log(`e2e: T3 given to ${t3!.assignee!.name} (slot ${t3!.assignee!.slot}) ${Date.now() - done} ms after T1 went done`)
    expect(t3!.assignee!.sessionId).toBe(tile)
    // No new tile: hers took it. Only T3, in plan order: T4 waits, T2 is Jonas's.
    const tilesAfter = (await (await fetch(`${url}/api/sessions`, { headers: { authorization: `Bearer ${token}` } })).json() as { sessions: unknown[] }).sessions.length
    expect(tilesAfter).toBe(tilesBefore)
    expect(task('T4')?.assignee ?? null).toBeNull()
    expect(task('T2')?.assignee ?? null).toBeNull()
    // T4, only suggested for her in the backlog, never made her busy.
    expect(team!.activity.some((a) => a.workspaceId === id && a.text.startsWith(`${amara} finished their task: tring gave them T3`))).toBe(true)
  }, 120_000)

  it('the control: with auto-trust off, a tile in a folder nobody trusted does show the prompt, and the inbox says so', async () => {
    const res = await fetch(`${url}/api/workflow`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ autoTrustTiles: false }),
    })
    expect(res.ok).toBe(true)
    const folder = path.join(base, 'untrusted')
    mkdirSync(folder)
    // create_session with a prompt waits for Claude Code to be ready, and reports the dialog instead.
    const text = await call('create_session', { cwd: folder, name: 'control', prompt: 'say hi' })
    expect(text).toMatch(/NOT sent: Claude Code in .* is asking whether to trust the folder/)
    const card = await until('the trust card', 10_000, () => inbox.find((i) => i.message?.includes('Claude Code is asking whether to trust')))
    expect(card.message).toContain(folder)
    const state = JSON.parse(readFileSync(claudeState, 'utf8')) as { projects: Record<string, unknown> }
    expect(state.projects[trustKey(folder)]).toBeUndefined()
  }, 120_000)
})
