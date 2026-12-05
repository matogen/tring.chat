import { describe, it, expect } from 'vitest'
import type { InboxItem } from '@tring/shared/protocol'
import { dismissText, requestDismiss, type DismissText } from '../src/dismiss.ts'

const item = (over: Partial<InboxItem>): InboxItem => ({ id: 'c1', sessionId: 's1', kind: 'reply', createdAt: 0, ...over })

describe('dismissing an orchestrator card', () => {
  const ask = () => {
    const asked: DismissText[] = []
    let yes: (() => void) | null = null
    let dismissed = 0
    return {
      asked, dismissed: () => dismissed,
      confirm: (t: DismissText, onYes: () => void) => { asked.push(t); yes = onYes },
      dismiss: () => { dismissed++ },
      sayYes: () => yes?.(),
    }
  }

  it('asks first: the card stays until the user says Dismiss, and Cancel leaves it', () => {
    const a = ask()
    requestDismiss(item({}), a.confirm, a.dismiss)
    expect(a.asked).toHaveLength(1)
    expect(a.asked[0]).toMatchObject({ title: 'Dismiss this card?', yes: 'Dismiss', body: expect.stringMatching(/^Are you sure\?/) })
    // Cancel (or closing the dialog) never calls onYes.
    expect(a.dismissed()).toBe(0)
    a.sayYes()
    expect(a.dismissed()).toBe(1)
  })

  it('says a ticket\'s card only leaves the panel: nothing approved, answered, skipped or cancelled', () => {
    for (const kind of ['workflow', 'feature'] as const) {
      const t = dismissText(item({ kind, ticketId: 't1', sessionId: '' }))
      expect(t.body).toMatch(/only takes the card off the orchestrator/)
      expect(t.body).toMatch(/Nothing is approved, answered, skipped or cancelled/)
      expect(t.body).toMatch(/blocked PR stays blocked, a plan stays unapproved/)
      expect(t.body).toMatch(/ticket's tab and in ticket_status/)
      expect(t.body).toMatch(/a new card may appear/)
    }
  })

  it('says a prompt is left in its terminal, neither allowed nor denied', () => {
    expect(dismissText(item({ kind: 'permission' })).body).toMatch(/nothing is allowed or denied: .*stays in its tile's terminal/)
    expect(dismissText(item({ kind: 'question' })).body).toMatch(/nothing is answered: .*stays in its tile's terminal/)
    expect(dismissText(item({ kind: 'reply' })).body).toMatch(/the agent is told nothing/)
  })
})
