import { DAEMON, TOKEN } from '../ws-client.ts'
import { playAudio, unlockAudio, type Playing } from './player.ts'
import { nextVoice, pickVoice, voiceLabel } from './voice.ts'

/**
 * A call's voice: the one chosen in Settings → Spoken voice (Piper on the
 * tring machine, or ElevenLabs, OpenAI or Azure with the user's key), played
 * as audio; and the browser's own voice whenever that one cannot speak.
 *
 * One line at a time, each with a watchdog, since neither an audio element
 * nor a speech engine can be trusted to say it finished.
 */

const VOICE_KEY = 'tring.call.voice'

function remembered(): string | null {
  try { return localStorage.getItem(VOICE_KEY) } catch { return null }
}

function remember(uri: string): void {
  try { localStorage.setItem(VOICE_KEY, uri) } catch { /* private mode: picked again next call */ }
}

/** After this many failures in a row the service is left alone for the rest of the call. */
const GIVE_UP = 2

export class Speaker {
  private playing: Playing | null = null
  private utterance: SpeechSynthesisUtterance | null = null
  private watchdog: ReturnType<typeof setTimeout> | null = null
  private voice: SpeechSynthesisVoice | null = null
  /** Each line's number; a line that was stopped must not finish late. */
  private line = 0
  private fetching: AbortController | null = null
  private failures = 0

  /**
   * `remote`: whether the service is set up and should be tried.
   * `onFallback`: the service failed; the reason, once per call.
   */
  constructor(private remote: boolean, private readonly onFallback: (reason: string) => void) {
    this.choose()
    // Chrome lists its voices only after a moment.
    window.speechSynthesis.addEventListener?.('voiceschanged', () => { if (!this.voice) this.choose() })
  }

  /** Inside the tap that starts the call. */
  unlock(): void {
    unlockAudio()
  }

  get usesService(): boolean {
    return this.remote
  }

  setRemote(on: boolean): void {
    this.remote = on
    this.failures = 0
  }

  private choose(): void {
    this.voice = pickVoice(window.speechSynthesis.getVoices(), remembered())
  }

  /** The browser voice: moves to the next British one; its name, or null when the device has none. */
  nextVoice(): string | null {
    const v = nextVoice(window.speechSynthesis.getVoices(), this.voice?.voiceURI ?? null)
    if (!v) return null
    this.voice = v
    remember(v.voiceURI)
    return voiceLabel(v)
  }

  speak(text: string, done: () => void): void {
    const line = ++this.line
    let finished = false
    const finish = (): void => {
      if (finished || line !== this.line) return
      finished = true
      this.clear()
      done()
    }
    if (this.remote) void this.fromService(text, line, finish)
    else this.fromBrowser(text, finish)
  }

  private async fromService(text: string, line: number, finish: () => void): Promise<void> {
    const ctl = new AbortController()
    this.fetching = ctl
    try {
      const res = await fetch(`${DAEMON}/api/speech/say`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}) },
        body: JSON.stringify({ text }),
        signal: AbortSignal.any ? AbortSignal.any([ctl.signal, AbortSignal.timeout(20_000)]) : ctl.signal,
      })
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string }
        throw new Error(body.error ?? `the voice service answered ${res.status}`)
      }
      const bytes = await res.arrayBuffer()
      if (line !== this.line) return
      const playing = await playAudio(bytes)
      if (line !== this.line) { playing.stop(); return }
      this.failures = 0
      this.playing = playing
      // Long enough for any line; then it is taken as said.
      this.watchdog = setTimeout(finish, 8_000 + text.length * 120)
      void playing.done.then(finish)
    } catch (err) {
      if (line !== this.line || ctl.signal.aborted) return
      if (++this.failures >= GIVE_UP) {
        this.remote = false
        this.onFallback(`${(err as Error).message}; using this device's own voice for the rest of the call`)
      }
      this.fromBrowser(text, finish)
    } finally {
      if (this.fetching === ctl) this.fetching = null
    }
  }

  private fromBrowser(text: string, finish: () => void): void {
    const u = new SpeechSynthesisUtterance(text)
    // A British voice when the device has one; otherwise at least British English.
    if (this.voice) u.voice = this.voice
    u.lang = this.voice?.lang ?? 'en-GB'
    u.rate = 1
    u.onend = finish
    u.onerror = finish
    // Held on to: Chrome drops `onend` for an utterance that was garbage collected.
    this.utterance = u
    window.speechSynthesis.speak(u)
    if (this.watchdog) clearTimeout(this.watchdog)
    this.watchdog = setTimeout(finish, 3_000 + text.length * 110)
  }

  private clear(): void {
    if (this.watchdog) clearTimeout(this.watchdog)
    this.watchdog = null
    this.utterance = null
  }

  stop(): void {
    this.line++
    this.clear()
    this.fetching?.abort()
    this.fetching = null
    this.playing?.stop()
    this.playing = null
    window.speechSynthesis.cancel()
  }
}
