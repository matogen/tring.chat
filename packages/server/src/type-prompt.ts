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

/** How long to give a paste of `length` characters before its Enter: a long multi-line one takes Claude Code a while. */
export function pasteSettleMs(length: number): number {
  return PASTE_SETTLE_MS + Math.min(1500, Math.round(length / 20))
}

export interface SubmitTiming {
  /** How long to wait for the submit to show after each Enter. */
  confirmMs: number
  /** Enters in all, the first included. */
  tries: number
  sleep: (ms: number) => Promise<void>
}

const REAL_TIMING: SubmitTiming = {
  confirmMs: 1500, tries: 3, sleep: (ms) => new Promise((res) => { setTimeout(res, ms).unref?.() }),
}

/**
 * typePrompt, then makes sure it was submitted: an Enter that lands while
 * Claude Code is still taking in a long paste is lost, and the prompt sits in
 * the input box (CYPHERVIEW/4, CYPHERVIEW/9). `submitted` says whether the
 * submit showed (Claude Code's UserPromptSubmit hook); until it does, Enter is
 * sent again, `tries` in all. An Enter on an empty input does nothing. Resolves
 * to whether the submit was seen.
 */
export async function submitPrompt(target: { write(data: string): void }, text: string, submitted: () => boolean,
  timing: Partial<SubmitTiming> = {}): Promise<boolean> {
  const t = { ...REAL_TIMING, ...timing }
  target.write(`\x1b[200~${text}\x1b[201~`)
  await t.sleep(pasteSettleMs(text.length))
  for (let n = 0; n < t.tries; n++) {
    target.write('\r')
    for (let waited = 0; waited < t.confirmMs; waited += 100) {
      if (submitted()) return true
      await t.sleep(100)
    }
    if (submitted()) return true
  }
  return false
}
