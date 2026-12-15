import type { InboxItem } from '@tring/shared/protocol'
import { handBackDelay, pendingWork } from './hand-back.ts'
import { hookOutput, questionsOf, sameInput, type HookPayload, type Inbox } from './inbox.ts'

/** The slice of a Session this needs, so tests can pass a stub. */
export interface HookSession {
  id: string
  /** Marks a busy session done — the explicit signal the Stop hook always sent. */
  hook(): void
  /** Records (or, with null, forgets) the Claude conversation running here. */
  setClaude(conv: { id: string; cwd: string } | null): void
  /** The agent stopped with this message (read by the orchestrator agent). */
  said?(text: string): void
  /** A prompt was submitted, so a later Stop answers it. */
  prompted?(): void
  /** Where the agent is working now (hook `cwd`); null once it has ended. */
  agentAt?(dir: string | null): void
  /** Where its conversation is recorded (hook `transcript_path`). */
  transcriptAt?(file: string): void
  /** A tool failed with this error (PostToolUseFailure); null once a tool works or a prompt goes in. */
  failed?(error: string | null): void
  /** Its agent sent a hook, any hook: it is alive and at it (parking.ts). */
  heard?(): void
  /** Its agent stopped, leaving work in flight that wakes it again, or not (hand-back.ts pendingWork). */
  paused?(onWork: boolean): void
  /** Its Claude Code ended (not a /clear): the focus and mouse reports it turned on go off. */
  agentEnded?(): void
}

/**
 * SessionEnd reasons that mean the user ended the conversation. Anything else
 * — `other` is what a signal gives — is left alone: stopping tring or the
 * machine signals Claude too, and that is exactly the conversation a restart
 * should reopen.
 */
const USER_ENDED = new Set(['prompt_input_exit', 'logout', 'clear'])

/**
 * Events that mean the agent is at work again: a reply card still settling
 * after its Stop is not a hand-back after all (a queued prompt it picked up,
 * a Stop hook that sent it back to work).
 */
const ACTIVE = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'UserPromptSubmit'])

export interface HookRequest {
  inbox: Inbox
  session: HookSession
  event: string
  payload: HookPayload
  /** Aborts when the hook process hangs up, i.e. the prompt ended elsewhere. */
  signal: AbortSignal
  /** Called once per new permission card; may settle it through the inbox. */
  onPermission?: (item: InboxItem) => void
  /**
   * The multi-PR workflow's say on a tool call in one of its tiles: an edit
   * outside the files the PR owns, a push before its gate is clean. Null when
   * the tile is not one of the workflow's, or it has nothing to say.
   */
  gate?: (tool: string, input: Record<string, unknown>) => GateDecision | null
  /**
   * The tile is a multi-PR ticket's: the runner drives its agent from turn to
   * turn, and raises what needs the user on the ticket's own cards. So the end
   * of a turn is no "finished, waiting for you" card.
   */
  driven?: boolean
  /**
   * The tile is a Super-Orchestrator team agent's (a role or a task in a
   * workspace): the end of its turn goes to the orchestrator and the
   * workspace's activity (team.ts onHook), not to your inbox. What needs you
   * still reaches you: permission prompts, questions, request_decision.
   */
  teamAgent?: boolean
}

export interface GateDecision {
  decision: 'allow' | 'deny'
  /** Shown to the agent, so it knows what to do instead. */
  reason: string
}

/**
 * One Claude Code hook event, turned into inbox state and a reply for the hook.
 *
 * Resolves to the JSON the hook should print, or null to print nothing and
 * let Claude Code carry on as if no hook were installed. Every path that is
 * unsure lands on null: the worst case is then the prompt the user would have
 * seen without tring, never a decision nobody made.
 */
export function routeHook(req: HookRequest): Promise<Record<string, unknown> | null> {
  const { inbox, session, event, payload } = req
  const tool = payload.tool_name
  const input = payload.tool_input
  session.heard?.()

  // Every event says where the agent is, so a move into a worktree is seen on
  // its next tool call. Ending forgets it: the shell's directory is back in charge.
  if (event === 'SessionEnd') session.agentAt?.(null)
  else if (typeof payload.cwd === 'string' && payload.cwd) session.agentAt?.(payload.cwd)
  if (typeof payload.transcript_path === 'string' && payload.transcript_path) session.transcriptAt?.(payload.transcript_path)
  if (ACTIVE.has(event)) inbox.cancelReply(session.id)

  switch (event) {
    case 'PermissionRequest':
      // AskUserQuestion is carded from PreToolUse, where it can be answered.
      if (!tool || tool === 'AskUserQuestion') return Promise.resolve(null)
      return hold(req, { sessionId: session.id, kind: 'permission', tool, input: input ?? {} })

    case 'PreToolUse': {
      // The workflow first, AskUserQuestion included: a ticket's agent asks
      // through its own tools, so the question reaches the ticket's card.
      const g = tool ? req.gate?.(tool, input ?? {}) ?? null : null
      if (g || tool !== 'AskUserQuestion') {
        return Promise.resolve(g && {
          hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: g.decision, permissionDecisionReason: g.reason },
        })
      }
      const questions = questionsOf(input)
      if (!questions) return Promise.resolve(null)
      return hold(req, { sessionId: session.id, kind: 'question', tool, input: input ?? {}, questions })
    }

    // The end of a turn, which is a card only when it hands the work back to
    // you: not while background work, a Monitor or a wakeup will wake the
    // agent again (hand-back.ts), and not until it has stayed quiet a moment.
    case 'Stop': {
      session.hook()
      session.paused?.(pendingWork(payload))
      const said = payload.last_assistant_message?.trim() ?? ''
      session.said?.(said)
      if (!said) return Promise.resolve(null)
      // A ticket's agent hands back to the runner, not to you: it acts on the
      // agent's report, and reminds an agent that stopped without one.
      // A team agent's the same, to the orchestrator: a routine "done" is not yours to answer.
      if (req.driven || req.teamAgent) { inbox.cancelReply(session.id); inbox.working(session.id); return Promise.resolve(null) }
      const delay = handBackDelay(payload, said)
      // Paused, not finished: a card from an earlier hand-back is over too.
      if (delay === null) { inbox.cancelReply(session.id); inbox.working(session.id) }
      else inbox.replySoon(session.id, said, delay)
      return Promise.resolve(null)
    }

    // A subagent inside the tile finished its part; the agent carries on.
    // tring does not install this hook, but one set up by hand lands here.
    case 'SubagentStop':
      return Promise.resolve(null)

    case 'Notification':
      session.hook()
      return Promise.resolve(null)

    // New, resumed, after /clear or a compaction: whichever, it is now the
    // conversation this tile would reopen.
    case 'SessionStart':
      // A new Claude Code here: work the last one left in flight is not its.
      session.paused?.(false)
      if (payload.session_id) session.setClaude({ id: payload.session_id, cwd: payload.cwd ?? '' })
      return Promise.resolve(null)

    case 'SessionEnd':
      session.paused?.(false)
      // A /clear or a resume goes on in the same Claude Code, with its screen.
      if (payload.reason !== 'clear' && payload.reason !== 'resume') session.agentEnded?.()
      if (payload.reason && USER_ENDED.has(payload.reason)) session.setClaude(null)
      return Promise.resolve(null)

    // The user typed into this session's own terminal: whatever its cards
    // were asking has been dealt with there.
    case 'UserPromptSubmit':
      session.prompted?.()
      session.failed?.(null)
      inbox.dropSession(session.id)
      return Promise.resolve(null)

    // The tool ran (or failed), so its permission prompt is over. Matched on
    // the tool and its input, not just the session: agents run tools in
    // parallel, and another tool finishing says nothing about this one.
    case 'PostToolUse':
    case 'PostToolUseFailure':
      // A note in the Super-Orchestrator's agent view until the next tool works or prompt goes
      // in; never the tile's status: the agent is alive and carries on.
      session.failed?.(event === 'PostToolUseFailure' ? failure(tool, payload.error) : null)
      inbox.drop((i) =>
        i.sessionId === session.id && i.kind === 'permission' &&
        i.tool === tool && sameInput(i.input, input))
      return Promise.resolve(null)
  }
  return Promise.resolve(null)
}

/** A tool failure in one line, for an agent's error: the tool and its error's first line, cut short. */
function failure(tool: string | undefined, error: unknown): string {
  const first = typeof error === 'string' ? error.trim().split(/\r?\n/)[0]!.trim() : ''
  const line = first.length > 200 ? `${first.slice(0, 199)}…` : first
  return `${tool ?? 'a tool'} failed${line ? `: ${line}` : ''}`
}

function hold(
  req: HookRequest,
  fields: Omit<InboxItem, 'id' | 'createdAt'>,
): Promise<Record<string, unknown> | null> {
  const { inbox, signal, event, payload } = req
  return new Promise((resolve) => {
    let id: string | null = null
    const onAbort = (): void => { if (id) inbox.drop((i) => i.id === id) }
    const item = inbox.open(fields, (s) => {
      signal.removeEventListener('abort', onAbort)
      resolve(hookOutput(event, payload.tool_input, s))
    })
    id = item.id
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    if (item.kind === 'permission') req.onPermission?.(item)
  })
}
