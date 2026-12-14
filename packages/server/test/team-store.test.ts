import { describe, it, expect } from 'vitest'
import { mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Actor } from '@tring/shared/team'
import { ACTIVITY_CAP, apply, emptyBoard, type BoardOp, type BoardState } from '../src/team/board.ts'
import { renderContext, TeamStore } from '../src/team/store.ts'

const you: Actor = { kind: 'user', label: 'you' }

async function dirs() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-team-'))
  return { dir, file: path.join(dir, 'team.json'), ctx: path.join(dir, 'workspaces') }
}

function build(ops: BoardOp[]): BoardState {
  let s = emptyBoard()
  let n = 0
  for (const op of ops) {
    const r = apply(s, op, you, 1_700_000_000_000 + n, () => `w${++n}`)
    if (r.error) throw new Error(r.error)
    s = r.state
  }
  return s
}

const sample = (): BoardState => build([
  { op: 'createWorkspace', name: 'Refunds', projectId: 'p1', brief: 'Refunds must work in ZAR.' },
  { op: 'createTask', workspaceId: 'w1', title: 'API endpoint', role: 'developer', priority: 'high' },
  { op: 'createTask', workspaceId: 'w1', title: 'Tests' },
  { op: 'moveTask', taskId: 'w5', column: 'blocked', index: 0, blockedReason: 'needs keys' },
  { op: 'addNote', workspaceId: 'w1', kind: 'requirement', text: 'Only full refunds' },
  { op: 'addNote', workspaceId: 'w1', kind: 'discovery', text: 'Gateway caps at 10/s' },
])

describe('TeamStore', () => {
  it('moves an unreadable board aside instead of overwriting it with an empty one', async () => {
    const { dir, file, ctx } = await dirs()
    await writeFile(file, '{"version":1,"workspaces":[', 'utf8')
    const store = new TeamStore(file, ctx)
    expect((await store.load()).workspaces).toEqual([])
    const aside = (await readdir(dir)).filter((f) => f.startsWith('team.json.unreadable-'))
    expect(aside).toHaveLength(1)
    expect(await readFile(path.join(dir, aside[0]!), 'utf8')).toBe('{"version":1,"workspaces":[')
  })

  it('saves the board and loads it back', async () => {
    const { file, ctx } = await dirs()
    const store = new TeamStore(file, ctx)
    await store.load()
    const state = sample()
    store.set(state)
    await store.flush()
    const again = new TeamStore(file, ctx)
    expect(await again.load()).toEqual(state)
    const raw = JSON.parse(await readFile(file, 'utf8')) as { version: number }
    expect(raw.version).toBe(1)
  })

  it('keeps the latest of several quick sets', async () => {
    const { file, ctx } = await dirs()
    const store = new TeamStore(file, ctx)
    await store.load()
    const a = sample()
    store.set(emptyBoard())
    store.set(a)
    store.set({ ...a, tasks: a.tasks.slice(0, 1) })
    await store.flush()
    expect((await new TeamStore(file, ctx).load()).tasks).toHaveLength(1)
  })

  it('caps activity at 2000', async () => {
    const { file, ctx } = await dirs()
    const store = new TeamStore(file, ctx)
    await store.load()
    const s = sample()
    const many = Array.from({ length: ACTIVITY_CAP + 50 }, (_, i) => ({ ...s.activity[0]!, id: `a${i}` }))
    store.set({ ...s, activity: many })
    await store.flush()
    expect((await new TeamStore(file, ctx).load()).activity).toHaveLength(ACTIVITY_CAP)
  })

  it('starts empty from a missing, broken or foreign file', async () => {
    const { file, ctx } = await dirs()
    expect(await new TeamStore(file, ctx).load()).toEqual(emptyBoard())
    await writeFile(file, 'not json')
    expect(await new TeamStore(file, ctx).load()).toEqual(emptyBoard())
    await writeFile(file, JSON.stringify({ version: 2, workspaces: [{ id: 'x' }] }))
    expect(await new TeamStore(file, ctx).load()).toEqual(emptyBoard())
  })

  it('writes the file private to the user', async () => {
    if (process.platform === 'win32') return // No POSIX modes to check.
    const { file, ctx } = await dirs()
    const store = new TeamStore(file, ctx)
    store.set(sample())
    await store.flush()
    expect((await stat(file)).mode & 0o777).toBe(0o600)
  })

  it('renders each workspace\'s CONTEXT.md on change, and removes it with the workspace', async () => {
    const { file, ctx } = await dirs()
    const store = new TeamStore(file, ctx)
    const s = sample()
    store.set(s)
    await store.flush()
    const md = path.join(ctx, 'w1', 'CONTEXT.md')
    expect(await readFile(md, 'utf8')).toContain('Gateway caps at 10/s')
    store.set(apply(s, { op: 'addNote', workspaceId: 'w1', kind: 'handover', text: 'UI next' }, you, 1, () => 'n').state)
    await store.flush()
    expect(await readFile(md, 'utf8')).toContain('UI next')
    store.set(apply(store.get(), { op: 'deleteWorkspace', workspaceId: 'w1' }, you, 2, () => 'n2').state)
    await store.flush()
    expect(existsSync(md)).toBe(false)
  })
})

describe('renderContext', () => {
  it('has the brief, notes by kind and tasks by column', () => {
    const s = sample()
    const md = renderContext(s.workspaces[0]!, s.notes['w1']!, s.tasks)
    expect(md).toMatch(/^# Refunds/)
    expect(md).toContain('## Brief\n\nRefunds must work in ZAR.')
    expect(md.indexOf('## Requirements')).toBeLessThan(md.indexOf('## Discoveries'))
    expect(md).toContain('- Only full refunds — you')
    expect(md).toContain('### Backlog\n\n- **T1** API endpoint (high, developer)')
    expect(md).toContain('### Blocked\n\n- **T2** Tests (medium) — blocked: needs keys')
  })

  it('says so when there is no brief or task yet', () => {
    const s = build([{ op: 'createWorkspace', name: 'Empty', projectId: null }])
    const md = renderContext(s.workspaces[0]!, [], [])
    expect(md).toContain('_No brief yet._')
    expect(md).toContain('_No tasks yet._')
  })
})
