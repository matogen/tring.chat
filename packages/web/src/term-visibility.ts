/**
 * Whether the focus terminal's box can be seen, and what to do when that
 * changes. Pure, so the rule is tested without a browser (term-visibility.test.ts).
 *
 * The one real terminal moves between the ring, the command centre's agent
 * pane and its Terminals tab (main.ts hostTerminal), and any of them can be
 * hidden while output keeps arriving: the ring under the command centre, the
 * command centre under Usage. xterm skips drawing while its screen cannot be
 * seen, and it sets the scrollbar's position into an element with no layout,
 * where the browser drops it. The pane then came back black, with the cursor
 * where the last reset left it and the scrollbar stuck at the top: the
 * Orchestrator agent's "black screen", fixed only by leaving and coming back
 * (which resets and replays). Shown again, or resized, it must be refitted and
 * redrawn from its buffer, without waiting for more output.
 */

export interface Seen {
  width: number
  height: number
  /** In the viewport: an IntersectionObserver's isIntersecting. */
  intersecting: boolean
}

/** 'shown': it came back into view; 'resized': it changed size while in view. */
export type VisibilityChange = 'shown' | 'resized' | null

export class VisibilityModel {
  private shown = false
  private width = 0
  private height = 0
  private intersecting = true

  /** A box measurement (ResizeObserver). A box with no area is hidden. */
  size(width: number, height: number): VisibilityChange {
    const was = { w: this.width, h: this.height }
    this.width = width
    this.height = height
    return this.settle(was.w !== width || was.h !== height)
  }

  /** In or out of the viewport (IntersectionObserver). */
  intersect(intersecting: boolean): VisibilityChange {
    this.intersecting = intersecting
    return this.settle(false)
  }

  get visible(): boolean {
    return this.shown
  }

  private settle(resized: boolean): VisibilityChange {
    const now = this.width > 0 && this.height > 0 && this.intersecting
    const was = this.shown
    this.shown = now
    if (now && !was) return 'shown'
    if (now && resized) return 'resized'
    return null
  }
}

/**
 * The scroll needed to put the viewport's scrollbar back where the buffer is:
 * one line away and back again, so xterm re-syncs it (a no-op scroll does not).
 * Empty when there is no scrollback and the bar cannot be wrong.
 */
export function rescrollSteps(viewportY: number, baseY: number): number[] {
  if (baseY <= 0) return []
  return viewportY > 0 ? [-1, 1] : [1, -1]
}
