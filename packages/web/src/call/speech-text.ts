import type { InboxItem, InboxQuestion } from '@tring/shared/protocol'
import { parseMarkdown, type Inline } from '../markdown.ts'

/**
 * What a voice call says out loud: cards and the orchestrator's answers,
 * turned from Markdown written for a screen into short sentences for the ear.
 *
 * Pure. Code, tables, URLs and long paths are said as what they are ("code
 * left out", "a link", the file's name) rather than spelled out character by
 * character, which is what a speech engine does with them.
 */

export interface Spoken {
  text: string
  /** What "more" reads next; empty when there is nothing left. */
  more: string
}

const URL_RE = /\bhttps?:\/\/[^\s)>\]]+/g
/** Two or more `/segment`s: a path, said as its last part. */
const PATH_RE = /(?:~|\.{1,2})?(?:\/[\w.@+-]+){2,}\/?/g

function inline(nodes: Inline[]): string {
  return nodes.map((n) => {
    if (n.t === 'text' || n.t === 'code') return n.text
    if (n.t === 'link') {
      const words = inline(n.children)
      return words === n.href ? 'a link' : words
    }
    return inline(n.children)
  }).join('')
}

const endStop = (s: string): string => (/[.!?:;]$/.test(s) ? s : `${s}.`)

/** Markdown as one line of speech. */
export function plain(md: string): string {
  const parts: string[] = []
  for (const b of parseMarkdown(md)) {
    switch (b.t) {
      case 'heading': case 'para': case 'quote':
        parts.push(inline(b.children))
        break
      case 'list':
        for (const item of b.items) parts.push(endStop(inline(item.children).trim()))
        break
      case 'code':
        parts.push('(code left out)')
        break
      case 'table':
        parts.push('(a table)')
        break
    }
  }
  return parts.join(' ')
    .replace(URL_RE, 'a link')
    .replace(PATH_RE, (p) => p.replace(/\/$/, '').split('/').pop() ?? p)
    .replace(/\s+/g, ' ')
    .trim()
}

/** The first `n` sentences, and the rest. */
export function sentences(text: string, n: number): { head: string; rest: string } {
  const all = text.trim().split(/(?<=[.!?])\s+/).filter(Boolean)
  return { head: all.slice(0, n).join(' '), rest: all.slice(n).join(' ') }
}

const NUMBER_WORDS = ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve']

/** One AskUserQuestion question, with its options numbered for the ear. */
export function spokenQuestion(q: InboxQuestion, who: string | null): string {
  const opts = q.options.slice(0, NUMBER_WORDS.length)
    .map((o, i) => `${NUMBER_WORDS[i]}: ${endStop(plain(o.label))}`).join(' ')
  return `${who ? `${who} asks: ` : ''}${endStop(plain(q.question))} ${opts} Say a number.`.replace(/\s+/g, ' ')
}

/** A shell command, with its operators said as words. */
function spokenCommand(cmd: string): string {
  return cmd
    .replace(/\s*2>&1\s*/g, ' ')
    .replace(/\s*&&\s*/g, ', and then ')
    .replace(/\s*\|\|\s*/g, ', or else ')
    .replace(/\s+\|\s+/g, ', piped to ')
    .replace(/\s*;\s*/g, ', then ')
    .replace(/\s*\n\s*/g, ', ')
    .replace(PATH_RE, (p) => p.replace(/\/$/, '').split('/').pop() ?? p)
    .replace(/\s+/g, ' ')
    .trim()
}

/** Commands up to this many words are read whole; longer ones only start. */
const COMMAND_WORDS = 25
const ASK = 'Allow or deny?'

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const base = (p: string | undefined): string => (p ? p.replace(/[\\/]$/, '').split(/[\\/]/).pop() ?? p : 'a file')

function spokenPermission(item: InboxItem, who: string): Spoken {
  const input = item.input ?? {}
  const tool = item.tool ?? 'a tool'
  switch (tool) {
    case 'Bash': {
      const cmd = spokenCommand(str(input['command']) ?? '')
      const words = cmd.split(' ')
      if (words.length <= COMMAND_WORDS) return { text: `${who} wants to run: ${cmd}. ${ASK}`, more: '' }
      const note = str(input['description'])
      return {
        text: `${who} wants to run a long command${note ? ` (${note})` : ''}, starting: ${words.slice(0, 12).join(' ')}. ${ASK}`,
        more: cmd,
      }
    }
    case 'Edit': case 'MultiEdit': case 'NotebookEdit':
      return { text: `${who} wants to edit ${base(str(input['file_path']) ?? str(input['notebook_path']))}. ${ASK}`, more: '' }
    case 'Write':
      return { text: `${who} wants to write ${base(str(input['file_path']))}. ${ASK}`, more: '' }
    case 'WebFetch': {
      let host = 'the web'
      try { host = new URL(str(input['url']) ?? '').hostname } catch { /* not a URL */ }
      return { text: `${who} wants to fetch a page from ${host}. ${ASK}`, more: '' }
    }
    case 'WebSearch':
      return { text: `${who} wants to search the web for: ${str(input['query']) ?? 'something'}. ${ASK}`, more: '' }
    case 'ExitPlanMode': {
      const { head, rest } = sentences(plain(str(input['plan']) ?? ''), 2)
      return { text: `${who} wants you to approve its plan: ${head} ${ASK}`.replace(/\s+/g, ' '), more: rest }
    }
  }
  if (tool.startsWith('mcp__')) {
    const [, server, name] = tool.split('__')
    return { text: `${who} wants to use ${(name ?? 'a tool').replace(/_/g, ' ')} from ${server ?? 'an MCP server'}. ${ASK}`, more: '' }
  }
  return { text: `${who} wants to use ${tool}. ${ASK}`, more: '' }
}

/** What a voice call says when it reads out a card. */
export function spokenCard(item: InboxItem, who: string): Spoken {
  switch (item.kind) {
    case 'permission':
      return spokenPermission(item, who)
    case 'question': {
      const q = item.questions?.[0]
      return q ? { text: spokenQuestion(q, who), more: '' } : { text: `${who} has a question on screen.`, more: '' }
    }
    case 'reply': {
      const { head, rest } = sentences(plain(item.message ?? ''), 2)
      if (item.interrupted) {
        const what = item.interrupted === 'question' ? 'asking a question' : 'asking permission'
        return { text: `${who} was ${what} when tring restarted: ${head}`.trim(), more: rest }
      }
      const text = head ? `${who} finished: ${head}` : `${who} finished.`
      return { text: rest ? `${text} Say more for the rest.` : text, more: rest }
    }
    default:
      return { text: `${who}: ${item.title ?? 'a ticket card'}. That one needs the screen.`, more: '' }
  }
}

/** The orchestrator's answer: three sentences, then "more". */
export function spokenAgent(text: string): Spoken {
  const { head, rest } = sentences(plain(text), 3)
  return { text: head, more: rest }
}

/** A permission's action in a few words, for "Allow TENDERs to …?". */
export function shortAction(item: InboxItem): string {
  const input = item.input ?? {}
  switch (item.tool) {
    case 'Bash': return `run ${spokenCommand(str(input['command']) ?? '').split(' ').slice(0, 6).join(' ')}`
    case 'Edit': case 'MultiEdit': case 'NotebookEdit':
      return `edit ${base(str(input['file_path']) ?? str(input['notebook_path']))}`
    case 'Write': return `write ${base(str(input['file_path']))}`
    case 'ExitPlanMode': return 'go ahead with its plan'
    case 'WebFetch': return 'fetch that page'
    case 'WebSearch': return 'search the web'
  }
  return 'go ahead'
}
