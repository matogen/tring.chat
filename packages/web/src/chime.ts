import type { InboxItem, SessionStatus } from '@tring/shared/protocol'

/**
 * When the "tring" sounds (sound.ts plays it, and keeps the mute).
 *
 * A tile that finishes rings, as it always has, unless it is one of a
 * ticket's: the planner, coders, reviewers and integrator on a ticket's tab
 * finish turns all the time, and the runner, not you, acts on each. For a
 * ticket only the orchestrator rings: a card arriving that needs you (a plan
 * to approve, a question, a review comment, a PR ready, the ticket done).
 * Cards that arrive together, or within `COLLAPSE_MS` of each other, ring once.
 */

/** Cards closer together than this are one arrival: one ring. */
export const COLLAPSE_MS = 3000

/** The tabs that are a ticket's. */
export function ticketTabs(tickets: ReadonlyArray<{ projectId: string | null }>): Set<string> {
  return new Set(tickets.flatMap((t) => (t.projectId ? [t.projectId] : [])))
}

export class Chimes {
  private lastCards = -Infinity

  constructor(
    private readonly ring: () => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** A tile's status changed: a normal tile that has just finished rings; a ticket's never does. */
  status(
    session: { projectId: string } | undefined,
    was: SessionStatus | undefined,
    msg: { status: SessionStatus; notable?: boolean },
    tickets: ReadonlySet<string>,
  ): void {
    if (msg.status !== 'done' || was === 'done' || !msg.notable) return
    if (session && tickets.has(session.projectId)) return
    this.ring()
  }

  /** New orchestrator cards: one ring for the lot, and none for more arriving right after. */
  cards(fresh: readonly InboxItem[]): void {
    if (fresh.length === 0) return
    // Counted from the last ring, so a steady trickle still rings now and then.
    const now = this.now()
    if (now - this.lastCards < COLLAPSE_MS) return
    this.lastCards = now
    this.ring()
  }
}
