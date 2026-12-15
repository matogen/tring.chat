import type { Actor, AgentView, TeamState, TileRef, WorkspaceView } from '@tring/shared/team'

/** Small DOM helpers for the Super-Orchestrator. All untrusted text goes in as textContent. */

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}

export function button(label: string, cls: string, onClick: (e: MouseEvent) => void, title?: string): HTMLButtonElement {
  const b = el('button', `so-btn ${cls}`.trim(), label)
  b.type = 'button'
  if (title) b.title = title
  b.onclick = (e) => { e.stopPropagation(); onClick(e) }
  return b
}

/** The shared status colours (theme.css .st-*), plus waiting-on-you. */
export function workspaceDot(status: WorkspaceView['status']): string {
  return { working: 'st-busy', waiting: 'st-wait', review: 'st-done', ready: 'st-idle', stalled: 'st-wait so-stalled', idle: 'st-idle', error: 'st-exited', empty: 'st-idle so-empty' }[status]
}

export function agentDot(a: Pick<AgentView, 'status' | 'waiting' | 'error'>): string {
  if (a.waiting) return 'st-wait'
  if (a.error) return 'st-exited'
  return `st-${a.status}`
}

/** A status dot; only a busy one pulses (super.css). */
export function dot(cls: string, title?: string): HTMLElement {
  const d = el('span', `so-dot ${cls}`)
  if (title) d.title = title
  d.setAttribute('aria-hidden', title ? 'false' : 'true')
  if (title) d.setAttribute('aria-label', title)
  return d
}

export function chip(text: string, cls = ''): HTMLElement {
  return el('span', `so-chip ${cls}`.trim(), text)
}

/** What a signature-gated region draws, as one string (repaint.ts's idea). */
export function sig(...parts: unknown[]): string {
  return JSON.stringify(parts)
}

export function actorLabel(a: Actor): string {
  return a.kind === 'user' ? 'you' : a.label || a.kind
}

export function agentFor(state: TeamState, sessionId: string | null): AgentView | null {
  return sessionId ? state.agents.find((a) => a.sessionId === sessionId) ?? null : null
}

/** A tile's name for a chip: its name, else its slot. */
export function tileName(ref: Pick<TileRef, 'name' | 'slot'>): string {
  return ref.name ?? `slot ${ref.slot}`
}

/** Per browser, like the inbox's width; never throws in private mode. */
export function savedNumber(key: string): number | null {
  try {
    const v = Number(localStorage.getItem(key))
    return Number.isFinite(v) && v > 0 ? v : null
  } catch {
    return null
  }
}

export function saveNumber(key: string, v: number): void {
  try { localStorage.setItem(key, String(Math.round(v))) } catch { /* private mode */ }
}

/** Whether someone is typing inside `root`: a repaint there would lose the words or the caret. */
export function typingIn(root: HTMLElement): boolean {
  const a = document.activeElement
  return a instanceof HTMLElement && root.contains(a) && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT')
}
