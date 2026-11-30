import { MOBILE_QUERY } from './switcher.ts'

/**
 * "Keep tring upright" on a phone: portrait, however the phone is held.
 *
 * Two layers, because no single one works everywhere:
 *
 * 1. The Screen Orientation API, `screen.orientation.lock('portrait')`. A
 *    real lock: the screen does not turn. Chrome on Android grants it to an
 *    installed app (Add to Home screen, which tring's manifest makes a
 *    standalone app) or to a page in fullscreen, and refuses it in an
 *    ordinary tab. Safari on iOS and iPadOS refuses it everywhere, installed
 *    or not.
 * 2. Where it is refused, the layout: a phone on its side keeps the phone
 *    layout (the switcher bar, one terminal, cards full width) instead of
 *    turning into the desktop ring, which is what made landscape so bad. The
 *    phone rules are `(max-width: 720px)` media rules; while this is on, each
 *    also matches a phone on its side, by adding that to its media list in
 *    the CSSOM, so they keep their place in the cascade and no style is
 *    injected (the CSP allows none).
 *
 * Not the manifest's `orientation`: it is one file for every device that
 * installs tring, tablets and desktops too, is read once at install, and can
 * only be undone from script anyway. Not rotating the page with a CSS
 * transform to fake a lock either: the terminal's touch scrolling and
 * selection, and the keyboard, would come up sideways.
 *
 * Per browser, like the ring size. On by default, on a phone only.
 */

const STORAGE_KEY = 'tring.portrait'

/** A phone on its side: short, touch only. A tablet on its side is taller than this, and keeps its own layout. */
export const LANDSCAPE_PHONE = '(orientation: landscape) and (max-height: 500px) and (hover: none) and (pointer: coarse)'

/** Off only when chosen off: the default is on. */
export function uprightFrom(stored: string | null): boolean {
  return stored !== 'off'
}

export function readUpright(storage: Pick<Storage, 'getItem'> | null = safeStorage()): boolean {
  try { return uprightFrom(storage?.getItem(STORAGE_KEY) ?? null) } catch { return true }
}

export function saveUpright(on: boolean, storage: Pick<Storage, 'setItem'> | null = safeStorage()): void {
  try { storage?.setItem(STORAGE_KEY, on ? 'on' : 'off') } catch { /* private mode: this visit only */ }
}

function safeStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage } catch { return null }
}

let upright = false

/** The phone layout's media query, for code that asks "is this the phone layout?" (matchMedia). */
export function phoneQuery(on = upright): string {
  return on ? `${MOBILE_QUERY}, ${LANDSCAPE_PHONE}` : MOBILE_QUERY
}

/** The parts of the CSSOM this touches, so tests can pass plain objects. */
export interface MediaListLike { readonly mediaText: string; appendMedium(m: string): void; deleteMedium(m: string): void; readonly length: number; item(i: number): string | null }
export interface RuleLike { readonly media?: MediaListLike; readonly cssRules?: ArrayLike<RuleLike> }
export interface SheetLike { readonly cssRules: ArrayLike<RuleLike> }

/** A phone rule: `(max-width: Npx)` alone, wide enough to hold a phone held upright. */
const PHONE_RULE = /^\(max-width:\s*(\d+)px\)$/

/**
 * Makes every phone media rule also match a phone on its side, or takes that
 * back. Returns how many rules it changed. A sheet it may not read (another
 * origin) is left alone.
 */
export function widenPhoneRules(sheets: Iterable<SheetLike>, on: boolean): number {
  let n = 0
  const visit = (rules: ArrayLike<RuleLike>): void => {
    for (let i = 0; i < rules.length; i++) {
      const r = rules[i]!
      const media = r.media
      if (media) {
        const items = Array.from({ length: media.length }, (_, k) => media.item(k) ?? '')
        const base = items.filter((m) => m !== LANDSCAPE_PHONE && normal(m) !== normal(LANDSCAPE_PHONE))
        const has = items.length !== base.length
        const phone = base.length === 1 && Number(PHONE_RULE.exec(base[0]!.trim())?.[1] ?? 0) >= 480
        if (phone && on && !has) { media.appendMedium(LANDSCAPE_PHONE); n++ }
        if (has && !on) { for (const m of items) if (!base.includes(m)) media.deleteMedium(m); n++ }
      }
      if (r.cssRules) visit(r.cssRules)
    }
  }
  for (const s of sheets) {
    let rules: ArrayLike<RuleLike>
    try { rules = s.cssRules } catch { continue }
    visit(rules)
  }
  return n
}

/** Browsers serialize a media query their own way; compared without spaces and case. */
const normal = (m: string): string => m.replace(/\s+/g, '').toLowerCase()

export type Hold = 'locked' | 'released' | 'refused'

/**
 * Asks the screen to stay in portrait, or to turn freely again. 'refused'
 * when the browser will not (an ordinary tab on Android, any Safari): the
 * layout is then what keeps tring upright.
 */
export async function holdPortrait(orientation: { lock?: (o: string) => Promise<void>; unlock?: () => void } | undefined, on: boolean): Promise<Hold> {
  if (!orientation || typeof orientation.lock !== 'function') return 'refused'
  try {
    // 'any' rather than unlock(): unlock returns to the app's default, and lets the
    // browser decide; 'any' says it may turn, which is what switching this off means.
    await orientation.lock(on ? 'portrait' : 'any')
    return on ? 'locked' : 'released'
  } catch {
    if (!on) { try { orientation.unlock?.() } catch { /* nothing held */ } }
    return 'refused'
  }
}

/**
 * Applies the choice to this page: the lock where the browser grants it, and
 * the phone layout on its side in any case. Phones only; elsewhere it is off.
 * `changed` runs when the phone query changed, so its watchers can look again.
 */
export async function applyUpright(phone: boolean, on: boolean, changed: () => void): Promise<Hold> {
  const want = phone && on
  const before = upright
  upright = want
  widenPhoneRules(Array.from(document.styleSheets) as unknown as SheetLike[], want)
  if (before !== want) changed()
  if (!phone) return 'refused'
  return holdPortrait(screen.orientation as unknown as Parameters<typeof holdPortrait>[0], want)
}

/** Settings → Screen, on a phone. */
export function uprightSection(onChange: (on: boolean) => Promise<Hold>): HTMLElement {
  const box = document.createElement('div')
  box.className = 'notify upright-settings'
  const title = document.createElement('div')
  title.className = 'notify-title'
  title.textContent = 'Screen'
  const field = document.createElement('label')
  field.className = 'field toggle'
  const toggle = document.createElement('input')
  toggle.type = 'checkbox'
  toggle.checked = readUpright()
  const label = document.createElement('span')
  label.textContent = 'Keep tring upright (portrait)'
  field.append(toggle, label)
  const hint = document.createElement('p')
  hint.className = 'hint'
  const paint = (h: Hold | null): void => {
    hint.textContent = !toggle.checked
      ? 'tring turns with the phone, and on its side shows the wide layout.'
      : h === 'locked'
        ? 'Locked to portrait: the screen stays upright however you hold the phone.'
        : 'This browser will not lock the screen (only an installed app on Android can), so the phone layout stays ' +
          'when you turn it: one terminal and the bar, not the wide ring. To stop the turn itself, add tring to your ' +
          'home screen on Android, or use the Portrait Orientation Lock in the iPhone\'s Control Centre.'
  }
  paint(null)
  toggle.onchange = () => {
    saveUpright(toggle.checked)
    void onChange(toggle.checked).then(paint)
  }
  void onChange(toggle.checked).then(paint)
  box.append(title, field, hint)
  return box
}
