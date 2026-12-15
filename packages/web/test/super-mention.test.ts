import { describe, it, expect } from 'vitest'
import { parseMentions } from '../../server/src/team/board.ts'
import { filterMentions, insertMention, mentionAt, mentionOptions } from '../src/super/mention-model.ts'
import { agent, workspace } from './super-fixtures.ts'

const w = workspace({
  id: 'w1', sessionIds: ['s1', 's2'],
  roster: [
    { id: 'm1', name: 'Maya', role: 'developer', tile: null },
    { id: 'm2', name: 'Sipho', role: 'code-reviewer', tile: null },
  ],
})
const state = {
  agents: [
    agent({ sessionId: 's2', slot: 3, name: 'review', role: 'code-reviewer', member: 'Sipho', workspaceId: 'w1' }),
    agent({ sessionId: 's1', slot: 1, name: 'dev', role: 'developer', member: 'Maya', workspaceId: 'w1' }),
    // Another workspace's agent: never offered here.
    agent({ sessionId: 's9', slot: 7, name: 'elsewhere', role: 'developer', workspaceId: 'w2' }),
  ],
}

describe('the @mention list of a comment box', () => {
  it('offers the workspace\'s members with their roles, its tiles\' slots, and the orchestrator; nobody else', () => {
    expect(mentionOptions(state, w)).toEqual([
      { handle: 'Maya', detail: 'developer' },
      { handle: 'Sipho', detail: 'code-reviewer' },
      { handle: 'slot-1', detail: 'Maya · developer' },
      { handle: 'slot-3', detail: 'Sipho · code-reviewer' },
      { handle: 'orchestrator', detail: 'the orchestrator' },
    ])
    expect(mentionOptions(state, workspace({ id: 'w3', sessionIds: [] })).map((o) => o.handle)).toEqual(['orchestrator'])
  })

  it('opens on an "@" the server would read, and not inside a word or an email address', () => {
    expect(mentionAt('@', 1)).toEqual({ start: 0, query: '' })
    expect(mentionAt('thanks @Ma', 10)).toEqual({ start: 7, query: 'Ma' })
    expect(mentionAt('see (@sl', 8)).toEqual({ start: 5, query: 'sl' })
    expect(mentionAt('mail me@example', 15)).toBeNull()
    expect(mentionAt('@Maya done', 10)).toBeNull()
    // The caret decides: what follows it is not typed yet.
    expect(mentionAt('@Maya done', 3)).toEqual({ start: 0, query: 'Ma' })
  })

  it('filters as you type, starts-with first, in any case', () => {
    const all = mentionOptions(state, w)
    expect(filterMentions(all, '').length).toBe(5)
    expect(filterMentions(all, 'm').map((o) => o.handle)).toEqual(['Maya', 'slot-1'])
    expect(filterMentions(all, 'SL').map((o) => o.handle)).toEqual(['slot-1', 'slot-3'])
    expect(filterMentions(all, 'review').map((o) => o.handle)).toEqual(['Sipho', 'slot-3'])
    expect(filterMentions(all, 'zz')).toEqual([])
  })

  it('inserts "@handle " in place of what was typed, the caret after it', () => {
    expect(insertMention('@', 1, 'Maya')).toEqual({ text: '@Maya ', caret: 6 })
    expect(insertMention('ask @si about it', 7, 'Sipho')).toEqual({ text: 'ask @Sipho about it', caret: 11 })
    // The caret in the middle of a word: the whole word is replaced.
    expect(insertMention('@orc please', 2, 'orchestrator')).toEqual({ text: '@orchestrator please', caret: 14 })
  })

  it('inserts exactly what the server parses as that mention', () => {
    for (const o of mentionOptions(state, w)) {
      const { text } = insertMention('Please look, @', 14, o.handle)
      expect(parseMentions(`${text}at the refunds.`)).toEqual([o.handle.toLowerCase()])
    }
  })
})
