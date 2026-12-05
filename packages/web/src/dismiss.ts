import type { InboxItem } from '@tring/shared/protocol'

/**
 * Dismissing an orchestrator card: every card has a × (and a reply card its
 * Dismiss), and each asks first, saying what dismissing does and does not do.
 * It only takes the card off the panel. A permission prompt or question is
 * neither allowed nor denied (it stays in its tile's terminal); a ticket's
 * card approves, answers, skips and cancels nothing, and the ticket stays
 * where it is. Pure, so it is tested without a page; the panel draws it.
 */

export interface DismissText {
  title: string
  body: string
  /** The button that dismisses; the other is Cancel. */
  yes: string
}

export function dismissText(item: InboxItem): DismissText {
  const yes = 'Dismiss'
  if (item.kind === 'workflow' || item.kind === 'feature') {
    return {
      title: 'Dismiss this card?',
      body: 'Are you sure? This only takes the card off the orchestrator. Nothing is approved, answered, skipped or cancelled: ' +
        'the ticket stays exactly where it is (a blocked PR stays blocked, a plan stays unapproved), and you still see it in ' +
        'the ticket\'s tab and in ticket_status. If something new happens for it, a new card may appear.',
      yes,
    }
  }
  if (item.kind === 'permission' || item.kind === 'question') {
    return {
      title: 'Dismiss this card?',
      body: `Are you sure? The card goes away, but nothing is ${item.kind === 'permission' ? 'allowed or denied' : 'answered'}: ` +
        'the agent\'s prompt stays in its tile\'s terminal, to answer there.',
      yes,
    }
  }
  return {
    title: 'Dismiss this card?',
    body: 'Are you sure? The card goes away and the agent is told nothing: it stays where it stopped. Open its tile to carry on.',
    yes,
  }
}

/** Asks with `confirm`; only its yes dismisses. Cancel, or closing the dialog, leaves the card as it is. */
export function requestDismiss(
  item: InboxItem,
  confirm: (text: DismissText, onYes: () => void) => void,
  dismiss: () => void,
): void {
  confirm(dismissText(item), dismiss)
}
