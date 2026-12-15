import { describe, it, expect } from 'vitest'
import type { InboxItem } from '@tring/shared/protocol'
import type { SessionStatus } from '@tring/shared/status'
import { Deliverer, type DeliverySession } from '../src/team/deliver.ts'
import type { Delivery } from '../src/team/team.ts'

interface Fake extends DeliverySession {
  typed: string[]
  tracker: { status: SessionStatus; since: number }
}

function tile(id: string, slot: number, over: Partial<Fake> = {}): Fake {
  return { id, projectId: 'p1', slot, claude: { id: `c-${id}` }, tracker: { status: 'idle', since: 0 }, typed: [], agentUp: () => true, write() {}, ...over }
}

function rig() {
  let now = 10_000
  const live = new Map<string, Fake>()
  const cards: InboxItem[] = []
  const delivered: string[] = []
  let orch: Fake | null = null
  let lead: Fake | null = null
  const typedItems: Delivery[] = []
  const d = new Deliverer({
    session: (id) => live.get(id),
    at: (projectId, slot) => [...live.values()].find((s) => s.projectId === projectId && s.slot === slot),
    orchestrator: () => orch,
    lead: () => lead,
    onTyped: (x) => typedItems.push(x),
    inbox: { list: () => cards },
    onDelivered: (id) => delivered.push(id),
    type: (s, text) => (s as Fake).typed.push(text),
    now: () => now,
  })
  return {
    d, live, cards, delivered, typedItems,
    add: (s: Fake) => { live.set(s.id, s); return s },
    setOrch: (s: Fake | null) => { orch = s },
    setLead: (s: Fake | null) => { lead = s },
    later: (ms: number) => { now += ms },
  }
}

const toTile = (s: { id: string; slot: number; claude?: { id: string } | null }, text: string, extra: Partial<Delivery> = {}): Delivery => ({
  to: { kind: 'tile', sessionId: s.id, tile: { projectId: 'p1', slot: s.slot, sessionId: s.id, claude: s.claude?.id ?? null, name: null } },
  text, why: 'mention', workspaceId: 'w', taskId: null, ...extra,
})

describe('Deliverer', () => {
  it('keeps only the latest queued wake per key for a busy orchestrator', () => {
    const r = rig()
    const o = tile('orch', -1, { tracker: { status: 'busy', since: 10_000 } })
    r.setOrch(o)
    const wake = (text: string, replaces: string): Delivery => ({ to: { kind: 'orchestrator' }, text, why: 'wake', workspaceId: 'w', taskId: null, replaces })
    r.d.enqueue(wake('s1 moved T1 to review', 'agent:s1'))
    r.d.enqueue(wake('s2 finished', 'agent:s2'))
    r.d.enqueue(wake('s1 finished a turn on T1 (review)', 'agent:s1'))
    o.tracker = { status: 'idle', since: 10_000 }
    r.later(1500)
    r.d.tick(); r.d.tick(); r.d.tick()
    expect(o.typed).toEqual(['s2 finished', 's1 finished a turn on T1 (review)'])
  })

  it('types into a free Claude tile at once, first in first out, one prompt per tick', () => {
    const r = rig()
    const s = r.add(tile('s1', 0))
    r.d.enqueue(toTile(s, 'one'))
    expect(s.typed).toEqual(['one'])
    s.tracker = { status: 'busy', since: 10_000 }
    r.d.enqueue(toTile(s, 'two'))
    r.d.enqueue(toTile(s, 'three'))
    expect(s.typed).toEqual(['one'])
    s.tracker = { status: 'done', since: 10_000 }
    r.later(1500)
    r.d.tick()
    r.d.tick()
    expect(s.typed).toEqual(['one', 'two', 'three'])
  })

  it('waits while busy, without Claude Code, parked, exited, too soon after output, or with a dialog open', () => {
    const r = rig()
    const cases: Array<[string, Partial<Fake>]> = [
      ['busy', { tracker: { status: 'busy', since: 0 } }],
      ['shell', { claude: null }],
      // A remembered conversation is not a running one: a crashed Claude, a resume that never came back.
      ['crashed', { agentUp: () => false }],
      ['parked', { parked: { id: 'x' } }],
      ['exited', { tracker: { status: 'exited', since: 0 } }],
      ['fresh', { tracker: { status: 'idle', since: 9_000 } }],
    ]
    for (const [id, over] of cases) {
      const s = r.add(tile(id, cases.findIndex((c) => c[0] === id), over))
      r.d.enqueue(toTile(s, 'hi'))
      expect(s.typed, id).toEqual([])
    }
    const asking = r.add(tile('asking', 9))
    r.cards.push({ id: 'c', sessionId: 'asking', kind: 'permission', createdAt: 0 })
    r.d.enqueue(toTile(asking, 'hi'))
    expect(asking.typed).toEqual([])
    r.cards.splice(0)
    r.cards.push({ id: 'r', sessionId: 'asking', kind: 'reply', createdAt: 0 })
    r.d.tick()
    expect(asking.typed).toEqual(['hi'])
    // Quiet long enough now.
    r.later(1000)
    r.d.tick()
    expect(r.live.get('fresh')!.typed).toEqual(['hi'])
    expect(r.d.pending()).toHaveLength(5)
    expect(r.live.get('crashed')!.typed).toEqual([])
  })

  it('keeps a closed tile\'s queue until it reopens in its slot with the same conversation', () => {
    const r = rig()
    const gone = { id: 'old', slot: 3, claude: { id: 'conv-1' } }
    r.d.enqueue(toTile(gone, 'your task'))
    expect(r.d.pending()).toHaveLength(1)
    const other = r.add(tile('new-a', 3, { claude: { id: 'conv-2' } }))
    r.d.tick()
    expect(other.typed).toEqual([])
    r.live.delete('new-a')
    const back = r.add(tile('new-b', 3, { claude: { id: 'conv-1' } }))
    r.d.tick()
    expect(back.typed).toEqual(['your task'])
    expect(r.d.pending()).toEqual([])
  })

  it('types into the orchestrator agent when it runs, and reports a decision answer as delivered', () => {
    const r = rig()
    const item: Delivery = { to: { kind: 'orchestrator' }, text: 'plan approved', why: 'plan', workspaceId: 'w', taskId: null }
    r.d.enqueue(item)
    const o = tile('agent', -1)
    r.setOrch(o)
    r.d.tick()
    expect(o.typed).toEqual(['plan approved'])
    const s = r.add(tile('s1', 0))
    r.d.enqueue(toTile(s, 'answer: B', { why: 'decision', decisionId: 'd1' }))
    expect(r.delivered).toEqual(['d1'])
  })

  it('the team lead is its own queue: a wake for it never goes into the user\'s orchestrator', () => {
    const r = rig()
    const o = tile('agent', -1)
    r.setOrch(o)
    const wake: Delivery = { to: { kind: 'lead' }, text: '[tring team] W: tile0 moved T1 to review.', why: 'wake', workspaceId: 'w', taskId: null }
    r.d.enqueue(wake)
    r.d.tick()
    expect(o.typed).toEqual([])
    expect(r.d.pending()).toEqual([wake])
    const l = tile('lead', -1)
    r.setLead(l)
    r.d.tick()
    expect(l.typed).toEqual(['[tring team] W: tile0 moved T1 to review.'])
    expect(o.typed).toEqual([])
    expect(r.typedItems).toEqual([wake])
  })

  it('strips keystrokes from the text before typing it', () => {
    const r = rig()
    const s = r.add(tile('s1', 0))
    r.d.enqueue(toTile(s, 'hi\x1b[201~\x03 there'))
    expect(s.typed).toEqual(['hi there'])
  })
})

describe('Deliverer: a confirmed delivery (Bug 4)', () => {
  it('presses Enter until Claude Code takes a brief that names an image, and holds the next one until then', async () => {
    const wrote: string[] = []
    let enters = 0
    // A real tile: its UserPromptSubmit hook moves promptedAt. The first two Enters land while the image is read in.
    const s: DeliverySession & { promptedAt: number } = {
      id: 's1', projectId: 'p1', slot: 0, claude: { id: 'c-s1' }, tracker: { status: 'idle', since: 0 }, agentUp: () => true,
      promptedAt: 0, prompted() { this.promptedAt = Date.now() },
      write(d: string) { wrote.push(d); if (d === '\r' && ++enters === 3) s.promptedAt = s.promptedAt + 1 },
    }
    const d = new Deliverer({
      session: (id) => (id === 's1' ? s : undefined), at: () => s, orchestrator: () => null, inbox: { list: () => [] },
      now: () => 10_000, submitTiming: { confirmMs: 300, maxConfirmMs: 1200, tries: 5, sleep: async () => {} },
    })
    const brief = 'You are developer T1. Start from C:\\Users\\me\\.config\\tring\\uploads\\1b1ecb6f65cf9268.png.\nThen the rest of the brief.'
    d.enqueue(toTile(s, brief, { why: 'assignment' }))
    d.enqueue(toTile(s, 'a mention'))
    // The mention waits while the brief is still being submitted.
    expect(wrote.filter((w) => w.startsWith('\x1b[200~'))).toEqual([`\x1b[200~${brief}\x1b[201~`])
    await new Promise((r) => setTimeout(r, 20))
    expect(wrote.filter((w) => w === '\r').length).toBeGreaterThanOrEqual(3)
    expect(d.pending().map((x) => x.text)).toEqual([])
    expect(wrote.filter((w) => w.startsWith('\x1b[200~'))).toEqual([`\x1b[200~${brief}\x1b[201~`, '\x1b[200~a mention\x1b[201~'])
  })
})
