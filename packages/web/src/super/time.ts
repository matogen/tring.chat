/** "3m ago": how long since something happened, short enough for a dense row. Pure. */
export function relTime(at: number | null | undefined, now: number): string {
  if (at === null || at === undefined || !Number.isFinite(at) || at <= 0) return '—'
  const s = Math.floor((now - at) / 1000)
  if (s < 10) return 'just now'
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

/** A full local timestamp, for hovers. */
export function stamp(at: number | null | undefined): string {
  return at ? new Date(at).toLocaleString() : '—'
}
