import type { InboxItem } from '@tring/shared/protocol'
import { parseIntent, type Intent } from './intents.ts'
import { shortAction, spokenAgent, spokenCard, spokenQuestion } from './speech-text.ts'

/**
 * A hands-free voice call with tring: the conversation, without the browser.
 *
 * It reads cards out as they arrive, takes short spoken answers itself, and
 * hands everything else to the orchestrator agent, whose answers it reads out
 * too. Pure: the speaker, the microphone, the socket and the clock are ports,
 * so every turn of a call can be tested without a browser.
 *
 * Safety rules it keeps:
 * - A permission is allowed only by "allow" and then "yes" within
 *   CONFIRM_MS; anything else leaves it waiting.
 * - Only a short utterance that is nothing but an answer is one (intents.ts).
 * - It listens only while silent, so it never hears itself over the car's
 *   speakers.
 */

export interface CallPorts {
  /** Say this; the caller calls `spoken()` when it has been said. */
  speak(text: string): void
  /** The microphone on or off. */
  listen(on: boolean): void
  answer(itemId: string, decision: 'allow' | 'deny', answers?: Record<string, string>): void
  reply(itemId: string, text: string): void
  agentPrompt(text: string): void
  /** The call is over: let go of the microphone, the speaker and the screen. */
  end(): void
  /** A tile's name, as people say it. */
  label(sessionId: string): string
  now(): number
}

/** How long a "yes" may take after "allow". */
export const CONFIRM_MS = 8_000
/** How long a card that needs an answer holds back the next one. */
export const HOLD_MS = 20_000

const COUNT = ['Nothing is', 'One thing', 'Two things', 'Three things', 'Four things', 'Five things',
  'Six things', 'Seven things', 'Eight things', 'Nine things', 'Ten things']
const countWaiting = (n: number): string => (n < COUNT.length ? `${COUNT[n]} waiting.` : `${n} things waiting.`)

const needsAnswer = (i: InboxItem | null): boolean => i?.kind === 'permission' || i?.kind === 'question'
/** Asks first, then the rest in the order they came. */
const byUrgency = (a: InboxItem, b: InboxItem): number =>
  Number(needsAnswer(b)) - Number(needsAnswer(a)) || a.createdAt - b.createdAt

const AGENT_OFF = 'The orchestrator agent is off. Switch it on in the inbox to talk to agents.'

export class Call {
  private readonly cards = new Map<string, InboxItem>()
  /** Cards not yet read out. */
  private queue: InboxItem[] = []
  /** The card last read out: what "allow", "deny", a number or "reply" is about. */
  private current: InboxItem | null = null
  /** Which of the current card's questions is being asked, and the answers so far. */
  private qIndex = 0
  private picked: Record<string, string> = {}
  private confirm: { id: string; until: number } | null = null
  private holdUntil = 0
  private lines: string[] = []
  private talking = false
  private last = ''
  private more = ''
  private ending = false
  private over = false

  constructor(private readonly p: CallPorts, private agentOn: boolean) {}

  get speaking(): boolean {
    return this.talking
  }

  /** The call connects with the inbox as it stands. */
  start(items: readonly InboxItem[]): void {
    for (const i of items) this.cards.set(i.id, i)
    this.queue = [...items].sort(byUrgency)
    this.say(countWaiting(items.length))
  }

  /** The inbox changed: read out what is new, let go of what was settled. */
  inbox(items: readonly InboxItem[]): void {
    if (this.over) return
    const now = new Map(items.map((i) => [i.id, i]))
    for (const id of this.cards.keys()) {
      if (now.has(id)) continue
      this.cards.delete(id)
      this.queue = this.queue.filter((i) => i.id !== id)
      if (this.current?.id === id) {
        if (needsAnswer(this.current)) this.say('That one was answered.')
        this.drop()
      }
    }
    for (const i of items) {
      if (this.cards.has(i.id)) continue
      this.cards.set(i.id, i)
      this.queue.push(i)
    }
    this.queue.sort(byUrgency)
    this.pump()
  }

  setAgent(on: boolean): void {
    this.agentOn = on
  }

  /** The orchestrator agent stopped and said this. */
  agentSaid(text: string): void {
    if (this.over) return
    const s = spokenAgent(text)
    if (!s.text) return
    this.more = s.more
    this.say(s.text, true)
  }

  /** The words were not sent to the orchestrator. */
  refused(reason: 'off' | 'busy' | 'exited' | 'empty'): void {
    if (this.over || reason === 'empty') return
    this.say(reason === 'busy' ? 'The orchestrator is still working on the last thing. Try again in a moment.'
      : reason === 'exited' ? 'The orchestrator has stopped. Start it again on the screen.'
      : AGENT_OFF)
  }

  /** The speaker finished the last thing it was given. */
  spoken(): void {
    this.talking = false
    if (this.lines.length) return this.flush()
    if (this.ending) {
      this.over = true
      this.p.end()
      return
    }
    this.pump()
  }

  /** Called every second or so. */
  tick(): void {
    if (this.over) return
    const now = this.p.now()
    if (this.confirm && now > this.confirm.until) {
      this.confirm = null
      this.say('Not allowed. It is still waiting.')
    }
    if (this.holdUntil && now > this.holdUntil) {
      this.holdUntil = 0
      this.pump()
    }
  }

  /** Something was heard while tring was quiet. */
  heard(text: string): void {
    if (this.over || this.ending) return
    const q = this.current?.kind === 'question' ? this.current.questions?.[this.qIndex] : undefined
    const intent = parseIntent(text, q?.options.map((o) => o.label) ?? [])

    if (this.confirm) {
      const id = this.confirm.id
      this.confirm = null
      if (intent.kind === 'yes' && this.current?.id === id) {
        this.p.answer(id, 'allow')
        this.say('Allowed.')
        this.drop()
        return this.pump()
      }
      this.say('Not allowed. It is still waiting.')
      if (intent.kind === 'no' || intent.kind === 'yes') return
    }
    this.act(intent)
  }

  /** Says something outside the conversation, such as a new voice introducing itself. */
  announce(text: string): void {
    if (this.over || this.ending) return
    this.say(text)
  }

  hangUp(): void {
    if (this.over) return
    this.lines = []
    this.ending = true
    this.say('Bye.')
  }

  private act(intent: Intent): void {
    const cur = this.current
    const who = cur ? this.p.label(cur.sessionId) : ''
    switch (intent.kind) {
      case 'empty':
        return this.pump()
      case 'allow':
        if (cur?.kind === 'permission') {
          this.confirm = { id: cur.id, until: this.p.now() + CONFIRM_MS }
          return this.say(`Allow ${who} to ${shortAction(cur)}? Say yes.`)
        }
        return this.say(cur?.kind === 'question' ? 'Say a number.' : 'Nothing to allow right now.')
      case 'deny':
        if (needsAnswer(cur)) {
          this.p.answer(cur!.id, 'deny')
          this.say(cur!.kind === 'question' ? 'Declined.' : 'Denied.')
          this.drop()
          return this.pump()
        }
        return this.say('Nothing to deny right now.')
      case 'option': {
        const q = cur?.kind === 'question' ? cur.questions?.[this.qIndex] : undefined
        if (!q) return this.free(String(intent.index + 1))
        const opt = q.options[intent.index]
        if (!opt) return this.say(`There is no option ${intent.index + 1}.`)
        this.picked[q.question] = opt.label
        this.qIndex++
        const next = cur!.questions?.[this.qIndex]
        if (next) return this.say(spokenQuestion(next, null), true)
        this.p.answer(cur!.id, 'allow', this.picked)
        this.say('Sent.')
        this.drop()
        return this.pump()
      }
      case 'reply':
        if (cur?.kind === 'reply') {
          this.p.reply(cur.id, intent.text)
          this.say(`Sent to ${who}.`)
          this.drop()
          return this.pump()
        }
        return this.free(intent.text)
      case 'repeat':
        return this.say(this.last || 'Nothing to repeat.')
      case 'more':
        if (!this.more) return this.say('That was all.')
        this.say(this.more, true)
        this.more = ''
        return
      case 'skip':
        this.drop()
        this.say('Skipped.')
        return
      case 'waiting': {
        const all = [...this.cards.values()].sort(byUrgency)
        this.drop()
        this.queue = all
        return this.say(countWaiting(all.length))
      }
      case 'quiet':
        this.lines = []
        this.queue = []
        return this.say('Okay.')
      case 'hangup':
        return this.hangUp()
      case 'yes': case 'no':
        return this.free(intent.kind)
      case 'free':
        return this.free(intent.text)
    }
  }

  /** Words for the orchestrator. */
  private free(text: string): void {
    if (!this.agentOn) return this.say(AGENT_OFF)
    this.p.agentPrompt(text)
    this.say('Asking.')
  }

  /** Done with the current card, answered or not. */
  private drop(): void {
    if (this.confirm?.id === this.current?.id) this.confirm = null
    this.current = null
    this.qIndex = 0
    this.picked = {}
    this.holdUntil = 0
  }

  /** Reads the next card, unless something is being said or waited for. */
  private pump(): void {
    if (this.over || this.ending || this.talking || this.lines.length) return
    const held = this.confirm || (this.holdUntil && needsAnswer(this.current))
    const next = held ? undefined : this.queue.shift()
    if (!next) {
      this.p.listen(true)
      return
    }
    this.drop()
    this.current = next
    this.holdUntil = needsAnswer(next) ? this.p.now() + HOLD_MS : 0
    const s = spokenCard(next, this.p.label(next.sessionId))
    this.more = s.more
    this.say(s.text, true)
  }

  private say(text: string, remember = false): void {
    if (this.over) return
    if (remember) this.last = text
    this.lines.push(text)
    if (!this.talking) this.flush()
  }

  private flush(): void {
    const text = this.lines.shift()
    if (text === undefined) return
    if (!this.talking) this.p.listen(false)
    this.talking = true
    this.p.speak(text)
  }
}
