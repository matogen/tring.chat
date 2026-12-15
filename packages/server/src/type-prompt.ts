import { isShellPrompt } from './shell.ts'

/**
 * A prompt typed into an agent's terminal, the way a person pasting it would.
 *
 * Sent as a bracketed paste so a multi-line prompt arrives as one prompt
 * rather than as several Enters, then Enter on its own a beat later: some
 * TUIs drop a CR that lands in the same read as the paste's end marker.
 */
export const PASTE_SETTLE_MS = 60

/**
 * The text with anything that could act as a keystroke rather than as text
 * taken out: paste markers (which would end the paste early and let the rest
 * run as keys) and control characters other than newline and tab.
 */
export function cleanPrompt(text: string): string {
  return String(text ?? '')
    .replace(/\x1b\[20[01]~/g, '')
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .trimEnd()
}

/** The slice of a tile `typeBlock` reads. */
export interface PromptTarget {
  /** The conversation it would reopen: not proof Claude Code is running. */
  claude: unknown
  tracker: { status: string }
  /** Claude Code is running there now (Session.agentUp); absent on a stub, which counts as up. */
  agentUp?(): boolean
}

/**
 * Why an agent's words must not be typed into this tile now, or null when
 * they may: they would land in a shell as a command (no Claude Code running,
 * whatever conversation the tile remembers), or in a permission prompt or
 * question as a choice. One rule for send_prompt and team deliveries alike.
 */
export function typeBlock(s: PromptTarget, cards: ReadonlyArray<{ kind: string }>): 'exited' | 'no-agent' | 'dialog' | null {
  if (s.tracker.status === 'exited') return 'exited'
  if (!s.claude || s.agentUp?.() === false) return 'no-agent'
  if (cards.some((c) => c.kind === 'permission' || c.kind === 'question')) return 'dialog'
  return null
}

/**
 * A tile whose Claude Code sleeps (Session.whenUp) is brought back first, and
 * the prompt typed once it is up: into a sleeping tile it would be lost.
 */
export function typePrompt(target: { write(data: string): void; whenUp?(type: () => void): void }, text: string): void {
  const type = (): void => {
    target.write(`\x1b[200~${text}\x1b[201~`)
    setTimeout(() => target.write('\r'), PASTE_SETTLE_MS).unref?.()
  }
  if (target.whenUp) target.whenUp(type)
  else type()
}

/**
 * A path to an image file in a prompt. Claude Code turns a pasted one into an
 * attachment ("[Image #1]"), reading the file while the paste lands, and an
 * Enter sent meanwhile is lost (GENERAL/4).
 */
const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|bmp)(?=$|[\s"'`),;:\]])/im
/** What an image attachment adds to a paste's settle. */
export const IMAGE_SETTLE_MS = 1500

export function hasImagePath(text: string): boolean {
  return IMAGE_PATH.test(text)
}

/**
 * How long to give a paste of `length` characters before its Enter: a long
 * multi-line one takes Claude Code a while, and one naming an image longer.
 */
export function pasteSettleMs(length: number, image = false): number {
  return PASTE_SETTLE_MS + Math.min(1500, Math.round(length / 20)) + (image ? IMAGE_SETTLE_MS : 0)
}

export interface SubmitTiming {
  /** How long to wait for the submit to show after the first Enter; doubled after each, up to `maxConfirmMs`. */
  confirmMs: number
  maxConfirmMs: number
  /** Enters in all, the first included. */
  tries: number
  sleep: (ms: number) => Promise<void>
}

/** Enters after 1.5, 3, 6, 8 and 8 s of no submit: about 27 s in all. */
const REAL_TIMING: SubmitTiming = {
  confirmMs: 1500, maxConfirmMs: 8000, tries: 5, sleep: (ms) => new Promise((res) => { setTimeout(res, ms).unref?.() }),
}

export interface Submitted {
  /** Claude Code showed it took the prompt (its UserPromptSubmit hook). */
  submitted: boolean
  /** Enters pressed. */
  enters: number
  /** How long it waited on them, in ms. */
  waitedMs: number
}

/**
 * typePrompt, then makes sure it was submitted: an Enter that lands while
 * Claude Code is still taking in a long paste, or reading an image it names,
 * is lost, and the prompt sits in the input box (CYPHERVIEW/4, CYPHERVIEW/9,
 * GENERAL/4). `submitted` says whether the submit showed (Claude Code's
 * UserPromptSubmit hook); until it does, Enter is sent again, backing off,
 * `tries` in all. An Enter on an empty input does nothing.
 */
export async function submitPrompt(target: { write(data: string): void }, text: string, submitted: () => boolean,
  timing: Partial<SubmitTiming> = {}): Promise<Submitted> {
  const t = { ...REAL_TIMING, ...timing }
  target.write(`\x1b[200~${text}\x1b[201~`)
  await t.sleep(pasteSettleMs(text.length, hasImagePath(text)))
  let wait = t.confirmMs
  let waitedMs = 0
  for (let enters = 1; enters <= t.tries; enters++) {
    target.write('\r')
    for (let waited = 0; waited < wait; waited += 100) {
      if (submitted()) return { submitted: true, enters, waitedMs }
      await t.sleep(100)
      waitedMs += 100
    }
    if (submitted()) return { submitted: true, enters, waitedMs }
    wait = Math.min(wait * 2, t.maxConfirmMs)
  }
  return { submitted: false, enters: t.tries, waitedMs }
}

/** What the orchestrator is told when a prompt was typed but its submit never showed. */
export function unconfirmed(r: Submitted): string {
  return `Claude Code did not show it took the prompt after ${r.enters} Enters over ${Math.round(r.waitedMs / 1000)}s: ` +
    'it may still be in its input box. read_session to see: if it is there, ask the user to press Enter in that tile ' +
    '(sending it again would paste it twice); if the input is empty, send it again.'
}

/** How a tile's lastError starts once `claude --resume` found no conversation (session.ts); team/errors.ts reads it. */
export const NO_CONVERSATION = 'claude --resume found no conversation'

/**
 * Whether `text` (a tile's screen, or its output with escapes stripped) shows
 * `claude --resume <id>` finding no conversation: Claude Code's own message,
 * naming that id, and then the shell's prompt, since a resume that failed
 * always drops back to the shell. The words alone are not enough: a resumed
 * conversation redraws its history before it reports in, and that history can
 * hold them. Spaces may arrive as cursor moves, which leave nothing once
 * escapes are stripped.
 */
export function resumeNotFound(text: string, id: string): boolean {
  const said = new RegExp(`No\\s*conversation\\s*found\\s*with\\s*session\\s*ID:?\\s*${id.replace(/[^0-9a-f-]/gi, '')}`, 'gi')
  let end = -1
  for (const m of text.matchAll(said)) end = m.index + m[0].length
  if (end < 0) return false
  const after = text.slice(end).split(/\r\n|\r|\n/).map((l) => l.trim()).filter(Boolean)
  const last = after.at(-1)
  return last !== undefined && isShellPrompt(last)
}
