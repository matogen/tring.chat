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

const OPEN = new Set<TeamTask['column']>(['backlog', 'in-progress', 'blocked'])

/**
 * A team agent (a role or tasks in a workspace) whose tasks have all moved on
 * to review or done: its error holds nothing up. A tile outside any team
 * always may.
 */
function movedOn(a: AgentView, tasks: readonly TeamTask[]): boolean {
  if (!a.workspaceId || (!a.role && !a.taskIds.length)) return false
  return !tasks.some((t) => a.taskIds.includes(t.id) && OPEN.has(t.column))
}

interface Raised extends AgentError {
  at: number
  workspaceId: string | null
  label: string
  /** Shown to the user (logged once). */
  shown: boolean
  dismissed: boolean
  /** Logged as resolved because its task moved on: not logged again. */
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
 * anything up (its tasks are in review or done). Until it has stood for
 * `graceMs`, an exited team agent is the orchestrator's; one outside a team,
 * one whose resume found nothing, or any while the orchestrator is off, is the
 * user's at once.
 */
export class ErrorWatch {
  private readonly raised = new Map<string, Raised>()

  constructor(private readonly o: { graceMs?: number } = {}) {}

  update(now: number, agents: readonly AgentView[], tasks: readonly TeamTask[], orchestratorUp: boolean): ErrorTick {
    const grace = this.o.graceMs ?? ERROR_GRACE_MS
    const tick: ErrorTick = { agents: [], raised: [], log: [] }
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
      const member = !!a.workspaceId && (!!a.role || a.taskIds.length > 0)
      const settled = movedOn(a, tasks)
      let e = this.raised.get(a.sessionId)
      if (!e) {
        e = { ...err, at: now, workspaceId: a.workspaceId, label, shown: false, dismissed: false, settled: false }
        this.raised.set(a.sessionId, e)
        if (err.kind === 'exited' && orchestratorUp && member && !settled) {
          tick.raised.push({ workspaceId: a.workspaceId!, sessionId: a.sessionId, label, reason: err.reason, graceMs: grace })
        }
      }
      e.workspaceId = a.workspaceId ?? e.workspaceId
      if (settled && !e.settled && !e.dismissed) {
        e.settled = true
        if (e.workspaceId) tick.log.push({ workspaceId: e.workspaceId, sessionId: a.sessionId, kind: 'agent-recovered', text: `${label}: ${err.reason}, resolved (its tasks moved on)` })
      }
      const due = err.kind === 'no-conversation' || !member || !orchestratorUp || now - e.at >= grace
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
