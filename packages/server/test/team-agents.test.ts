import { describe, it, expect } from 'vitest'
import { mkdtemp, writeFile, appendFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { InboxItem, SessionInfo } from '@tring/shared/protocol'
import type { TeamDecision, TeamTask, Workspace } from '@tring/shared/team'
import { agentViews, lastModel, transcriptModel, type AgentInput, type BoardFacts } from '../src/team/agents.ts'
import { routeHook, type HookSession } from '../src/hook-route.ts'
import { Inbox } from '../src/inbox.ts'
import { typeBlock } from '../src/type-prompt.ts'
import { ActivityTracker } from '@tring/shared/status'

function info(over: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 's1', projectId: 'p1', slot: 2, name: 'api', title: null, cwd: '/src/shop', command: null, color: null,
    status: 'idle', since: 100, exitCode: null, ...over,
  }
}

function input(over: Partial<AgentInput> = {}, i: Partial<SessionInfo> = {}): AgentInput {
  return {
    info: info(i), projectName: 'Alpha', claude: true, claudeId: 'conv-1', promptedAt: 0, stoppedAt: 0, lastError: null,
    cwd: '/src/shop', repo: 'shop', branch: 'fix/1', model: null, ...over,
  }
}

const none: BoardFacts = { workspaceOf: new Map(), tasks: [], decisions: [] }
const card = (kind: InboxItem['kind'], createdAt: number, sessionId = 's1'): InboxItem => ({ id: `${kind}${createdAt}`, sessionId, kind, createdAt })

describe('agentViews', () => {
  it('reports what the session says, with nothing invented', () => {
    const [a] = agentViews([input({ promptedAt: 300, stoppedAt: 200 })], [], none)
    expect(a).toMatchObject({
      sessionId: 's1', projectId: 'p1', projectName: 'Alpha', slot: 2, name: 'api', claude: true, status: 'idle', parked: false,
      model: null, role: null, workspaceId: null, taskIds: [], repo: 'shop', branch: 'fix/1', lastActivityAt: 300,
      waiting: null, openCards: 0, error: null,
    })
  })

  it('waits on the oldest open card of its own, decisions included', () => {
    const decision = { status: 'open', askedBy: { kind: 'agent', sessionId: 's1', label: 'api' }, createdAt: 5 } as TeamDecision
    const cards = [card('reply', 20), card('permission', 10), card('question', 1, 'other'), card('workflow', 0, '')]
    expect(agentViews([input()], cards, none)[0]).toMatchObject({ waiting: 'permission', openCards: 2 })
    expect(agentViews([input()], cards, { ...none, decisions: [decision] })[0]).toMatchObject({ waiting: 'decision', openCards: 3 })
    expect(agentViews([input()], [], { ...none, decisions: [{ ...decision, status: 'answered' }] })[0]!.waiting).toBeNull()
  })

  it('an error is only a real non-zero exit', () => {
    expect(agentViews([input({}, { exitCode: 2, status: 'exited' })], [], none)[0]!.error).toBe('exited with code 2')
    expect(agentViews([input({}, { exitCode: 0, status: 'exited' })], [], none)[0]!.error).toBeNull()
    // A code left from an exit that was not one (the tile came back) is no error.
    expect(agentViews([input({}, { exitCode: 1, status: 'idle' })], [], none)[0]!.error).toBeNull()
    expect(agentViews([input()], [], none)[0]!.error).toBeNull()
  })

  it('a failed Bash call is a note on a live agent, never its error or its status', () => {
    const [a] = agentViews([input({ lastError: 'Bash failed: Exit code 1' }, { status: 'idle' })], [], none)
    expect(a).toMatchObject({ status: 'idle', error: null, note: 'Bash failed: Exit code 1' })
    expect(agentViews([input({ lastError: 'Bash failed: x' }, { status: 'exited', exitCode: 1 })], [], none)[0]!.note).toBeNull()
  })

  it('takes its workspace, role and tasks from the board', () => {
    const w = { id: 'w1', roles: { 'p1:2': 'developer' } } as unknown as Workspace
    const tasks = [
      { id: 't1', role: 'tester', assignee: { projectId: 'p1', slot: 2, sessionId: 's1', claude: 'conv-1' } },
      { id: 't2', role: null, assignee: { projectId: 'p1', slot: 3, sessionId: 's9', claude: null } },
      // Given to the conversation this tile carries on after a restart (new session id).
      { id: 't3', role: null, assignee: { projectId: 'p1', slot: 2, sessionId: 'old', claude: 'conv-1' } },
    ] as TeamTask[]
    const [a] = agentViews([input({ model: 'claude-opus-5-5' })], [], { workspaceOf: new Map([['s1', w]]), tasks, decisions: [] })
    expect(a).toMatchObject({ workspaceId: 'w1', role: 'developer', taskIds: ['t1', 't3'], model: 'claude-opus-5-5' })
    const [b] = agentViews([input()], [], { workspaceOf: new Map(), tasks, decisions: [] })
    expect(b!.role).toBe('tester')
    // A fresh tile in the same slot (another session, another conversation) inherits nothing.
    const [c] = agentViews([input({ claudeId: 'conv-2' }, { id: 's2' })], [], { workspaceOf: new Map(), tasks, decisions: [] })
    expect(c).toMatchObject({ taskIds: [], role: null })
  })
})

describe('transcript model', () => {
  const line = (v: unknown) => JSON.stringify(v)

  it('is the last assistant message\'s model; synthetic and broken lines say nothing', () => {
    expect(lastModel([
      line({ type: 'assistant', message: { model: 'model-a' } }),
      line({ type: 'user', message: { content: 'assistant' } }),
      line({ type: 'assistant', message: { model: 'model-b' } }),
      line({ type: 'assistant', message: { model: '<synthetic>' } }),
      '{"type":"assistant","mess',
    ])).toBe('model-b')
    expect(lastModel([line({ type: 'user', message: {} })])).toBeNull()
  })

  it('is read from the file, again once it changes, and null when unreadable', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-model-'))
    const file = path.join(dir, 't.jsonl')
    expect(await transcriptModel(file)).toBeNull()
    await writeFile(file, `${line({ type: 'assistant', message: { model: 'model-a' } })}\n`)
    expect(await transcriptModel(file)).toBe('model-a')
    await appendFile(file, `${line({ type: 'assistant', message: { model: 'model-c', content: 'x'.repeat(50) } })}\n`)
    expect(await transcriptModel(file)).toBe('model-c')
  })
})

describe('hook route: tool failures', () => {
  function session(): HookSession & { error: string | null } {
    const s = {
      id: 's1', error: null as string | null,
      hook() {}, setClaude() {}, prompted() {},
      failed(e: string | null) { s.error = e },
    }
    return s
  }
  const req = (s: HookSession, event: string, payload: Record<string, unknown> = {}) =>
    routeHook({ inbox: new Inbox(), session: s, event, payload, signal: new AbortController().signal })

  it('keeps the last PostToolUseFailure error until a tool works or the next prompt', async () => {
    const s = session()
    await req(s, 'PostToolUseFailure', { tool_name: 'Bash', error: 'Exit code 1\nnpm ERR! missing script' })
    expect(s.error).toBe('Bash failed: Exit code 1')
    await req(s, 'PostToolUse', { tool_name: 'Read' })
    expect(s.error).toBeNull()
    await req(s, 'PostToolUseFailure', { tool_name: 'Bash', error: 'Exit code 1' })
    await req(s, 'UserPromptSubmit', { prompt: 'try again' })
    expect(s.error).toBeNull()
  })

  it('a Bash failure neither changes the tile\'s status nor locks its input', async () => {
    const tracker = new ActivityTracker(0)
    const s = { ...session(), tracker, claude: { id: 'conv-1', cwd: '/src' }, agentUp: () => true }
    await req(s, 'PostToolUseFailure', { tool_name: 'Bash', error: 'Exit code 1' })
    expect(tracker.status).toBe('idle')
    expect(typeBlock(s, [])).toBeNull()
  })

  it('every hook but SessionEnd says the agent is alive, so a stuck tile can come back', async () => {
    let alive = 0
    const s = { ...session(), alive() { alive++ } }
    for (const event of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUseFailure', 'Stop', 'Notification']) await req(s, event)
    expect(alive).toBe(6)
    await req(s, 'SessionEnd', { reason: 'prompt_input_exit' })
    expect(alive).toBe(6)
  })
})
