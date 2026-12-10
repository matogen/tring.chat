/**
 * What was said on a voice call: one of tring's short answers, or words for
 * the orchestrator agent.
 *
 * Only a short utterance that is nothing but an answer counts as one. "Allow"
 * allows; "allow TENDERs to push and then deploy" is a sentence, and goes to
 * the orchestrator, because a permission must never be settled by a word
 * picked out of the middle of something else.
 */

export type Intent =
  | { kind: 'allow' | 'deny' | 'yes' | 'no' | 'repeat' | 'more' | 'skip' | 'waiting' | 'quiet' | 'hangup' | 'empty' }
  | { kind: 'option'; index: number }
  | { kind: 'reply'; text: string }
  | { kind: 'free'; text: string }

/** Lower case, punctuation gone (apostrophes kept), fillers around it dropped. */
export function normalize(text: string): string {
  let s = text.toLowerCase().replace(/[’]/g, "'").replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim()
  for (let prev = ''; prev !== s;) {
    prev = s
    s = s.replace(/^(okay|ok|hey|tring|please|um|uh|so)\s+/, '').replace(/\s+(please|thanks|thank you)$/, '')
  }
  return s
}

const NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  first: 1, second: 2, third: 3, fourth: 4, won: 1, to: 2, too: 2, for: 4,
}

const WORDS: Array<[RegExp, Intent['kind']]> = [
  [/^(allow|allow it|allow that|approve|approve it|approved)$/, 'allow'],
  [/^(deny|deny it|deny that|reject|reject it|refuse|decline|don't allow|do not allow)$/, 'deny'],
  [/^(yes|yeah|yep|yup|confirm|confirmed|correct|do it|yes allow|yes allow it)$/, 'yes'],
  [/^(no|nope|cancel|don't|do not|never mind|nevermind)$/, 'no'],
  [/^(repeat|repeat that|again|say again|say that again|come again|what was that|pardon)$/, 'repeat'],
  [/^(more|tell me more|read more|go on|the rest|read the rest|keep going)$/, 'more'],
  [/^(skip|skip it|skip that|next|next one|later)$/, 'skip'],
  [/^(what's waiting|whats waiting|what is waiting|what's new|whats new|what is new|anything new|status|what's up|whats up)$/, 'waiting'],
  [/^(stop|quiet|be quiet|shush|shut up|silence|enough)$/, 'quiet'],
  [/^(hang up|hangup|end call|end the call|goodbye|bye|bye bye)$/, 'hangup'],
]

/** `options`: the current question's labels, so saying one picks it. */
export function parseIntent(text: string, options: readonly string[] = []): Intent {
  const s = normalize(text)
  if (!s) return { kind: 'empty' }

  // An option named "Yes" or "Allow" is picked by saying it, before the words below.
  const label = options.findIndex((o) => normalize(o) === s)
  if (label >= 0) return { kind: 'option', index: label }

  for (const [re, kind] of WORDS) if (re.test(s)) return { kind } as Intent

  const n = s.match(/^(?:option|number|choice)?\s*([a-z]+|\d{1,2})$/)
  if (n) {
    const v = /^\d+$/.test(n[1]!) ? Number(n[1]) : NUMBERS[n[1]!]
    // A bare "to" or "for" is a mishearing only after "option".
    const bareHomophone = !s.includes(' ') && ['to', 'too', 'for', 'won'].includes(s)
    if (v && v >= 1 && v <= 12 && !bareHomophone) return { kind: 'option', index: v - 1 }
  }
  const reply = text.trim().match(/^(?:reply|tell (?:them|it)|answer)\b[\s:,.-]*(.+)$/i)
  if (reply?.[1]?.trim()) return { kind: 'reply', text: reply[1].trim() }

  return { kind: 'free', text: text.trim() }
}
