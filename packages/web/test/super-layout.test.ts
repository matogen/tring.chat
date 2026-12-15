import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

/** No DOM here to lay out: the rules the desktop layout rests on, read from the stylesheet. */
const css = readFileSync(new URL('../src/super.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const rule = (selector: string): string => {
  const at = css.indexOf(`${selector} {`)
  expect(at, selector).toBeGreaterThanOrEqual(0)
  return css.slice(at, css.indexOf('}', at))
}

describe('the Super-Orchestrator on a desktop', () => {
  it('caps each rail to a share of the window, so the detail fills the rest at any width', () => {
    const body = rule('.so-body')
    expect(body).toMatch(/grid-template-columns:\s*clamp\(180px, var\(--so-left\), \d+%\) 5px minmax\(0, 1fr\) 5px clamp\(260px, var\(--so-right\), \d+%\)/)
  })

  it('keeps the sidebar\'s search and filters inside the sidebar', () => {
    // An `auto` column grew to the two selects' width and spilled over the workspace's title.
    expect(rule('.so-filters')).toContain('grid-template-columns: minmax(0, 1fr)')
    expect(rule('.so-left')).toContain('overflow: hidden')
  })

  it('lays the five board columns side by side once there is room for 120px each', () => {
    expect(rule('.so-board')).toContain('grid-template-columns: repeat(5, minmax(120px, 1fr))')
  })

  it('leaves the phone\'s stacked layout as it was', () => {
    const phone = css.slice(css.indexOf('@media (max-width: 720px)'))
    expect(phone).toContain('.so-body { display: flex; flex-direction: column; overflow-y: auto; }')
    expect(phone).toContain('.so-board { display: block; }')
  })
})
