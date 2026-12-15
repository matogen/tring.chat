import { describe, it, expect, beforeEach } from 'vitest'
import type { InboxItem, ProjectInfo, SessionStatus } from '@tring/shared/protocol'
import { OrchestratorTools, ToolError, TOOLS, type ToolDeps, type ToolSession } from '../src/orchestrator-tools.ts'
import { cleanPrompt } from '../src/type-prompt.ts'
import type { GitOps, GitPlace, Worktree } from '../src/git-worktrees.ts'
import type { Transcript } from '../src/transcript.ts'

/** Conversations by transcript file; a tile points at one through `transcript`. */
let talks: Record<string, Transcript>

interface Stub extends ToolSession {
  typed: string[]
}

/**
 * One repository at /repo (main worktree on `main`) with a linked worktree at
 * /wt/feat-a on `feat/a`; /other is not a repository. Paths are compared
 * without a drive letter so the same test reads the same on Windows.
 */
const bare = (p: string): string => p.replace(/\\/g, '/').replace(/^[A-Z]:/i, '')
let trees: Worktree[]
let branches: Set<string>
let added: Array<{ path: string; branch: string; create: boolean; base?: string }>
const wt = (path: string, branch: string): Worktree =>
  ({ path, branch, head: 'abc', bare: false, detached: false, locked: false, prunable: false })
const fakeGit: GitOps = {
  async place(dir) {
    const d = bare(dir)
    const tree = [...trees].reverse().find((w) => d === bare(w.path) || d.startsWith(`${bare(w.path)}/`))
    if (!tree) return null
    return { root: tree.path, commonDir: '/repo/.git', linked: bare(tree.path) !== '/repo', branch: tree.branch, detached: false } satisfies GitPlace
  },
  async rootOf(p) {
    const d = bare(p)
    return [...trees].reverse().find((w) => d === bare(w.path) || d.startsWith(`${bare(w.path)}/`))?.path ?? null
  },
  async worktrees() { return trees },
  async branchExists(_dir, b) { return branches.has(b) },
  async checkBranch(_dir, b) { return /\s|^-/.test(b) ? `"${b}" is not a valid branch name` : null },
  async addWorktree(_dir, spec) {
    added.push(spec)
    trees.push(wt(spec.path, spec.branch))
    branches.add(spec.branch)
    return null
  },
}

function stub(over: Partial<ToolSession> & { id: string; slot: number; projectId: string }): Stub {
  const s: Stub = {
    name: null, title: null, cwd: '/repo', agentCwd: null, transcript: null, command: null, claude: null,
    lastMessage: null, stoppedAt: 0, promptedAt: 0,
    tracker: { status: 'idle' as SessionStatus },
    recentText: (n: number) => `line count ${n}`,
    write: () => {},
    prompted() { this.promptedAt = clock.t },
    typed: [],
    ...over,
  }
  return s
}

const clock = { t: 1000 }
let sessions: Stub[]
let inbox: InboxItem[]
let created: Array<{ projectId: string | undefined; cwd?: string; command?: string | null; name?: string | null; resume?: { id: string; cwd: string } | null }>
let tools: OrchestratorTools

const projects = (): ProjectInfo[] => [
  { id: 'p1', name: 'tring.chat', root: '/repo', sessions: sessions.filter((s) => s.projectId === 'p1').map(info) },
  { id: 'p2', name: 'Other', root: '/other', sessions: sessions.filter((s) => s.projectId === 'p2').map(info) },
]
const info = (s: Stub) => ({
  id: s.id, projectId: s.projectId, slot: s.slot, name: s.name, title: s.title, cwd: s.cwd,
  command: s.command, color: null, status: s.tracker.status, since: 0, exitCode: null,
})

function deps(over: Partial<ToolDeps> = {}): ToolDeps {
  return {
    pm: {
      list: projects,
      activeProjectId: 'p1',
      findSession: (id) => sessions.find((s) => s.id === id),
      findProject: (ref) => projects().find((p) => p.id === ref || p.name.toLowerCase() === ref.toLowerCase()),
      create: (projectId, spec) => {
        created.push({ projectId, ...spec })
        const s = stub({ id: `new${created.length}`, slot: 9, projectId: projectId ?? 'p1', cwd: spec.cwd ?? '/repo', name: spec.name ?? null })
        sessions.push(s)
        return s
      },
    },
    inbox: { list: () => inbox },
    git: fakeGit,
    transcripts: {
      read: async (f) => talks[f] ?? null,
      find: async (id) => (talks[`/t/${id}.jsonl`] ? `/t/${id}.jsonl` : null),
    },
    diff: async (cwd) => ({ cwd, files: [{ path: 'a.ts', added: 2, removed: 1, patch: '@@ -1 +1 @@\n-x\n+y' }], truncated: false }),
    // Existing directories: the repo and its worktrees. path.resolve gives
    // C:\repo\... on Windows and /repo/... elsewhere, hence `bare`.
    isDir: async (p) => /^\/(repo|other|wt\/feat-a)(\/|$)/.test(bare(p)),
    sleep: async (ms) => { clock.t += ms },
    now: () => clock.t,
    type: (s, text) => { (s as Stub).typed.push(text) },
    ...over,
  }
}

beforeEach(() => {
  clock.t = 1000
  inbox = []
  created = []
  trees = [wt('/repo', 'main'), wt('/wt/feat-a', 'feat/a')]
  branches = new Set(['main', 'feat/a', 'feat/old'])
  added = []
  talks = {}
  sessions = [
    stub({ id: 'a', slot: 1, projectId: 'p1', name: 'api', claude: { id: 'c1', cwd: '/repo' }, lastMessage: 'Tests pass.' }),
    stub({ id: 'b', slot: 2, projectId: 'p1' }),
    stub({ id: 'c', slot: 3, projectId: 'p2', cwd: '/other', claude: { id: 'c2', cwd: '/other' } }),
  ]
  tools = new OrchestratorTools(deps())
})

describe('the tool list', () => {
  it('has a schema for every tool the daemon answers', async () => {
    for (const t of TOOLS) {
      expect(t.inputSchema['type']).toBe('object')
      // An unknown name is a ToolError; every listed one must get past that.
      await tools.call(t.name, { session: 'a', sessions: ['a'], text: 'x' }).catch((err) => {
        expect((err as Error).message).not.toMatch(/unknown tool/)
      })
    }
  })
})

describe('resolve', () => {
  it('takes an id, project/slot, or a bare slot in the viewed project', () => {
    expect(tools.resolve('c').id).toBe('c')
    expect(tools.resolve('Other/3').id).toBe('c')
    expect(tools.resolve('tring.chat/2').id).toBe('b')
    expect(tools.resolve('2').id).toBe('b')
  })
  it('says what is wrong with a bad ref', () => {
    expect(() => tools.resolve('tring.chat/7')).toThrow(/slot 7 in tring.chat is empty/)
    expect(() => tools.resolve('nope/1')).toThrow(/no project nope/)
    expect(() => tools.resolve('')).toThrow(ToolError)
  })
})

describe('list_sessions', () => {
  it('reports branch, agent, waiting cards and the last message', async () => {
    inbox = [{ id: 'i', sessionId: 'a', kind: 'permission', createdAt: 0, tool: 'Bash', input: { command: 'npm test' } }]
    const out = JSON.parse(await tools.call('list_sessions', {})) as { projects: Array<{ project: string; viewing: boolean; sessions: Array<Record<string, unknown>> }> }
    expect(out.projects.map((p) => [p.project, p.viewing])).toEqual([['tring.chat', true], ['Other', false]])
    const a = out.projects[0]!.sessions[0]!
    expect(a).toMatchObject({
      ref: 'tring.chat/1', agent: 'claude', lastMessage: 'Tests pass.',
      git: { repo: 'repo', branch: 'main', worktree: '/repo', linkedWorktree: false },
    })
    expect(a['waitingOnUser']).toEqual(['permission for Bash: npm test'])
    expect(out.projects[0]!.sessions[1]).toMatchObject({ agent: null })
  })
  it('narrows to one project', async () => {
    const out = JSON.parse(await tools.call('list_sessions', { project: 'other' })) as { projects: unknown[] }
    expect(out.projects).toHaveLength(1)
  })
})

describe('send_prompt', () => {
  it('types into a Claude tile and records the prompt', async () => {
    const msg = await tools.call('send_prompt', { session: 'a', text: 'run the tests\x1b[201~' })
    expect(sessions[0]!.typed).toEqual(['run the tests'])
    expect(sessions[0]!.promptedAt).toBe(1000)
    expect(msg).toMatch(/Sent to tring.chat\/1 \(api\)/)
  })
  it('never types into a plain shell', async () => {
    await expect(tools.call('send_prompt', { session: 'b', text: 'rm -rf /' })).rejects.toThrow(/not running Claude Code/)
    expect(sessions[1]!.typed).toEqual([])
  })
  it('never types into a tile holding a permission prompt or question', async () => {
    inbox = [{ id: 'i', sessionId: 'a', kind: 'question', createdAt: 0, questions: [{ question: 'Which?', options: [] }] }]
    await expect(tools.call('send_prompt', { session: 'a', text: '1' })).rejects.toThrow(/waiting on the user/)
    expect(sessions[0]!.typed).toEqual([])
  })
  it('does type into a tile whose only card is a finished reply', async () => {
    inbox = [{ id: 'i', sessionId: 'a', kind: 'reply', createdAt: 0, message: 'done' }]
    await tools.call('send_prompt', { session: 'a', text: 'next' })
    expect(sessions[0]!.typed).toEqual(['next'])
  })
  it('presses Enter again until Claude Code shows it took the prompt, and says when it never did', async () => {
    const wrote: string[] = []
    let enters = 0
    // The first Enter is lost in the paste; the second is taken (its UserPromptSubmit hook records the prompt).
    sessions[0]!.write = (d: string) => { wrote.push(d); if (d === '\r' && ++enters === 2) { clock.t += 1; sessions[0]!.prompted() } }
    const live = new OrchestratorTools(deps({ type: undefined, submitTiming: { confirmMs: 300, tries: 3, sleep: async () => {} } }))
    const msg = await live.call('send_prompt', { session: 'a', text: 'log the time' })
    expect(wrote.filter((w) => w === '\r')).toHaveLength(2)
    expect(msg).not.toMatch(/did not show it took/)
    // Never taken: said, after every Enter, with what to do about it.
    sessions[0]!.write = (d: string) => { wrote.push(d) }
    const never = await live.call('send_prompt', { session: 'a', text: 'again' })
    expect(never).toMatch(/did not show it took the prompt after 3 Enters/)
    expect(never).toMatch(/ask the user to press Enter in that tile/)
  })
  it('brings a parked tile\'s Claude Code back, then types the prompt into it', async () => {
    // Claude Code takes a few polls to come back.
    let polls = 0
    const s0 = sessions[0]! as typeof sessions[0] & { parked?: unknown; unpark?: () => boolean; agentUp?: () => boolean }
    s0.parked = { id: 'conv', cwd: '/repo' }
    s0.unpark = () => { s0.parked = null; return true }
    s0.agentUp = () => ++polls > 2
    await tools.call('send_prompt', { session: 'a', text: 'carry on' })
    expect(s0.parked).toBeNull()
    expect(sessions[0]!.typed).toEqual(['carry on'])
  })
  it('refuses an exited tile', async () => {
    sessions[0]!.tracker.status = 'exited'
    await expect(tools.call('send_prompt', { session: 'a', text: 'x' })).rejects.toThrow(/exited/)
  })
})

describe('send_prompt to a tile that is not taking prompts yet (T15)', () => {
  /** A tile coming back (a resume under way), with the queue Session.whenUp keeps. */
  function resuming() {
    const notes: Array<{ text: string; sessionId: string }> = []
    const queue: Array<{ type: () => void; dropped?: (why: string) => void }> = []
    const s0 = sessions[0]!
    Object.assign(s0, {
      waking: true,
      agentUp: () => false,
      whenUp: (type: () => void, dropped?: (why: string) => void) => { queue.push({ type, dropped }) },
    })
    const t = new OrchestratorTools(deps({ notify: (text, sessionId) => { notes.push({ text, sessionId }) } }))
    return { t, s0, queue, notes }
  }
  const settle = () => new Promise<void>((r) => setTimeout(r, 0))

  it('says "Queued", not "Sent", and types nothing yet', async () => {
    const { t, s0, queue } = resuming()
    const msg = await t.call('send_prompt', { session: 'a', text: 'run the tests' })
    expect(msg).toMatch(/^Queued for tring.chat\/1 \(api\): its Claude Code is being brought back/)
    expect(msg).not.toMatch(/Sent/)
    expect(s0.typed).toEqual([])
    expect(queue).toHaveLength(1)
  })

  it('a resume that fails with two prompts queued: one note to the orchestrator, listing both, and why', async () => {
    const { t, queue, notes } = resuming()
    await t.call('send_prompt', { session: 'a', text: 'run the tests\nand report' })
    await t.call('send_prompt', { session: 'a', text: 'then open a PR' })
    // Session.dropQueue: every waiter told at once.
    for (const q of queue) q.dropped?.('claude --resume found no conversation 5922bf80')
    await settle()
    expect(notes).toHaveLength(1)
    expect(notes[0]!.sessionId).toBe('a')
    expect(notes[0]!.text).toMatch(/^\[tring\] Not delivered to tring.chat\/1 \(api\): 2 prompts queued for it were dropped, because claude --resume found no conversation 5922bf80/)
    expect(notes[0]!.text).toContain('"run the tests"; "then open a PR"')
  })

  it('a queued prompt delivered once the tile is up: a delivered note, and no error', async () => {
    const { t, s0, queue, notes } = resuming()
    await t.call('send_prompt', { session: 'a', text: 'carry on' })
    queue[0]!.type()
    await settle()
    expect(s0.typed).toEqual(['carry on'])
    expect(notes.map((n) => n.text)).toEqual(['[tring] Delivered to tring.chat/1 (api), now that it is back: "carry on". Use wait_for with "a" for the answer.'])
  })

  /** A busy tile with a transcript the test writes to; the watch polls it on each (macrotask) sleep. */
  function busyWithTranscript() {
    const notes: string[] = []
    const files: Record<string, string> = { '/t/a.jsonl': '{"type":"assistant","message":"working"}\n' }
    const since = async (f: string, from: number | null) => {
      const all = files[f]
      if (all === undefined) return null
      return { size: all.length, text: from === null ? '' : all.slice(from) }
    }
    const base = deps()
    const t = new OrchestratorTools(deps({
      notify: (text) => { notes.push(text) },
      transcripts: { ...base.transcripts!, since },
      sleep: async (ms) => { await new Promise((r) => setTimeout(r, 0)); clock.t += ms },
    }))
    const s0 = sessions[0]!
    s0.tracker.status = 'busy'
    s0.transcript = '/t/a.jsonl'
    const write = (line: string) => { files['/t/a.jsonl'] += `${line}\n` }
    return { t, s0, notes, write }
  }
  const ticks = async (n = 3) => { for (let i = 0; i < n; i++) await settle() }

  it('a busy tile: "Queued" in Claude Code, then a delivered note once its conversation shows that prompt', async () => {
    const { t, s0, notes, write } = busyWithTranscript()
    const msg = await t.call('send_prompt', { session: 'a', text: 'also check the "docs"\nand the README' })
    expect(msg).toMatch(/^Queued in tring.chat\/1 \(api\): it is busy, and Claude Code takes the prompt after its current turn/)
    expect(s0.typed).toEqual(['also check the "docs"\nand the README'])
    // Another prompt typed there meanwhile, with its UserPromptSubmit: not this one.
    write('{"type":"user","message":{"role":"user","content":"what is the time?"}}')
    clock.t += 5
    s0.prompted()
    await ticks()
    expect(notes).toEqual([])
    // Its turn ends and Claude Code takes the queued one: its words in the conversation, JSON-escaped.
    write('{"type":"user","message":{"role":"user","content":"also check the \\"docs\\"\\nand the README"}}')
    await ticks()
    expect(notes).toEqual(['[tring] Delivered to tring.chat/1 (api): Claude Code took the prompt it had queued: "also check the "docs"".'])
  })

  it('a busy tile that exits before taking it: a not-delivered note', async () => {
    const { t, s0, notes } = busyWithTranscript()
    await t.call('send_prompt', { session: 'a', text: 'one more thing' })
    s0.tracker.status = 'exited'
    await ticks()
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatch(/^\[tring\] Not delivered to tring.chat\/1 \(api\): it exited before Claude Code took the prompt/)
  })

  it('a busy tile whose conversation is not known yet: "Queued", and says it cannot confirm it', async () => {
    const { t, s0 } = busyWithTranscript()
    s0.transcript = null
    expect(await t.call('send_prompt', { session: 'a', text: 'x' })).toMatch(/its conversation is not known yet, so tring cannot confirm it/)
  })

  it('two prompts queued for one tile go in one after the other, never pasted into one input', async () => {
    const notes: string[] = []
    const queue: Array<{ type: () => void; dropped?: (why: string) => void }> = []
    const wrote: string[] = []
    const s0 = sessions[0]!
    Object.assign(s0, {
      waking: true,
      agentUp: () => false,
      whenUp: (type: () => void, dropped?: (why: string) => void) => { queue.push({ type, dropped }) },
      // Each Enter is taken: its UserPromptSubmit hook.
      write: (d: string) => { wrote.push(d); if (d === '\r') { clock.t += 1; s0.prompted() } },
    })
    const t = new OrchestratorTools(deps({
      type: undefined, notify: (text) => { notes.push(text) },
      submitTiming: { confirmMs: 10, tries: 3, sleep: () => new Promise((r) => setTimeout(r, 0)) },
    }))
    await t.call('send_prompt', { session: 'a', text: 'first' })
    await t.call('send_prompt', { session: 'a', text: 'second' })
    // Up: Session.woke types every waiter in one loop.
    for (const q of queue) q.type()
    await ticks(10)
    expect(wrote).toEqual(['\x1b[200~first\x1b[201~', '\r', '\x1b[200~second\x1b[201~', '\r'])
    expect(notes.map((n) => n.match(/"(\w+)"/)![1])).toEqual(['first', 'second'])
  })
})

describe('create_session', () => {
  it('starts claude in the project root without a prompt', async () => {
    const msg = await tools.call('create_session', { project: 'tring.chat', name: 'docs' })
    expect(created).toEqual([{ projectId: 'p1', cwd: '/repo', command: 'claude', name: 'docs' }])
    expect(msg).toMatch(/Started tring.chat\/9 \(docs\)/)
  })
  it('resolves cwd against the root and refuses one that is not a directory', async () => {
    await tools.call('create_session', { cwd: 'packages/web' })
    expect(created[0]!.cwd).toMatch(/[\\/]repo[\\/]packages[\\/]web$/)
    await expect(tools.call('create_session', { cwd: '/nowhere' })).rejects.toThrow(/not a directory/)
  })
  it('sends the first prompt once Claude reports it started and has settled', async () => {
    const t = new OrchestratorTools(deps({
      sleep: async (ms) => {
        clock.t += ms
        const s = sessions.find((x) => x.id === 'new1')
        if (s && clock.t > 3000) s.claude = { id: 'c9', cwd: '/repo' }
      },
    }))
    const msg = await t.call('create_session', { prompt: 'write the docs' })
    expect(msg).toMatch(/First prompt sent/)
    expect(sessions.find((x) => x.id === 'new1')!.typed).toEqual(['write the docs'])
  })
  it('reopens an earlier conversation with claude --resume in a shell', async () => {
    const id = '4829d509-83c4-4775-a266-f94c990d0e69'
    const msg = await tools.call('create_session', { name: 'CSP', resume: id })
    expect(created).toEqual([{ projectId: 'p1', cwd: '/repo', command: null, resume: { id, cwd: '/repo' }, name: 'CSP' }])
    expect(msg).toMatch(/running claude --resume 4829d509/)
  })
  it('refuses a resume id that is not a session id', async () => {
    await expect(tools.call('create_session', { resume: 'abc; rm -rf ~' })).rejects.toThrow(/not a Claude Code session id/)
    expect(created).toEqual([])
  })
  it('says so instead of typing blind when Claude never reports in', async () => {
    const msg = await tools.call('create_session', { prompt: 'x' })
    expect(msg).toMatch(/NOT sent/)
    expect(msg).toMatch(/within 30s/)
    expect(sessions.find((x) => x.id === 'new1')!.typed).toEqual([])
  })

  /**
   * create_session with real typing: `takes` says whether the nth Enter is the
   * submit (its UserPromptSubmit hook), `screen` is what the new tile shows, and
   * `agentUp` whether Claude Code has reported in. Without a screen, Claude
   * Code starts (SessionStart) 2 s in.
   */
  function live(takes: (enters: number) => boolean, screen = '', agentUp: () => boolean = () => true) {
    const wrote: string[] = []
    const trustShown: string[] = []
    const base = deps().pm
    const t = new OrchestratorTools(deps({
      type: undefined,
      submitTiming: { confirmMs: 300, maxConfirmMs: 1200, tries: 5, sleep: async () => {} },
      pm: {
        ...base,
        create: (projectId, spec) => {
          const s = base.create(projectId, spec) as Stub
          let enters = 0
          s.claude = spec.resume ?? null
          s.agentUp = agentUp
          s.recentText = () => screen
          s.write = (d: string) => { wrote.push(d); if (d === '\r' && takes(++enters)) { clock.t += 1; s.prompted() } }
          return s
        },
      },
      trustPrompt: (s) => trustShown.push(s.id),
      sleep: async (ms) => {
        clock.t += ms
        const s = sessions.find((x) => x.id === 'new1')
        if (s && !screen && clock.t > 3000) s.claude ??= { id: 'c9', cwd: '/repo' }
      },
    }))
    return { t, wrote, trustShown }
  }

  it('submits a first prompt that names an image, pressing Enter until Claude Code takes it (GENERAL/4)', async () => {
    // The paste becomes "[Image #1][Pasted text #2 +12 lines]"; the first two Enters land while it does.
    const { t, wrote } = live((n) => n === 3)
    const prompt = 'Read C:\\Users\\me\\.config\\tring\\uploads\\d9d70ed427f15664.png first.\n' +
      Array.from({ length: 12 }, (_, i) => `${i + 1}. a step`).join('\n')
    const msg = await t.call('create_session', { prompt })
    expect(wrote[0]).toBe(`\x1b[200~${prompt}\x1b[201~`)
    expect(wrote.filter((w) => w === '\r')).toHaveLength(3)
    expect(msg).toMatch(/First prompt sent./)
    expect(msg).not.toMatch(/did not show/)
  })

  it('tells the orchestrator when the first prompt was typed but never taken', async () => {
    const { t, wrote } = live(() => false)
    const msg = await t.call('create_session', { prompt: 'write the docs' })
    expect(wrote.filter((w) => w === '\r')).toHaveLength(5)
    expect(msg).toMatch(/First prompt typed, but Claude Code did not show it took the prompt after 5 Enters/)
    expect(msg).not.toMatch(/First prompt sent/)
  })

  it('reports the folder-trust prompt instead of waiting it out', async () => {
    const { t, wrote, trustShown } = live(() => true, ' Do you trust the files in this folder?\n\n ❯ 1. Yes, proceed\n   2. No, exit')
    const at = clock.t
    const msg = await t.call('create_session', { prompt: 'x' })
    expect(msg).toMatch(/NOT sent: Claude Code in tring.chat\/9 is asking whether to trust the folder/)
    expect(msg).toMatch(/ask them to accept it in the tile/)
    expect(clock.t - at).toBeLessThan(1000)
    expect(wrote).toEqual([])
    // Shown to the user, whose answer it is (an inbox card, index.ts).
    expect(trustShown).toEqual(['new1'])
  })

  it('knows the newer wording of the folder-trust prompt', async () => {
    const { t, trustShown } = live(() => true, ' Accessing workspace:\n C:\\QuantumComputingLayer.worktrees\\research-qcl-ideation\n Quick safety check: Is this a project you created or one you trust?\n ❯ 1. Yes, I trust this folder')
    expect(await t.call('create_session', { prompt: 'x' })).toMatch(/NOT sent: .*asking whether to trust the folder/)
    expect(trustShown).toEqual(['new1'])
  })

  it('reports a resume that found no conversation, rather than a tile that never came up', async () => {
    const id = '4829d509-83c4-4775-a266-f94c990d0e69'
    // The conversation it was told to resume is set from the start; Claude Code itself never reports in.
    const { t } = live(() => true, `PS C:\\repo> claude --resume ${id}\nNo conversation found with session ID: ${id}\nPS C:\\repo>`, () => false)
    const msg = await t.call('create_session', { resume: id, prompt: 'carry on' })
    expect(msg).toMatch(/claude --resume found no conversation 4829d509-83c4-4775-a266-f94c990d0e69/)
    expect(msg).toMatch(/back at a plain shell/)
  })

  it('does not report a live resume whose redrawn history holds those words', async () => {
    const id = '4829d509-83c4-4775-a266-f94c990d0e69'
    const screen = `> it said No conversation found with session ID: ${id}\n  so I fixed the watch.\n│ >                     │`
    // Its Claude Code reports in 6 s after the start.
    const { t } = live(() => true, screen, () => clock.t > 7000)
    const msg = await t.call('create_session', { resume: id, prompt: 'carry on' })
    expect(msg).toMatch(/First prompt sent/)
  })

  it('does not take a resumed conversation for a ready Claude Code before Claude Code reports in', async () => {
    const id = '4829d509-83c4-4775-a266-f94c990d0e69'
    // Its Claude Code reports in 6 s after the start.
    const { t } = live(() => true, '', () => clock.t > 7000)
    const msg = await t.call('create_session', { resume: id, prompt: 'carry on' })
    expect(msg).toMatch(/First prompt sent/)
    expect(clock.t).toBeGreaterThan(7000)
  })
})

describe('wait_for', () => {
  it('waits for a prompted tile to stop, then returns what it said', async () => {
    const a = sessions[0]!
    a.promptedAt = clock.t
    a.tracker.status = 'busy'
    const t = new OrchestratorTools(deps({
      sleep: async (ms) => {
        clock.t += ms
        if (clock.t >= 4000) { a.tracker.status = 'done'; a.lastMessage = 'All 12 tests pass.'; a.stoppedAt = clock.t }
      },
    }))
    const out = await t.call('wait_for', { sessions: ['a'] })
    expect(out).toBe('## tring.chat/1 (api) — finished\nAll 12 tests pass.')
  })
  it('returns early for a tile that needs the user', async () => {
    sessions[0]!.tracker.status = 'busy'
    inbox = [{ id: 'i', sessionId: 'a', kind: 'permission', createdAt: 0, tool: 'Bash', input: { command: 'git push' } }]
    expect(await tools.call('wait_for', { sessions: ['a'] })).toMatch(/needs-user — waiting on the user: permission for Bash: git push/)
  })
  it('times out and says which are still working', async () => {
    sessions[0]!.tracker.status = 'busy'
    const out = await tools.call('wait_for', { sessions: ['a'], timeout_seconds: 5 })
    expect(out).toMatch(/^Timed out after 5s/)
    expect(out).toMatch(/still working/)
  })
  it('does not show an old message as the answer to a newer prompt', async () => {
    const a = sessions[0]!
    a.stoppedAt = 500
    a.promptedAt = 900 // prompted after it last stopped, and no Stop since
    clock.t = 900 + 20_000 // past the grace, so it counts as finished
    expect(await tools.call('wait_for', { sessions: ['a'] })).toBe('## tring.chat/1 (api) — finished')
  })
})

describe('session_changes and read_session', () => {
  it('lists files and patches', async () => {
    const out = await tools.call('session_changes', { session: 'a' })
    expect(out).toMatch(/1 changed file\(s\) in \/repo\na.ts {2}\+2 -1/)
    expect(out).toMatch(/--- a.ts\n@@ -1 \+1 @@/)
  })
  it('caps the lines read', async () => {
    expect(await tools.call('read_session', { session: 'a', lines: 10_000 })).toMatch(/line count 400$/)
  })
})

describe('worktrees', () => {
  type Listed = { projects: Array<{ sessions: Array<Record<string, unknown>> }> }
  const listed = async (t = tools): Promise<Listed> => JSON.parse(await t.call('list_sessions', {})) as Listed

  it('places a tile where its agent is working, not where its shell started', async () => {
    sessions[0]!.agentCwd = '/wt/feat-a/src'
    const a = (await listed()).projects[0]!.sessions[0]!
    expect(a).toMatchObject({
      cwd: '/repo', agentCwd: '/wt/feat-a/src',
      git: { repo: 'repo', branch: 'feat/a', worktree: '/wt/feat-a', linkedWorktree: true },
    })
  })

  it('flags tiles that share a worktree, and stops once they do not', async () => {
    let [a, b] = (await listed()).projects[0]!.sessions
    expect(a!['sameWorktreeAs']).toEqual(['tring.chat/2'])
    expect(b!['sameWorktreeAs']).toEqual(['tring.chat/1'])
    sessions[0]!.agentCwd = '/wt/feat-a'
    ;[a, b] = (await listed()).projects[0]!.sessions
    expect(a!['sameWorktreeAs']).toBeUndefined()
    expect(b!['sameWorktreeAs']).toBeUndefined()
  })

  it('lists every worktree of the repository with the tiles in it', async () => {
    sessions[0]!.agentCwd = '/wt/feat-a'
    const out = JSON.parse(await tools.call('list_worktrees', {})) as { repos: Array<{ repo: string; projects: string[]; worktrees: unknown[] }> }
    expect(out.repos).toHaveLength(1)
    expect(out.repos[0]).toMatchObject({ repo: 'repo', projects: ['tring.chat'] })
    expect(out.repos[0]!.worktrees).toEqual([
      { path: '/repo', branch: 'main', main: true, tiles: ['tring.chat/2 idle'] },
      { path: '/wt/feat-a', branch: 'feat/a', main: false, tiles: ['tring.chat/1 idle claude'] },
    ])
  })

  it('reuses the worktree that already has the branch checked out', async () => {
    const msg = await tools.call('create_session', { branch: 'feat/a' })
    expect(added).toEqual([])
    expect(created[0]).toMatchObject({ cwd: '/wt/feat-a', name: 'feat/a', command: 'claude' })
    expect(msg).toMatch(/Reused the existing worktree \/wt\/feat-a/)
    expect(msg).not.toMatch(/Warning/)
  })

  it('warns when the reused worktree already has a tile in it', async () => {
    sessions[0]!.agentCwd = '/wt/feat-a'
    expect(await tools.call('create_session', { branch: 'feat/a' })).toMatch(/Warning: tring.chat\/1 is already in that worktree/)
  })

  it('checks an existing branch out into a new worktree beside the others', async () => {
    const msg = await tools.call('create_session', { branch: 'feat/old' })
    expect(added).toHaveLength(1)
    expect(added[0]).toMatchObject({ branch: 'feat/old', create: false })
    expect(bare(added[0]!.path)).toBe('/wt/feat-old')
    expect(bare(created[0]!.cwd!)).toBe('/wt/feat-old')
    expect(msg).toMatch(/checked out the existing branch feat\/old/)
  })

  it('creates a new branch from a base', async () => {
    const msg = await tools.call('create_session', { branch: 'feat/CHV-12-login', base: 'main', prompt: '' })
    expect(added[0]).toMatchObject({ branch: 'feat/CHV-12-login', create: true, base: 'main' })
    expect(bare(added[0]!.path)).toBe('/wt/feat-CHV-12-login')
    expect(msg).toMatch(/created feat\/CHV-12-login from main/)
  })

  it('honours an explicit worktree_path and refuses one that exists', async () => {
    await tools.call('create_session', { branch: 'feat/x', worktree_path: '/elsewhere/x' })
    expect(bare(added[0]!.path)).toBe('/elsewhere/x')
    await expect(tools.call('create_session', { branch: 'feat/y', worktree_path: '/wt/feat-a' })).rejects.toThrow(/already exists/)
  })

  it('refuses bad branch names and option-like bases before running git', async () => {
    await expect(tools.call('create_session', { branch: 'has space' })).rejects.toThrow(/not a valid branch/)
    await expect(tools.call('create_session', { branch: 'feat/z', base: '--upload-pack=x' })).rejects.toThrow(/not a usable base/)
    expect(added).toEqual([])
    expect(created).toEqual([])
  })

  it('refuses a branch outside a repository', async () => {
    await expect(tools.call('create_session', { project: 'Other', branch: 'feat/q' })).rejects.toThrow(/not inside a git repository/)
  })

  it('warns when another agent is busy in the same worktree', async () => {
    sessions[1]!.claude = { id: 'c3', cwd: '/repo' }
    sessions[1]!.tracker.status = 'busy'
    expect(await tools.call('send_prompt', { session: 'a', text: 'go' })).toMatch(/Warning: tring.chat\/2 is also working in/)
    sessions[0]!.agentCwd = '/wt/feat-a'
    expect(await tools.call('send_prompt', { session: 'a', text: 'go' })).not.toMatch(/Warning/)
  })

  it('reads changes from the worktree the agent is in', async () => {
    sessions[0]!.agentCwd = '/wt/feat-a'
    expect(await tools.call('session_changes', { session: 'a' })).toMatch(/in \/wt\/feat-a/)
  })
})

describe('knowing what each tile is working on', () => {
  const talk = (title: string, turns: Transcript['turns']): Transcript => ({ title, turns, partial: false })

  beforeEach(() => {
    // Tile a has been on the reporting box, though its last message is about
    // something else and its screen is clear; tile c has been on login.
    sessions[0]!.transcript = '/t/a.jsonl'
    sessions[0]!.lastMessage = 'Committed. Anything else?'
    talks['/t/a.jsonl'] = talk('Reporting box export', [
      { role: 'user', text: 'Add a CSV export button to the reporting box', at: '2026-11-24T08:00:00Z' },
      { role: 'assistant', text: 'Added the button to ReportBox.', at: null, files: ['/repo/src/ReportBox.tsx'] },
      { role: 'user', text: 'Commit it', at: '2026-11-24T09:00:00Z' },
      { role: 'assistant', text: 'Committed. Anything else?', at: null },
    ])
    // Tile c's transcript is found by its conversation id: no hook has named it yet.
    talks['/t/c2.jsonl'] = talk('Login redirect fix', [
      { role: 'user', text: 'Fix the login redirect loop', at: null },
      { role: 'assistant', text: 'Fixed the redirect in auth middleware.', at: null, files: ['/other/auth.ts'] },
    ])
  })

  it('lists what each tile was asked and what Claude titled it', async () => {
    const out = JSON.parse(await tools.call('list_sessions', {})) as { projects: Array<{ sessions: Array<Record<string, unknown>> }> }
    expect(out.projects[0]!.sessions[0]!['conversation']).toEqual({
      title: 'Reporting box export',
      firstPrompt: 'Add a CSV export button to the reporting box',
      recentPrompts: ['Add a CSV export button to the reporting box', 'Commit it'],
    })
    expect(out.projects[1]!.sessions[0]!['conversation']).toMatchObject({ title: 'Login redirect fix' })
    expect(out.projects[0]!.sessions[1]!['conversation']).toBeUndefined()
  })

  it('routes a request by topic to the tile that has been doing it', async () => {
    const out = await tools.call('find_work', { query: 'Change the colour for the reporting box to green' })
    expect(out).toMatch(/^Best match: tring.chat\/1 \(api\)/)
    expect(out).toMatch(/matched [^)]*title/)
    expect(out).toMatch(/matched [^)]*prompt/)
    expect(out).not.toMatch(/Other\/3/)
    expect(await tools.call('find_work', { query: 'the login redirect' })).toMatch(/^Best match: Other\/3/)
  })

  it('does not call a word in passing a match', async () => {
    // Found in the live test: "payments page" landed on the tile whose agent
    // had written "the login page".
    talks['/t/c2.jsonl']!.turns.push({ role: 'assistant', text: 'It sends you back to the login page.', at: null })
    const out = await tools.call('find_work', { query: 'payments page' })
    expect(out).toMatch(/^No tile clearly matches "payments page"/)
    expect(out).toMatch(/Only passing mentions:\n- Other\/3/)
  })

  it('matches files the agent edited', async () => {
    expect(await tools.call('find_work', { query: 'ReportBox.tsx' })).toMatch(/^Best match: tring.chat\/1[^\n]*\n\n[^\n]*matched [^)]*edited/)
  })

  it('says when tiles tie, and when nothing matches, instead of picking one', async () => {
    talks['/t/c2.jsonl'] = talk('Reporting box export', [{ role: 'user', text: 'Add a CSV export button to the reporting box', at: null }])
    sessions[0]!.lastMessage = null
    talks['/t/a.jsonl'] = talk('Reporting box export', [{ role: 'user', text: 'Add a CSV export button to the reporting box', at: null }])
    expect(await tools.call('find_work', { query: 'reporting box' })).toMatch(/^Two or more tiles match about equally: ask the user/)
    expect(await tools.call('find_work', { query: 'kubernetes ingress' })).toMatch(/^No tile clearly matches/)
    await expect(tools.call('find_work', { query: 'the and for' })).rejects.toThrow(/say what the work is about/)
  })

  it('reads a tile\'s conversation, or only the turns about something', async () => {
    const all = await tools.call('session_history', { session: 'a' })
    expect(all).toMatch(/^tring.chat\/1 \(api\) — "Reporting box export": 4 of 4 turn\(s\)/)
    expect(all).toMatch(/\[PROMPT 2026-11-24 08:00\]\nAdd a CSV export button/)
    expect(all).toMatch(/\(edited: \/repo\/src\/ReportBox.tsx\)/)
    const some = await tools.call('session_history', { session: 'a', search: 'commit' })
    expect(some).toMatch(/2 of 2 matching turn/)
    expect(await tools.call('session_history', { session: 'b' })).toMatch(/not running Claude Code/)
  })

  it('finds the tile whose agent has been editing a repo, wherever its shell started', async () => {
    // The live case: a Claude in the home directory, editing tring all day.
    trees.push(wt('/src/tring.chat', 'main'))
    sessions.push(stub({
      id: 'd', slot: 4, projectId: 'p1', cwd: '/home/u', claude: { id: 'c4', cwd: '/home/u' }, transcript: '/t/d.jsonl',
    }))
    talks['/t/d.jsonl'] = talk('AI-powered feature ideas', [
      { role: 'user', text: 'Think of some cool ideas we can build', at: null },
      {
        role: 'assistant', text: 'Fixed.', at: null,
        files: ['/src/tring.chat/packages/web/src/inbox-panel.ts'],
        paths: ['/src/tring.chat/README.md'],
        commands: ['cd "/src/tring.chat" && npm test'],
      },
    ])
    const out = await tools.call('find_work', { query: 'edit tring since it cuts off characters on cards' })
    expect(out).toMatch(/^Best match: tring.chat\/4/)
    expect(out).toMatch(/matched [^)]*worked in/)
    const listed = JSON.parse(await tools.call('list_sessions', {})) as { projects: Array<{ sessions: Array<Record<string, unknown>> }> }
    const d = listed.projects[0]!.sessions.find((s) => s['ref'] === 'tring.chat/4')!
    expect(d['git']).toBeNull()
    expect(d['workedIn']).toEqual(['/src/tring.chat (1 edits, 2 reads)'])
  })

  it('finds the conversation by id when the hook\'s transcript path is dead', async () => {
    // Live: after a tring restart the tile resumed its conversation from the
    // home directory, and SessionStart reported C--Users-User/<id>.jsonl,
    // which does not exist. The real file is under the directory it began in.
    sessions[0]!.transcript = '/t/C--Users-User/c1.jsonl'
    sessions[0]!.claude = { id: 'c1', cwd: '/home/u' }
    talks['/t/c1.jsonl'] = talks['/t/a.jsonl']!
    delete talks['/t/a.jsonl']
    const out = JSON.parse(await tools.call('list_sessions', {})) as { projects: Array<{ sessions: Array<Record<string, unknown>> }> }
    expect(out.projects[0]!.sessions[0]!['conversation']).toMatchObject({ title: 'Reporting box export' })
    // Remembered, so the dead path is not tried again.
    expect(sessions[0]!.transcript).toBe('/t/c1.jsonl')
    expect(await tools.call('session_history', { session: 'a' })).toMatch(/"Reporting box export": 4 of 4/)
  })

  it('finds a tile with no readable conversation from what is on its screen', async () => {
    // A shell, or a Claude whose transcript cannot be found: its terminal is all there is.
    sessions[1]!.recentText = () => 'Pushed fix/orchestrator-cards-resize-freeze to tring.chat\nPR #28 merged, v0.1.22 released'
    const out = await tools.call('find_work', { query: 'tring card section resize' })
    expect(out).toMatch(/^Best match: tring.chat\/2/)
    expect(out).toMatch(/matched [^)]*screen only/)
  })

  it('pulls absolute paths out of shell commands', async () => {
    const { pathsIn } = await import('../src/orchestrator-tools.ts')
    expect(pathsIn('cd "C:/Matogen/Internal Matogen/tring.chat" && npm test')).toEqual(['C:/Matogen/Internal Matogen/tring.chat'])
    expect(pathsIn("git -C /src/app status; ls 'D:\\work\\x y'")).toEqual(['D:\\work\\x y', '/src/app'])
    expect(pathsIn('npm run build && echo done // not a path')).toEqual([])
  })

  it('stems words so "reporting" finds "reports"', async () => {
    const { words } = await import('../src/orchestrator-tools.ts')
    expect(words('Change the colour for the reporting box to green')).toEqual(['colour', 'report', 'box', 'green'])
  })
})

describe('cleanPrompt', () => {
  it('drops paste markers and control characters, keeps newlines and tabs', () => {
    expect(cleanPrompt('a\x1b[201~\x03b\r\nc\td  ')).toBe('ab\nc\td')
  })
})
