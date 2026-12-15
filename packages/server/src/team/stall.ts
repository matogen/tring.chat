import type { AgentView, TaskColumn, TeamTask, WorkspaceView } from '@tring/shared/team'
import { onUnfinishedWork } from './board.ts'

/**
 * The stall watchdog (T12): a workspace with work left must never sit still
 * without anyone knowing why. Stalled means it has a task that is not done,
 * no agent of it is at work, and nothing waits on the user (a permission
 * prompt, a question, a decision or a plan to approve). The orchestrator is
 * woken with the whole picture; if it is off, or has not moved things a while
 * after, the user gets one card.
 */

/** How long it must stay stalled before anyone is told: a turn handing over to the next is not a stall. */
export const STALL_DEBOUNCE_MS = 90_000
/** How long after waking the orchestrator a stall that has not moved becomes the user's card. */
export const STALL_ESCALATE_MS = 10 * 60_000
/** How often the watch looks again when nothing changes. */
export const STALL_CHECK_MS = 30_000
/**
 * The gaps between wakes for one board that stays stalled: an agent nudged
 * awake, replying "I am waiting on X", and idling again is the same stall, not
 * a new one to wake the orchestrator about every couple of minutes.
 */
export const STALL_REWAKE_MS = [5 * 60_000, 15 * 60_000, 45 * 60_000, 60 * 60_000]
/** How long a stall that cleared (someone took a turn) is remembered, so it carries on if it comes back. */
export const STALL_GRACE_MS = 15 * 60_000
/** The inbox card of a stalled workspace: `team-stall:<workspace id>`. */
export const STALL_CARD = 'team-stall:'

export interface Stall {
  /** One line: why nothing moves. The workspace header and the card's title. */
  reason: string
  /** The whole picture, for the orchestrator and the card. */
  detail: string
  /** What the stall is made of; a different one is news. */
  sig: string
}

/** What an agent is doing, in a word or two. */
export function agentState(a: Pick<AgentView, 'status' | 'parked' | 'waiting'> | null): string {
  if (!a) return 'no live tile'
  if (a.status === 'exited') return 'exited'
  if (a.parked) return 'parked'
  if (a.waiting) return `waiting on ${a.waiting === 'decision' ? 'a decision' : `a ${a.waiting}`}`
  return a.status === 'busy' ? 'working' : 'idle'
}

const COLUMN_WORDS: Record<TaskColumn, string> = { 'in-progress': 'In progress', review: 'In review', backlog: 'Backlog', blocked: 'Blocked', done: 'Done' }
const SHOWN: TaskColumn[] = ['in-progress', 'review', 'backlog', 'blocked']
const REVIEWER = /review/i

/**
 * Why workspace `w` is stalled, or null when it is not: all done, someone at
 * work, the user being waited on, or every open task blocked with its reason.
 * Pure; `w` is summarize()'s view (its approvals), `agents` every agent view.
 */
export function stallOf(w: WorkspaceView, allTasks: readonly TeamTask[], allAgents: readonly AgentView[]): Stall | null {
  // Only a board the orchestrator runs, once its plan is approved: a user's own
  // board, or a derived one, is worked when and as the user says.
  if (w.source !== 'team' || w.phase !== 'active') return null
  const tasks = allTasks.filter((t) => t.workspaceId === w.id).sort((a, b) => a.order - b.order)
  const open = tasks.filter((t) => t.column !== 'done')
  if (!open.length || open.every((t) => t.column === 'blocked')) return null
  if (w.approvals > 0) return null
  const agents = allAgents.filter((a) => w.sessionIds.includes(a.sessionId) || a.workspaceId === w.id)
  if (agents.some((a) => a.status === 'busy' && !a.parked)) return null

  const holder = (t: TeamTask): AgentView | null => agents.find((a) => a.taskIds.includes(t.id)) ??
    (t.assignee?.sessionId ? allAgents.find((a) => a.sessionId === t.assignee!.sessionId) ?? null : null)
  const who = (t: TeamTask): string => {
    if (!t.assignee) return 'unassigned'
    const a = holder(t)
    return `${a?.name ?? t.assignee.name ?? `slot ${t.assignee.slot}`}: ${agentState(a)}`
  }
  const keys = (xs: TeamTask[]): string => xs.map((t) => t.key).join(', ')

  const lines = [`Stalled: no agent is working and ${open.length} task${open.length === 1 ? ' is' : 's are'} not done.`]
  for (const c of SHOWN) {
    const xs = tasks.filter((t) => t.column === c)
    if (xs.length) lines.push(`- ${COLUMN_WORDS[c]}: ${xs.map((t) => `${t.key} ${t.title} (${c === 'blocked' ? t.blockedReason ?? 'no reason given' : who(t)})`).join('; ')}`)
  }

  const reasons: string[] = []
  const review = tasks.filter((t) => t.column === 'review')
  if (review.length) {
    const reviewers = agents.filter((a) => a.role && REVIEWER.test(a.role) && a.status !== 'exited')
    const where = reviewers.length ? `the reviewer (${reviewers.map((a) => `${a.name ?? `slot ${a.slot}`}: ${agentState(a)}`).join(', ')}) is not at work` : 'no code-reviewer is running'
    lines.push(`Waiting for review: ${keys(review)}; ${where}.`)
    reasons.push(`${keys(review)} in review, no reviewer at work`)
  }
  const inProgress = tasks.filter((t) => t.column === 'in-progress')
  if (inProgress.length) reasons.push(`${keys(inProgress)} in progress, assignee not working`)
  const startable = tasks.filter((t) => t.column === 'backlog' && t.assignee)
  if (startable.length) reasons.push(`${keys(startable)} assigned, not started`)
  const unassigned = tasks.filter((t) => t.column === 'backlog' && !t.assignee)
  if (unassigned.length) {
    lines.push(`Unassigned backlog: ${keys(unassigned)}.`)
    reasons.push(`${unassigned.length} unassigned in backlog`)
  }

  const held = (a: AgentView): TeamTask[] => allTasks.filter((t) => a.taskIds.includes(t.id))
  const live = agents.filter((a) => a.claude && a.status !== 'exited')
  const counted = live.filter((a) => onUnfinishedWork(held(a)))
  const finished = live.filter((a) => a.taskIds.length && !onUnfinishedWork(held(a)))
  lines.push(`Agents: ${counted.length} of ${w.maxAgents}.` +
    (finished.length ? ` Idle on finished tasks only (their places are free): ${finished.map((a) => a.name ?? `slot ${a.slot}`).join(', ')}.` : ''))
  lines.push('Assign the next backlog task, nudge an idle assignee, hand review to the code-reviewer, restart or resume an exited agent, ' +
    'or free a slot. If it waits for something legitimate, move the task to blocked with the reason, or request_decision.')

  // The board alone: an agent taking a turn to say it waits, then idling again, is no news.
  const sig = JSON.stringify(tasks.map((t) => [t.key, t.column, t.assignee?.sessionId ?? null]))
  return { reason: reasons.join('; ') || `${open.length} open, no agent working`, detail: lines.join('\n'), sig }
}

interface Seen {
  /** When this board first stalled. */
  since: number
  /** The board it is (Stall.sig): another board is another stall. */
  sig: string
  /** The latest picture, for a card kept up while it has briefly cleared. */
  last: Stall
  firstWakeAt: number | null
  wakes: number
  nextWakeAt: number
  card: boolean
  dismissed: boolean
  /** Someone took a turn and it cleared; kept a while in case it comes back. */
  clearedAt: number | null
}

export interface StallTick {
  /** Stalled past the debounce, by workspace id. */
  stalled: Map<string, Stall>
  /** Workspaces whose orchestrator should be woken now. */
  wake: string[]
  /** The user's cards now, with what each says. */
  cards: Map<string, Stall>
}

/**
 * Which stalls have lasted, and who hears of them. Clock-driven and kept per
 * workspace and board: only a board move (a task's column or assignee) is
 * news. An agent taking a turn clears a stall for that turn, but if it comes
 * back on the same board within `graceMs` it carries on where it was, so the
 * orchestrator is woken again only on the back-off (`rewakeMs`), and the user
 * gets one card, when there is no orchestrator or it let `escalateMs` pass
 * after its first wake.
 */
export class StallWatch {
  private readonly seen = new Map<string, Seen>()

  constructor(private readonly o: { debounceMs?: number; escalateMs?: number; rewakeMs?: readonly number[]; graceMs?: number } = {}) {}

  /** `orchestratorUp`: per workspace, whether an orchestrator manages it (or one answer for all). */
  update(now: number, found: ReadonlyMap<string, Stall>, orchestratorUp: boolean | ((workspaceId: string) => boolean)): StallTick {
    const managed = typeof orchestratorUp === 'function' ? orchestratorUp : () => orchestratorUp
    const debounce = this.o.debounceMs ?? STALL_DEBOUNCE_MS
    const escalate = this.o.escalateMs ?? STALL_ESCALATE_MS
    const rewake = this.o.rewakeMs ?? STALL_REWAKE_MS
    const grace = this.o.graceMs ?? STALL_GRACE_MS
    for (const [id, e] of this.seen) {
      if (found.has(id)) continue
      // Cleared before anyone was told: that turn was progress, and the next stall starts afresh.
      if (e.firstWakeAt === null && !e.card) { this.seen.delete(id); continue }
      e.clearedAt ??= now
      if (now - e.clearedAt >= grace) this.seen.delete(id)
    }
    const tick: StallTick = { stalled: new Map(), wake: [], cards: new Map() }
    for (const [id, s] of found) {
      let e = this.seen.get(id)
      // Someone moved a task: a new board, and a new stall if it still stands.
      if (!e || e.sig !== s.sig) {
        e = { since: now, sig: s.sig, last: s, firstWakeAt: null, wakes: 0, nextWakeAt: 0, card: false, dismissed: false, clearedAt: null }
        this.seen.set(id, e)
      }
      e.clearedAt = null
      e.last = s
      if (now - e.since < debounce) continue
      tick.stalled.set(id, s)
      const up = managed(id)
      if (up && now >= e.nextWakeAt) {
        tick.wake.push(id)
        e.firstWakeAt ??= now
        e.nextWakeAt = now + rewake[Math.min(e.wakes, rewake.length - 1)]!
        e.wakes++
      }
      if (!up || (e.firstWakeAt !== null && now - e.firstWakeAt >= escalate)) e.card = true
    }
    // A card stays up through a turn that clears its stall briefly, rather than going and
    // coming back as a new card; once work has gone on longer than that, it goes.
    for (const [id, e] of this.seen) {
      if (e.card && !e.dismissed && (e.clearedAt === null || now - e.clearedAt < debounce)) tick.cards.set(id, e.last)
    }
    return tick
  }

  /** The user put the card away: not shown again for this stall, only for the next. */
  dismiss(workspaceId: string): boolean {
    const e = this.seen.get(workspaceId)
    if (!e?.card || e.dismissed) return false
    e.dismissed = true
    return true
  }
}
