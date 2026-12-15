import type { AgentView, TeamTask } from '@tring/shared/team'
import { NO_CONVERSATION } from '../type-prompt.ts'

/**
 * An agent's errors, with a lifecycle: raised, then resolved or dismissed.
 * Errors are transient by default; only one that still stands, needs the user
 * and was left to the orchestrator for a while is shown (AgentView.error, the
 * red dot, the header's "N errors"). The rest are a line or two in Activity.
 *
 * A tool failure is never one: it is the agent's `note` (agents.ts).
 */

/** How long the orchestrator (and the stall watchdog) has to restart or resume an exited team agent before the user is shown it. */
export const ERROR_GRACE_MS = 5 * 60_000

export interface AgentError {
  /** `exited`: the tile's process ended with a non-zero code. `no-conversation`: `claude --resume` found nothing to resume. */
  kind: 'exited' | 'no-conversation'
  reason: string
}

/** What is wrong with an agent right now, before any lifecycle; null when nothing is. */
export function errorOf(a: Pick<AgentView, 'status' | 'claude' | 'error' | 'note'>): AgentError | null {
  if (a.status === 'exited') return a.error ? { kind: 'exited', reason: a.error } : null
  // A resume that came up empty, until Claude Code runs in it again or a prompt goes in.
  if (!a.claude && a.note?.startsWith(NO_CONVERSATION)) return { kind: 'no-conversation', reason: a.note }
  return null
}

/**
 * The columns an exited agent still holds up. Not blocked: a blocked task
 * waits on a decision or a handover, not on its agent, so an agent that ends
 * there (or in review or done) has simply finished.
 */
const OPEN = new Set<TeamTask['column']>(['backlog', 'in-progress'])

/**
 * Why an error no longer holds anything up, though its tile is still as it
 * was; null while it does. A team agent (a role or tasks in a workspace) whose
 * tasks have all moved on to blocked, review or done, or whose tile is parked;
 * or an exited tile whose conversation was resumed in another tile
 * (create_session with resume opens a new one). A tile outside any team
 * always may hold something up.
 */
function settledBy(a: AgentView, err: AgentError, member: boolean, tasks: readonly TeamTask[], resumed: ReadonlySet<string>): string | null {
  if (err.kind === 'exited' && resumed.has(a.sessionId)) return 'its conversation runs in another tile'
  if (!member) return null
  if (a.parked) return 'its tile is parked'
  return tasks.some((t) => a.taskIds.includes(t.id) && OPEN.has(t.column)) ? null : 'its tasks moved on'
}

interface Raised extends AgentError {
  at: number
  workspaceId: string | null
  label: string
  /** It was a team agent: one whose task was given to another still is, though it holds nothing now. */
  member: boolean
  /** Shown to the user (logged once). */
  shown: boolean
  dismissed: boolean
  /** Logged as resolved though its tile is as it was (settledBy): not logged again. */
  settled: boolean
}

export interface ErrorLine {
  workspaceId: string
  sessionId: string
  /** `agent-error` when shown to the user, `agent-recovered` when resolved or dismissed. */
  kind: 'agent-error' | 'agent-recovered'
  text: string
}

export interface ErrorTick {
  /** The views, with `error` set only where it needs the user now. */
  agents: AgentView[]
  /** Newly raised exits of team agents with open work: the orchestrator's to handle first. */
  raised: Array<{ workspaceId: string; sessionId: string; label: string; reason: string; graceMs: number }>
  /** For the workspace's Activity. */
  log: ErrorLine[]
}

/**
 * Per tile, the error it has now and what has become of it. An error clears by
 * itself when its cause does (the tile runs again, Claude Code reports in, a
 * prompt goes in, the tile is closed or restarted) or when it no longer holds
 * anything up (its tasks are in review or done, or its conversation was
 * resumed in another tile). Until it has stood for
 * `graceMs`, an exited team agent is the orchestrator's; one outside a team,
 * one whose resume found nothing, or any while the orchestrator is off, is the
 * user's at once.
 */
export class ErrorWatch {
  private readonly raised = new Map<string, Raised>()

  constructor(private readonly o: { graceMs?: number } = {}) {}

  /** `claudeIds`: each tile's Claude conversation, for an exited one resumed elsewhere. */
  update(
    now: number, agents: readonly AgentView[], tasks: readonly TeamTask[], orchestratorUp: boolean | ((workspaceId: string | null) => boolean),
    claudeIds: ReadonlyMap<string, string | null> = new Map(),
  ): ErrorTick {
    const grace = this.o.graceMs ?? ERROR_GRACE_MS
    const managed = typeof orchestratorUp === 'function' ? orchestratorUp : () => orchestratorUp
    const tick: ErrorTick = { agents: [], raised: [], log: [] }
    const live = new Set(agents.filter((a) => a.status !== 'exited').map((a) => claudeIds.get(a.sessionId)).filter((c): c is string => !!c))
    const resumed = new Set(agents.filter((a) => a.status === 'exited' && live.has(claudeIds.get(a.sessionId) ?? '')).map((a) => a.sessionId))
    const byId = new Map(agents.map((a) => [a.sessionId, a]))
    for (const [id, e] of this.raised) {
      const a = byId.get(id)
      if (a && errorOf(a)?.kind === e.kind) continue
      this.raised.delete(id)
      if (e.dismissed || e.settled || !e.workspaceId) continue
      tick.log.push({
        workspaceId: e.workspaceId, sessionId: id, kind: 'agent-recovered',
        text: `${e.label}: ${e.reason}, resolved (${a ? 'it runs again' : 'its tile was restarted or closed'})`,
      })
    }
    for (const a of agents) {
      const err = errorOf(a)
      if (!err) { tick.agents.push(a.error ? { ...a, error: null } : a); continue }
      const label = a.name ?? `slot ${a.slot}`
      const memberNow = !!a.workspaceId && (!!a.role || a.taskIds.length > 0)
      let e = this.raised.get(a.sessionId)
      const fresh = !e
      if (!e) {
        e = { ...err, at: now, workspaceId: a.workspaceId, label, member: memberNow, shown: false, dismissed: false, settled: false }
        this.raised.set(a.sessionId, e)
      }
      e.member ||= memberNow
      const member = e.member
      const settled = settledBy(a, err, member, tasks, resumed)
      const up = managed(a.workspaceId ?? e.workspaceId)
      if (fresh && err.kind === 'exited' && up && member && !settled) {
        tick.raised.push({ workspaceId: a.workspaceId!, sessionId: a.sessionId, label, reason: err.reason, graceMs: grace })
      }
      e.workspaceId = a.workspaceId ?? e.workspaceId
      if (settled && !e.settled && !e.dismissed) {
        e.settled = true
        if (e.workspaceId) tick.log.push({ workspaceId: e.workspaceId, sessionId: a.sessionId, kind: 'agent-recovered', text: `${label}: ${err.reason}, resolved (${settled})` })
      }
      const due = err.kind === 'no-conversation' || !member || !up || now - e.at >= grace
      const needs = due && !settled && !e.dismissed
      if (needs && !e.shown) {
        e.shown = true
        if (e.workspaceId) tick.log.push({ workspaceId: e.workspaceId, sessionId: a.sessionId, kind: 'agent-error', text: `${label}: ${err.reason}. It needs you: restart, resume or dismiss it.` })
      }
      tick.agents.push(needs ? { ...a, error: err.reason } : a.error ? { ...a, error: null } : a)
    }
    return tick
  }

  /** The user put the error away: not shown again until the tile has another. The line for Activity, or null when there was none. */
  dismiss(sessionId: string): ErrorLine | null {
    const e = this.raised.get(sessionId)
    if (!e || e.dismissed) return null
    e.dismissed = true
    return e.workspaceId ? { workspaceId: e.workspaceId, sessionId, kind: 'agent-recovered', text: `${e.label}: ${e.reason}, dismissed by you` } : null
  }
}
