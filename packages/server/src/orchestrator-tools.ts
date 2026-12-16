import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { DiffResult, InboxItem, ProjectInfo, SessionStatus } from '@tring/shared/protocol'
import { gitDiff } from './git-diff.ts'
import {
  defaultWorktreePath, normal, realGit, repoName, samePath, type GitOps, type GitPlace, type Worktree,
} from './git-worktrees.ts'
import { cleanPrompt, resumeNotFound, submitPrompt, typeBlock, typePrompt, unconfirmed, type Submitted } from './type-prompt.ts'
import { findTranscript, readTranscript, transcriptSince, type Transcript, type Turn } from './transcript.ts'
import { defaultTranscriptDir } from './usage.ts'

/** A Claude Code session id. It is typed into a shell, so nothing else gets through. */
const CLAUDE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * What the orchestrator agent can do with the tiles, served to it as the
 * `tring` MCP server (see mcp-cli.ts, which only relays to here).
 *
 * The line it never crosses: it talks to *agents*. It reads any tile, but it
 * only ever types into one that is running Claude Code and is not holding a
 * permission prompt or a question — so its words always land as a prompt,
 * where that agent's own permissions still apply, and never as keystrokes in
 * a shell or as a choice in someone else's dialog. Permission cards stay
 * yours, in the inbox, as they were.
 *
 * Git worktrees are first-class: every tile is placed in its repository and
 * worktree — where its *agent* is working, which is not always where its
 * shell started — so parallel work can be kept one agent to a worktree.
 */

/** The slice of a Session the tools use, so tests can pass a stub. */
export interface ToolSession {
  /**
   * Set on a tile of a project restored from disk but not opened since
   * (ProjectManager's lazy respawn): it is listed and searched, and addressing
   * it opens its project's tiles first. Not a live tile until then.
   */
  asleep?: true
  id: string
  projectId: string
  slot: number
  name: string | null
  title: string | null
  cwd: string
  /** Where the tile's agent is working, from its hooks; see Session.agentCwd. */
  agentCwd: string | null
  /** The conversation's transcript file, from its hooks; see Session.transcript. */
  transcript: string | null
  command: string | null
  claude: { id: string; cwd: string } | null
  lastMessage: string | null
  stoppedAt: number
  promptedAt: number
  tracker: { status: SessionStatus; exitCode?: number | null }
  recentText(lines: number): string
  write(data: string): void
  prompted(): void
  /** Parked to free memory (parking.ts): unpark brings its Claude Code back. */
  parked?: unknown
  unpark?(): boolean
  agentUp?(): boolean
  /** Brought back and still starting (Session.waking): what is typed now waits in its queue. */
  waking?: boolean
  /** Session.whenUp: types once its Claude Code is up, or tells `dropped` why it never will be. */
  whenUp?(type: () => void, dropped?: (why: string) => void): void
}

export interface ToolDeps {
  pm: {
    list(): ProjectInfo[]
    readonly activeProjectId: string | null
    findSession(id: string): ToolSession | undefined
    findProject(ref: string): ProjectInfo | undefined
    create(projectId: string | undefined, spec: { cwd?: string; command?: string | null; name?: string | null; resume?: { id: string; cwd: string } | null }): ToolSession | null
    /** A project's tiles that are restored but not yet spawned; none once it has opened. */
    asleep?(projectId: string): AsleepTile[]
    /** Spawns a restored project's tiles without switching the view (ProjectManager.ensure). */
    ensure?(projectId: string): unknown
  }
  inbox: { list(): InboxItem[] }
  git?: GitOps
  /** Reading Claude Code transcripts; replaced in tests. */
  transcripts?: {
    read(file: string): Promise<Transcript | null>
    find(conversationId: string): Promise<string | null>
    /** What was written past a byte offset, and the size now (transcriptSince). */
    since?(file: string, from: number | null): Promise<{ size: number; text: string } | null>
  }
  diff?: (cwd: string) => Promise<DiffResult>
  isDir?: (p: string) => Promise<boolean>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** Typing a prompt; replaced in tests so nothing waits on a timer. */
  type?: (s: ToolSession, text: string) => void
  /** How long submitPrompt waits for a submit to show; replaced in tests. */
  submitTiming?: Partial<import('./type-prompt.ts').SubmitTiming>
  /** The multi-PR workflow (workflow/runner.ts); its tools are listed only while it is switched on. */
  workflow?: WorkflowTools | null
  /** The Super-Orchestrator's team flow (team/orchestrate.ts); listed only while it is switched on. */
  team?: TeamFlowTools | null
  /**
   * Tells the orchestrator agent what became of a prompt send_prompt only
   * queued: delivered, or dropped and why. Typed in as a "[tring]" note when
   * it is free (index.ts: the team's deliverer, and the tile's workspace
   * activity when it has one).
   */
  notify?: (text: string, sessionId: string, to: Caller) => void
}

/** How long send_prompt watches for a busy tile's Claude Code to take a prompt it queued. */
const QUEUED_WATCH_MS = 2 * 60 * 60_000
/** How often it looks. */
const QUEUED_POLL_MS = 2000

/** What the orchestrator's workspace and board tools call. */
export interface TeamFlowTools {
  enabled(): boolean
  tools(): ToolDef[]
  has(name: string): boolean
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string>
  /** A Workspace Orchestrator's board tools, and its calls, all on its one workspace (team/orchestrate.ts). */
  scopedTools?(): ToolDef[]
  scopedHas?(name: string): boolean
  callScoped?(workspaceId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string>
  /** One of the workspace's tiles; refused for any other. */
  sessionIn?(workspaceId: string, ref: unknown): ToolSession
}

/** What a Workspace Orchestrator may read of its workspace's tiles, besides the board. */
const SCOPED_TILE_TOOLS = ['read_session', 'session_history']

/** A tile saved before a restart, in a project that has not been opened since. */
export interface AsleepTile {
  slot: number
  name: string | null
  cwd: string
  command: string | null
  claude?: { id: string; cwd: string } | null
}

/** An asleep tile, readable like a live one; it has no screen and takes no input. */
function sleeper(projectId: string, a: AsleepTile): ToolSession {
  return {
    asleep: true, id: `asleep:${projectId}:${a.slot}`, projectId, slot: a.slot, name: a.name, title: null, cwd: a.cwd,
    agentCwd: a.claude?.cwd ?? null, transcript: null, command: a.command, claude: a.claude ?? null,
    lastMessage: null, stoppedAt: 0, promptedAt: 0, tracker: { status: 'idle' }, recentText: () => '',
    write: () => { throw new ToolError('that tile has not started yet') }, prompted: () => {},
  }
}

/** A tile's status as the agent reads it. */
const statusOf = (s: ToolSession): string => (s.asleep ? ASLEEP : s.tracker.status)
const ASLEEP = 'asleep (its tab has not been opened since tring restarted; addressing it starts it)'

/** What the orchestrator's ticket tools call. */
export interface WorkflowTools {
  enabled(): boolean
  /** The local key of the ticket a tile belongs to, or null for any other tile. */
  ticketOf(sessionId: string): string | null
  /** The project id of a ticket's tab, by its key or local key (CHV-2864, CHV-2864-1); null for none. */
  projectOf(ref: string): string | null
  startTicket(args: Record<string, unknown>): Promise<string>
  listTickets(): string
  ticketStatus(ref: string, opts?: { detail?: 'summary' | 'full'; pr?: number }): string
  ticketAction(args: Record<string, unknown>): Promise<string>
}

/** A mistake the agent can fix — a wrong ref, a tile that cannot take a prompt. */
export class ToolError extends Error {}

export interface ToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

const SESSION_REF = {
  type: 'string',
  description: 'A session id from list_sessions, or "<project>/<slot>" such as "tring.chat/3". A bare slot number means the project the user is viewing.',
}

export const TOOLS: ToolDef[] = [
  {
    name: 'list_sessions',
    description: 'Every project and terminal tile in tring: slot, name, status (busy = working, done = finished and waiting for the user, idle, exited), the directory its agent is working in, its git repository, worktree and branch, whether it runs Claude Code, what it is waiting on, and the last thing its agent said. Flags tiles that share a worktree. Call this first to know what is going on.',
    inputSchema: {
      type: 'object',
      properties: { project: { type: 'string', description: 'Only this project (name or id).' } },
      additionalProperties: false,
    },
  },
  {
    name: 'list_worktrees',
    description: 'Every git worktree of each project\'s repository (and of any repository a tile is in): path, branch, whether it is the main checkout, and which tiles are working in it. Use it to find a free worktree for new work, or to see where a branch is checked out.',
    inputSchema: {
      type: 'object',
      properties: { project: { type: 'string', description: 'Only this project\'s repository (name or id).' } },
      additionalProperties: false,
    },
  },
  {
    name: 'find_work',
    description: 'Which tiles have been working on something: ranks every tile by how well the request matches its name, branch, worktree, conversation title, the prompts it was given, what its agent said and the files it edited. Use it whenever the user refers to work by topic ("the reporting box", "the login bug") instead of by tile.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'What the user is talking about, in their words, e.g. "reporting box colour".' } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_history',
    description: 'A tile\'s Claude Code conversation: the prompts it was given, what its agent answered and the files it edited, newest last. With `search`, only the turns that mention it. Use it to confirm a tile is the one working on something before sending it work.',
    inputSchema: {
      type: 'object',
      properties: {
        session: SESSION_REF,
        turns: { type: 'integer', minimum: 1, maximum: 60, description: 'How many recent turns, default 12.' },
        search: { type: 'string', description: 'Only turns mentioning these words.' },
      },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_session',
    description: 'The last lines of a tile\'s terminal (screen and scrollback) as plain text: what its agent or shell is showing right now.',
    inputSchema: {
      type: 'object',
      properties: {
        session: SESSION_REF,
        lines: { type: 'integer', minimum: 1, maximum: 400, description: 'How many lines, default 80.' },
      },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_changes',
    description: 'The uncommitted git changes in the worktree a tile\'s agent is working in: files with lines added and removed, and the patch (all files, trimmed, or one file in full).',
    inputSchema: {
      type: 'object',
      properties: {
        session: SESSION_REF,
        file: { type: 'string', description: 'Only this file\'s patch (a path from the file list).' },
      },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    name: 'send_prompt',
    description: 'Send a prompt to the Claude Code agent in a tile, as if the user typed it there and pressed Enter. Only works on tiles running Claude Code that are not waiting on a permission prompt or question. A busy agent queues it. Use wait_for afterwards to get its answer.',
    inputSchema: {
      type: 'object',
      properties: {
        session: SESSION_REF,
        text: { type: 'string', description: 'The prompt. Write it as a complete instruction; that agent cannot see this conversation.' },
      },
      required: ['session', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_session',
    description: 'Start a new tile running Claude Code in the first empty slot of a project, optionally with a first prompt. Give `branch` to run it in a git worktree for that branch: an existing worktree that has the branch checked out is reused; otherwise a new worktree is added (checking out the branch if it exists, or creating it from `base`). One agent per worktree: parallel work gets its own branch. The user sees the new tile in the ring.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project name or id; default the project the user is viewing.' },
        cwd: { type: 'string', description: 'Working directory, or with `branch` the repository to add the worktree to; default the project root. A relative path is resolved against the root.' },
        branch: { type: 'string', description: 'Run in a worktree for this branch, e.g. "feature/CHV-3193-login".' },
        base: { type: 'string', description: 'With a new `branch`: what to branch from (branch, tag or commit); default the repository\'s current HEAD.' },
        worktree_path: { type: 'string', description: 'With `branch`: where to put a new worktree. Default: beside the existing worktrees, or <parent>/<repo>.worktrees/<branch>.' },
        name: { type: 'string', description: 'A short tile name, e.g. "api tests"; defaults to the branch.' },
        prompt: { type: 'string', description: 'First prompt, sent once Claude Code is ready.' },
        resume: { type: 'string', description: 'Reopen this earlier Claude Code conversation (its session id, a UUID) instead of starting a new one: the tile runs `claude --resume <id>`. Give `cwd` the folder that conversation was started in; Claude Code only finds it there. Never send `/resume` with send_prompt to do this.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wait_for',
    description: 'Wait until the given tiles finish their current work (or need the user, or exit), then return each one\'s status and last message. Use after send_prompt or create_session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessions: { type: 'array', items: SESSION_REF, minItems: 1 },
        timeout_seconds: { type: 'integer', minimum: 5, maximum: 900, description: 'Default 300.' },
      },
      required: ['sessions'],
      additionalProperties: false,
    },
  },
]

/** The multi-PR workflow's tools, listed while Settings → Workflow → Multi-PR workflow is on. */
export const TICKET_TOOLS: ToolDef[] = [
  {
    name: 'start_ticket',
    description: 'Start the multi-PR workflow for a ticket: tring opens a tab for it with a planner agent that splits it into small stacked PRs, each built, tested and freshly reviewed in its own worktree. Look the ticket up first (or ask the user to paste it) and pass its text. Name every local repository it touches; the planner may add more.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'The tracker key, e.g. "CHV-3193". Omit for work that has no ticket: tring keys it TRING-<n>.' },
        title: { type: 'string', description: 'A short title.' },
        text: { type: 'string', description: 'The ticket text, in full.' },
        source: { type: 'string', description: 'Where the text came from: "goby", "github", "pasted"…' },
        repos: {
          type: 'array', minItems: 1,
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'The local clone\'s main checkout.' },
              base: { type: 'string', description: 'Branch to build on; default develop when the repo has one, else its default branch.' },
            },
            required: ['path'], additionalProperties: false,
          },
        },
        branch_kind: {
          type: 'string', enum: ['feature', 'bugfix', 'hotfix'],
          description: 'What its branches are named under: feature/<KEY>-<n>-… (the default), bugfix/… for a bug, hotfix/… for an urgent fix to production. Agents never work on the base branch.',
        },
      },
      required: ['title', 'text', 'source', 'repos'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_tickets',
    description: 'Every multi-PR ticket: its phase, each PR\'s status, and what is waiting on the user.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ticket_status',
    description: 'One ticket, compactly: its phase and percentage, one line per PR (status, head, flags, open/held findings, PR link), each repo\'s integration check, the checklist, what waits on the user and the last 10 log lines. With pr: that PR in full (findings, decisions, its log). With detail "full": everything, which for a big ticket is very long.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket: { type: 'string', description: 'Its key (CHV-3193, TRING-2) or title.' },
        pr: { type: 'integer', minimum: 1, description: 'One PR in full: the n in <KEY>-n.' },
        detail: { type: 'string', enum: ['summary', 'full'], description: 'summary (the default) or full.' },
      },
      required: ['ticket'], additionalProperties: false,
    },
  },
  {
    name: 'ticket_action',
    description: 'Do what a ticket\'s card buttons do, when the user says it to you: approve the plan, ask for changes, restack, fix or skip a finding, push (an override: tring pushes the lanes of each repo itself once they are reviewed and tested together, never to develop, main or release), mark merged, start a fresh agent, pause, set agents, cancel; answer the planner\'s question (answer with text: a choice\'s letter or the user\'s own words; enough: no more questions) or a PR\'s blocked agent (answer with pr and text); after the build, a change the user wants (change with text naming the PR, e.g. CHV-1-2, or tell with pr); for a failed integration check, send it to a PR to fix (route, with pr), run it again (retry, with repo) or accept it (accept, with repo and the reason). Or "tell" to pass the user\'s words to one PR\'s agent: the only way to message a ticket\'s agents, during the build and after it. With pr, to that PR; without, routed by repo and files (or PR keys and paths in the text). After the ticket is done (or once that PR merged) tell still goes to the ticket: it reopens in its own tab with a follow-up PR on a new branch off the base (e.g. bugfix/CHV-1-<short>), coded by that lane\'s agent resumed, reviewed, tested, pushed by tring and opened as a PR into the base. Never start a tile in another project for a ticket\'s follow-up. Reviewers\' comments on a ticket\'s PRs (an AI reviewer\'s too) are triaged by its agents, who fix, answer or ask: for one they ask about, comment-fix, comment-reply (text) or comment-leave with comment (its id). Or "lease" (pr and file) when the user lets a PR edit a file another PR owns: tring stops refusing its edits there. To a PR still building it is a note; to one that is built (reviewed, not pushed) it is a change: coded, tested, reviewed and restacked again.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket: { type: 'string', description: 'Its key or title.' },
        action: {
          type: 'string',
          enum: ['approve', 'revise', 'cancel', 'agents', 'restack', 'fix', 'skip', 'fix-all', 'push', 'push-stack', 'merged', 'open-final', 'push-single', 'merged-final', 'answer', 'enough', 'change', 'fresh', 'pause', 'resume', 'route', 'retry', 'accept', 'tell', 'lease', 'comment-fix', 'comment-reply', 'comment-leave'],
        },
        strategy: { type: 'string', enum: ['independent', 'stacked', 'single'], description: 'approve: how the units land, as the user chose; without it, the plan card\'s pre-selected one.' },
        combined: { type: 'boolean', description: 'approve with independent: through a feature branch and one final PR.' },
        pr: { type: 'integer', minimum: 1, description: 'The PR it is about (the n in <KEY>-n).' },
        repo: { type: 'string', description: 'retry, accept: the repo whose integration check it is about; open-final, push-single, merged-final: the repo of the final or single PR; tell without pr: the repo the request is about.' },
        finding: { type: 'string', description: 'fix/skip: the finding id from ticket_status.' },
        text: { type: 'string', description: 'revise, skip, accept: the reason; answer: the user\'s answer; change: what to change, naming the PR; tell: the message.' },
        files: { type: 'array', items: { type: 'string' }, description: 'tell without pr: files the request is about, relative to the repo root, to route it to the PR that owns them.' },
        value: { type: 'integer', description: 'agents: how many, 4 to 16.' },
        file: { type: 'string', description: 'lease: the file, relative to its repo root (e.g. app.ts).' },
        comment: { type: 'integer', description: 'comment-fix, comment-reply (with text: the answer), comment-leave: the review comment\'s id, from its card in ticket_status.' },
        confirm: { type: 'string', description: 'cancel: "cancel", only after the user has confirmed it in their own words; without it the call is refused and says what cancelling does.' },
      },
      required: ['ticket', 'action'], additionalProperties: false,
    },
  },
]

const MAX_LAST_MESSAGE = 600
const MAX_PATCH_CHARS = 16_000
const READY_TIMEOUT_MS = 30_000
/** Claude draws its UI for a moment after SessionStart before the prompt takes input. */
const READY_SETTLE_MS = 1500
/**
 * Claude Code's folder-trust dialog, which comes before SessionStart: only the
 * user should answer it, so a tile showing it is reported rather than waited on.
 */
const TRUST_PROMPT = /Do you trust the files in this folder|Is this a project you (?:created|trust)|Yes,? I trust this folder/i

/** Why Claude Code in a new tile is not ready for its first prompt. */
export type NotReady = 'timeout' | 'trust' | 'no-conversation' | 'exited' | 'aborted'

/** Whose conversation called a tool: the user's orchestrator, or the team lead in the background (mcp-cli.ts --as lead). */
export type Caller = 'orchestrator' | 'lead'

/** What became of a prompt typed once a tile's Claude Code was ready; `note` says it for the orchestrator. */
export interface PromptOutcome {
  /** It was typed in; `note` is empty once Claude Code took it, else says it may still sit in the input box. */
  typed: boolean
  /** Not typed: why not. */
  note: string
}
/**
 * A prompt that never made the session busy and never got a Stop — hooks
 * missing, or a prompt Claude answered without a turn — counts as done after
 * this, so wait_for cannot hang on a tile that is plainly sitting there.
 */
const PROMPT_GRACE_MS = 15_000

/** The longest name a ticket's tab gets (workflow/runner.ts ticketTabName). */
export const TAB_NAME_MAX = 48

/** A name as compared: case, and runs of spaces, do not count. */
const squash = (s: string): string => s.trim().replace(/s+/g, ' ').toLowerCase()

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}… (${s.length - n} more characters)` : s)

async function isDirectory(p: string): Promise<boolean> {
  try { return (await stat(p)).isDirectory() } catch { return false }
}

/** Where a tile's work happens: its agent's directory, else its shell's. */
export const workdir = (s: ToolSession): string => s.agentCwd ?? s.cwd

/** One tile's place in git, looked up once per tool call. */
interface Placed {
  s: ToolSession
  ref: string
  place: GitPlace | null
}

export class OrchestratorTools {
  constructor(private readonly d: ToolDeps) {}

  private get now(): number { return (this.d.now ?? Date.now)() }
  private get git(): GitOps { return this.d.git ?? realGit }

  private sleep(ms: number): Promise<void> {
    return (this.d.sleep ?? ((t) => new Promise((r) => setTimeout(r, t))))(ms)
  }

  /** Prompts of one tile dropped in one go (Session.dropQueue), told as one note. */
  private readonly drops = new Map<string, { what: string[]; why: string }>()
  /** Per tile, the queued prompt being typed now: the next waits for it (queueUntilUp). */
  private readonly typingQueued = new Map<string, Promise<void>>()
  /** Per tile, who last sent it a prompt: told what became of it. */
  private readonly askers = new Map<string, Caller>()

  /**
   * The tools to offer: the ticket tools only while the workflow is on, so off means off.
   * With `scope` (a Workspace Orchestrator's workspace id): that workspace's board and tiles only.
   */
  list(scope?: string): ToolDef[] {
    if (scope) {
      const team = this.d.team
      if (!team?.enabled() || !team.scopedTools) return []
      const tiles = TOOLS.filter((t) => SCOPED_TILE_TOOLS.includes(t.name)).map((t) => ({
        ...t, description: `${t.description} Only this workspace's tiles: by slot, name or id from workspace_context.`,
      }))
      return [...team.scopedTools(), ...tiles]
    }
    const base = this.d.workflow?.enabled() ? [...TOOLS, ...TICKET_TOOLS] : TOOLS
    return this.d.team?.enabled() ? [...base, ...this.d.team.tools()] : base
  }

  /** `caller`: whose conversation made the call; what becomes of its send_prompt is told there. */
  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal, caller: Caller = 'orchestrator', scope?: string): Promise<string> {
    if (scope) return this.callScoped(scope, name, args, signal)
    if (this.d.team?.has(name)) return this.d.team.call(name, args, signal)
    const wf = this.d.workflow
    if (TICKET_TOOLS.some((t) => t.name === name)) {
      if (!wf?.enabled()) throw new ToolError('the multi-PR workflow is off (Settings → Workflow)')
      switch (name) {
        case 'start_ticket': return wf.startTicket(args)
        case 'list_tickets': return wf.listTickets()
        case 'ticket_status': return wf.ticketStatus(String(args['ticket'] ?? ''), {
          ...(args['detail'] === 'full' ? { detail: 'full' as const } : {}),
          ...(typeof args['pr'] === 'number' ? { pr: args['pr'] } : {}),
        })
        case 'ticket_action': return wf.ticketAction(args)
      }
    }
    switch (name) {
      case 'list_sessions': return this.listSessions(str(args['project']))
      case 'list_worktrees': return this.listWorktrees(str(args['project']))
      case 'find_work': return this.findWork(String(args['query'] ?? ''))
      case 'session_history': return this.sessionHistory(this.resolve(args['session']), num(args['turns']) ?? 12, str(args['search']))
      case 'read_session': return this.readSession(this.resolve(args['session']), num(args['lines']) ?? 80)
      case 'session_changes': return this.changes(this.resolve(args['session']), str(args['file']))
      case 'send_prompt': {
        const s = this.resolve(args['session'])
        this.askers.set(s.id, caller)
        return this.sendPrompt(s, String(args['text'] ?? ''))
      }
      case 'create_session': return this.createSession(args, signal)
      case 'wait_for': return this.waitFor(args, signal)
    }
    throw new ToolError(`unknown tool ${name}`)
  }

  /**
   * A Workspace Orchestrator's call (mcp-cli.ts --workspace): its board tools,
   * and reading its own tiles. Anything else, another workspace's or another
   * tab's, is refused whatever it names.
   */
  private async callScoped(workspaceId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const team = this.d.team
    if (!team?.enabled() || !team.callScoped || !team.sessionIn) throw new ToolError('the Super-Orchestrator is off (Settings → Workflow)')
    if (team.scopedHas?.(name)) return team.callScoped(workspaceId, name, args, signal)
    switch (name) {
      case 'read_session': return this.readSession(team.sessionIn(workspaceId, args['session']), num(args['lines']) ?? 80)
      case 'session_history': return this.sessionHistory(team.sessionIn(workspaceId, args['session']), num(args['turns']) ?? 12, str(args['search']))
    }
    throw new ToolError(`${name} is not a Workspace Orchestrator tool: it works on its own workspace only`)
  }

  /** "<project>/<slot>", a session id, or a slot in the viewed project. */
  resolve(ref: unknown): ToolSession {
    const r = String(ref ?? '').trim()
    if (!r) throw new ToolError('session is required')
    const byId = this.d.pm.findSession(r)
    if (byId) return byId
    const sleeping = /^asleep:(.+):(d+)$/.exec(r)
    if (sleeping) {
      const p = this.d.pm.list().find((x) => x.id === sleeping[1])
      if (!p) throw new ToolError(`no project ${sleeping[1]}; see list_sessions`)
      return this.liveAt(p, Number(sleeping[2]))
    }
    const at = r.lastIndexOf('/')
    const projectRef = at >= 0 ? r.slice(0, at) : null
    const slot = Number(at >= 0 ? r.slice(at + 1) : r)
    const project = projectRef !== null
      ? this.project(projectRef)
      : this.d.pm.list().find((p) => p.id === this.d.pm.activeProjectId)
    if (!project) throw new ToolError(`no project ${projectRef ?? '(none is being viewed)'}; see list_sessions`)
    if (!Number.isInteger(slot)) throw new ToolError(`cannot read "${r}" as a session; use an id or "<project>/<slot>"`)
    return this.liveAt(project, slot)
  }

  /**
   * The live tile in a slot. A project restored at startup has none until it
   * is opened, so addressing one of its tiles opens it first, as viewing the
   * tab would, without moving the user's view.
   */
  private liveAt(project: ProjectInfo, slot: number): ToolSession {
    if (!project.sessions.some((s) => s.slot === slot) && this.sleepers(project.id).some((s) => s.slot === slot)) {
      this.d.pm.ensure?.(project.id)
      project = this.d.pm.list().find((p) => p.id === project.id) ?? project
    }
    const info = project.sessions.find((s) => s.slot === slot)
    const s = info && this.d.pm.findSession(info.id)
    if (!s) throw new ToolError(`slot ${slot} in ${project.name} is empty`)
    return s
  }

  private ref(s: ToolSession): string {
    const project = this.d.pm.list().find((p) => p.id === s.projectId)
    return `${project ? this.projectRef(project) : 'project'}/${s.slot}`
  }

  /** How a tile's project is named in a ref: its name, or its id when another project has the same name. */
  private projectRef(p: ProjectInfo): string {
    const n = squash(p.name)
    return this.d.pm.list().filter((x) => squash(x.name) === n).length > 1 ? p.id : p.name
  }

  /**
   * A project by id or name (findProject); else by a ticket's key, for its
   * tab; else the one project whose name the ref starts, or, for a name cut to
   * the tab limit, the one whose name the ref was cut from. A ticket tab's
   * name is its title cut short, and agents quote the longer form back.
   */
  private project(ref: string): ProjectInfo | undefined {
    const exact = this.d.pm.findProject(ref)
    if (exact) return exact
    const all = this.d.pm.list()
    const want = squash(ref)
    if (!want) return undefined
    const named = all.filter((p) => squash(p.name) === want)
    if (named.length === 1) return named[0]
    const tab = this.d.workflow?.projectOf(ref.trim())
    const ticket = tab ? all.find((p) => p.id === tab) : undefined
    if (ticket) return ticket
    const near = all.filter((p) => {
      const n = squash(p.name)
      return (want.length >= 8 && n.startsWith(want)) || (p.name.length >= TAB_NAME_MAX - 8 && n.length >= 8 && want.startsWith(n))
    })
    return near.length === 1 ? near[0] : undefined
  }

  private label(s: ToolSession): string {
    return `${this.ref(s)}${s.name ? ` (${s.name})` : ''}`
  }

  private waiting(s: ToolSession): InboxItem[] {
    return this.d.inbox.list().filter((i) => i.sessionId === s.id && i.kind !== 'reply')
  }

  private allSessions(): ToolSession[] {
    const live = this.d.pm.list().flatMap((p) => p.sessions)
      .map((i) => this.d.pm.findSession(i.id))
      .filter((s): s is ToolSession => !!s)
    return [...live, ...this.d.pm.list().flatMap((p) => this.sleepers(p.id))]
  }

  /** A project's asleep tiles (ToolSession.asleep). */
  private sleepers(projectId: string): ToolSession[] {
    return (this.d.pm.asleep?.(projectId) ?? []).map((a) => sleeper(projectId, a))
  }

  /** Every tile with its repository and worktree, in one pass of git calls. */
  private async placeAll(sessions: ToolSession[] = this.allSessions()): Promise<Placed[]> {
    const memo = new Map<string, Promise<GitPlace | null>>()
    const place = (dir: string): Promise<GitPlace | null> => {
      const k = normal(dir)
      if (!memo.has(k)) memo.set(k, this.git.place(dir))
      return memo.get(k)!
    }
    return Promise.all(sessions.map(async (s) => ({ s, ref: this.ref(s), place: await place(workdir(s)) })))
  }

  /** Other live tiles whose agents are in the same worktree as `p`. */
  private sharing(p: Placed, all: Placed[]): Placed[] {
    if (!p.place) return []
    return all.filter((o) => o.s.id !== p.s.id && o.place && o.s.tracker.status !== 'exited' &&
      samePath(o.place.root, p.place!.root))
  }

  private async listSessions(only: string | undefined): Promise<string> {
    let projects = this.d.pm.list()
    if (only) {
      const p = this.project(only)
      if (!p) throw new ToolError(`no project ${only}; projects: ${projects.map((x) => x.name).join(', ')}`)
      projects = [p]
    }
    const placed = await this.placeAll()
    const byId = new Map(placed.map((p) => [p.s.id, p]))
    const talks = new Map(await Promise.all(placed.map(async (p) => [p.s.id, await this.history(p.s)] as const)))
    const worked = new Map(await Promise.all(placed.map(async (p) => [p.s.id, await this.workedIn(talks.get(p.s.id) ?? null)] as const)))
    const out = projects.map((p) => ({
      project: p.name,
      id: p.id,
      root: p.root,
      viewing: p.id === this.d.pm.activeProjectId,
      // Live tiles, and those of a project not opened since the restart (asleep).
      sessions: [
        ...p.sessions.map((i) => ({ id: i.id, slot: i.slot, name: i.name ?? i.title ?? null, status: i.status as string, cwd: i.cwd })),
        ...this.sleepers(p.id).map((z) => ({ id: z.id, slot: z.slot, name: z.name, status: ASLEEP, cwd: z.cwd })),
      ].sort((a, b) => a.slot - b.slot).map((info) => {
        const pl = byId.get(info.id)
        const s = pl?.s
        const waiting = s ? this.waiting(s) : []
        const shared = pl ? this.sharing(pl, placed).map((o) => o.ref) : []
        const agentDir = s?.agentCwd && !samePath(s.agentCwd, info.cwd) ? s.agentCwd : null
        return {
          ref: `${this.projectRef(p)}/${info.slot}`,
          id: info.id,
          slot: info.slot,
          name: info.name,
          status: info.status,
          cwd: info.cwd,
          ...(agentDir ? { agentCwd: agentDir } : {}),
          git: pl?.place ? gitSummary(pl.place) : null,
          ...(shared.length ? { sameWorktreeAs: shared } : {}),
          agent: s?.claude ? 'claude' : null,
          ...conversationSummary(talks.get(info.id) ?? null),
          ...workedSummary(worked.get(info.id) ?? []),
          ...(waiting.length ? { waitingOnUser: waiting.map(summary) } : {}),
          ...(s?.lastMessage ? { lastMessage: clip(s.lastMessage, MAX_LAST_MESSAGE) } : {}),
        }
      }),
    }))
    return JSON.stringify({ projects: out }, null, 2)
  }

  private async listWorktrees(only: string | undefined): Promise<string> {
    let projects = this.d.pm.list()
    if (only) {
      const p = this.project(only)
      if (!p) throw new ToolError(`no project ${only}; projects: ${projects.map((x) => x.name).join(', ')}`)
      projects = [p]
    }
    const placed = await this.placeAll()
    // Every repository a project root or a tile is in, once each.
    const repos = new Map<string, { dir: string; projects: Set<string> }>()
    const add = (place: GitPlace | null, dir: string, project?: string): void => {
      if (!place) return
      const k = normal(place.commonDir)
      const r = repos.get(k) ?? { dir, projects: new Set<string>() }
      if (project) r.projects.add(project)
      repos.set(k, r)
    }
    const roots = await Promise.all(projects.map(async (p) => ({ p, place: await this.git.place(p.root) })))
    for (const { p, place } of roots) add(place, p.root, p.name)
    const wanted = new Set(projects.map((p) => p.id))
    for (const pl of placed) if (wanted.has(pl.s.projectId)) add(pl.place, workdir(pl.s))

    if (repos.size === 0) return 'No git repositories: none of these projects or tiles is inside one.'
    const out = await Promise.all([...repos.entries()].map(async ([commonDir, r]) => {
      const trees = await this.git.worktrees(r.dir)
      return {
        repo: repoName(commonDir),
        ...(r.projects.size ? { projects: [...r.projects] } : {}),
        // git lists the main worktree first; in a bare-repo layout that entry
        // is the bare repository itself, and every checkout is a linked one.
        worktrees: trees.map((w, i) => ({ w, main: i === 0 && !w.bare })).filter(({ w }) => !w.bare).map(({ w, main }) => {
          const tiles = placed.filter((pl) => pl.place && samePath(pl.place.root, w.path))
          return {
            path: w.path,
            branch: w.branch ?? (w.detached ? '(detached)' : null),
            main,
            tiles: tiles.map((t) => `${t.ref} ${t.s.asleep ? 'asleep' : t.s.tracker.status}${t.s.claude ? ' claude' : ''}`),
            ...(w.locked ? { locked: true } : {}),
            ...(w.prunable ? { prunable: true } : {}),
          }
        }),
      }
    }))
    return JSON.stringify({ repos: out }, null, 2)
  }

  /**
   * The worktrees an agent has really been working in, by the files it edited
   * and read and the paths in the commands it ran — not where its shell sits.
   * A Claude started in the home directory that spends the day editing one
   * repository is working in that repository.
   */
  private async workedIn(talk: Transcript | null): Promise<Array<{ root: string; edits: number; reads: number }>> {
    if (!talk) return []
    const tally = new Map<string, { root: string; edits: number; reads: number }>()
    const count = async (p: string, kind: 'edits' | 'reads'): Promise<void> => {
      if (!path.isAbsolute(p)) return
      const root = await this.git.rootOf(p)
      if (!root) return
      const k = normal(root)
      const t = tally.get(k) ?? { root, edits: 0, reads: 0 }
      t[kind]++
      tally.set(k, t)
    }
    const jobs: Array<Promise<void>> = []
    for (const t of talk.turns) {
      for (const f of t.files ?? []) jobs.push(count(f, 'edits'))
      for (const p of t.paths ?? []) jobs.push(count(p, 'reads'))
      for (const c of t.commands ?? []) for (const p of pathsIn(c)) jobs.push(count(p, 'reads'))
    }
    await Promise.all(jobs)
    return [...tally.values()].sort((a, b) => b.edits * 3 + b.reads - (a.edits * 3 + a.reads)).slice(0, 5)
  }

  /** The tile's conversation, from the transcript its hooks named, or found by id. */
  private async history(s: ToolSession): Promise<Transcript | null> {
    const t = this.d.transcripts ?? {
      read: readTranscript,
      find: (id: string) => findTranscript(defaultTranscriptDir(), id),
    }
    // The hook's path first, but not on trust: a conversation resumed from
    // another directory (every tile after a tring restart, reopened in its
    // shell's directory) gets a SessionStart whose transcript_path is built
    // from the new directory, and no such file exists. Only the next prompt or
    // tool call reports the real one, so an idle tile kept the dead path — and
    // with it no title, prompts or workedIn — until someone typed there.
    if (s.transcript) {
      const talk = await t.read(s.transcript)
      if (talk) return talk
    }
    // Then by conversation id, which tring persists across restarts: the file
    // is `<id>.jsonl` under whichever project directory Claude filed it in.
    const found = s.claude ? await t.find(s.claude.id) : null
    if (!found || found === s.transcript) return null
    const talk = await t.read(found)
    if (talk) s.transcript = found
    return talk
  }

  private async sessionHistory(s: ToolSession, count: number, search: string | undefined): Promise<string> {
    const talk = await this.history(s)
    if (!talk) {
      return `${this.label(s)}: no conversation to read${s.claude ? ' (its transcript was not found)' : ' — it is not running Claude Code'}.`
    }
    const n = Math.max(1, Math.min(60, Math.floor(count)))
    let turns = talk.turns
    if (search) {
      const ws = words(search)
      turns = turns.filter((t) => ws.some((w) => turnText(t).toLowerCase().includes(w)))
      if (!turns.length) return `${this.label(s)}: nothing in its conversation mentions "${search}".`
    }
    const shown = turns.slice(-n)
    const head = `${this.label(s)}${talk.title ? ` — "${talk.title}"` : ''}: ` +
      `${shown.length} of ${turns.length} ${search ? 'matching ' : ''}turn(s)${talk.partial ? ' (a very long conversation: only its start and end were read)' : ''}`
    const body = shown.map((t) => {
      const who = t.role === 'user' ? 'PROMPT' : 'AGENT'
      const files = t.files?.length ? `\n(edited: ${t.files.join(', ')})` : ''
      return `[${who}${t.at ? ` ${t.at.slice(0, 16).replace('T', ' ')}` : ''}]\n${clip(t.text, t.role === 'user' ? 800 : 1500)}${files}`
    })
    return `${head}\n\n${body.join('\n\n')}`
  }

  /**
   * Ranks tiles against what the user said. Each word counts for more the
   * fewer tiles mention it — "change" is everywhere, "reporting" is not — and
   * what a tile was asked, titled or edited counts for more than what its
   * agent happened to say, as do its recent turns over its old ones.
   */
  private async findWork(query: string): Promise<string> {
    const ws = words(query)
    if (!ws.length) throw new ToolError('say what the work is about, e.g. "reporting box"')
    const placed = await this.placeAll()
    const docs = await Promise.all(placed.map(async (p) => {
      const talk = await this.history(p.s)
      const worked = await this.workedIn(talk)
      const fields: Array<{ why: string; text: string; weight: number }> = [
        { why: 'name', text: [p.s.name, p.s.title].filter(Boolean).join(' '), weight: 4 },
        { why: 'branch', text: [p.place?.branch, p.place?.root].filter(Boolean).join(' '), weight: 4 },
        { why: 'title', text: talk?.title ?? '', weight: 4 },
        { why: 'worked in', text: worked.map((w) => w.root).join(' '), weight: 4 },
        { why: 'last message', text: p.s.lastMessage ?? '', weight: 1 },
        // What is on its terminal. With no conversation to read — a shell, a
        // Claude whose transcript cannot be found — it is the tile's only
        // record of what it is doing, and counts for as much as a title.
        { why: talk ? 'screen' : 'screen only', text: p.s.recentText(SCREEN_LINES), weight: talk ? 1 : 3 },
      ]
      const turns = talk?.turns ?? []
      turns.forEach((t, i) => {
        const recent = i >= turns.length - 10 ? 2 : 1
        if (t.role === 'user') fields.push({ why: 'prompt', text: t.text, weight: 3 * recent })
        else fields.push({ why: 'agent said', text: t.text, weight: recent })
        if (t.files?.length) fields.push({ why: 'edited', text: t.files.join(' '), weight: 3 * recent })
        if (t.paths?.length) fields.push({ why: 'read', text: t.paths.join(' '), weight: recent })
        if (t.commands?.length) fields.push({ why: 'ran', text: t.commands.join(' '), weight: recent })
      })
      return { p, fields }
    }))
    // How many tiles mention each word, for its weight.
    const df = new Map(ws.map((w) => [w, docs.filter((d) => d.fields.some((f) => f.text.toLowerCase().includes(w))).length]))
    // Words no tile mentions say nothing either way. "Edit tring since it cuts
    // off characters on cards" is one word of signal and five of description.
    const known = ws.filter((w) => df.get(w)! > 0)
    const ranked = docs.map(({ p, fields }) => {
      let score = 0
      const why = new Set<string>()
      let best: { score: number; text: string } | null = null
      // A word in passing is not a match: "payments page" must not land on
      // the tile whose agent once wrote "login page". Confident means every
      // word in one place, or at least half of them where the tile's purpose
      // is recorded — its name, branch, title, prompts or edits.
      let whole = false
      const strong = new Set<string>()
      for (const f of fields) {
        const low = f.text.toLowerCase()
        const hit = ws.filter((w) => low.includes(w))
        if (!hit.length) continue
        const s = f.weight * hit.reduce((n, w) => n + 1 / df.get(w)!, 0) * (hit.length === ws.length ? 2 : 1)
        score += s
        why.add(f.why)
        if (!best || s > best.score) best = { score: s, text: snippet(f.text, hit[0]!) }
        if (hit.length === ws.length) whole = true
        if (STRONG.has(f.why)) for (const w of hit) strong.add(w)
      }
      // Confident when: every word in one place; or, across the places a
      // tile's purpose is recorded, half the words any tile knows; or a word
      // only this tile knows, there — "tring" in the repos its agent edited.
      const confident = whole || strong.size >= Math.max(1, known.length / 2) ||
        [...strong].some((w) => df.get(w) === 1)
      return { p, score, confident, why: [...why], snippet: best?.text ?? '' }
    }).filter((r) => r.score > 0).sort((a, b) => b.score - a.score)

    const top = ranked.slice(0, 5)
    const lines = top.map((r) =>
      `- ${this.label(r.p.s)} — ${statusOf(r.p.s)}${r.p.place?.branch ? `, on ${r.p.place.branch}` : ''}` +
      ` (score ${r.score.toFixed(1)}; matched ${r.why.join(', ')})\n  "${r.snippet}"`)
    const sure = top.filter((r) => r.confident)
    if (!sure.length) {
      return `No tile clearly matches "${query}". Ask the user which tile, or offer a new one in its own worktree.` +
        (lines.length ? `\n\nOnly passing mentions:\n${lines.join('\n')}` : '')
    }
    const close = sure.length > 1 && sure[1]!.score >= sure[0]!.score * 0.75
    const verdict = close
      ? 'Two or more tiles match about equally: ask the user which one before sending anything.'
      : `Best match: ${this.label(sure[0]!.p.s)}. Confirm with session_history if unsure.`
    return `${verdict}\n\n${lines.join('\n')}`
  }

  private readSession(s: ToolSession, lines: number): string {
    const n = Math.max(1, Math.min(400, Math.floor(lines)))
    return `${this.label(s)} — ${s.tracker.status}, ${workdir(s)}\n\n${s.recentText(n) || '(nothing on screen)'}`
  }

  private async changes(s: ToolSession, file: string | undefined): Promise<string> {
    const r = await (this.d.diff ?? gitDiff)(workdir(s))
    if ('error' in r) return `${this.label(s)}: ${r.error}`
    if (r.files.length === 0) return `${this.label(s)}: no uncommitted changes in ${r.cwd}`
    const list = r.files.map((f) => `${f.path}  +${f.added} -${f.removed}${f.note ? ` (${f.note})` : ''}`)
    const head = `${this.label(s)}: ${r.files.length} changed file(s) in ${r.cwd}${r.truncated ? ' (patch truncated)' : ''}\n${list.join('\n')}`
    if (file) {
      const f = r.files.find((x) => x.path === file || x.path.endsWith(`/${file}`))
      if (!f) throw new ToolError(`${file} has no changes; changed: ${r.files.map((x) => x.path).join(', ')}`)
      return `${head}\n\n--- ${f.path}\n${clip(f.patch || f.note || '', MAX_PATCH_CHARS * 2)}`
    }
    let budget = MAX_PATCH_CHARS
    const patches: string[] = []
    for (const f of r.files) {
      if (!f.patch || budget <= 0) continue
      const p = clip(f.patch, budget)
      budget -= p.length
      patches.push(`--- ${f.path}\n${p}`)
    }
    const rest = budget <= 0 ? '\n\n(more patches left out; ask for one file with `file`)' : ''
    return `${head}\n\n${patches.join('\n\n')}${rest}`
  }

  /** Why this tile cannot take a prompt now, or null when it can. */
  private refusal(s: ToolSession, comingBack = false): string | null {
    const waiting = this.waiting(s)
    const block = typeBlock(s, waiting)
    if (block === 'exited') {
      return `${this.label(s)} has exited (its process ended${s.tracker.exitCode != null ? ` with code ${s.tracker.exitCode}` : ''}). ` +
        'Ask the user to restart it, or resume its conversation, from its tile; or use create_session for a new one.'
    }
    const ticket = this.d.workflow?.ticketOf(s.id) ?? null
    if (ticket) {
      return `${this.label(s)} is managed by ticket ${ticket}. Use ticket_action with action "tell" to pass it a message; ` +
        'its work is sequenced by the ticket, not by prompts.'
    }
    // Coming back: not up yet, and what is sent waits for it (queueUntilUp).
    if (block === 'no-agent' && !comingBack) {
      return `${this.label(s)} is not running Claude Code (or tring's hooks are not installed, so it cannot tell). ` +
        'send_prompt only talks to agents; use create_session to start one.'
    }
    if (block === 'dialog') {
      return `${this.label(s)} is waiting on the user (${waiting.map(summary).join('; ')}). ` +
        'Ask the user to answer it in the inbox first; typing now would land in that dialog.'
    }
    return null
  }

  private deliver(s: ToolSession, text: string): void {
    s.prompted()
    ;(this.d.type ?? typePrompt)(s, text)
  }

  /** Types and submits a prompt, and confirms the submit by the UserPromptSubmit hook that follows it. */
  private async submitVerified(s: ToolSession, text: string): Promise<Submitted> {
    s.prompted()
    const sent = s.promptedAt
    return submitPrompt(s, text, () => s.promptedAt > sent, this.d.submitTiming ?? {})
  }

  /** A warning for the agent when another agent is busy in the same worktree. */
  private async crowding(s: ToolSession): Promise<string> {
    const placed = await this.placeAll()
    const me = placed.find((p) => p.s.id === s.id)
    const busy = me ? this.sharing(me, placed).filter((o) => o.s.claude && o.s.tracker.status === 'busy') : []
    if (!busy.length || !me?.place) return ''
    return ` Warning: ${busy.map((o) => o.ref).join(', ')} ${busy.length === 1 ? 'is' : 'are'} also working in ` +
      `${me.place.root}; two agents in one worktree edit the same files. Prefer a worktree per task.`
  }

  private async sendPrompt(s: ToolSession, raw: string): Promise<string> {
    const text = cleanPrompt(raw)
    if (!text) throw new ToolError('text is empty')
    // Parked or still coming back: queued until it is up, and the orchestrator told later what became of it.
    const comingBack = !!s.whenUp && !!(s.parked || s.waking) && s.tracker.status !== 'exited'
    if (comingBack) {
      const why = this.refusal(s, true)
      if (why) throw new ToolError(why)
      this.queueUntilUp(s, text)
      return `Queued for ${this.label(s)}: its Claude Code is being brought back (claude --resume), and the prompt is typed ` +
        'once it is up. Not delivered yet: a "[tring]" note tells you when it is, or that it was dropped and why.'
    }
    // A tile parked to free memory, without a wake queue (a stub; every Session has whenUp, above):
    // its Claude Code comes back first, in its own conversation.
    if (s.parked && s.unpark?.()) {
      for (let waited = 0; waited < 60_000 && !(s.agentUp?.() ?? true); waited += 500) await this.sleep(500)
      if (!(s.agentUp?.() ?? true)) throw new ToolError(`${this.label(s)} was parked to free memory; its Claude Code is coming back but is not up yet. Send it again in a moment.`)
      // Claude Code draws its UI a moment after it is up.
      await this.sleep(1500)
    }
    const why = this.refusal(s)
    if (why) throw new ToolError(why)
    const busy = s.tracker.status === 'busy'
    const warning = await this.crowding(s)
    // Confirmed: Enter again until Claude Code shows it took the prompt (a busy tile queues it, so not then).
    // A busy tile's transcript before the prompt goes in: what is written after it shows when it was taken.
    const from = busy && s.transcript ? (await this.since(s.transcript, null))?.size ?? null : null
    const taken = this.d.type || busy ? null : await this.submitVerified(s, text)
    if (!taken) this.deliver(s, text)
    if (busy) {
      void this.watchQueued(s, text, from)
      return `Queued in ${this.label(s)}: it is busy, and Claude Code takes the prompt after its current turn. Not delivered yet: ` +
        (from !== null ? 'a "[tring]" note tells you when its conversation shows it, or if the tile exits first.' : 'its conversation is not known yet, so tring cannot confirm it; a "[tring]" note tells you if the tile exits first.') +
        `${warning} Use wait_for with "${s.id}" for the answer.`
    }
    const unsure = taken && !taken.submitted ? ` ${unconfirmed(taken)}` : ''
    return `Sent to ${this.label(s)}.${warning}${unsure} Use wait_for with "${s.id}" for the answer.`
  }

  /** Typed once the tile's Claude Code is up (Session.whenUp); the orchestrator is told it went in, or why it never did. */
  private queueUntilUp(s: ToolSession, text: string): void {
    const what = firstLine(text)
    s.whenUp!(() => {
      // One at a time: the next is pasted once the last was taken, or two would go in as one prompt.
      const next = (this.typingQueued.get(s.id) ?? Promise.resolve()).then(() => this.typeQueued(s, text, what)).catch(() => {})
      this.typingQueued.set(s.id, next)
      void next.then(() => { if (this.typingQueued.get(s.id) === next) this.typingQueued.delete(s.id) })
    }, (why) => this.dropped(s, what, why))
  }

  private async typeQueued(s: ToolSession, text: string, what: string): Promise<void> {
    if (this.d.type) {
      this.deliver(s, text)
      this.tell(s, `[tring] Delivered to ${this.label(s)}, now that it is back: "${what}". Use wait_for with "${s.id}" for the answer.`)
      return
    }
    const r = await this.submitVerified(s, text)
    this.tell(s, r.submitted
      ? `[tring] Delivered to ${this.label(s)}, now that it is back: "${what}". Use wait_for with "${s.id}" for the answer.`
      : `[tring] Typed into ${this.label(s)} once it was back: "${what}". ${unconfirmed(r)}`)
  }

  /**
   * A queued prompt that will never be typed. The tile drops its whole queue
   * at once (Session.dropQueue), so the prompts of one drop go out as one note.
   */
  private dropped(s: ToolSession, what: string, why: string): void {
    const batch = this.drops.get(s.id)
    if (batch) { batch.what.push(what); return }
    this.drops.set(s.id, { what: [what], why })
    queueMicrotask(() => {
      const b = this.drops.get(s.id)!
      this.drops.delete(s.id)
      const n = b.what.length
      this.tell(s, `[tring] Not delivered to ${this.label(s)}: ${n === 1 ? 'the prompt' : `${n} prompts`} queued for it ` +
        `${n === 1 ? 'was' : 'were'} dropped, because ${b.why}. Nothing was typed: ${b.what.map((w) => `"${w}"`).join('; ')}. ` +
        'Check it with read_session; send them again once it is up, or start a new agent with create_session.')
    })
  }

  private since(file: string, from: number | null): Promise<{ size: number; text: string } | null> {
    return (this.d.transcripts?.since ?? transcriptSince)(file, from)
  }

  /**
   * A prompt typed into a busy tile waits in Claude Code's own queue. Told as
   * delivered once its words show in the tile's conversation after `from`,
   * the transcript's size before it went in: by its own text, so neither a
   * prompt typed there meanwhile nor a hook Claude Code may not fire for a
   * queued message can stand in for it. Only what was written since is read.
   * Told as not delivered if the tile exits first. QUEUED_WATCH_MS at most.
   */
  private async watchQueued(s: ToolSession, text: string, from: number | null): Promise<void> {
    const what = firstLine(text)
    // As the transcript stores it: JSON-escaped.
    const needle = JSON.stringify(what.replace(/…$/, '').slice(0, 60)).slice(1, -1)
    const file = s.transcript
    let at = from
    let carry = ''
    const until = this.now + QUEUED_WATCH_MS
    while (this.now < until) {
      await this.sleep(QUEUED_POLL_MS)
      if (file && at !== null) {
        const got = await this.since(file, at)
        if (got) {
          const seen = carry + got.text
          at = got.size
          carry = seen.slice(-needle.length)
          if (needle && seen.includes(needle)) {
            this.tell(s, `[tring] Delivered to ${this.label(s)}: Claude Code took the prompt it had queued: "${what}".`)
            return
          }
        }
      }
      if (s.tracker.status === 'exited') {
        this.tell(s, `[tring] Not delivered to ${this.label(s)}: it exited before Claude Code took the prompt it had queued: "${what}". ` +
          'Restart or resume it, or start a new agent with create_session, and send it again.')
        return
      }
    }
    this.tell(s, `[tring] ${this.label(s)} has not taken the prompt queued ${QUEUED_WATCH_MS / 3_600_000} h ago: "${what}". ` +
      'Check it with read_session.')
  }

  private tell(s: ToolSession, text: string): void {
    this.d.notify?.(text, s.id, this.askers.get(s.id) ?? 'orchestrator')
  }

  /**
   * Types `text` into a tile once its Claude Code is ready, as create_session's
   * first prompt is, and confirms Claude Code took it. Not typed when it never
   * was ready, and `note` says why.
   */
  async promptWhenReady(s: ToolSession, text: string, signal?: AbortSignal): Promise<PromptOutcome> {
    const prompt = cleanPrompt(text)
    if (!prompt) return { typed: false, note: 'There was no prompt to type.' }
    const why = await this.ready(s, signal)
    if (why) return { typed: false, note: this.notReady(s, why) }
    return { typed: true, note: await this.submitFirst(s, prompt) ?? '' }
  }

  /** A first prompt into a tile that is ready, confirmed: null once Claude Code took it, else what to tell the orchestrator. */
  private async submitFirst(s: ToolSession, prompt: string): Promise<string | null> {
    if (this.d.type) { this.deliver(s, prompt); return null }
    const r = await this.submitVerified(s, prompt)
    return r.submitted ? null : unconfirmed(r)
  }

  /** Why a tile's Claude Code was not ready, in words for the orchestrator. */
  private notReady(s: ToolSession, why: NotReady): string {
    switch (why) {
      case 'trust':
        return `Claude Code in ${this.label(s)} is asking whether to trust the folder ${s.cwd}. That is the user's to answer: ` +
          'ask them to accept it in the tile (or start the agent in a folder they already trust), then send the prompt with send_prompt.'
      case 'no-conversation':
        return `claude --resume found no conversation${s.claude ? ` ${s.claude.id}` : ''}, so ${this.label(s)} is back at a plain shell, ` +
          'not an agent. Close it, or start a new conversation with create_session.'
      case 'exited':
        return `${this.label(s)} exited before Claude Code was ready; read_session shows how it ended.`
      case 'aborted':
        return 'The call was cancelled before Claude Code was ready.'
      case 'timeout':
        return `Claude Code did not report it was ready within ${READY_TIMEOUT_MS / 1000}s (are tring's hooks installed?). ` +
          'Check with read_session, then use send_prompt.'
    }
  }

  /**
   * The worktree for `branch`: the one it is already checked out in, or a new
   * one. Returns the directory to start in, and what was done, in words.
   */
  async worktreeFor(repoDir: string, args: Record<string, unknown>): Promise<{ dir: string; note: string }> {
    const branch = str(args['branch'])!
    const git = this.git
    const place = await git.place(repoDir)
    if (!place) throw new ToolError(`${repoDir} is not inside a git repository, so there is no worktree to make`)
    const bad = await git.checkBranch(repoDir, branch)
    if (bad) throw new ToolError(bad)
    const trees = await git.worktrees(repoDir)
    const there = trees.find((w) => w.branch === branch && !w.prunable)
    if (there) {
      const inside = (await this.placeAll())
        .filter((p) => p.place && samePath(p.place.root, there.path) && p.s.tracker.status !== 'exited')
      const crowd = inside.length
        ? ` Warning: ${inside.map((p) => p.ref).join(', ')} ${inside.length === 1 ? 'is' : 'are'} already in that worktree; ` +
          'one agent per worktree, so make sure they are not both working, or use a new branch.'
        : ''
      return { dir: there.path, note: `Reused the existing worktree ${there.path}, which has ${branch} checked out.${crowd}` }
    }

    const base = str(args['base'])
    if (base?.startsWith('-')) throw new ToolError(`"${base}" is not a usable base`)
    const exists = await git.branchExists(repoDir, branch)
    const wanted = str(args['worktree_path'])
    const dir = wanted ? path.resolve(repoDir, wanted) : defaultWorktreePath(place.commonDir, trees, branch)
    if (await (this.d.isDir ?? isDirectory)(dir)) throw new ToolError(`${dir} already exists; pick another worktree_path`)
    const err = await git.addWorktree(repoDir, { path: dir, branch, create: !exists, ...(base && !exists ? { base } : {}) })
    if (err) throw new ToolError(`git worktree add failed: ${err}`)
    const what = exists ? `checked out the existing branch ${branch}` : `created ${branch} from ${base ?? 'the current HEAD'}`
    return { dir, note: `Added the worktree ${dir} and ${what}.` }
  }

  private async createSession(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const projectRef = str(args['project'])
    const project = projectRef
      ? this.project(projectRef)
      : this.d.pm.list().find((p) => p.id === this.d.pm.activeProjectId) ?? this.d.pm.list()[0]
    if (!project) throw new ToolError(projectRef ? `no project ${projectRef}; see list_sessions` : 'there are no projects yet')
    const cwdArg = str(args['cwd'])
    let cwd = cwdArg ? path.resolve(project.root, cwdArg) : project.root
    if (!await (this.d.isDir ?? isDirectory)(cwd)) throw new ToolError(`${cwd} is not a directory`)

    const branch = str(args['branch'])
    let note = ''
    if (branch) {
      const wt = await this.worktreeFor(cwd, args)
      cwd = wt.dir
      note = ` ${wt.note}`
    }

    const resumeId = str(args['resume'])
    const resume = resumeId && CLAUDE_ID.test(resumeId) ? { id: resumeId, cwd } : null
    if (resumeId && !resume) throw new ToolError(`"${resumeId}" is not a Claude Code session id (a UUID)`)

    let s: ToolSession | null
    try {
      // A resumed conversation is typed into a shell, as a restored tile's is: quitting it leaves the shell.
      s = resume
        ? this.d.pm.create(project.id, { cwd, command: null, resume, name: str(args['name']) ?? branch ?? null })
        : this.d.pm.create(project.id, { cwd, command: 'claude', name: str(args['name']) ?? branch ?? null })
    } catch (err) {
      throw new ToolError(`${(err as Error).message}.${note}`)
    }
    if (!s) throw new ToolError(`could not start a session.${note}`)
    const started = `Started ${this.label(s)} (id ${s.id}) running claude${resume ? ` --resume ${resume.id}` : ''} in ${cwd}.${note}`

    const prompt = cleanPrompt(String(args['prompt'] ?? ''))
    if (!prompt) return started
    const why = await this.ready(s, signal)
    if (why) return `${started} The first prompt was NOT sent: ${this.notReady(s, why)}`
    const unsure = await this.submitFirst(s, prompt)
    return `${started} ${unsure ? `First prompt typed, but ${unsure}` : 'First prompt sent.'} Use wait_for with "${s.id}" for the answer.`
  }

  /**
   * Null once Claude has started (a hook from it, not just a conversation the
   * tile was told to resume) and drawn its prompt; else why not, read off the
   * tile's screen where the screen says it: the folder-trust dialog, or a
   * resume that found no conversation.
   */
  private async ready(s: ToolSession, signal?: AbortSignal): Promise<NotReady | null> {
    const until = this.now + READY_TIMEOUT_MS
    let since: number | null = null
    while (this.now < until) {
      if (signal?.aborted) return 'aborted'
      if (s.tracker.status === 'exited') return 'exited'
      if (s.claude && (s.agentUp?.() ?? true) && s.tracker.status !== 'busy') {
        since ??= this.now
        if (this.now - since >= READY_SETTLE_MS) return null
      } else {
        since = null
        const screen = s.recentText(40)
        if (TRUST_PROMPT.test(screen)) return 'trust'
        if (s.claude && resumeNotFound(screen, s.claude.id)) return 'no-conversation'
      }
      await this.sleep(250)
    }
    return 'timeout'
  }

  private async waitFor(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const refs = Array.isArray(args['sessions']) ? args['sessions'] : [args['sessions']]
    const sessions = refs.map((r) => this.resolve(r))
    const timeout = Math.max(5, Math.min(900, num(args['timeout_seconds']) ?? 300)) * 1000
    const until = this.now + timeout
    while (!signal?.aborted) {
      if (sessions.every((s) => this.state(s) !== 'working') || this.now >= until) break
      await this.sleep(1000)
    }
    const timedOut = sessions.some((s) => this.state(s) === 'working')
    const lines = sessions.map((s) => {
      const st = this.state(s)
      const waiting = this.waiting(s)
      const said = s.lastMessage && s.stoppedAt >= s.promptedAt ? `\n${clip(s.lastMessage, 4000)}` : ''
      const why = st === 'needs-user' ? ` — waiting on the user: ${waiting.map(summary).join('; ')}` : ''
      return `## ${this.label(s)} — ${st === 'working' ? 'still working' : st}${why}${said}`
    })
    return (timedOut ? `Timed out after ${timeout / 1000}s.\n\n` : '') + lines.join('\n\n')
  }

  private state(s: ToolSession): 'working' | 'finished' | 'needs-user' | 'exited' {
    if (s.tracker.status === 'exited') return 'exited'
    if (this.waiting(s).length) return 'needs-user'
    if (s.tracker.status === 'busy') return 'working'
    if (s.promptedAt > s.stoppedAt && this.now - s.promptedAt < PROMPT_GRACE_MS) return 'working'
    return 'finished'
  }
}

/** What a tile is about, in a few lines, for list_sessions. */
function conversationSummary(t: Transcript | null): Record<string, unknown> {
  if (!t) return {}
  const prompts = t.turns.filter((x) => x.role === 'user').map((x) => clip(x.text.replace(/\s+/g, ' '), 200))
  if (!t.title && !prompts.length) return {}
  return {
    conversation: {
      ...(t.title ? { title: t.title } : {}),
      ...(prompts.length ? { firstPrompt: prompts[0] } : {}),
      ...(prompts.length > 1 ? { recentPrompts: prompts.slice(-3) } : {}),
    },
  }
}

/** Where a tile's purpose is recorded, as opposed to what its agent happened to say. */
const STRONG = new Set(['name', 'branch', 'title', 'worked in', 'prompt', 'edited', 'screen only'])
/** How much of a tile's terminal find_work reads. */
const SCREEN_LINES = 200

/** For list_sessions: the repositories the agent has been editing and reading in. */
function workedSummary(w: Array<{ root: string; edits: number; reads: number }>): Record<string, unknown> {
  if (!w.length) return {}
  return { workedIn: w.map((x) => `${x.root} (${x.edits} edits, ${x.reads} reads)`) }
}

/**
 * Absolute paths named in a shell command: quoted ones (which may hold
 * spaces, as Windows paths do) and bare ones. Enough to see which repository
 * a `cd "C:/src/app" && npm test` was about.
 */
export function pathsIn(command: string): string[] {
  const out = new Set<string>()
  const abs = /^(?:[A-Za-z]:[\\/]|\/(?!\/))/
  for (const m of command.matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)) {
    const p = (m[1] ?? m[2] ?? '').trim()
    if (abs.test(p)) out.add(p)
  }
  for (const m of command.replace(/"[^"\n]*"|'[^'\n]*'/g, ' ').matchAll(/(?:^|[\s=(])((?:[A-Za-z]:[\\/]|\/)[^\s"'`;|&<>()]+)/g)) {
    if (abs.test(m[1]!) && m[1] !== '/') out.add(m[1]!)
  }
  return [...out].slice(0, 10)
}

const STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'onto', 'then', 'than', 'please', 'can', 'could',
  'would', 'should', 'you', 'your', 'our', 'its', 'are', 'was', 'were', 'has', 'have', 'had', 'not', 'but', 'all',
  'any', 'some', 'one', 'out', 'make', 'change', 'update', 'fix', 'add', 'set', 'get', 'put', 'use', 'now', 'also',
  'just', 'like', 'want', 'need', 'tile', 'terminal', 'session', 'agent', 'work', 'working', 'thing', 'there',
  'since', 'because', 'when', 'where', 'what', 'which', 'while', 'about', 'after', 'before', 'still', 'very',
  'really', 'only', 'even', 'more', 'most', 'much', 'many', 'other', 'over', 'under', 'again', 'seems', 'look',
  'looks', 'see', 'show', 'shows', 'does', 'doesn', 'don', 'did', 'will', 'won', 'cannot', 'edit', 'sure',
  'should', 'here', 'they', 'them', 'their', 'what', 'who', 'how', 'why', 'yes', 'okay',
])

/**
 * The words of a query worth matching, shortened to a stem so "reporting"
 * finds "report" and "reports". Short and common words carry nothing.
 */
export function words(query: string): string[] {
  const out = query.toLowerCase().split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !STOP.has(w))
    .map((w) => (w.length > 5 ? w.replace(/(ing|ed|es|s)$/, '') : w))
  return [...new Set(out)]
}

function turnText(t: Turn): string {
  return `${t.text} ${t.files?.join(' ') ?? ''}`
}

/** A line of context around the first match. */
function snippet(text: string, word: string): string {
  const flat = text.replace(/\s+/g, ' ')
  const i = flat.toLowerCase().indexOf(word)
  const from = Math.max(0, i - 60)
  return `${from > 0 ? '…' : ''}${flat.slice(from, from + 160)}${from + 160 < flat.length ? '…' : ''}`
}

function gitSummary(p: GitPlace): Record<string, unknown> {
  return {
    repo: repoName(p.commonDir),
    branch: p.branch ?? (p.detached ? '(detached)' : null),
    worktree: p.root,
    linkedWorktree: p.linked,
  }
}

/** A prompt in one line, for a note about it. */
function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim())?.trim() ?? ''
  return line.length > 100 ? `${line.slice(0, 99)}…` : line
}

function summary(i: InboxItem): string {
  if (i.kind === 'question') return `question: ${clip(i.questions?.map((q) => q.question).join(' / ') ?? '', 200)}`
  const input = i.input ?? {}
  const what = String(input['command'] ?? input['file_path'] ?? input['url'] ?? '')
  return `permission for ${i.tool ?? 'a tool'}${what ? `: ${clip(what, 200)}` : ''}`
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  return Number.isFinite(n) ? n : undefined
}

export type { Worktree }
