import type { TeamState, WorkspaceView } from '@tring/shared/team'
import { membersOf } from './agents-model.ts'

/**
 * The @mention dropdown of a comment box, without the DOM. What it inserts is
 * what the server's mention routing reads (team.ts mentioned(), board.ts
 * MENTION): "@Maya" reaches the tile running that roster member, "@slot-3"
 * the workspace's tile in slot 3, "@orchestrator" the orchestrator or the
 * team's lead. Only that workspace's own members are offered.
 */

export interface MentionOption {
  /** The word after "@", exactly as inserted. */
  handle: string
  /** What the row says beside it: a role, a tile name. */
  detail: string
}

/** The workspace's roster members, then its tiles' slots, then the orchestrator. */
export function mentionOptions(state: Pick<TeamState, 'agents'>, w: Pick<WorkspaceView, 'roster' | 'sessionIds'>): MentionOption[] {
  const out: MentionOption[] = []
  const seen = new Set<string>()
  const add = (handle: string, detail: string): void => {
    if (seen.has(handle.toLowerCase())) return
    seen.add(handle.toLowerCase())
    out.push({ handle, detail })
  }
  for (const m of w.roster ?? []) add(m.name, m.role)
  for (const a of [...membersOf(state, w)].sort((x, y) => x.slot - y.slot)) {
    add(`slot-${a.slot}`, [a.member ?? a.name, a.role].filter(Boolean).join(' · ') || `slot ${a.slot}`)
  }
  add('orchestrator', 'the orchestrator')
  return out
}

/**
 * The mention being typed at the caret: where its "@" is and what follows it,
 * or null. An "@" counts only where the server would read one: not after a
 * letter, digit, "_", "@" or "." (an email address is not a mention).
 */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const m = /(?<![\w@.])@([A-Za-z0-9_-]*)$/.exec(text.slice(0, caret))
  return m ? { start: m.index, query: m[1]! } : null
}

/** The options whose handle starts with the query first, then those that contain it; any case. */
export function filterMentions(options: readonly MentionOption[], query: string): MentionOption[] {
  const q = query.toLowerCase()
  const starts = options.filter((o) => o.handle.toLowerCase().startsWith(q))
  const has = options.filter((o) => !starts.includes(o) && (o.handle.toLowerCase().includes(q) || o.detail.toLowerCase().includes(q)))
  return [...starts, ...has]
}

/** The text with the typed mention at the caret replaced by "@handle ", and where the caret goes. */
export function insertMention(text: string, caret: number, handle: string): { text: string; caret: number } {
  const at = mentionAt(text, caret)
  const start = at ? at.start : caret
  // The rest of a word the caret was in is part of the mention being replaced.
  const end = caret + (/^[A-Za-z0-9_-]*/.exec(text.slice(caret))?.[0].length ?? 0)
  const rest = text.slice(end)
  const insert = `@${handle}${rest.startsWith(' ') ? '' : ' '}`
  return { text: text.slice(0, start) + insert + rest, caret: start + insert.length + (rest.startsWith(' ') ? 1 : 0) }
}
