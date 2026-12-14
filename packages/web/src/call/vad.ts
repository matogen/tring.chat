/**
 * When someone starts and stops talking, from the microphone's loudness: so
 * a call on local Whisper can send each phrase as it is finished, the way
 * the browser's recognizer does by itself.
 *
 * Pure. Fed one level (RMS) per audio frame with the frame's length. The
 * threshold follows the room's noise floor, so a car's hum or a fan does not
 * count as talking.
 */

export interface VadOptions {
  /** Loud for this long before it counts as speech (a cough or a click is shorter). */
  startMs: number
  /** Quiet for this long after speech ends the phrase. */
  endMs: number
  /** A phrase is cut here regardless, so a noisy room cannot hold it open. */
  maxMs: number
  /** Never below this, however quiet the room. */
  minLevel: number
  /** Speech is this many times louder than the noise floor. */
  ratio: number
}

export const VAD_DEFAULTS: VadOptions = { startMs: 160, endMs: 900, maxMs: 20_000, minLevel: 0.012, ratio: 3 }

export type VadEvent = 'start' | 'end' | null

export class Vad {
  private floor = 0.005
  private loudFor = 0
  private quietFor = 0
  private speakingFor = 0
  private speaking = false

  constructor(private readonly o: VadOptions = VAD_DEFAULTS) {}

  get inSpeech(): boolean {
    return this.speaking
  }

  get threshold(): number {
    return Math.max(this.o.minLevel, this.floor * this.o.ratio)
  }

  feed(level: number, ms: number): VadEvent {
    const loud = level > this.threshold
    // The floor follows quiet frames only: slowly up, quickly down.
    if (!loud) this.floor += (level - this.floor) * (level > this.floor ? 0.02 : 0.2)
    if (!this.speaking) {
      this.loudFor = loud ? this.loudFor + ms : 0
      if (this.loudFor >= this.o.startMs) {
        this.speaking = true
        this.speakingFor = this.loudFor
        this.quietFor = 0
        return 'start'
      }
      return null
    }
    this.speakingFor += ms
    this.quietFor = loud ? 0 : this.quietFor + ms
    if (this.quietFor >= this.o.endMs) {
      this.reset()
      return 'end'
    }
    if (this.speakingFor >= this.o.maxMs) {
      // Nobody talks for that long without a pause: it was the room (an engine,
      // a fan), which is now the floor to beat.
      this.floor = Math.max(this.floor, level)
      this.reset()
      return 'end'
    }
    return null
  }

  reset(): void {
    this.speaking = false
    this.loudFor = 0
    this.quietFor = 0
    this.speakingFor = 0
  }
}

export function rms(samples: Float32Array): number {
  let sum = 0
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!
  return Math.sqrt(sum / Math.max(1, samples.length))
}
