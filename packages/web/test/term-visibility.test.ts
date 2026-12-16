import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { rescrollSteps, VisibilityModel } from '../src/term-visibility.ts'

describe('the focus terminal coming back into view (the black Orchestrator agent screen)', () => {
  it('is shown once its box has an area and is in the viewport', () => {
    const v = new VisibilityModel()
    expect(v.size(800, 600)).toBe('shown')
    expect(v.visible).toBe(true)
    expect(v.size(800, 600)).toBe(null)
  })

  it('hidden (display:none gives no area), then shown again, says so: it is redrawn without waiting for output', () => {
    const v = new VisibilityModel()
    v.size(800, 600)
    expect(v.size(0, 0)).toBe(null)
    expect(v.visible).toBe(false)
    expect(v.size(800, 600)).toBe('shown')
  })

  it('moved to a pane of another size says so: refitted and redrawn', () => {
    const v = new VisibilityModel()
    v.size(800, 600)
    expect(v.size(1100, 900)).toBe('resized')
  })

  it('out of the viewport is hidden, and back in is shown', () => {
    const v = new VisibilityModel()
    v.size(800, 600)
    expect(v.intersect(false)).toBe(null)
    expect(v.visible).toBe(false)
    expect(v.intersect(true)).toBe('shown')
  })

  it('resized while hidden is not acted on until it is shown', () => {
    const v = new VisibilityModel()
    v.size(800, 600)
    v.intersect(false)
    expect(v.size(1000, 700)).toBe(null)
    expect(v.intersect(true)).toBe('shown')
  })
})

describe('putting the scrollbar back where the buffer is', () => {
  it('nothing to fix with no scrollback', () => {
    expect(rescrollSteps(0, 0)).toEqual([])
  })

  it('at the bottom, or anywhere below the top: up a line and back', () => {
    expect(rescrollSteps(120, 120)).toEqual([-1, 1])
    expect(rescrollSteps(40, 120)).toEqual([-1, 1])
  })

  it('at the very top: down a line and back, so it does not stay put', () => {
    expect(rescrollSteps(0, 120)).toEqual([1, -1])
  })

  it('every step is undone: the view ends where it began', () => {
    for (const [y, base] of [[0, 5], [5, 5], [2, 5]] as const) {
      expect(rescrollSteps(y, base).reduce((a, b) => a + b, 0)).toBe(0)
    }
  })
})

describe('wiring (source checks: the browser-only parts)', () => {
  const term = readFileSync(new URL('../src/focus-terminal.ts', import.meta.url), 'utf8')
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')

  it('the focus terminal watches its box with both observers and repaints on a change', () => {
    expect(term).toMatch(/new ResizeObserver\(/)
    expect(term).toMatch(/new IntersectionObserver\(/)
    expect(term).toMatch(/this\.onShown\?\.\(\)[\s\S]*?if \(change === 'shown'\) this\.repaint\(\)/)
  })

  it('a lost WebGL context is replaced and the screen repainted', () => {
    expect(term).toMatch(/onContextLoss\([\s\S]*?this\.loadWebgl\(\)[\s\S]*?this\.repaint\(\)/)
  })

  it('main refits on every show or resize, and re-hosting repaints even into the same parent', () => {
    expect(main).toMatch(/focusTerm\.onShown = \(\) =>/)
    expect(main).not.toMatch(/if \(focusCell\.parentElement === parent\) return/)
    expect(main).toMatch(/fitTerminal\(\); focusTerm\.repaint\(\)/)
  })
})
