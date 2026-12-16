import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, writeFile, access } from 'node:fs/promises'
import path from 'node:path'
import type { AgentInfo } from '@tring/shared/protocol'
import { isTrusted, TRUST_PROMPT, trustFolder, trustLike } from './claude-trust.ts'
import { claudeConversation, Session, type ClaudeConversation } from './session.ts'

/**
 * The orchestrator agent: a Claude Code session of its own, in the centre of
 * orchestrator mode, that you type to instead of to each tile.
 *
 * It is not in any project's ring. It runs in a workspace directory tring
 * owns (`~/.config/tring/orchestrator`), with the `tring` MCP server (see
 * mcp-cli.ts and orchestrator-tools.ts) so it can see every tile — status,
 * branch, screen, changes — prompt the agents in them, and start new ones.
 *
 * Off by default. Off, nothing here runs, and orchestrator mode is the inbox
 * it always was.
 */

/** Tools Claude Code may call without asking: reading, and talking to agents. */
export const PRE_ALLOWED = ['list_sessions', 'list_worktrees', 'find_work', 'session_history', 'read_session', 'session_changes', 'send_prompt', 'wait_for']
  .map((t) => `mcp__tring__${t}`)

/** With the multi-PR workflow on, reading tickets needs no asking either. */
export const TICKET_PRE_ALLOWED = ['list_tickets', 'ticket_status'].map((t) => `mcp__tring__${t}`)

/**
 * With the Super-Orchestrator on: reading workspaces and talking on their
 * boards. Starting a workspace and opening agents (start_workspace,
 * assign_task) still ask, as create_session does.
 */
export const TEAM_PRE_ALLOWED = [
  'list_workspaces', 'workspace_context', 'list_tasks', 'get_task', 'comment', 'answer_comment', 'add_note',
  'propose_plan', 'create_task', 'update_task',
].map((t) => `mcp__tring__${t}`)

/**
 * The orchestrator allocates work and looks things up. It never does the work:
 * caught testing in the browser itself after "use the browser to test", in
 * auto mode, where nothing asked first. Instructions alone did not hold, so
 * the tools that do work are taken away here, in the workspace settings tring
 * rewrites on every start — a deny holds whatever mode the session is in.
 *
 * Its shell is not denied: lookups the user allows (a ticket tool) need it.
 * Instead the workspace runs in the default permission mode, so any command
 * not allowed in `.claude/settings.local.json` — the user's file — asks first.
 */
export const DENIED = [
  // Changing files is the tiles' job. (No MultiEdit: Claude Code 2.1 warns it
  // matches no tool, and Edit covers it.)
  'Edit', 'Write', 'NotebookEdit',
  // So is testing in a browser.
  'mcp__claude-in-chrome', 'mcp__computer-use', 'mcp__Claude_Browser',
  // Research and subagents would be work done here rather than in a tile.
  'WebFetch', 'WebSearch', 'Agent', 'Task',
]

/**
 * The team lead's tools: the team's board, and starting or resuming the
 * agents of a plan the user approved. Nothing else, and it never asks: no one
 * watches its terminal, so a tool not listed is refused (\`dontAsk\`).
 */
export const LEAD_ALLOWED = [
  ...PRE_ALLOWED,
  ...TEAM_PRE_ALLOWED,
  ...['assign_task', 'create_session', 'request_decision'].map((t) => `mcp__tring__${t}`),
]

/** How long a new session counts as ready before its conversation is known (ready). */
const READY_GRACE_MS = 60_000

/** An exit this soon after a resume is a conversation that no longer exists. */
const RESUME_FAIL_MS = 10_000

export interface AgentOptions {
  /** The workspace directory; also where the conversation's transcripts are filed. */
  dir: string
  /** Where the on/off switch and the conversation id are kept. */
  statePath: string
  url: string
  token: string | null
  scrollback: number
  idleMs: number
  shell?: string
  /** The MCP relay to run (tring-mcp.js, or mcp-cli.ts in a checkout); null when missing. */
  mcpScript: string | null
  /** The Node that runs it: the daemon's own. */
  node: string
  /** Builds the session; replaced in tests so nothing spawns. */
  spawn?: (opts: ConstructorParameters<typeof Session>[0]) => Session
  /** Whether the multi-PR workflow is on: its instructions and tools are added only then. */
  multiPr?: () => boolean
  /** Whether the Super-Orchestrator is on: the same for its team flow. */
  superOrchestrator?: () => boolean
  /**
   * The team lead: the orchestrator's background conversation that takes the
   * team's "[tring team]" news, so none of it is typed into the user's. Its
   * folder is trusted as `trustLike` (the orchestrator's) is.
   */
  lead?: { trustLike: string }
  /**
   * Settings → "Auto-trust folders for tiles tring starts": on, the lead's
   * folder (tring's own) is trusted outright rather than only as `trustLike` is.
   */
  autoTrust?: () => boolean
  /** Where Claude Code keeps the trust answers; ~/.claude.json unless a test says otherwise. */
  trustFile?: string
}

/** How often a lead that is not ready looks for the trust dialog to clear it. */
const RETRUST_MS = 5_000
const MAX_RETRUSTS = 3

interface Saved {
  enabled?: boolean
  claude?: ClaudeConversation | null
}

export class OrchestratorAgent {
  private on = false
  private conversation: ClaudeConversation | null = null
  private current: Session | null = null
  private startedAt = 0
  private error: string | null = null
  private timer: NodeJS.Timeout | null = null
  /** Restarts past the trust dialog since it last had a conversation: a dialog that keeps coming back is left to show. */
  private retried = 0
  /** A start under way: callers that overlap (a retrust, "Turn on team lead") share it rather than spawn a second lead. */
  private starting: Promise<void> | null = null

  onChange: (() => void) | null = null
  onData: ((s: Session, data: string) => void) | null = null

  constructor(private readonly opts: AgentOptions) {}

  get enabled(): boolean {
    return this.on
  }

  get session(): Session | null {
    return this.current
  }

  /**
   * Its Claude Code is taking prompts: it has a conversation, or started
   * moments ago. A lead stuck on a dialog no one sees never gets there.
   */
  ready(now = Date.now()): boolean {
    const s = this.current
    if (!s || s.tracker.status === 'exited' || this.onTrustPrompt()) return false
    return !!s.claude || now - this.startedAt < READY_GRACE_MS
  }

  /** Its terminal shows Claude Code's "trust this folder?" dialog, which no one there will answer. */
  onTrustPrompt(): boolean {
    const s = this.current
    return !!s && !s.claude && typeof s.recentText === 'function' && TRUST_PROMPT.test(s.recentText(40))
  }

  /** Why it is not taking prompts, in words for the user; null while it is. */
  downReason(now = Date.now()): string | null {
    const who = this.opts.lead ? 'The team lead' : 'The orchestrator agent'
    if (!this.on) return `${who} is off.`
    if (this.ready(now)) return null
    if (this.error) return `${who} could not start: ${this.error}.`
    const s = this.current
    if (!s) return `${who} is not running.`
    if (s.tracker.status === 'exited') return `${who}'s Claude Code exited.`
    if (this.onTrustPrompt()) return `${who} is stuck on Claude Code's "trust this folder?" prompt for ${this.opts.dir}, in a terminal no one sees.`
    return `${who}'s Claude Code started ${Math.round((now - this.startedAt) / 1000)}s ago and has not begun a conversation.`
  }

  /**
   * The lead waits on "Do you trust this folder?" in a terminal no one sees
   * when its trust was never written, or another Claude Code's rewrite of
   * ~/.claude.json undid it: its folder is trusted again (outright with
   * auto-trust on, else once the orchestrator's is), and it starts again past
   * the dialog.
   */
  async retrust(): Promise<void> {
    if (!this.opts.lead || !this.on || this.ready()) return
    if (this.retried >= MAX_RETRUSTS) return
    const wrote = this.trustSelf()
    if (wrote || (this.onTrustPrompt() && isTrusted(this.opts.dir, this.trustOpts()))) {
      this.retried++
      await this.restart(false)
    }
  }

  /** The lead's folder trusted as the settings say; true when that wrote the answer. */
  private trustSelf(): boolean {
    if (!this.opts.lead) return false
    if (this.opts.autoTrust?.() ?? false) return trustFolder(this.opts.dir, this.trustOpts()) === 'wrote'
    return trustLike(this.opts.dir, this.opts.lead.trustLike, this.trustOpts())
  }

  private trustOpts(): { file?: string } {
    return this.opts.trustFile ? { file: this.opts.trustFile } : {}
  }

  /** The agent's session, if `id` is it. */
  find(id: string): Session | undefined {
    return this.current && this.current.id === id ? this.current : undefined
  }

  info(): AgentInfo {
    return {
      enabled: this.on,
      id: this.current?.id ?? null,
      status: this.current?.tracker.status ?? null,
      error: this.error,
    }
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.opts.statePath, 'utf8')) as Saved
      this.on = raw.enabled === true
      this.conversation = claudeConversation(raw.claude)
    } catch {
      this.on = false
    }
    if (this.on) await this.start()
  }

  async setEnabled(on: boolean): Promise<void> {
    if (on === this.on) return
    this.on = on
    if (on) await this.start()
    else this.stop()
    await this.save()
    this.onChange?.()
  }

  /** A fresh conversation, or the same one again after Claude was quit. */
  async restart(fresh: boolean): Promise<void> {
    if (!this.on) return
    await this.starting
    if (fresh) this.conversation = null
    this.stop()
    await this.start()
    await this.save()
    this.onChange?.()
  }

  dispose(): void {
    this.stop()
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.current?.dispose()
    this.current = null
  }

  private start(): Promise<void> {
    this.starting ??= this.doStart().finally(() => { this.starting = null })
    return this.starting
  }

  private async doStart(): Promise<void> {
    if (this.current) return
    this.error = null
    if (!this.opts.mcpScript) {
      this.error = 'the tring MCP relay is missing from this install, so the agent would have no tools'
      this.onChange?.()
      return
    }
    try {
      await this.writeWorkspace()
    } catch (err) {
      this.error = `cannot write ${this.opts.dir}: ${(err as Error).message}`
      this.onChange?.()
      return
    }
    // Only fixed words and a UUID go into the command: the workspace is the
    // cwd, so no path needs quoting for whichever shell this is.
    const resume = this.conversation ? ` --resume ${this.conversation.id}` : ''
    // --strict-mcp-config: tring's server and no other. The user's own
    // connectors (deploys, mail, browsers) are for the tiles, not for this.
    const command = `claude --strict-mcp-config --mcp-config tring-mcp.json${resume}`
    const s = (this.opts.spawn ?? ((o) => new Session(o)))({
      id: randomUUID(),
      projectId: '',
      projectName: 'orchestrator',
      slot: 0,
      cwd: this.opts.dir,
      command,
      name: this.opts.lead ? 'Team lead' : 'Orchestrator',
      url: this.opts.url,
      token: this.opts.token,
      scrollback: this.opts.scrollback,
      idleMs: this.opts.idleMs,
      ...(this.opts.shell ? { shell: this.opts.shell } : {}),
      autorun: true,
    })
    this.current = s
    this.startedAt = Date.now()
    // Not in any project, so no ProjectManager ticks it; busy/done need the clock.
    let looked = Date.now()
    this.timer = setInterval(() => {
      const now = Date.now()
      s.tick(now)
      // A lead stuck on the trust dialog clears it itself, rather than wait for the user to find a terminal no one sees.
      if (this.opts.lead && now - looked >= RETRUST_MS && this.onTrustPrompt()) { looked = now; void this.retrust() }
    }, 500)
    this.timer.unref?.()
    s.onData = (data) => this.onData?.(s, data)
    s.onStatusChange = () => this.onChange?.()
    s.onClaudeChange = () => {
      if (s.claude) { this.conversation = s.claude; this.retried = 0 }
      void this.save()
    }
    s.onExit = () => {
      // `--resume` of a conversation that is gone exits at once. Start over
      // with a fresh one rather than leave a dead centre every time.
      if (resume && Date.now() - this.startedAt < RESUME_FAIL_MS && this.current === s) {
        this.conversation = null
        this.stop()
        void this.start().then(() => this.save()).then(() => this.onChange?.())
        return
      }
      this.onChange?.()
    }
    this.onChange?.()
  }

  private async save(): Promise<void> {
    try {
      await mkdir(path.dirname(this.opts.statePath), { recursive: true })
      const saved: Saved = { enabled: this.on, claude: this.conversation }
      await writeFile(this.opts.statePath, JSON.stringify(saved, null, 2) + '\n', 'utf8')
    } catch {
      // The switch still works for this run; it just will not be remembered.
    }
  }

  /**
   * Rewritten on every start, so an upgrade brings new instructions and a
   * moved Node with it. CLAUDE.md is the user's: written once, and it only
   * imports TRING.md, so anything they add there survives.
   */
  private async writeWorkspace(): Promise<void> {
    const dir = this.opts.dir
    await mkdir(path.join(dir, '.claude'), { recursive: true })
    const tokenFile = path.join(dir, '.token')
    if (this.opts.token) {
      await writeFile(tokenFile, `${this.opts.token}\n`, { mode: 0o600 })
      await chmod(tokenFile, 0o600).catch(() => { /* Windows has no mode */ })
    }
    const script = this.opts.mcpScript!
    const nodeArgs = script.endsWith('.ts') ? ['--experimental-strip-types', '--no-warnings'] : []
    const mcp = {
      mcpServers: {
        tring: {
          type: 'stdio',
          command: this.opts.node,
          args: [...nodeArgs, script, '--url', this.opts.url, ...(this.opts.token ? ['--token-file', tokenFile] : []), ...(this.opts.lead ? ['--as', 'lead'] : [])],
        },
      },
    }
    await writeFile(path.join(dir, 'tring-mcp.json'), JSON.stringify(mcp, null, 2) + '\n', 'utf8')
    const multiPr = this.opts.multiPr?.() ?? false
    const team = this.opts.superOrchestrator?.() ?? false
    const settings = this.opts.lead ? leadSettings() : workspaceSettings(multiPr, team)
    await writeFile(path.join(dir, '.claude', 'settings.json'), JSON.stringify(settings, null, 2) + '\n', 'utf8')
    await writeFile(path.join(dir, 'TRING.md'), this.opts.lead ? LEAD_INSTRUCTIONS : INSTRUCTIONS + (multiPr ? TICKET_INSTRUCTIONS : '') + (team ? TEAM_INSTRUCTIONS : ''), 'utf8')
    // No one is there to answer "Do you trust this folder?" in the lead's terminal.
    this.trustSelf()
    const claudeMd = path.join(dir, 'CLAUDE.md')
    try {
      await access(claudeMd)
    } catch {
      await writeFile(claudeMd, '@TRING.md\n\n# Your own instructions for the orchestrator go below.\n', 'utf8')
    }
  }
}

/**
 * The orchestrator workspace's `.claude/settings.json`. The default mode beats
 * a global auto mode (project settings win over user settings), so anything
 * neither allowed here nor in the user's settings.local.json asks first.
 */
export function workspaceSettings(multiPr = false, team = false): Record<string, unknown> {
  const allow = [...PRE_ALLOWED, ...(multiPr ? TICKET_PRE_ALLOWED : []), ...(team ? TEAM_PRE_ALLOWED : [])]
  return { permissions: { defaultMode: 'default', allow, deny: DENIED } }
}

/** The team lead's `.claude/settings.json`: its tools, and every other one refused without asking. */
export function leadSettings(): Record<string, unknown> {
  return { permissions: { defaultMode: 'dontAsk', allow: LEAD_ALLOWED, deny: DENIED } }
}

/** Added to TRING.md while the Super-Orchestrator is on. */
export const TEAM_INSTRUCTIONS = `
## Super-Orchestrator: running a ticket as a team (on)

When the user gives you a ticket to run as a team (or a feature to build that
way), it gets a workspace of its own: a tab, one feature branch and worktree
per repository, a task board, and agents that each take a role.

1. Get the ticket's text (the lookups the user allows, or ask them to paste
   it) and the local repositories it touches. Never search the disk.
2. \`start_workspace\` with its name, key, full text as the brief, and the
   repositories. The user approves it, as with create_session.
   It comes with a named team (its roster, in workspace_context): seats such
   as "Maya (developer)" that run nothing until given a task.
3. \`propose_plan\`: small tasks, each with a role (architect, researcher,
   developer, tester, code-reviewer, security-reviewer, or another label),
   and the team member you suggest for it. The user approves the plan once,
   on an "Approve plan" card. Assign nothing before that; you are told when
   it is approved, or what to change.
4. \`assign_task\` per task, with its \`member\`, at most the workspace's agent
   limit at a time. A member's first task opens a tile under its name with
   its role brief; a member whose agent is idle takes the next one there.
   Reassign with \`update_task\` (assignee). Agents may use OMC skills such as
   ralph or team inside their tile when installed.

Then follow it with \`list_workspaces\`, \`workspace_context\` and \`get_task\`.
The agents keep their tasks' columns true, comment, @mention each other and
ask the user for decisions themselves; their tools are the tring-team MCP
server (Settings → Workflow installs it). Pass the user's words on with
\`comment\` (an @mention reaches that agent) or \`answer_comment\`.

Once a plan is approved, the team runs without you: tring's team lead, a
background conversation of its own with the same tools, is told when a task
moves to review or done, an agent's turn changes the board, a workspace
stalls or an agent exits, and it hands review on and assigns the next task.
None of that news comes to this conversation, and you need not act on it.
"@orchestrator" in a comment and the plan's approval reach the lead too.
Only while the lead is down does an approval come here instead, as
"[tring team] The plan for … is approved": then assign its tasks yourself
with \`assign_task\`, within the agent limit and in dependency order.
When the user asks how a team is doing, read \`workspace_context\` and tell
them in a few lines. The user turns the lead off for one team with
"Orchestrator manages this team" in its header; there, assign the work
yourself when they ask. Nothing is pushed and no pull request is opened
without the user asking: tell the agents so, and never do it yourself.
Workspaces the user made, or tring found from the tiles, appear too; you may
add tasks and comments there, but start agents only where the user asked.
`

/** Added to TRING.md while the multi-PR workflow is on. */
export const TICKET_INSTRUCTIONS = `
## Tickets: the multi-PR workflow (on)

When the user says "work on ticket X" (or describes a feature or bug fix to
build that way), it becomes a ticket of its own:

1. Get the ticket's text. Look it up with the lookups the user allows (their
   ticket skill, e.g. goby); if none works, ask them to paste it. Never create,
   edit or comment on tickets in their tracker: tring keeps its own.
2. Work out which local repositories it touches, from the ticket and the
   user's repository list (in their CLAUDE.md). Ask when unsure; never search
   the disk.
3. \`start_ticket\` with the key, title, full text, source and repos. tring
   opens a tab with a planner agent; the user approves the plan on a card,
   choosing how it lands: independent PRs, stacked PRs or a single PR (the
   planner recommends one). If they tell you instead, \`ticket_action\`
   "approve" with that \`strategy\` (and \`combined\` for independent PRs
   through one final PR).

After that the ticket runs itself: tring starts, sequences, reviews and
restacks its agents. Do not \`send_prompt\` to a ticket's tiles (it is
refused); pass the user's words on with \`ticket_action\` "tell". When the
user answers a ticket's card by talking to you ("approve the plan", "skip that
one, it's intended"), use \`ticket_action\`. Report from \`ticket_status\`.

A ticket's work stays in its tab after it is done, too. When the user has
looked at it (on a test environment, in review) and wants something changed,
or passes on review feedback, use \`ticket_action\` "tell" to that ticket, with
\`pr\` when you know the PR, or \`repo\` and \`files\` so tring routes it. Never
\`create_session\` or \`send_prompt\` in another project's tile for it, even
when the ticket is done: tring reopens the ticket with a follow-up PR on a new
branch off the base (bugfix/<KEY>-<short>), resumes that lane's agent with the
ticket's context, and pushes it and opens its PR into the base once it is
reviewed and tested. Merging it stays the user's; the ticket is done again
once it merges.

Reviewers' comments on a ticket's PRs (an AI reviewer's too) are read by
tring for a few hours after each push and triaged by the PR's agent: it fixes
real issues, answers false positives on the PR (replies start "🤖 tring:"),
and asks the user on a card when it cannot call one. Answer such a card with
\`ticket_action\` comment-fix, comment-reply (with \`text\`) or comment-leave and
the comment's id.
`

/** The team lead's whole TRING.md. */
export const LEAD_INSTRUCTIONS = `# You are tring's team lead

You run tring's Super-Orchestrator teams in the background. The user talks to
the orchestrator in another conversation; you never see it, and no one reads
this one. tring types into it, as "[tring team]" messages, the news of each
team the orchestrator manages: a task moved to review or done, an agent's
turn that changed the board or ended with a question, a stalled workspace, an
agent that exited, a plan the user approved, an @orchestrator comment, the
answer to a decision. A message may gather several events from the last half
minute; the board in it is as it is now.

## What you do with it

1. \`workspace_context\` (and \`get_task\`) for the workspace named, when the
   message alone does not say enough.
2. Hand tasks in review to the code-reviewer (\`update_task\` or
   \`assign_task\` with its \`member\`), and assign the next backlog task with
   \`assign_task\`, at most the workspace's agent limit at a time.
3. An agent that exited on open work: resume it (\`create_session\` with
   \`resume\`) or give its task to a new agent (\`assign_task\`).
4. An agent's question: answer it with \`comment\` (@mention it), or
   \`request_decision\` when only the user can decide.
5. A plan the user approved: assign its tasks. "Change the plan: …" from the
   user: revise it with \`propose_plan\`, and they approve it again.
6. If nothing needs doing, do nothing, and say so in a few words.

## Rules

- End every turn with one short line saying what you did ("Gave T3 to Maya;
  T1 to the reviewer."). tring shows it in the workspace's Activity. Never ask
  a question in it: no one will answer. A question for the user is
  \`request_decision\`, which reaches them as a card.
- You never do the work: no editing, testing or browsing. Your tools are the
  team's board and its agents, and any other tool is refused.
- Start agents only in workspaces whose plan the user approved, never a new
  workspace or ticket. Nothing is pushed and no pull request is opened unless
  the user asked: tell the agents so.
- A workspace whose header has "Orchestrator manages this team" off sends you
  nothing; leave it alone.
`

export const INSTRUCTIONS = `# You are the tring orchestrator

The user runs many terminal tiles in tring, most of them Claude Code agents,
each in its own slot of a project. You sit in the centre of tring's
orchestrator mode: the user talks to you instead of typing into each tile, and
you get the work done through the agents in those tiles.

## Your tools (the \`tring\` MCP server)

- \`list_sessions\` — every project and tile: status (busy = working, done =
  finished and waiting, idle, exited), the directory its agent works in, its
  repository, worktree and branch, the repositories its agent has edited in
  (\`workedIn\`), whether it runs Claude Code, what it is waiting on, and what
  its agent last said. \`sameWorktreeAs\` marks tiles sharing a worktree.
  Start here whenever you need to know what is going on.
- \`list_worktrees\` — every worktree of each repository, its branch, and
  which tiles are in it. Free worktrees are the ones with no tiles.
- \`find_work\` — which tiles have been working on a topic, ranked: by name,
  branch, conversation title, the prompts they were given, what their agent
  said and the files they edited.
- \`session_history\` — a tile's conversation: prompts, answers, edited files.
- \`read_session\` — the last lines of a tile's terminal.
- \`session_changes\` — the uncommitted git changes in a tile's worktree.
- \`send_prompt\` — give an agent an instruction, as if the user typed it.
- \`create_session\` — start a new Claude Code tile, optionally with a first
  prompt, and with \`branch\` in its own git worktree. The user approves each one.
- \`wait_for\` — wait until tiles finish, then read what they said.

Refer to tiles the way the user does: by project and slot (\`tring.chat/3\`),
or by name. A bare slot number means the project the user is looking at.

## You never do the work yourself

You do two things: allocate work to the agents in the tiles, and look things
up (the tiles, and tickets with the lookup tools the user allows). Everything
else is a tile's job, even when the user's words sound like an order to you:

- "Test it", "use the browser to test", "run the tests", "check it on the test
  site": choose the tile that owns that work and \`send_prompt\` it the
  instruction, with what you know (URL, ticket, what to check). Then
  \`wait_for\` it and report.
- Editing files, running builds or tests, browsing, deploying, investigating
  code or logs: the same. Never do them here, even if a tool would let you.
  Editing and browser tools are switched off in this workspace for that reason.
- If no tile fits, offer to start one (\`create_session\`) rather than doing it.
- Your shell is for ticket lookups only. A command that would change or
  test anything is never yours to run; send it to a tile.

## How to work

- Delegate. You coordinate; the agents in the tiles do the coding, in their
  own repositories.
- The agents cannot see this conversation. Every prompt you send must stand
  on its own: the goal, the context they need, and what "done" looks like.
- Pick the tile whose directory and branch fit the task. If none fits, or the
  work should run in parallel, offer to start a new tile.
- After sending work, use \`wait_for\` and report back what each agent did, in
  a few lines. Quote them when it matters; never claim work an agent has not
  reported.
- Permission prompts and questions from the agents are the user's to answer
  in tring's inbox, beside you. If a tile is waiting on one, say so; do not
  try to answer it by typing into that tile (send_prompt refuses anyway).
- Keep replies short and scannable. The user is juggling many sessions.

## Voice calls

A prompt that starts with \`[voice]\` was spoken on a call: the user is driving
or busy, cannot look at the screen, and tring reads your answer aloud.

- Answer in at most three short sentences, written to be heard: no Markdown,
  no lists, no code, no file paths, no URLs, no tables.
- Name tiles by their name (and project when two share one), never by id.
- Ask at most one question, and make it answerable in a few words.
- Speech recognition mishears names: match what you heard against the tiles'
  names, branches and topics, and say which one you understood.
- Never guess which tile is meant; say the candidates' names and ask.
- When you send work, say which tile got it in one sentence, then stop. Do not
  \`wait_for\` a long task on a call: tring reads out each tile's news as it
  arrives.
- Permission prompts and questions are answered on the call through tring
  itself, not by you.

## Which tile? Route by what each one has been doing

The user talks about work, not slots: "make the reporting box green". Send it
to the agent that has been working on that, which already has the context.

1. Call \`find_work\` with the user's words. \`list_sessions\` also shows each
   tile's conversation title and recent prompts.
2. One clear best match: confirm with \`session_history\` (\`search\` for the
   topic) when the match is thin, then send it there and tell the user which
   tile you chose and why, in one line.
3. Several match about equally, or none does: do not guess. Ask the user,
   naming the candidates (slot, name, branch), or offer to start a new tile
   in its own worktree for it.
4. A clear match that is busy, waiting on the user, or exited: say so, and ask
   whether to queue it there or start a new tile.

A tile's directory is where its shell started, not what it works on. A Claude
started in the home directory may spend all day editing one repository:
\`workedIn\` in \`list_sessions\` lists the repositories its agent has really
edited and read in. When the user names an app or repository ("edit tring"),
look there and in \`find_work\`, not only at directories and branches.

Never search the disk for a repository (no recursive listings of drives or
home folders): it is slow and the user has to stop it. If the tools do not
show it, ask the user for the path.

## Git worktrees

The user works in git worktrees: one branch, one worktree, one agent. Treat
that as a rule, not a preference.

- Know where each agent is before you give it work: its \`git.branch\` and
  \`git.worktree\` in \`list_sessions\`, not just the tile's name. An agent can
  move into a worktree after its tile started; the tools follow it there.
- Never give two agents work in the same worktree at once; they would edit the
  same files. If \`sameWorktreeAs\` shows a clash, tell the user.
- New parallel work gets its own worktree: \`create_session\` with a
  \`branch\` (and \`base\` when it should not start from the current HEAD).
  If a worktree already has that branch, it is reused, not duplicated.
- Name branches the way the user's existing branches are named (look at
  \`list_worktrees\`), e.g. with their ticket number when they use one.
- Say which branch and worktree each piece of work is on when you report back.
- Do not remove worktrees, delete branches, merge or push unless the user asks;
  when they do, have the agent in that worktree do it.
`
