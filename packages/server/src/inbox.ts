import { randomUUID } from 'node:crypto'
import type { BackgroundTask, SessionCron } from './hand-back.ts'
import type {
  InboxDecision, InboxItem, InboxQuestion,
} from '@tring/shared/protocol'

/**
 * The orchestrator inbox: one card per thing an agent is waiting on.
 *
 * Permission and question cards are each tied to a hook request that is held
 * open until the card is settled — by an answer here, by the auto-answerer,
 * or by the request going away because the prompt was answered in the
 * terminal instead. That tie is the whole defence against a stale card:
 * Claude Code has no "prompt resolved" event, so the only reliable sign that
 * a prompt is over is that the hook asking about it has hung up.
 *
 * Pure apart from the id source: no HTTP, no sockets, no PTYs.
 */

export interface Settlement {
  decision: InboxDecision
  answers?: Record<string, string>
  message?: string
}

type Settle = (s: Settlement) => void

interface Entry {
  item: InboxItem
  /** Null for a reply card: nothing is waiting on it but the user. */
  settle: Settle | null
  /** Brought back from before a restart (see restore). */
  restored?: boolean
}

/** The fields a hook event carries that the inbox reads. Everything is optional. */
export interface HookPayload {
  hook_event_name?: string
  tool_name?: string
  tool_input?: Record<string, unknown>
  last_assistant_message?: string
  notification_type?: string
  message?: string
  /** UserPromptSubmit: what was typed. */
  prompt?: string
  session_id?: string
  /** Where Claude Code records the conversation; sent with every event. */
  transcript_path?: string
  cwd?: string
  /** SessionStart: startup | resume | clear | compact. */
  source?: string
  /** SessionEnd: clear | logout | prompt_input_exit | other … */
  reason?: string
  /** Stop: this Stop follows one that another Stop hook blocked. */
  stop_hook_active?: boolean
  /** Stop: background work still in flight, which will wake the agent (hand-back.ts). */
  background_tasks?: BackgroundTask[]
  /** Stop: wakeups scheduled for this session: ScheduleWakeup, CronCreate, /loop. */
  session_crons?: SessionCron[]
  /** SubagentStop: which subagent. */
  agent_id?: string
  /** PostToolUseFailure: what went wrong. */
  error?: string
}

/** Timers, so tests can run the settle delay by hand. */
export interface Timers {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}

const realTimers: Timers = {
  set: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t },
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
}

export class Inbox {
  private readonly entries = new Map<string, Entry>()
  /** Reply cards waiting out their settle delay, per session (replySoon). */
  private readonly settling = new Map<string, unknown>()
  onChange: (() => void) | null = null
  /** A new card, every kind; phone notifications start here (notifier.ts). */
  onAdded: ((item: InboxItem) => void) | null = null

  constructor(
    private readonly now: () => number = Date.now,
    private readonly newId: () => string = randomUUID,
    private readonly timers: Timers = realTimers,
  ) {}

  list(): InboxItem[] {
    return [...this.entries.values()]
      .map((e) => e.item)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  get(id: string): InboxItem | undefined {
    return this.entries.get(id)?.item
  }

  /** A card someone is waiting on. `settle` is called exactly once. */
  open(fields: Omit<InboxItem, 'id' | 'createdAt'>, settle: Settle | null): InboxItem {
    const item: InboxItem = { ...fields, id: this.newId(), createdAt: this.now() }
    this.entries.set(item.id, { item, settle })
    this.onChange?.()
    this.onAdded?.(item)
    return item
  }

  /** A finished session's last word. One per session: a newer one replaces it. */
  reply(sessionId: string, message: string): InboxItem {
    this.cancelReply(sessionId)
    this.drop((i) => i.sessionId === sessionId && i.kind === 'reply')
    return this.open({ sessionId, kind: 'reply', message }, null)
  }

  /**
   * The reply card, once the session has stayed quiet for `ms`: a hook event
   * that shows it at work first (a queued prompt, a tool call) cancels it,
   * through cancelReply or dropSession. A newer one replaces it. Not the tile
   * going busy: that is read off the screen, and a short turn that never
   * looked busy can look busy on the repaint after its Stop. A card that is
   * already showing still ends that way (working).
   */
  replySoon(sessionId: string, message: string, ms: number): void {
    this.cancelReply(sessionId)
    this.settling.set(sessionId, this.timers.set(() => {
      this.settling.delete(sessionId)
      this.reply(sessionId, message)
    }, ms))
  }

  /** The session did something, so the reply card it was settling is stale. True when there was one. */
  cancelReply(sessionId: string): boolean {
    const t = this.settling.get(sessionId)
    if (t === undefined) return false
    this.timers.clear(t)
    this.settling.delete(sessionId)
    return true
  }

  /** Sessions with a reply card waiting out its delay. */
  settlingSessions(): string[] {
    return [...this.settling.keys()]
  }

  /**
   * The multi-PR workflow's cards, made to match `items`: new ones added
   * (and announced, for phone notifications), changed ones updated in place,
   * ones no longer in `items` removed. They are derived from the tickets, so
   * this is the only way they change. Every other card is left alone.
   * `announce` false for the first sync after a restart: those were announced before it.
   */
  syncWorkflow(items: InboxItem[], announce = true): void {
    this.sync(['workflow', 'feature'], items, announce)
  }

  /** The Super-Orchestrator's decision and plan cards, kept to `items` the same way (team/team.ts). */
  syncTeam(items: InboxItem[], announce = true): void {
    this.sync(['decision', 'team'], items, announce)
  }

  private sync(kinds: InboxItem['kind'][], items: InboxItem[], announce: boolean): void {
    const want = new Map(items.map((i) => [i.id, i]))
    let changed = false
    for (const [id, e] of this.entries) {
      if (!kinds.includes(e.item.kind)) continue
      if (!want.has(id)) { this.entries.delete(id); changed = true }
    }
    const added: InboxItem[] = []
    for (const item of items) {
      const had = this.entries.get(item.id)
      if (!had) {
        const fresh = { ...item, createdAt: this.now() }
        this.entries.set(item.id, { item: fresh, settle: null })
        added.push(fresh)
        changed = true
      } else if (JSON.stringify({ ...had.item, createdAt: 0 }) !== JSON.stringify({ ...item, createdAt: 0 })) {
        had.item = { ...item, createdAt: had.item.createdAt }
        changed = true
      }
    }
    if (changed) this.onChange?.()
    if (announce) for (const item of added) this.onAdded?.(item)
  }

  /**
   * Cards saved before a restart (card-store.ts), already re-pointed at their
   * tiles' new session ids. Ids are kept. Not announced through `onAdded`:
   * whoever was to be told about them was told before the restart.
   */
  restore(items: InboxItem[]): void {
    let n = 0
    for (const item of items) {
      if (this.entries.has(item.id)) continue
      this.entries.set(item.id, { item, settle: null, restored: true })
      n++
    }
    if (n) this.onChange?.()
  }

  /**
   * The session started working, so its "finished, waiting for you" card is
   * over. Not a restored one: a tile that reopens its conversation after a
   * restart repaints the whole of it, which looks exactly like work. Those end
   * the way every card does otherwise — a prompt typed into the tile
   * (UserPromptSubmit), a newer reply, a dismissal, or the tile going away.
   */
  working(sessionId: string): number {
    return this.drop((i) => i.sessionId === sessionId && i.kind === 'reply' &&
      !this.entries.get(i.id)?.restored)
  }

  /** Settles and removes a card. False when it is already gone. */
  answer(id: string, s: Settlement): boolean {
    const entry = this.entries.get(id)
    if (!entry) return false
    this.entries.delete(id)
    entry.settle?.(s)
    this.onChange?.()
    return true
  }

  /**
   * Removes every card matching `pred`, handing each waiting hook back to the
   * terminal. Used for the hook that hung up, the session that exited, and
   * the events that prove a card is stale.
   */
  drop(pred: (item: InboxItem) => boolean): number {
    let n = 0
    for (const [id, entry] of this.entries) {
      if (!pred(entry.item)) continue
      this.entries.delete(id)
      entry.settle?.({ decision: 'terminal' })
      n++
    }
    if (n) this.onChange?.()
    return n
  }

  dropSession(sessionId: string, kind?: InboxItem['kind']): number {
    if (!kind || kind === 'reply') this.cancelReply(sessionId)
    return this.drop((i) => i.sessionId === sessionId && (!kind || i.kind === kind))
  }
}

/** AskUserQuestion's input, checked rather than trusted. */
export function questionsOf(input: unknown): InboxQuestion[] | null {
  const qs = (input as { questions?: unknown } | null)?.questions
  if (!Array.isArray(qs) || qs.length === 0) return null
  const out: InboxQuestion[] = []
  for (const q of qs as Array<Record<string, unknown>>) {
    if (typeof q?.['question'] !== 'string' || !Array.isArray(q['options'])) return null
    out.push({
      question: q['question'],
      ...(typeof q['header'] === 'string' ? { header: q['header'] } : {}),
      multiSelect: q['multiSelect'] === true,
      options: (q['options'] as Array<Record<string, unknown>>)
        .filter((o) => typeof o?.['label'] === 'string')
        .map((o) => ({
          label: o['label'] as string,
          ...(typeof o['description'] === 'string' ? { description: o['description'] } : {}),
        })),
    })
  }
  return out
}

/** Stable text for comparing two tool inputs; key order does not matter. */
export function sameInput(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): unknown =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>)
          .sort(([x], [y]) => x.localeCompare(y))
          .map(([k, w]) => [k, norm(w)]))
      : Array.isArray(v) ? v.map(norm) : v
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b))
}

/**
 * What the hook prints back to Claude Code, or null for "say nothing", which
 * lets Claude carry on to its own terminal prompt.
 *
 * Shapes are from the Claude Code hooks reference. A question is answered by
 * allowing the AskUserQuestion call with its input plus an `answers` map.
 */
export function hookOutput(
  event: string,
  input: Record<string, unknown> | undefined,
  s: Settlement,
): Record<string, unknown> | null {
  if (s.decision === 'terminal') return null
  if (event === 'PermissionRequest') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: s.decision === 'allow'
          ? { behavior: 'allow' }
          : { behavior: 'deny', message: s.message?.trim() || 'Denied from the tring inbox.' },
      },
    }
  }
  if (event === 'PreToolUse') {
    if (s.decision === 'deny') {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: s.message?.trim() || 'Declined from the tring inbox.',
        },
      }
    }
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { ...(input ?? {}), answers: s.answers ?? {} },
      },
    }
  }
  return null
}
