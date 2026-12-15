import { describe, it, expect } from 'vitest'
import type { Actor, TileRef, Workspace } from '@tring/shared/team'
import {
  ACTIVITY_CAP, apply, emptyBoard, findTask, parseMentions, type BoardContext, type BoardOp, type BoardState,
} from '../src/team/board.ts'

const you: Actor = { kind: 'user', label: 'you' }
const agent: Actor = { kind: 'agent', sessionId: 's1', label: 'api' }
const tiles: Record<string, TileRef> = {
  s1: { projectId: 'p1', slot: 1, sessionId: 's1', claude: 'c1', name: 'api' },
  s2: { projectId: 'p1', slot: 2, sessionId: 's2', claude: 'c2', name: 'web' },
}
const ctx: BoardContext = { tile: (id) => tiles[id] ?? null, maxAgents: 4 }

/** A board driven op by op, with a clock and ids that count. */
function board(start: BoardState = emptyBoard()) {
  let state = start
  let n = 0
  let now = 1000
  const run = (op: BoardOp, by: Actor = you, c: BoardContext = ctx) => {
    const r = apply(state, op, by, ++now, () => `id${++n}`, c)
    if (!r.error) state = r.state
    return r
  }
  const ok = (op: BoardOp, by: Actor = you, c: BoardContext = ctx): string => {
    const r = run(op, by, c)
    expect(r.error).toBeUndefined()
    return r.id!
  }
  return { run, ok, get state() { return state }, get now() { return now } }
}

function withWorkspace() {
  const b = board()
  const ws = b.ok({ op: 'createWorkspace', name: 'Payments', projectId: 'p1', brief: 'Fix refunds' })
  const task = (title: string, extra: Partial<Extract<BoardOp, { op: 'createTask' }>> = {}) =>
    b.ok({ op: 'createTask', workspaceId: ws, title, ...extra })
  return { b, ws, task }
}

const col = (s: BoardState, ws: string, column: string) =>
  s.tasks.filter((t) => t.workspaceId === ws && t.column === column).sort((a, b) => a.order - b.order).map((t) => t.key)

describe('board: workspaces', () => {
  it('creates a manual workspace, with an activity event carrying the actor', () => {
    const { b, ws } = withWorkspace()
    const w = b.state.workspaces.find((x) => x.id === ws)!
    expect(w).toMatchObject({ name: 'Payments', projectId: 'p1', source: 'manual', phase: 'active', brief: 'Fix refunds', maxAgents: 4 })
    expect(b.state.activity[0]).toMatchObject({ kind: 'workspace-created', actor: you, workspaceId: ws })
  })

  it('starts a team workspace in planning with its repos', () => {
    const b = board()
    const id = b.ok({ op: 'startWorkspace', name: 'X-1', projectId: 'p1', brief: 'b', ticketKey: 'X-1', repos: [{ repo: 'r', root: '/r', branch: 'f', worktree: '/w', baseBranch: 'b' }] }, { kind: 'orchestrator', label: 'orchestrator' })
    expect(b.state.workspaces[0]).toMatchObject({ id, source: 'team', phase: 'planning', ticketKey: 'X-1' })
    expect(b.state.workspaces[0]!.repos).toHaveLength(1)
  })

  it('updates, validates and deletes a workspace with everything in it', () => {
    const { b, ws, task } = withWorkspace()
    task('one')
    b.ok({ op: 'comment', workspaceId: ws, taskId: null, text: 'hi' })
    b.ok({ op: 'addNote', workspaceId: ws, kind: 'discovery', text: 'found it' })
    b.ok({ op: 'updateWorkspace', workspaceId: ws, name: 'Refunds', maxAgents: 2 })
    expect(b.state.workspaces[0]).toMatchObject({ name: 'Refunds', maxAgents: 2, renamed: true })
    expect(b.run({ op: 'updateWorkspace', workspaceId: ws, maxAgents: 0 }).error).toMatch(/agent limit/)
    expect(b.run({ op: 'updateWorkspace', workspaceId: ws, phase: 'nope' as never }).error).toMatch(/phase/)
    expect(b.run({ op: 'updateWorkspace', workspaceId: ws, name: '  ' }).error).toMatch(/name/)
    expect(b.run({ op: 'updateWorkspace', workspaceId: 'nope', name: 'x' }).error).toMatch(/no workspace/)
    b.ok({ op: 'deleteWorkspace', workspaceId: ws })
    expect(b.state).toMatchObject({ workspaces: [], tasks: [], comments: [], notes: {} })
    expect(b.state.activity[0]!.kind).toBe('workspace-deleted')
  })

  it('attaches, detaches and sets roles for tiles, by tab and slot', () => {
    const { b, ws } = withWorkspace()
    b.ok({ op: 'attachTile', workspaceId: ws, sessionId: 's1' })
    b.ok({ op: 'attachTile', workspaceId: ws, sessionId: 's1' })
    expect(b.state.workspaces[0]!.tiles).toHaveLength(1)
    b.ok({ op: 'setRole', workspaceId: ws, sessionId: 's1', role: 'Developer' })
    expect(b.state.workspaces[0]!.roles).toEqual({ 'p1:1': 'developer' })
    b.ok({ op: 'detachTile', workspaceId: ws, sessionId: 's1' })
    expect(b.state.workspaces[0]!.tiles).toEqual([])
    expect(b.state.workspaces[0]!.detached).toHaveLength(1)
    b.ok({ op: 'setRole', workspaceId: ws, sessionId: 's1', role: null })
    expect(b.state.workspaces[0]!.roles).toEqual({})
    expect(b.run({ op: 'attachTile', workspaceId: ws, sessionId: 'gone' }).error).toMatch(/no live tile/)
  })

  it('stores a discovered workspace the first time something changes it', () => {
    const derived: Workspace = {
      id: 'd-1', name: 'feature/x', projectId: 'p1', source: 'derived', derivedKey: 'p1|r|feature/x', ticketId: null, ticketKey: null,
      brief: '', repos: [], tiles: [], detached: [], phase: 'active', maxAgents: 4, roles: {}, createdBy: { kind: 'system', label: 'tring' },
      createdAt: 0, updatedAt: 0,
    }
    const b = board()
    b.ok({ op: 'createTask', workspaceId: 'd-1', title: 'first' }, you, { ...ctx, discovered: (id) => (id === 'd-1' ? derived : null) })
    expect(b.state.workspaces.map((w) => w.id)).toEqual(['d-1'])
    expect(b.state.tasks[0]).toMatchObject({ workspaceId: 'd-1', key: 'T1' })
  })
})

describe('board: tasks', () => {
  it('keys tasks T1, T2… per workspace and never reuses a deleted key', () => {
    const { b, ws, task } = withWorkspace()
    task('a'); const t2 = task('b')
    b.ok({ op: 'deleteTask', taskId: t2 })
    task('c')
    expect(b.state.tasks.map((t) => t.key)).toEqual(['T1', 'T3'])
    const other = b.ok({ op: 'createWorkspace', name: 'Other', projectId: null })
    b.ok({ op: 'createTask', workspaceId: other, title: 'x' })
    expect(b.state.tasks.find((t) => t.workspaceId === other)!.key).toBe('T1')
    expect(findTask(b.state, 't3', ws)!.title).toBe('c')
    // An id from another workspace is not this workspace's task.
    const foreign = b.state.tasks.find((t) => t.workspaceId === other)!
    expect(findTask(b.state, foreign.id, ws)).toBeUndefined()
    expect(findTask(b.state, foreign.id)).toBe(foreign)
  })

  it('validates titles, priorities, columns and roles', () => {
    const { b, ws } = withWorkspace()
    expect(b.run({ op: 'createTask', workspaceId: ws, title: '   ' }).error).toMatch(/title/)
    expect(b.run({ op: 'createTask', workspaceId: ws, title: 'x'.repeat(201) }).error).toMatch(/title/)
    expect(b.run({ op: 'createTask', workspaceId: ws, title: 'a', priority: 'meh' as never }).error).toMatch(/priority/)
    expect(b.run({ op: 'createTask', workspaceId: ws, title: 'a', column: 'later' as never }).error).toMatch(/column/)
    expect(b.run({ op: 'createTask', workspaceId: ws, title: 'a', column: 'blocked' }).error).toMatch(/blocked/)
    expect(b.run({ op: 'createTask', workspaceId: 'nope', title: 'a' }).error).toMatch(/no workspace/)
    const id = b.ok({ op: 'createTask', workspaceId: ws, title: ' Add   refunds ', priority: 'high', role: 'Code Reviewer', description: 'd' })
    expect(b.state.tasks.find((t) => t.id === id)).toMatchObject({ title: 'Add refunds', priority: 'high', role: 'code-reviewer', column: 'backlog', order: 0, createdBy: you })
  })

  it('an invalid op leaves the state untouched and adds no events', () => {
    const { b, ws } = withWorkspace()
    const before = b.state
    const r = apply(before, { op: 'createTask', workspaceId: ws, title: '' }, you, 5, () => 'x')
    expect(r.state).toBe(before)
    expect(r.events).toEqual([])
  })

  it('updates a task, and a reason only on a blocked task', () => {
    const { b, task } = withWorkspace()
    const t = task('a')
    b.ok({ op: 'updateTask', taskId: t, title: 'b', priority: 'urgent', role: 'tester', description: 'x' })
    expect(b.state.tasks[0]).toMatchObject({ title: 'b', priority: 'urgent', role: 'tester', description: 'x' })
    expect(b.run({ op: 'updateTask', taskId: t, blockedReason: 'why' }).error).toMatch(/not blocked/)
    expect(b.run({ op: 'updateTask', taskId: t }).error).toMatch(/nothing/)
    expect(b.run({ op: 'updateTask', taskId: 'nope', title: 'x' }).error).toMatch(/no task/)
    expect(b.state.activity[0]).toMatchObject({ kind: 'task-updated', taskId: t })
  })

  it('moves keep each column numbered 0, 1, 2… in the order asked', () => {
    const { b, ws, task } = withWorkspace()
    const [a, , c] = [task('a'), task('b'), task('c')]
    b.ok({ op: 'moveTask', taskId: c, column: 'backlog', index: 0 })
    expect(col(b.state, ws, 'backlog')).toEqual(['T3', 'T1', 'T2'])
    b.ok({ op: 'moveTask', taskId: a, column: 'in-progress', index: 5 })
    expect(col(b.state, ws, 'backlog')).toEqual(['T3', 'T2'])
    expect(col(b.state, ws, 'in-progress')).toEqual(['T1'])
    b.ok({ op: 'moveTask', taskId: c, column: 'in-progress', index: 0 })
    expect(col(b.state, ws, 'in-progress')).toEqual(['T3', 'T1'])
    for (const column of ['backlog', 'in-progress']) {
      const orders = b.state.tasks.filter((t) => t.column === column).map((t) => t.order).sort()
      expect(orders).toEqual(orders.map((_, i) => i))
    }
    expect(b.run({ op: 'moveTask', taskId: a, column: 'nowhere' as never, index: 0 }).error).toMatch(/column/)
    expect(b.run({ op: 'moveTask', taskId: a, column: 'done', index: 0.5 }).error).toMatch(/whole/)
  })

  it('blocked needs a reason; in-progress stamps startedAt once; done stamps completedAt', () => {
    const { b, task } = withWorkspace()
    const t = task('a')
    const get = () => b.state.tasks[0]!
    expect(b.run({ op: 'moveTask', taskId: t, column: 'blocked', index: 0 }).error).toMatch(/reason/)
    b.ok({ op: 'moveTask', taskId: t, column: 'blocked', index: 0, blockedReason: 'waiting on keys' })
    expect(get()).toMatchObject({ column: 'blocked', blockedReason: 'waiting on keys' })
    b.ok({ op: 'updateTask', taskId: t, blockedReason: 'keys from ops' })
    expect(b.run({ op: 'updateTask', taskId: t, blockedReason: ' ' }).error).toMatch(/reason/)
    b.ok({ op: 'moveTask', taskId: t, column: 'in-progress', index: 0 })
    const started = get().startedAt
    expect(started).not.toBeNull()
    expect(get().blockedReason).toBeNull()
    b.ok({ op: 'moveTask', taskId: t, column: 'review', index: 0 })
    b.ok({ op: 'moveTask', taskId: t, column: 'in-progress', index: 0 })
    expect(get().startedAt).toBe(started)
    b.ok({ op: 'moveTask', taskId: t, column: 'done', index: 0 })
    expect(get().completedAt).toBe(b.now)
    b.ok({ op: 'moveTask', taskId: t, column: 'review', index: 0 })
    expect(get().completedAt).toBeNull()
    expect(b.state.activity[0]).toMatchObject({ kind: 'task-moved', text: 'moved T1 done → review' })
  })

  it('assigns a task to a live tile, which joins the workspace', () => {
    const { b, ws, task } = withWorkspace()
    const t = task('a')
    b.ok({ op: 'assignTask', taskId: t, sessionId: 's2' })
    expect(b.state.tasks[0]!.assignee).toMatchObject({ projectId: 'p1', slot: 2 })
    expect(b.state.workspaces.find((w) => w.id === ws)!.tiles).toHaveLength(1)
    b.ok({ op: 'assignTask', taskId: t, sessionId: null })
    expect(b.state.tasks[0]!.assignee).toBeNull()
    expect(b.run({ op: 'assignTask', taskId: t, sessionId: 'gone' }).error).toMatch(/no live tile/)
  })

  it('deleting a task renumbers its column and drops its comments', () => {
    const { b, ws, task } = withWorkspace()
    const [a] = [task('a'), task('b')]
    b.ok({ op: 'comment', workspaceId: ws, taskId: a, text: 'on a' })
    b.ok({ op: 'deleteTask', taskId: a })
    expect(b.state.tasks.map((t) => [t.key, t.order])).toEqual([['T2', 0]])
    expect(b.state.comments).toEqual([])
  })
})

describe('board: comments, decisions, notes', () => {
  it('parses @mentions lower-cased, once each, not from e-mail addresses', () => {
    expect(parseMentions('@Tester please ask @slot-3 and @orchestrator; cc @user, @tester. mail a@b.com'))
      .toEqual(['tester', 'slot-3', 'orchestrator', 'user'])
    expect(parseMentions('ping @payments-api.')).toEqual(['payments-api'])
  })

  it('records a comment with its mentions, author and task', () => {
    const { b, ws, task } = withWorkspace()
    const t = task('a')
    const id = b.ok({ op: 'comment', workspaceId: ws, taskId: t, text: 'Over to @Tester' }, agent)
    expect(b.state.comments.find((c) => c.id === id)).toMatchObject({ taskId: t, author: agent, mentions: ['tester'] })
    expect(b.state.activity[0]).toMatchObject({ kind: 'comment', actor: agent })
    expect(b.run({ op: 'comment', workspaceId: ws, taskId: null, text: ' ' }).error).toMatch(/comment/)
    expect(b.run({ op: 'comment', workspaceId: ws, taskId: 'nope', text: 'x' }).error).toMatch(/no task/)
  })

  it('a decision is asked, answered once, and the answer is posted as a comment', () => {
    const { b, ws, task } = withWorkspace()
    const t = task('a')
    const id = b.ok({ op: 'requestDecision', workspaceId: ws, taskId: t, question: 'Which currency?', options: ['ZAR', ' ', 'USD'], context: 'why' }, agent)
    expect(b.state.decisions[0]).toMatchObject({ id, status: 'open', options: ['ZAR', 'USD'], askedBy: agent })
    expect(b.state.activity[0]!.kind).toBe('decision-requested')
    expect(b.run({ op: 'answerDecision', decisionId: id, answer: '' }).error).toMatch(/answer/)
    b.ok({ op: 'answerDecision', decisionId: id, answer: 'ZAR' })
    expect(b.state.decisions[0]).toMatchObject({ status: 'answered', answer: 'ZAR', answeredAt: b.now })
    expect(b.state.comments.at(-1)).toMatchObject({ taskId: t, author: you, text: 'Decision: Which currency?\nAnswer: ZAR' })
    expect(b.run({ op: 'answerDecision', decisionId: id, answer: 'USD' }).error).toMatch(/answered already/)
    b.ok({ op: 'markDelivered', decisionId: id })
    expect(b.state.decisions[0]!.deliveredAt).toBe(b.now)
  })

  it('a decision can be withdrawn while open', () => {
    const { b, ws } = withWorkspace()
    const id = b.ok({ op: 'requestDecision', workspaceId: ws, question: 'q' }, agent)
    b.ok({ op: 'withdrawDecision', decisionId: id }, agent)
    expect(b.state.decisions[0]!.status).toBe('withdrawn')
    expect(b.run({ op: 'withdrawDecision', decisionId: id }).error).toMatch(/withdrawn already/)
  })

  it('adds notes by kind and rejects unknown kinds', () => {
    const { b, ws } = withWorkspace()
    b.ok({ op: 'addNote', workspaceId: ws, kind: 'requirement', text: 'must refund' })
    expect(b.state.notes[ws]).toMatchObject([{ kind: 'requirement', text: 'must refund', by: you }])
    expect(b.run({ op: 'addNote', workspaceId: ws, kind: 'gossip' as never, text: 'x' }).error).toMatch(/note kind/)
  })
})

describe('board: agent ops', () => {
  it('claimTask assigns the calling tile and moves backlog to in-progress', () => {
    const { b, ws, task } = withWorkspace()
    const t = task('a')
    expect(b.run({ op: 'claimTask', taskId: t }).error).toMatch(/tile agent/)
    b.ok({ op: 'claimTask', taskId: t }, agent)
    expect(b.state.tasks[0]).toMatchObject({ column: 'in-progress', assignee: { slot: 1 } })
    expect(b.state.tasks[0]!.startedAt).not.toBeNull()
    expect(col(b.state, ws, 'in-progress')).toEqual(['T1'])
    expect(b.run({ op: 'claimTask', taskId: t }, { kind: 'agent', sessionId: 's2', label: 'web' }).error).toMatch(/assigned to api/)
  })

  it('reportProgress sets the reported progress apart from the column', () => {
    const { b, task } = withWorkspace()
    const t = task('a')
    b.ok({ op: 'reportProgress', taskId: t, note: 'half way', percent: 49.6 }, agent)
    expect(b.state.tasks[0]).toMatchObject({ column: 'backlog', report: { percent: 50, note: 'half way', by: agent } })
    expect(b.run({ op: 'reportProgress', taskId: t, note: 'x', percent: 120 }).error).toMatch(/percent/)
  })

  it('handover writes a note and puts the task back in the backlog, unassigned', () => {
    const { b, ws, task } = withWorkspace()
    const t = task('a', { role: 'developer' })
    b.ok({ op: 'claimTask', taskId: t }, agent)
    b.ok({ op: 'handover', taskId: t, summary: 'API done, UI next', toRole: 'tester' }, agent)
    expect(b.state.tasks[0]).toMatchObject({ column: 'backlog', assignee: null, role: 'tester' })
    expect(b.state.notes[ws]![0]).toMatchObject({ kind: 'handover', text: 'T1: API done, UI next', taskId: t })
  })

  it('proposePlan adds backlog tasks and waits for approval; approvePlan makes it active', () => {
    const b = board()
    const orch: Actor = { kind: 'orchestrator', label: 'orchestrator' }
    const ws = b.ok({ op: 'startWorkspace', name: 'T', projectId: 'p1', brief: '' }, orch)
    expect(b.run({ op: 'approvePlan', workspaceId: ws }).error).toMatch(/no plan/)
    expect(b.run({ op: 'proposePlan', workspaceId: ws, tasks: [] }, orch).error).toMatch(/at least one/)
    b.ok({ op: 'proposePlan', workspaceId: ws, tasks: [{ title: 'API', role: 'developer' }, { title: 'Tests', priority: 'high', role: 'tester' }] }, orch)
    expect(b.state.workspaces[0]!.phase).toBe('awaiting-approval')
    expect(col(b.state, ws, 'backlog')).toEqual(['T1', 'T2'])
    expect(b.state.activity[0]!.kind).toBe('plan-proposed')
    b.ok({ op: 'approvePlan', workspaceId: ws })
    expect(b.state.workspaces[0]!.phase).toBe('active')
    expect(b.state.activity[0]).toMatchObject({ kind: 'plan-approved', actor: you })
  })

  it('a plan proposed again replaces the earlier untouched one, keeping what anyone else made or touched', () => {
    const b = board()
    const orch: Actor = { kind: 'orchestrator', label: 'orchestrator' }
    const ws = b.ok({ op: 'startWorkspace', name: 'T', projectId: 'p1', brief: '' }, orch)
    b.ok({ op: 'proposePlan', workspaceId: ws, tasks: [{ title: 'A' }, { title: 'B' }, { title: 'C' }, { title: 'D' }] }, orch)
    const [a, bb, c] = b.state.tasks.map((t) => t.id)
    b.ok({ op: 'updateTask', taskId: a!, title: 'A edited' })
    b.ok({ op: 'comment', workspaceId: ws, taskId: bb!, text: 'keep me' })
    b.ok({ op: 'assignTask', taskId: c!, sessionId: 's1' })
    b.ok({ op: 'createTask', workspaceId: ws, title: 'Mine' })
    b.ok({ op: 'proposePlan', workspaceId: ws, tasks: [{ title: 'E' }] }, orch)
    expect(col(b.state, ws, 'backlog')).toEqual(['T1', 'T2', 'T3', 'T5', 'T6'])
    expect(b.state.tasks.map((t) => t.title)).toEqual(['A edited', 'B', 'C', 'Mine', 'E'])
    expect(b.state.activity[0]!.text).toMatch(/replacing 1/)
  })

  it('logs tring\'s own activity, newest first, capped', () => {
    let state = emptyBoard()
    let n = 0
    for (let i = 0; i < ACTIVITY_CAP + 5; i++) {
      state = apply(state, { op: 'logActivity', workspaceId: null, kind: 'commit', text: `c${i}` }, { kind: 'system', label: 'tring' }, i, () => `e${n++}`).state
    }
    expect(state.activity).toHaveLength(ACTIVITY_CAP)
    expect(state.activity[0]!.text).toBe(`c${ACTIVITY_CAP + 4}`)
  })
})
