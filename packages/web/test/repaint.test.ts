import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import type { ProjectInfo, SessionInfo } from '@tring/shared/protocol'
import type { TicketView } from '@tring/shared/workflow'
import { barSignature, overviewCovers, stackSignature, switcherSignature, type BarInputs } from '../src/repaint.ts'

const session = (over: Partial<SessionInfo>): SessionInfo => ({
  id: 's1', projectId: 'p1', slot: 3, cwd: '/code/api', status: 'busy',
  since: 0, title: null, name: null, color: null, command: null, exitCode: null,
  ...over,
})
const project = (sessions: SessionInfo[]): ProjectInfo => ({ id: 'p1', name: 'api', root: '/code/api', sessions })
const bar = (over: Partial<BarInputs> = {}): BarInputs => ({
  projects: [project([session({})])], viewedId: 'p1', update: null, usageActive: false,
  inbox: { open: false, count: 0 }, tickets: {}, fresh: new Set(), sound: true, usage: false, ...over,
})

describe('the tab bar on a phone', () => {
  it('is not rebuilt when only a session\'s title or status moves on (Claude Code animates its title)', () => {
    const before = barSignature(bar())
    expect(barSignature(bar({ projects: [project([session({ title: '⠂ Fixing the tests' })])] }))).toBe(before)
    expect(barSignature(bar({ projects: [project([session({ status: 'idle', since: 9 })])] }))).toBe(before)
  })

  it('is rebuilt for anything it draws', () => {
    const before = barSignature(bar())
    for (const changed of [
      bar({ projects: [project([session({ status: 'done' })])] }),
      bar({ projects: [{ ...project([]), name: 'web' }] }),
      bar({ viewedId: null }),
      bar({ update: { current: '1.0.0', latest: '1.1.0' } }),
      bar({ usageActive: true }),
      bar({ inbox: { open: true, count: 0 } }),
      bar({ inbox: { open: false, count: 2 } }),
      bar({ tickets: { p1: '1/3' } }),
      bar({ fresh: new Set(['p1']) }),
      bar({ sound: false }),
      bar({ usage: true }),
    ]) expect(barSignature(changed)).not.toBe(before)
  })
})

describe('a ticket\'s overview on a phone', () => {
  const view = (over: Partial<TicketView> = {}): TicketView => ({
    id: 't1', localKey: 'CHV-9', title: 'Orders', projectId: 'p1', phase: 'building', done: 1, total: 3, strategy: 'stacked',
    repos: [{ id: 'api', baseBranch: 'develop', integration: null, combined: null, prs: [{
      index: 1, key: 'CHV-9-1', title: 'PR 1', status: 'coding', on: 'develop', branch: 'b', prUrl: null, work: 'idle',
      reviewing: false, queued: false, needsRestack: false, blocked: null, paused: false, slot: 2,
    }] }],
    ...over,
  })

  it('is the same for the same ticket, so its chips stay under the finger', () => {
    expect(stackSignature(view(), true)).toBe(stackSignature(view(), true))
  })

  it('changes when a chip, the heading or the open state does', () => {
    const before = stackSignature(view(), true)
    expect(stackSignature(view(), false)).not.toBe(before)
    expect(stackSignature(view({ phase: 'integrating' }), true)).not.toBe(before)
    expect(stackSignature(view({ done: 2 }), true)).not.toBe(before)
    const moved = view()
    moved.repos[0]!.prs[0]!.status = 'in-review'
    expect(stackSignature(moved, true)).not.toBe(before)
  })
})

describe('the phone switcher', () => {
  const state = (focused: SessionInfo | null) => ({ focused, done: 0, listening: false, inbox: { open: false, count: 0 } })

  it('keeps its buttons when only the session\'s name or status changes: those are rewritten in place', () => {
    const a = switcherSignature(state(session({ title: '⠂ Working' })))
    const b = switcherSignature(state(session({ title: '⠐ Working', status: 'done' })))
    expect(b.shape).toBe(a.shape)
    expect(b.label).not.toBe(a.label)
  })

  it('rebuilds when a button changes: another slot, a count, the mic, orchestrator mode', () => {
    const a = switcherSignature(state(session({})))
    expect(switcherSignature(state(session({ slot: 4 }))).shape).not.toBe(a.shape)
    expect(switcherSignature(state(null)).shape).not.toBe(a.shape)
    expect(switcherSignature({ ...state(session({})), done: 1 }).shape).not.toBe(a.shape)
    expect(switcherSignature({ ...state(session({})), listening: true }).shape).not.toBe(a.shape)
    expect(switcherSignature({ ...state(session({})), inbox: { open: true, count: 0 } }).shape).not.toBe(a.shape)
    expect(switcherSignature({ ...state(null), override: { key: '◆', name: 'Orchestrator', status: 'busy' } }).shape).not.toBe(switcherSignature(state(null)).shape)
  })
})

describe('the orchestrator on a phone, and a ticket\'s overview', () => {
  it('is never hidden behind an overview: none in a tab with no ticket, and a ticket\'s steps aside for it', () => {
    // After a reload the overview starts open, in every tab: tapping Orchestrator in one with no
    // ticket opened it behind an overview nobody could see.
    expect(overviewCovers({ shown: false, open: true, orchestrator: true })).toBe(false)
    expect(overviewCovers({ shown: false, open: true, orchestrator: false })).toBe(false)
    // In a ticket's tab, its open overview is the screen, until the orchestrator takes the centre.
    expect(overviewCovers({ shown: true, open: true, orchestrator: false })).toBe(true)
    expect(overviewCovers({ shown: true, open: true, orchestrator: true })).toBe(false)
    expect(overviewCovers({ shown: true, open: false, orchestrator: false })).toBe(false)
  })

  it('hides the centre only behind an overview that is there (style.css)', () => {
    const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8')
    const rules = css.match(/[^{}]*~\s*#ring\s*\{[^}]*display:\s*none[^}]*\}/g) ?? []
    expect(rules.length).toBeGreaterThan(0)
    for (const r of rules) expect(r).toMatch(/#stack\.open:not\(\[hidden\]\)\s*~\s*#ring/)
  })
})
