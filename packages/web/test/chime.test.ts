import { describe, it, expect } from 'vitest'
import type { InboxItem } from '@tring/shared/protocol'
import { Chimes, COLLAPSE_MS, ticketTabs } from '../src/chime.ts'

const setup = () => {
  let rings = 0
  let now = 1_000_000
  const chimes = new Chimes(() => { rings++ }, () => now)
  return { chimes, rings: () => rings, later: (ms: number) => { now += ms } }
}
const card = (id: string, over: Partial<InboxItem> = {}): InboxItem =>
  ({ id, sessionId: 's1', kind: 'workflow', createdAt: 0, ticketId: 't1', ...over })

// CHV-9's tab is a ticket's; "general" is an ordinary project.
const tabs = ticketTabs([{ projectId: 'chv-9' }, { projectId: null }])
const finished = { status: 'done' as const, notable: true }

describe('the tring for a ticket\'s tiles', () => {
  it('knows a ticket\'s tab, and a ticket with no tab yet has none', () => {
    expect([...tabs]).toEqual(['chv-9'])
  })

  it('stays quiet when a planner, coder, reviewer or integrator on the ticket\'s tab finishes', () => {
    const { chimes, rings } = setup()
    for (let i = 0; i < 4; i++) chimes.status({ projectId: 'chv-9' }, 'busy', finished, tabs)
    expect(rings()).toBe(0)
  })

  it('rings once from the orchestrator when a card needing you arrives, however many come together', () => {
    const { chimes, rings, later } = setup()
    chimes.cards([card('t1:plan'), card('t1:comment:7'), card('q1', { kind: 'question', ticketId: undefined })])
    expect(rings()).toBe(1)
    // The rest of the same burst, in the next few messages.
    later(400); chimes.cards([card('t1:pr:2')])
    later(900); chimes.cards([card('t1:pr:3')])
    expect(rings()).toBe(1)
    // A card a while later is news again.
    later(COLLAPSE_MS); chimes.cards([card('t1:done')])
    expect(rings()).toBe(2)
  })

  it('does not ring when no card is new', () => {
    const { chimes, rings } = setup()
    chimes.cards([])
    expect(rings()).toBe(0)
  })
})

describe('the tring for an ordinary tile, as before', () => {
  it('rings when it finishes, every time, other tiles\' rings notwithstanding', () => {
    const { chimes, rings } = setup()
    chimes.status({ projectId: 'general' }, 'busy', finished, tabs)
    chimes.status({ projectId: 'general' }, 'busy', finished, tabs)
    chimes.cards([card('r1', { kind: 'reply', ticketId: undefined })])
    chimes.status({ projectId: 'general' }, 'busy', finished, tabs)
    expect(rings()).toBe(4)
  })

  it('rings only on the change to done, and only for a turn worth hearing about', () => {
    const { chimes, rings } = setup()
    chimes.status({ projectId: 'general' }, 'done', finished, tabs)
    chimes.status({ projectId: 'general' }, 'busy', { status: 'done', notable: false }, tabs)
    chimes.status({ projectId: 'general' }, 'idle', { status: 'busy', notable: true }, tabs)
    expect(rings()).toBe(0)
    // A status for a session the state has not caught up with yet still rings, as it did.
    chimes.status(undefined, undefined, finished, tabs)
    expect(rings()).toBe(1)
  })
})
