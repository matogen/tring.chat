import { describe, it, expect } from 'vitest'
import type { InboxItem } from '@tring/shared/protocol'
import { Call, CONFIRM_MS, HOLD_MS, type CallPorts } from '../src/call/call.ts'

/** Ports that record everything; speech "finishes" when the test says so. */
function rig(agentOn = true) {
  let now = 1_000
  const said: string[] = []
  const log: string[] = []
  const ports: CallPorts = {
    speak: (t) => { said.push(t) },
    listen: (on) => { log.push(on ? 'listen' : 'mute') },
    answer: (id, d, answers) => { log.push(`answer ${id} ${d}${answers ? ' ' + JSON.stringify(answers) : ''}`) },
    reply: (id, t) => { log.push(`reply ${id} ${t}`) },
    agentPrompt: (t) => { log.push(`agent ${t}`) },
    end: () => { log.push('end') },
    label: (id) => ({ s1: 'TENDERs', s2: 'Die Ratel', s3: 'BAM' })[id] ?? 'a tile',
    now: () => now,
  }
  const call = new Call(ports, agentOn)
  /** Lets every queued utterance finish, as the speaker would. */
  const drain = () => { for (let i = 0; i < 20 && call.speaking; i++) call.spoken() }
  const tick = (ms: number) => { now += ms; call.tick() }
  return { call, said, log, drain, tick }
}

const perm = (id: string, sessionId: string, command: string): InboxItem =>
  ({ id, sessionId, kind: 'permission', createdAt: 0, tool: 'Bash', input: { command } })
const reply = (id: string, sessionId: string, message: string): InboxItem =>
  ({ id, sessionId, kind: 'reply', createdAt: 0, message })
const question = (id: string): InboxItem => ({
  id, sessionId: 's3', kind: 'question', createdAt: 0,
  questions: [
    { question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] },
    { question: 'Seed it?', options: [{ label: 'Yes' }, { label: 'No' }] },
  ],
})

describe('a voice call', () => {
  it('says what is waiting, asks the permission first, and holds the rest until it is answered', () => {
    const r = rig()
    r.call.start([reply('r1', 's2', 'Sent 159 members.'), perm('p1', 's1', 'git push')])
    r.drain()
    expect(r.said).toEqual(['Two things waiting.', 'TENDERs wants to run: git push. Allow or deny?'])
    expect(r.log.at(-1)).toBe('listen')

    r.call.heard('allow')
    r.drain()
    expect(r.said.at(-1)).toBe('Allow TENDERs to run git push? Say yes.')
    expect(r.log.some((l) => l.startsWith('answer'))).toBe(false)

    r.call.heard('yes')
    r.drain()
    expect(r.log).toContain('answer p1 allow')
    expect(r.said.slice(-2)).toEqual(['Allowed.', 'Die Ratel finished: Sent 159 members.'])
  })

  it('never allows without a yes in time', () => {
    const r = rig()
    r.call.start([perm('p1', 's1', 'rm -rf build')])
    r.drain()
    r.call.heard('allow')
    r.drain()
    r.tick(CONFIRM_MS + 1)
    r.drain()
    expect(r.said.at(-1)).toBe('Not allowed. It is still waiting.')
    r.call.heard('yes')
    r.drain()
    expect(r.log.some((l) => l.startsWith('answer'))).toBe(false)
  })

  it('denies at once', () => {
    const r = rig()
    r.call.start([perm('p1', 's1', 'git push')])
    r.drain()
    r.call.heard('deny')
    r.drain()
    expect(r.log).toContain('answer p1 deny')
    expect(r.said.at(-1)).toBe('Denied.')
  })

  it('sends a sentence with "allow" in it to the orchestrator, not to the card', () => {
    const r = rig()
    r.call.start([perm('p1', 's1', 'git push')])
    r.drain()
    r.call.heard('allow TENDERs to push and then deploy')
    expect(r.log).toContain('agent allow TENDERs to push and then deploy')
    expect(r.log.some((l) => l.startsWith('answer'))).toBe(false)
  })

  it('announces a new card as it arrives, and lets go of one answered elsewhere', () => {
    const r = rig()
    r.call.start([])
    r.drain()
    expect(r.said).toEqual(['Nothing is waiting.'])
    r.call.inbox([perm('p1', 's1', 'git push')])
    r.drain()
    expect(r.said.at(-1)).toBe('TENDERs wants to run: git push. Allow or deny?')
    r.call.inbox([])
    r.drain()
    expect(r.said.at(-1)).toBe('That one was answered.')
    r.call.heard('allow')
    r.drain()
    expect(r.said.at(-1)).toBe('Nothing to allow right now.')
  })

  it('moves on to the next card after a while without an answer', () => {
    const r = rig()
    r.call.start([perm('p1', 's1', 'git push'), perm('p2', 's2', 'npm publish')])
    r.drain()
    expect(r.said.at(-1)).toMatch(/^TENDERs/)
    r.tick(HOLD_MS + 1)
    r.drain()
    expect(r.said.at(-1)).toMatch(/^Die Ratel wants to run: npm publish/)
  })

  it('answers every question of a card, one at a time, by number or by name', () => {
    const r = rig()
    r.call.start([question('q1')])
    r.drain()
    expect(r.said.at(-1)).toBe('BAM asks: Which database? One: Postgres. Two: SQLite. Say a number.')
    r.call.heard('sqlite')
    r.drain()
    expect(r.said.at(-1)).toBe('Seed it? One: Yes. Two: No. Say a number.')
    r.call.heard('option one')
    r.drain()
    expect(r.log).toContain('answer q1 allow {"Which database?":"SQLite","Seed it?":"Yes"}')
    expect(r.said.at(-1)).toBe('Sent.')
  })

  it('replies to a finished tile', () => {
    const r = rig()
    r.call.start([reply('r1', 's1', 'Six questions remain. Travel first? Who goes?')])
    r.drain()
    r.call.heard('reply travel costs are separate')
    r.drain()
    expect(r.log).toContain('reply r1 travel costs are separate')
    expect(r.said.at(-1)).toBe('Sent to TENDERs.')
  })

  it('reads the rest of a long message on "more", and repeats on request', () => {
    const r = rig()
    r.call.start([reply('r1', 's1', 'One. Two. Three. Four.')])
    r.drain()
    expect(r.said.at(-1)).toBe('TENDERs finished: One. Two. Say more for the rest.')
    r.call.heard('more')
    r.drain()
    expect(r.said.at(-1)).toBe('Three. Four.')
    r.call.heard('say that again')
    r.drain()
    expect(r.said.at(-1)).toBe('Three. Four.')
  })

  it('talks to the orchestrator, reads its answer, and says when it is off or busy', () => {
    const r = rig()
    r.call.start([])
    r.drain()
    r.call.heard("what's Die Ratel doing")
    r.drain()
    expect(r.log).toContain("agent what's Die Ratel doing")
    r.call.agentSaid('**Die Ratel** is sending members. 26 of 98 done.')
    r.drain()
    expect(r.said.at(-1)).toBe('Die Ratel is sending members. 26 of 98 done.')
    r.call.refused('busy')
    r.drain()
    expect(r.said.at(-1)).toMatch(/still working/)

    const off = rig(false)
    off.call.start([])
    off.drain()
    off.call.heard('what is going on')
    off.drain()
    expect(off.log.some((l) => l.startsWith('agent'))).toBe(false)
    expect(off.said.at(-1)).toMatch(/orchestrator agent is off/)
  })

  it('stops listening while it speaks, and hangs up after saying bye', () => {
    const r = rig()
    r.call.start([])
    expect(r.log[0]).toBe('mute')
    r.drain()
    expect(r.log.at(-1)).toBe('listen')
    r.call.heard('hang up')
    expect(r.log.at(-1)).toBe('mute')
    r.drain()
    expect(r.said.at(-1)).toBe('Bye.')
    expect(r.log.at(-1)).toBe('end')
  })
})
