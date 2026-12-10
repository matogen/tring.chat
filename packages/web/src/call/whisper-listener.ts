import { describeMicError } from '../dictation.ts'
import { encodeWav, resample, WHISPER_RATE } from '../wav.ts'
import { DAEMON, TOKEN } from '../ws-client.ts'
import { rms, Vad } from './vad.ts'

/**
 * A call's ears on local Whisper: the microphone stays open for the whole
 * call, each phrase is cut out where the talking stops (vad.ts) and sent to
 * the daemon to transcribe on this machine.
 *
 * For a desktop, where the browser's own recognizer often does not work
 * (Chromium on Linux has no speech service). The microphone is opened once,
 * inside the tap, and only listened to while the call wants it, so tring
 * never hears itself.
 */

/** Kept from just before the talking was loud enough to count, so the first word is not clipped. */
const PREROLL_MS = 300

export class WhisperListener {
  private wanted = false
  private ctx: AudioContext | null = null
  private stream: MediaStream | null = null
  private node: ScriptProcessorNode | null = null
  private readonly vad = new Vad()
  private preroll: Float32Array[] = []
  private phrase: Float32Array[] = []
  private closed = false
  /** Phrases are transcribed in order, one at a time. */
  private queue: Promise<void> = Promise.resolve()

  constructor(
    private readonly onHeard: (text: string) => void,
    private readonly onHearing: (text: string) => void,
    private readonly onError: (message: string) => void,
  ) {}

  /** Opens the microphone; must start inside the tap that starts the call. */
  async open(): Promise<void> {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
    } catch (err) {
      this.onError(describeMicError((err as DOMException).name))
      return
    }
    if (this.closed) { this.release(); return }
    try { this.ctx = new AudioContext({ sampleRate: WHISPER_RATE }) } catch { this.ctx = new AudioContext() }
    const source = this.ctx.createMediaStreamSource(this.stream)
    this.node = this.ctx.createScriptProcessor(2048, 1, 1)
    const rate = this.ctx.sampleRate
    this.node.onaudioprocess = (e) => this.frame(new Float32Array(e.inputBuffer.getChannelData(0)), rate)
    source.connect(this.node)
    this.node.connect(this.ctx.destination)
  }

  set(on: boolean): void {
    this.wanted = on
    if (!on) {
      this.vad.reset()
      this.preroll = []
      this.phrase = []
    }
  }

  close(): void {
    this.closed = true
    this.wanted = false
    this.release()
  }

  private release(): void {
    this.node?.disconnect()
    for (const t of this.stream?.getTracks() ?? []) t.stop()
    void this.ctx?.close().catch(() => {})
    this.node = null
    this.stream = null
    this.ctx = null
  }

  private frame(samples: Float32Array, rate: number): void {
    if (!this.wanted) return
    const ms = (samples.length / rate) * 1000
    const event = this.vad.feed(rms(samples), ms)
    if (event === 'start') {
      this.phrase = [...this.preroll, samples]
      this.preroll = []
      this.onHearing('…')
      return
    }
    if (this.vad.inSpeech) {
      this.phrase.push(samples)
      return
    }
    if (event === 'end') {
      this.phrase.push(samples)
      const all = concat(this.phrase)
      this.phrase = []
      this.onHearing('')
      this.send(resample(all, rate, WHISPER_RATE))
      return
    }
    this.preroll.push(samples)
    let kept = this.preroll.reduce((n, c) => n + c.length, 0)
    while (this.preroll.length > 1 && kept - this.preroll[0]!.length > (rate * PREROLL_MS) / 1000) {
      kept -= this.preroll.shift()!.length
    }
  }

  private send(samples: Float32Array): void {
    this.queue = this.queue.then(async () => {
      if (this.closed) return
      try {
        const res = await fetch(`${DAEMON}/api/voice/transcribe`, {
          method: 'POST',
          headers: { 'content-type': 'audio/wav', ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}) },
          body: encodeWav(samples),
        })
        const body = (await res.json().catch(() => ({}))) as { text?: string; error?: string }
        if (!res.ok) throw new Error(body.error ?? `transcription failed (${res.status})`)
        if (body.text && !this.closed) this.onHeard(body.text)
      } catch (err) {
        if (!this.closed) this.onError(`local Whisper: ${(err as Error).message}`)
      }
    })
  }
}

function concat(chunks: Float32Array[]): Float32Array {
  const all = new Float32Array(chunks.reduce((n, c) => n + c.length, 0))
  let at = 0
  for (const c of chunks) { all.set(c, at); at += c.length }
  return all
}
