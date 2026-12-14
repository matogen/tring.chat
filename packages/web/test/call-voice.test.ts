import { describe, it, expect } from 'vitest'
import { britishVoices, nextVoice, pickVoice, voiceLabel, type VoiceInfo } from '../src/call/voice.ts'

const v = (name: string, lang: string, localService = true): VoiceInfo => ({ name, lang, localService, voiceURI: name })

const VOICES = [
  v('English (Great Britain)+espeak', 'en-GB'),
  v('Google US English', 'en-US', false),
  v('Google UK English Male', 'en-GB', false),
  v('Microsoft Sonia Online (Natural) - English (United Kingdom)', 'en-GB', false),
  v('Daniel', 'en_GB'),
  v('Karen', 'en-AU'),
]

describe('the call voice', () => {
  it('keeps only British voices, the natural-sounding ones first', () => {
    expect(britishVoices(VOICES).map((x) => x.name)).toEqual([
      'Microsoft Sonia Online (Natural) - English (United Kingdom)',
      'Google UK English Male',
      'Daniel',
      'English (Great Britain)+espeak',
    ])
  })

  it('uses the remembered voice while it is there, else the best', () => {
    expect(pickVoice(VOICES, 'Daniel')?.name).toBe('Daniel')
    expect(pickVoice(VOICES, 'gone')?.name).toMatch(/Sonia/)
    expect(pickVoice([v('Google US English', 'en-US')], null)).toBeNull()
  })

  it('steps through the British voices and wraps around', () => {
    expect(nextVoice(VOICES, 'Daniel')?.name).toMatch(/espeak/)
    expect(nextVoice(VOICES, 'English (Great Britain)+espeak')?.name).toMatch(/Sonia/)
  })

  it('names a voice the short way', () => {
    expect(voiceLabel(v('Google UK English Female', 'en-GB'))).toBe('UK English Female')
    expect(voiceLabel(v('Microsoft Sonia Online (Natural) - English (United Kingdom)', 'en-GB'))).toBe('Sonia Online')
  })
})
