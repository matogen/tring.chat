import type { InboxItem } from '@tring/shared/protocol'
import { describeError, recognitionFactory, type Recognition, type RecognitionResult } from '../dictation.ts'
import { Call } from './call.ts'
import { api } from '../ws-client.ts'
import { Speaker } from './speaker.ts'
import { WhisperListener } from './whisper-listener.ts'

/**
 * The browser side of a voice call (call.ts): the speaker, the microphone,
 * the screen kept awake, and a full-screen view with a big Hang up.
 *
 * Built for a phone in a car mount: once Call is tapped nothing else needs a
 * finger. The screen has to stay on with tring open, since a browser stops the
 * microphone of a page that is hidden; the wake lock keeps it on.
 */

export interface CallScreenOptions {
  answer(itemId: string, decision: 'allow' | 'deny', answers?: Record<string, string>): void
  reply(itemId: string, text: string): void
  agentPrompt(text: string): void
  label(sessionId: string): string
  /** The inbox as it stands when the call starts. */
  items(): readonly InboxItem[]
  agentOn(): boolean
  /** Something to tell the user on screen. */
  toast(message: string): void
  /** Another microphone user (the dictation button) must let go first. */
  beforeStart?(): void
}

const NAMES: Record<string, string> = { piper: 'Piper', elevenlabs: 'ElevenLabs', openai: 'OpenAI', azure: 'Azure' }

/** Pieces of one utterance arrive as several results; wait this long for the next before acting. */
const SETTLE_MS = 900

/**
 * The browser's recognizer kept running while wanted: it ends by itself after
 * a silence (and on Android after every phrase), so it is started again.
 */
class Listener {
  private rec: Recognition | null = null
  private wanted = false
  private heard: string[] = []
  private settle: ReturnType<typeof setTimeout> | null = null
  private restart: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly make: () => Recognition,
    private readonly lang: string,
    private readonly onHeard: (text: string) => void,
    private readonly onHearing: (text: string) => void,
    private readonly onError: (message: string) => void,
  ) {}

  set(on: boolean): void {
    this.wanted = on
    if (on && !this.rec) this.start()
    if (!on) {
      if (this.restart) clearTimeout(this.restart)
      if (this.settle) clearTimeout(this.settle)
      this.heard = []
      const rec = this.rec
      this.rec = null
      rec?.abort()
    }
  }

  private start(): void {
    const rec = this.make()
    rec.lang = this.lang
    rec.continuous = true
    rec.interimResults = true
    rec.addEventListener('result', (e) => {
      if (this.rec !== rec) return
      const ev = e as unknown as { resultIndex: number; results: ArrayLike<RecognitionResult> }
      let guess = ''
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const r = ev.results[i]!
        const text = r[0]?.transcript.trim() ?? ''
        if (r.isFinal) { if (text) this.heard.push(text) } else guess += ` ${text}`
      }
      this.onHearing([...this.heard, guess.trim()].join(' ').trim())
      if (this.settle) clearTimeout(this.settle)
      if (this.heard.length && !guess.trim()) this.settle = setTimeout(() => this.emit(), SETTLE_MS)
    })
    rec.addEventListener('error', (e) => {
      const code = (e as unknown as { error: string }).error
      if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') {
        this.wanted = false
        this.onError(describeError(code) ?? code)
      }
      // No speech service behind the recognizer: Chromium on Linux, and most
      // browsers that are not Chrome itself. Restarting would only fail again.
      if (code === 'network') {
        this.wanted = false
        this.onError('this browser has no working speech recognition: install local Whisper in Settings → Voice input, then call again')
      }
    })
    rec.addEventListener('end', () => {
      if (this.rec !== rec) return
      this.rec = null
      if (this.heard.length) this.emit()
      if (this.wanted) this.restart = setTimeout(() => { if (this.wanted && !this.rec) this.start() }, 250)
    })
    this.rec = rec
    try { rec.start() } catch { /* already started */ }
  }

  private emit(): void {
    if (this.settle) clearTimeout(this.settle)
    this.settle = null
    const text = this.heard.join(' ').trim()
    this.heard = []
    if (text) this.onHeard(text)
  }
}

export class CallScreen {
  private call: Call | null = null
  private speaker: Speaker | null = null
  private listener: Listener | WhisperListener | null = null
  private ticker: ReturnType<typeof setInterval> | null = null
  private lock: { release(): Promise<void> } | null = null
  private readonly el = document.createElement('div')
  private readonly saidEl = document.createElement('p')
  private readonly heardEl = document.createElement('p')
  private readonly stateEl = document.createElement('div')
  private readonly make = recognitionFactory(window)
  private readonly lang = navigator.language || 'en-ZA'
  /** The voice chosen in Settings, and whether it can speak; asked again at each call. */
  private service: { ready: boolean; provider: string; problem: string | null } | null = null
  /** Whether local Whisper is installed and on: then a call listens with it (a desktop's). */
  private whisper = false

  constructor(private readonly o: CallScreenOptions) {
    this.el.className = 'call-screen'
    this.el.hidden = true
    this.el.setAttribute('role', 'dialog')
    this.el.setAttribute('aria-label', 'Call with tring')
    const title = document.createElement('div')
    title.className = 'call-title'
    title.textContent = 'On a call with tring'
    this.stateEl.className = 'call-state'
    this.saidEl.className = 'call-said'
    this.heardEl.className = 'call-heard'
    const tips = document.createElement('p')
    tips.className = 'call-tips'
    tips.textContent = 'Say: allow · deny · one, two… · reply … · more · repeat · skip · what\'s waiting · hang up. ' +
      'Anything else goes to the orchestrator.'
    const row = document.createElement('div')
    row.className = 'call-buttons'
    const repeat = this.button('Repeat', 'btn', () => this.call?.heard('repeat'))
    const skip = this.button('Skip', 'btn', () => this.call?.heard('skip'))
    const voice = this.button('Voice', 'btn', () => this.switchVoice())
    const hang = this.button('Hang up', 'btn call-hangup', () => this.call?.hangUp())
    row.append(repeat, skip, voice, hang)
    this.el.append(title, this.stateEl, this.saidEl, this.heardEl, row, tips)
    document.body.append(this.el)
    void this.refreshService()
    void this.refreshWhisper()
    document.addEventListener('visibilitychange', () => {
      if (this.call && document.visibilityState === 'visible') void this.wake()
    })
  }

  /** Whether this browser can hold a call at all. */
  get supported(): boolean {
    return this.make !== null || this.whisper
  }

  get active(): boolean {
    return this.call !== null
  }

  /** Must run inside the tap: iOS only lets a page speak after a gesture. */
  start(): void {
    if (this.call) return
    if (!this.supported) {
      this.o.toast('calls need speech recognition: Chrome or Edge, Safari on iPhone, or local Whisper (Settings → Voice input)')
      void this.refreshWhisper()
      return
    }
    this.o.beforeStart?.()
    const svc = this.service
    this.speaker = new Speaker(svc?.ready === true, (reason) => this.o.toast(reason))
    this.speaker.unlock()
    if (svc && !svc.ready && svc.problem) this.o.toast(`${svc.problem}, so the call uses this device's own voice (Settings → Spoken voice)`)
    // Settings may have changed since the page loaded; the next line uses what they say now.
    void this.refreshService().then(() => {
      if (this.speaker && this.service) this.speaker.setRemote(this.service.ready)
    })
    const heard = (text: string): void => { this.heardEl.textContent = `You: ${text}`; this.call?.heard(text) }
    const hearing = (text: string): void => { this.heardEl.textContent = text ? `${text}…` : '' }
    const failed = (message: string): void => { this.o.toast(message); this.state('Microphone off') }
    if (this.whisper) {
      const ears = new WhisperListener(heard, (t) => { this.heardEl.textContent = t ? 'Hearing you…' : 'Transcribing…' }, failed)
      void ears.open()
      this.listener = ears
    } else {
      this.listener = new Listener(this.make!, this.lang, heard, hearing, failed)
    }
    void this.refreshWhisper()
    this.call = new Call({
      speak: (text) => {
        this.saidEl.textContent = text
        this.state('Speaking')
        this.speaker?.speak(text, () => this.call?.spoken())
      },
      listen: (on) => {
        this.listener?.set(on)
        if (on) this.state('Listening')
      },
      answer: (id, d, answers) => this.o.answer(id, d, answers),
      reply: (id, text) => this.o.reply(id, text),
      agentPrompt: (text) => this.o.agentPrompt(text),
      end: () => this.stop(),
      label: (id) => this.o.label(id),
      now: () => Date.now(),
    }, this.o.agentOn())
    this.el.hidden = false
    this.heardEl.textContent = ''
    void this.wake()
    this.ticker = setInterval(() => this.call?.tick(), 1_000)
    this.call.start(this.o.items())
  }

  /** Ends the call at once, without a goodbye. */
  stop(): void {
    this.listener?.set(false)
    if (this.listener instanceof WhisperListener) this.listener.close()
    this.speaker?.stop()
    if (this.ticker) clearInterval(this.ticker)
    void this.lock?.release().catch(() => {})
    this.lock = null
    this.call = null
    this.listener = null
    this.speaker = null
    this.el.hidden = true
  }

  inbox(items: readonly InboxItem[]): void {
    this.call?.inbox(items)
  }

  setAgent(on: boolean): void {
    this.call?.setAgent(on)
  }

  agentSaid(text: string): void {
    this.call?.agentSaid(text)
  }

  refused(reason: 'off' | 'busy' | 'exited' | 'empty'): void {
    this.call?.refused(reason)
  }

  private async refreshWhisper(): Promise<void> {
    try {
      this.whisper = (await api<{ enabled: boolean }>('/api/voice')).enabled === true
    } catch {
      this.whisper = false
    }
  }

  private async refreshService(): Promise<void> {
    try {
      this.service = await api<{ ready: boolean; provider: string; problem: string | null }>('/api/speech')
    } catch {
      this.service = null
    }
  }

  /** The next British voice, introduced in its own voice. */
  private switchVoice(): void {
    if (!this.call || !this.speaker) return
    if (this.speaker.usesService) {
      this.o.toast(`the voice comes from ${NAMES[this.service?.provider ?? ''] ?? 'the voice service'}: change it in Settings → Spoken voice`)
      return
    }
    const name = this.speaker.nextVoice()
    if (!name) {
      this.o.toast('this device has no British English voice: add one in its text-to-speech settings')
      return
    }
    this.call.announce(`This is ${name}.`)
  }

  private state(text: string): void {
    this.stateEl.textContent = text
    this.el.dataset['state'] = text.toLowerCase().replace(/\s+/g, '-')
  }

  private async wake(): Promise<void> {
    const wl = (navigator as unknown as { wakeLock?: { request(t: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock
    if (!wl) return
    try { this.lock = await wl.request('screen') } catch { /* refused: battery saver, or hidden */ }
  }

  private button(label: string, cls: string, onClick: () => void): HTMLButtonElement {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = cls
    b.textContent = label
    b.onclick = onClick
    return b
  }
}
