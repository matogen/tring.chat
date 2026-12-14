import { describe, it, expect } from 'vitest'
import { rms, Vad } from '../src/call/vad.ts'

/** Feeds `ms` of one level in 100 ms frames; the events that came out. */
function run(vad: Vad, level: number, ms: number): string[] {
  const out: string[] = []
  for (let t = 0; t < ms; t += 100) {
    const e = vad.feed(level, 100)
    if (e) out.push(e)
  }
  return out
}

describe('hearing when someone talks', () => {
  it('starts on speech, ends after a pause', () => {
    const v = new Vad()
    expect(run(v, 0.003, 1000)).toEqual([])
    expect(run(v, 0.1, 1500)).toEqual(['start'])
    expect(run(v, 0.003, 500)).toEqual([])
    expect(run(v, 0.003, 500)).toEqual(['end'])
  })

  it('ignores a click or a cough', () => {
    const v = new Vad()
    run(v, 0.003, 1000)
    expect(run(v, 0.2, 100)).toEqual([])
    expect(run(v, 0.003, 2000)).toEqual([])
  })

  it('keeps a short breath inside one phrase', () => {
    const v = new Vad()
    run(v, 0.1, 500)
    expect(run(v, 0.003, 400)).toEqual([])
    expect(run(v, 0.1, 500)).toEqual([])
    expect(v.inSpeech).toBe(true)
  })

  it('learns a noisy room, so its hum is not speech', () => {
    const v = new Vad()
    expect(run(v, 0.03, 25_000)).toEqual(['start', 'end'])
    // By now the floor is the hum; only speech well above it counts.
    expect(run(v, 0.03, 3000)).toEqual([])
    expect(run(v, 0.2, 500)).toEqual(['start'])
  })

  it('cuts a phrase that goes on too long', () => {
    const v = new Vad()
    expect(run(v, 0.1, 21_000)).toEqual(['start', 'end'])
  })

  it('measures loudness', () => {
    expect(rms(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5)
  })
})
