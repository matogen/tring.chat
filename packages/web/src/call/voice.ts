/**
 * Which of the device's voices a call speaks with: British English, and the
 * most natural-sounding one there is.
 *
 * Pure, so the choice can be tested. Browsers list their voices with names
 * only; the newer neural ones say so in the name ("Natural", "Neural",
 * "Enhanced", "Premium"), and Google's network voices ("Google UK English …")
 * sound far less robotic than the old offline engines (eSpeak and the like).
 */

export interface VoiceInfo {
  name: string
  lang: string
  localService: boolean
  voiceURI: string
}

const lang = (v: VoiceInfo): string => v.lang.replace('_', '-').toLowerCase()

/** Higher is better; below zero is not British English at all. */
export function score(v: VoiceInfo): number {
  const l = lang(v)
  if (!l.startsWith('en-gb') && !/\b(uk|british)\b/i.test(v.name)) return -1
  let s = 10
  if (/natural|neural|premium|enhanced|wavenet|studio/i.test(v.name)) s += 40
  if (/^google/i.test(v.name)) s += 25
  if (!v.localService) s += 10
  if (/espeak|compact|robot/i.test(v.name)) s -= 30
  // Still British, so still a choice: only last.
  return Math.max(0, s)
}

/** The British voices, best first. */
export function britishVoices<V extends VoiceInfo>(voices: readonly V[]): V[] {
  return voices.map((v) => ({ v, s: score(v) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s || a.v.name.localeCompare(b.v.name))
    .map((x) => x.v)
}

/** The voice to use: the remembered one if it is still there, else the best British one. */
export function pickVoice<V extends VoiceInfo>(voices: readonly V[], remembered: string | null): V | null {
  const uk = britishVoices(voices)
  return uk.find((v) => v.voiceURI === remembered) ?? uk[0] ?? null
}

/** The British voice after `current`, for the Voice button; wraps around. */
export function nextVoice<V extends VoiceInfo>(voices: readonly V[], current: string | null): V | null {
  const uk = britishVoices(voices)
  if (!uk.length) return null
  const i = uk.findIndex((v) => v.voiceURI === current)
  return uk[(i + 1) % uk.length]!
}

/** A voice's name as said out loud: "Google UK English Female" → "UK English Female". */
export function voiceLabel(v: VoiceInfo): string {
  return v.name.replace(/^(google|microsoft|apple)\s+/i, '').replace(/\s*\(.*\)$/, '').replace(/\s+-\s+.*$/, '').trim() || v.name
}
