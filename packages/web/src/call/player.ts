/**
 * Plays a voice service's audio (WAV from Piper, MP3 from the others) through
 * the Web Audio API: decoded from its bytes and played, with no media URL for
 * the page's security policy or the browser's media element to refuse.
 *
 * One context for the page, resumed inside a tap: browsers keep audio silent
 * until the person has touched the page.
 */

let ctx: AudioContext | null = null

function context(): AudioContext {
  ctx ??= new AudioContext()
  return ctx
}

/** Inside a tap or click, so later audio may play. */
export function unlockAudio(): void {
  const c = context()
  if (c.state === 'suspended') void c.resume().catch(() => {})
}

export interface Playing {
  /** Resolves when it has played to the end, or was stopped. */
  done: Promise<void>
  stop(): void
}

/** Decodes and plays `bytes`; rejects when they are not audio the browser can decode. */
export async function playAudio(bytes: ArrayBuffer): Promise<Playing> {
  const c = context()
  if (c.state === 'suspended') await c.resume().catch(() => {})
  const buffer = await c.decodeAudioData(bytes)
  const source = c.createBufferSource()
  source.buffer = buffer
  source.connect(c.destination)
  let finish = (): void => {}
  const done = new Promise<void>((resolve) => { finish = resolve })
  source.onended = () => finish()
  source.start()
  return {
    done,
    stop: () => {
      try { source.stop() } catch { /* already ended */ }
      finish()
    },
  }
}
