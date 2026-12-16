import type { InboxItem } from '@tring/shared/protocol'
import type { SessionStatus } from '@tring/shared/status'
import type { TileRef } from '@tring/shared/team'
import { cleanPrompt, submitPrompt, typeBlock, typePrompt, type SubmitTiming } from '../type-prompt.ts'
import type { Delivery, DeliveryQueue } from './team.ts'

/**
 * Mentions, assignments and decision answers, typed into the tile they are
 * for when it is next free (spec §5, Q6–Q7).
 *
 * A queue per tile, first in first out, one prompt at a time. Typed only
 * where send_prompt would type: a live Claude Code tile, not busy, with no
 * permission prompt or question open (the words would land in that dialog),
 * quiet for a moment. A tile that is closed keeps its queue, and gets it once
 * a tile reopens in its tab and slot. The orchestrator agent has a queue too.
 */

/** The slice of a Session this reads and types into. */
export interface DeliverySession {
  id: string
  projectId: string
  slot: number
  claude: { id: string } | null
  tracker: { status: SessionStatus; since: number }
  parked?: unknown
  /** Claude Code is running there now (Session.agentUp), not just remembered. */
  agentUp(): boolean
  write(data: string): void
  prompted?(): void
  /**
   * When a prompt last went in, moved again by its UserPromptSubmit hook: with
   * it, a delivery is confirmed (submitPrompt) rather than typed blind.
   */
  promptedAt?: number
}

export interface DelivererDeps {
  /** The live tile by session id. */
  session(id: string): DeliverySession | undefined
  /** The live tile in a tab and slot: the one a closed tile's queue waits for. */
  at(projectId: string, slot: number): DeliverySession | undefined
  /** The orchestrator agent's session while it runs, else null. */
  orchestrator(): DeliverySession | null
  /** The team lead's session while it runs, else null. */
  lead?(): DeliverySession | null
  /** A workspace's Workspace Orchestrator's session while it runs, else null. */
  workspaceAgent?(workspaceId: string): DeliverySession | null
  /** Something was typed into its target (Team.typed). */
  onTyped?(d: Delivery): void
  inbox: { list(): InboxItem[] }
  /** A decision's answer was typed (Team.delivered). */
  onDelivered?(decisionId: string): void
  type?(s: DeliverySession, text: string): void
  /** How a confirmed delivery waits for its submit; replaced in tests. */
  submitTiming?: Partial<SubmitTiming>
  now?(): number
  /** How long a tile must have been quiet. */
  quietMs?: number
}

/** A queue's cap: past it the oldest go. */
const MAX_QUEUED = 50

export class Deliverer implements DeliveryQueue {
  private readonly queues = new Map<string, { to: Delivery['to']; items: Delivery[] }>()
  private timer: ReturnType<typeof setInterval> | null = null
  /** Queues whose last item is still being submitted: the next waits until Claude Code took it, or gave up. */
  private readonly typing = new Set<string>()

  constructor(private readonly d: DelivererDeps) {}

  enqueue(item: Delivery): void {
    const key = keyOf(item.to)
    if (!key) return
    const q = this.queues.get(key) ?? { to: item.to, items: [] }
    if (item.replaces) q.items = q.items.filter((x) => x.replaces !== item.replaces)
    q.items.push(item)
    if (q.items.length > MAX_QUEUED) q.items.splice(0, q.items.length - MAX_QUEUED)
    this.queues.set(key, q)
    this.tick()
  }

  /** What is still waiting, per target. */
  pending(): Delivery[] {
    return [...this.queues.values()].flatMap((q) => q.items)
  }

  start(ms = 1000): void {
    this.timer ??= setInterval(() => this.tick(), ms)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Types the next item of every queue whose tile is free now. */
  tick(): void {
    for (const [key, q] of this.queues) {
      if (this.typing.has(key)) continue
      const s = this.target(q.to)
      if (!s || !this.free(s)) continue
      const item = q.items.shift()!
      if (!q.items.length) this.queues.delete(key)
      const text = cleanPrompt(item.text)
      if (!text) continue
      s.prompted?.()
      if (item.decisionId) this.d.onDelivered?.(item.decisionId)
      this.d.onTyped?.(item)
      if (this.d.type || s.promptedAt === undefined) { (this.d.type ?? typePrompt)(s, text); continue }
      // Confirmed, as create_session's first prompt is: a brief that names an image loses a lone Enter (Bug 4).
      this.typing.add(key)
      const sent = s.promptedAt
      void submitPrompt(s, text, () => (s.promptedAt ?? 0) > sent, this.d.submitTiming).then((r) => {
        if (!r.submitted) console.warn(`tring: a team ${item.why} was typed into ${key}, but Claude Code did not show it took it after ${r.enters} Enters`)
      }, () => {}).finally(() => { this.typing.delete(key); this.tick() })
    }
  }

  private target(to: Delivery['to']): DeliverySession | undefined {
    if (to.kind === 'orchestrator') return this.d.orchestrator() ?? undefined
    if (to.kind === 'lead') return this.d.lead?.() ?? undefined
    if (to.kind === 'workspace') return this.d.workspaceAgent?.(to.workspaceId) ?? undefined
    const live = to.sessionId ? this.d.session(to.sessionId) : undefined
    if (live || !to.tile) return live
    // Reopened in its slot: the same tile only if it carries on the same conversation, when both are known.
    const again = this.d.at(to.tile.projectId, to.tile.slot)
    return again && (!to.tile.claude || !again.claude || again.claude.id === to.tile.claude) ? again : undefined
  }

  /** send_prompt's rule (typeBlock), and idle and quiet: a delivery never queues behind a turn. */
  private free(s: DeliverySession): boolean {
    if (s.parked || s.tracker.status === 'busy') return false
    if (typeBlock(s, this.d.inbox.list().filter((i) => i.sessionId === s.id))) return false
    return (this.d.now ?? Date.now)() - s.tracker.since >= (this.d.quietMs ?? 1500)
  }
}

/** One queue per tab and slot (it outlives the session), or per session when the tile is unknown. */
function keyOf(to: Delivery['to']): string | null {
  if (to.kind === 'orchestrator') return 'orchestrator'
  if (to.kind === 'lead') return 'lead'
  if (to.kind === 'workspace') return `workspace:${to.workspaceId}`
  const t: TileRef | null = to.tile
  if (t) return `${t.projectId}:${t.slot}`
  return to.sessionId ? `session:${to.sessionId}` : null
}
