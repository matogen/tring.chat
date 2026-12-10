import { describe, it, expect } from 'vitest'
import type { InboxItem } from '@tring/shared/protocol'
import { plain, sentences, spokenCard, spokenAgent } from '../src/call/speech-text.ts'
import { parseIntent } from '../src/call/intents.ts'

const card = (fields: Partial<InboxItem>): InboxItem =>
  ({ id: 'c1', sessionId: 's1', kind: 'permission', createdAt: 0, ...fields })

describe('plain', () => {
  it('reads Markdown as speech: no marks, no code, no paths, no links', () => {
    expect(plain('**Done.** See `gaps.md` in /home/cobus/Source/tenders/docs/gaps.md'))
      .toBe('Done. See gaps.md in gaps.md')
    expect(plain('Fixed it:\n\n```ts\nconst a = 1\n```\n\nAll green.')).toBe('Fixed it: (code left out) All green.')
    expect(plain('Open https://github.com/matogen/tring.chat/pull/31 now')).toBe('Open a link now')
    expect(plain('1. **One** thing\n2. Another')).toBe('One thing. Another.')
    expect(plain('| a | b |\n|---|---|\n| 1 | 2 |')).toBe('(a table)')
  })
})

describe('sentences', () => {
  it('splits off the first sentences and keeps the rest for "more"', () => {
    expect(sentences('One. Two! Three? Four.', 2)).toEqual({ head: 'One. Two!', rest: 'Three? Four.' })
    expect(sentences('Only one', 2)).toEqual({ head: 'Only one', rest: '' })
  })
})

describe('spokenCard', () => {
  it('names the tile and says the command in words for a permission', () => {
    const s = spokenCard(card({ tool: 'Bash', input: { command: 'git push origin main && npm test' } }), 'TENDERs')
    expect(s.text).toBe('TENDERs wants to run: git push origin main, and then npm test. Allow or deny?')
  })

  it('reads only the start of a long command, and says so', () => {
    const long = Array.from({ length: 40 }, (_, i) => `w${i}`).join(' ')
    const s = spokenCard(card({ tool: 'Bash', input: { command: long, description: 'Clean the build' } }), 'Goby')
    expect(s.text).toMatch(/^Goby wants to run a long command \(Clean the build\), starting: w0 w1/)
    expect(s.text).toMatch(/Allow or deny\?$/)
  })

  it('says which file an edit is for, without its path', () => {
    const s = spokenCard(card({ tool: 'Edit', input: { file_path: '/a/b/ws.ts', old_string: 'x', new_string: 'y' } }), 'Tring')
    expect(s.text).toBe('Tring wants to edit ws.ts. Allow or deny?')
  })

  it('reads a question with numbered options', () => {
    const s = spokenCard(card({
      kind: 'question',
      questions: [{ question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }],
    }), 'BAM')
    expect(s.text).toBe('BAM asks: Which database? One: Postgres. Two: SQLite. Say a number.')
  })

  it('reads the start of a finished turn and keeps the rest', () => {
    const s = spokenCard(card({ kind: 'reply', message: 'Email sent. Logged in gaps.md. Six questions remain. Travel first.' }), 'TENDERs')
    expect(s.text).toBe('TENDERs finished: Email sent. Logged in gaps.md. Say more for the rest.')
    expect(s.more).toBe('Six questions remain. Travel first.')
  })

  it('sends a ticket card to the screen', () => {
    const s = spokenCard(card({ kind: 'workflow', title: 'Plan ready', ticketId: 'T-1' }), 'Goby')
    expect(s.text).toBe('Goby: Plan ready. That one needs the screen.')
  })
})

describe('spokenAgent', () => {
  it('reads up to three sentences of the orchestrator', () => {
    expect(spokenAgent('A. B. C. D.')).toEqual({ text: 'A. B. C.', more: 'D.' })
  })
})

describe('parseIntent', () => {
  const t = (s: string, options?: string[]) => parseIntent(s, options)
  it('knows the short answers, however they are said', () => {
    expect(t('Allow.')).toEqual({ kind: 'allow' })
    expect(t('okay deny it please')).toEqual({ kind: 'deny' })
    expect(t('Yes')).toEqual({ kind: 'yes' })
    expect(t('no')).toEqual({ kind: 'no' })
    expect(t('option two')).toEqual({ kind: 'option', index: 1 })
    expect(t('3')).toEqual({ kind: 'option', index: 2 })
    expect(t('sqlite', ['Postgres', 'SQLite'])).toEqual({ kind: 'option', index: 1 })
    expect(t('say that again')).toEqual({ kind: 'repeat' })
    expect(t('tell me more')).toEqual({ kind: 'more' })
    expect(t('next')).toEqual({ kind: 'skip' })
    expect(t("what's waiting?")).toEqual({ kind: 'waiting' })
    expect(t('stop')).toEqual({ kind: 'quiet' })
    expect(t('hang up')).toEqual({ kind: 'hangup' })
  })

  it('takes a reply to the current tile', () => {
    expect(t('Reply: travel costs are separate')).toEqual({ kind: 'reply', text: 'travel costs are separate' })
  })

  it('sends anything longer to the orchestrator, even with an answer word in it', () => {
    expect(t('allow TENDERs to push and then deploy')).toEqual({ kind: 'free', text: 'allow TENDERs to push and then deploy' })
    expect(t('what is Die Ratel doing')).toEqual({ kind: 'free', text: 'what is Die Ratel doing' })
    expect(t('   ')).toEqual({ kind: 'empty' })
  })
})
