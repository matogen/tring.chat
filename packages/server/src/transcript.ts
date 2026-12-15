import { open, readdir, stat } from 'node:fs/promises'
import path from 'node:path'

/**
 * What a tile's Claude has been asked and has said, read from Claude Code's
 * own transcript (`~/.claude/projects/<dir>/<session>.jsonl`).
 *
 * The orchestrator agent uses it to route "change the reporting box" to the
 * tile that has been working on the reporting box: the conversation is the
 * one record of what a tile is *about* that survives a commit, a cleared
 * screen and a last message on something else. Read-only, local, and only
 * ever the transcript of a conversation a tile is running.
 */

export interface Turn {
  role: 'user' | 'assistant'
  text: string
  /** ISO time from the transcript, when it has one. */
  at: string | null
  /** Files the agent edited or wrote in this turn. */
  files?: string[]
  /** Files and directories it read or searched: where it has been working. */
  paths?: string[]
  /** Shell commands it ran, cut short: they name directories and repos too. */
  commands?: string[]
}

export interface Transcript {
  /** Claude Code's own title for the conversation (`ai-title`), newest. */
  title: string | null
  turns: Turn[]
  /** True when only the head and tail of a very long file were read. */
  partial: boolean
}

/**
 * What Claude Code itself files as a user message: slash-command echoes and
 * their output, task notifications, reminders. Only these: a person's own
 * message can start with a tag too (a paste, some HTML), and is a prompt.
 */
const SYSTEM_TAG = /^<(command-|local-command-|task-notification|system-reminder|user-prompt-submit-hook)/

export const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead'])
const SHELL_TOOLS = new Set(['Bash', 'PowerShell'])
/** Per turn, so one long turn cannot swamp the rest. */
const MAX_PER_TURN = 40
const MAX_COMMAND = 300

const addCapped = (list: string[], v: string): void => {
  if (list.length < MAX_PER_TURN && !list.includes(v)) list.push(v)
}

/** Read whole up to this; past it, the head (first prompt, title) and the tail. */
const WHOLE_BYTES = 8 << 20
const HEAD_BYTES = 512 << 10
const TAIL_BYTES = 8 << 20

/**
 * A prompt a person gave, as opposed to the things Claude Code files as user
 * messages: tool results, task notifications, slash-command echoes, injected
 * reminders. A prompt the orchestrator typed in counts — it arrives typed.
 */
function humanPrompt(j: Record<string, unknown>): string | null {
  const msg = j['message'] as { content?: unknown } | undefined
  if (j['isMeta'] || j['isSidechain']) return null
  const origin = j['origin'] as { kind?: string } | undefined
  if (origin && origin.kind !== 'human') return null
  let text: string | null = null
  if (typeof msg?.content === 'string') text = msg.content
  else if (Array.isArray(msg?.content)) {
    const blocks = msg.content as Array<{ type?: string; text?: string }>
    if (blocks.some((b) => b.type === 'tool_result')) return null
    text = blocks.filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n') || null
  }
  text = text?.trim() ?? null
  if (!text || SYSTEM_TAG.test(text)) return null
  return text
}

/** The transcript's lines, in order, into turns. Unknown lines are skipped. */
export function parseTranscript(lines: string[]): Omit<Transcript, 'partial'> {
  let title: string | null = null
  const turns: Turn[] = []
  for (const line of lines) {
    if (!line.trim()) continue
    let j: Record<string, unknown>
    try { j = JSON.parse(line) as Record<string, unknown> } catch { continue }
    const at = typeof j['timestamp'] === 'string' ? j['timestamp'] : null
    if (j['type'] === 'ai-title' && typeof j['aiTitle'] === 'string') { title = j['aiTitle']; continue }
    if (j['type'] === 'user') {
      const text = humanPrompt(j)
      if (text) turns.push({ role: 'user', text, at })
      continue
    }
    if (j['type'] !== 'assistant' || j['isSidechain']) continue
    const blocks = (j['message'] as { content?: unknown } | undefined)?.content
    if (!Array.isArray(blocks)) continue
    const texts: string[] = []
    const files: string[] = []
    const paths: string[] = []
    const commands: string[] = []
    for (const b of blocks as Array<{ type?: string; text?: string; name?: string; input?: Record<string, unknown> }>) {
      if (b.type === 'text' && b.text?.trim()) texts.push(b.text.trim())
      if (b.type !== 'tool_use' || !b.name) continue
      const input = b.input ?? {}
      if (EDIT_TOOLS.has(b.name)) {
        const f = input['file_path'] ?? input['notebook_path']
        if (typeof f === 'string') files.push(f)
      } else if (READ_TOOLS.has(b.name)) {
        const p = input['file_path'] ?? input['path'] ?? input['notebook_path']
        if (typeof p === 'string' && p) addCapped(paths, p)
      } else if (SHELL_TOOLS.has(b.name) && typeof input['command'] === 'string') {
        addCapped(commands, input['command'].slice(0, MAX_COMMAND))
      }
    }
    if (!texts.length && !files.length && !paths.length && !commands.length) continue
    // One assistant turn is many transcript lines (text, tools, more text):
    // they are folded together until the next prompt.
    let last = turns[turns.length - 1]
    if (last?.role !== 'assistant') {
      last = { role: 'assistant', text: '', at }
      turns.push(last)
    }
    if (texts.length) last.text = [last.text, ...texts].filter(Boolean).join('\n\n')
    if (files.length) last.files = [...new Set([...(last.files ?? []), ...files])]
    for (const p of paths) addCapped(last.paths ??= [], p)
    for (const c of commands) addCapped(last.commands ??= [], c)
  }
  return { title, turns }
}

/**
 * What a conversation opened with: its first prompt and the title Claude Code
 * gave it, from the head of the file only. Null before anything is in it or
 * when it cannot be read.
 */
export async function transcriptOpening(file: string): Promise<{ title: string | null; prompt: string | null } | null> {
  let size
  try { size = (await stat(file)).size } catch { return null }
  let lines: string[]
  try { lines = (await readRange(file, 0, Math.min(size, HEAD_BYTES))).split('\n') } catch { return null }
  // The line the cut lands in is dropped rather than parsed half-way.
  if (size > HEAD_BYTES) lines = lines.slice(0, -1)
  const { title, turns } = parseTranscript(lines)
  const prompt = turns.find((t) => t.role === 'user')?.text ?? null
  return title || prompt ? { title, prompt } : null
}

/** At most this much of a transcript is read past an offset: a watch looks at what was just written. */
const SINCE_MAX_BYTES = 1024 * 1024

/**
 * What a transcript has had written since byte `from` (its last
 * SINCE_MAX_BYTES at most), and its size now: a watch for a prompt reads
 * only what is new, never the megabytes before it. `from` null reads
 * nothing, for the size to start from. Null when it cannot be read.
 */
export async function transcriptSince(file: string, from: number | null): Promise<{ size: number; text: string } | null> {
  let size
  try { size = (await stat(file)).size } catch { return null }
  if (from === null || size <= from) return { size, text: '' }
  const start = Math.max(from, size - SINCE_MAX_BYTES)
  try { return { size, text: await readRange(file, start, size - start) } } catch { return null }
}

async function readRange(file: string, start: number, length: number): Promise<string> {
  const fh = await open(file, 'r')
  try {
    const buf = Buffer.alloc(length)
    const { bytesRead } = await fh.read(buf, 0, length, start)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    await fh.close()
  }
}

const cache = new Map<string, { key: string; value: Transcript }>()
const CACHE_LIMIT = 48

/** A transcript, read and parsed once per change of size or time. Null when unreadable. */
export async function readTranscript(file: string): Promise<Transcript | null> {
  let info
  try { info = await stat(file) } catch { return null }
  const key = `${info.size}:${info.mtimeMs}`
  const hit = cache.get(file)
  if (hit?.key === key) return hit.value
  let lines: string[]
  let partial = false
  try {
    if (info.size <= WHOLE_BYTES) {
      lines = (await readRange(file, 0, info.size)).split('\n')
    } else {
      // Head for the opening prompt, tail for the recent work; the line each
      // cut lands in is dropped rather than parsed half-way.
      const head = (await readRange(file, 0, HEAD_BYTES)).split('\n').slice(0, -1)
      const tail = (await readRange(file, info.size - TAIL_BYTES, TAIL_BYTES)).split('\n').slice(1)
      lines = [...head, ...tail]
      partial = true
    }
  } catch {
    return null
  }
  const value = { ...parseTranscript(lines), partial }
  cache.delete(file)
  cache.set(file, { key, value })
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!)
  return value
}

/**
 * The transcript of conversation `id`, when no hook has said where it is yet
 * (a tile restored before its next hook). Claude Code files it under a
 * directory named after the cwd; rather than re-derive that naming, look for
 * the one file with this id.
 */
export async function findTranscript(projectsDir: string, id: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null
  // A conversation's file never moves, so once found it is checked, not searched for.
  const known = located.get(id)
  if (known) {
    try { if ((await stat(known)).isFile()) return known } catch { /* gone; search again */ }
    located.delete(id)
  }
  let dirs: string[]
  try { dirs = await readdir(projectsDir) } catch { return null }
  for (const d of dirs) {
    const f = path.join(projectsDir, d, `${id}.jsonl`)
    try {
      if ((await stat(f)).isFile()) {
        located.set(id, f)
        return f
      }
    } catch { /* not here */ }
  }
  return null
}

const located = new Map<string, string>()
