import { describe, expect, it } from 'vitest'
import { holdPortrait, LANDSCAPE_PHONE, phoneQuery, uprightFrom, widenPhoneRules, type RuleLike } from '../src/orientation.ts'

/** A CSSOM media list, as a browser keeps one: what was appended is listed after what was there. */
function media(...items: string[]) {
  const list = [...items]
  return {
    get mediaText() { return list.join(', ') },
    get length() { return list.length },
    item: (i: number) => list[i] ?? null,
    appendMedium(m: string) { if (!list.includes(m)) list.push(m) },
    deleteMedium(m: string) { const i = list.indexOf(m); if (i < 0) throw new Error('NotFoundError'); list.splice(i, 1) },
  }
}
const rule = (...items: string[]): RuleLike & { media: ReturnType<typeof media> } => ({ media: media(...items), cssRules: [] })
const sheet = (...rules: RuleLike[]) => ({ cssRules: rules })

describe('keeping a phone upright', () => {
  it('is on unless it was switched off', () => {
    expect(uprightFrom(null)).toBe(true)
    expect(uprightFrom('on')).toBe(true)
    expect(uprightFrom('off')).toBe(false)
  })

  it('makes the phone layout\'s query take in a phone on its side, only while on', () => {
    expect(phoneQuery(false)).toBe('(max-width: 720px)')
    expect(phoneQuery(true)).toBe(`(max-width: 720px), ${LANDSCAPE_PHONE}`)
  })
})

describe('widenPhoneRules', () => {
  it('adds a phone on its side to the phone rules, and to nothing else', () => {
    const phone = rule('(max-width: 720px)')
    const narrow = rule('(max-width: 600px)')
    const motion = rule('(prefers-reduced-motion: reduce)')
    const tiny = rule('(max-width: 360px)')
    const both = rule('(max-width: 720px)', 'print')
    const nested = rule('(max-width: 720px)')
    const supports: RuleLike = { cssRules: [nested] }
    const plain: RuleLike = {}
    expect(widenPhoneRules([sheet(phone, narrow, motion, tiny, both, supports, plain)], true)).toBe(3)
    expect(phone.media.mediaText).toBe(`(max-width: 720px), ${LANDSCAPE_PHONE}`)
    expect(narrow.media.mediaText).toBe(`(max-width: 600px), ${LANDSCAPE_PHONE}`)
    expect(nested.media.mediaText).toBe(`(max-width: 720px), ${LANDSCAPE_PHONE}`)
    // A rule for very small screens stays theirs; one with a condition of its own is not a phone rule.
    expect(tiny.media.mediaText).toBe('(max-width: 360px)')
    expect(both.media.mediaText).toBe('(max-width: 720px), print')
    expect(motion.media.mediaText).toBe('(prefers-reduced-motion: reduce)')
  })

  it('does it once however often it is asked, and takes it back when switched off', () => {
    const phone = rule('(max-width: 720px)')
    const sheets = [sheet(phone)]
    widenPhoneRules(sheets, true)
    expect(widenPhoneRules(sheets, true)).toBe(0)
    expect(phone.media.length).toBe(2)
    expect(widenPhoneRules(sheets, false)).toBe(1)
    expect(phone.media.mediaText).toBe('(max-width: 720px)')
    expect(widenPhoneRules(sheets, false)).toBe(0)
  })

  it('takes it back however the browser spelled it', () => {
    const phone = rule('(max-width: 720px)', LANDSCAPE_PHONE.replace(/: /g, ':').toUpperCase())
    expect(widenPhoneRules([sheet(phone)], false)).toBe(1)
    expect(phone.media.mediaText).toBe('(max-width: 720px)')
  })

  it('leaves a sheet it may not read alone', () => {
    const locked = { get cssRules(): RuleLike[] { throw new Error('SecurityError') } }
    const phone = rule('(max-width: 720px)')
    expect(widenPhoneRules([locked, sheet(phone)], true)).toBe(1)
  })
})

describe('holdPortrait', () => {
  it('locks where the browser grants it: an installed app on Android', async () => {
    const asked: string[] = []
    const granted = { lock: async (o: string) => { asked.push(o) }, unlock: () => {} }
    expect(await holdPortrait(granted, true)).toBe('locked')
    expect(await holdPortrait(granted, false)).toBe('released')
    expect(asked).toEqual(['portrait', 'any'])
  })

  it('says refused where it is not: an ordinary tab on Android, Safari, no API at all', async () => {
    const tab = { lock: async () => { throw new DOMException('fullscreen is required', 'NotSupportedError') }, unlock: () => {} }
    expect(await holdPortrait(tab, true)).toBe('refused')
    expect(await holdPortrait({ unlock: () => {} }, true)).toBe('refused')
    expect(await holdPortrait(undefined, true)).toBe('refused')
  })

  it('switching off where the lock was refused still lets go of anything held', async () => {
    let released = false
    const tab = { lock: async () => { throw new Error('refused') }, unlock: () => { released = true } }
    expect(await holdPortrait(tab, false)).toBe('refused')
    expect(released).toBe(true)
  })
})
