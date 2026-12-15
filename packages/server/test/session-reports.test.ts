import { describe, it, expect, vi, afterEach } from 'vitest'
import { Session } from '../src/session.ts'
import { routeHook } from '../src/hook-route.ts'
import { Inbox } from '../src/inbox.ts'
import { promptInput } from '../src/shell.ts'

/**
 * A PTY that records what reaches it and prints what the test says: no real
 * shell, so these run the same on every platform. The mirror terminal is
 * real, and with it the modes a program turns on.
 */
const fake = vi.hoisted(() => {
  class FakePty {
    pid = 4242
    written: string[] = []
    private out: ((d: string) => void) | null = null
    private end: ((e: { exitCode: number }) => void) | null = null
    onData(fn: (d: string) => void) { this.out = fn; return { dispose() {} } }
    onExit(fn: (e: { exitCode: number }) => void) { this.end = fn; return { dispose() {} } }
    write(d: string) { this.written.push(d) }
    resize() {}
    kill() {}
    print(d: string) { this.out?.(d) }
    exit(code: number) { this.end?.({ exitCode: code }) }
  }
  return { FakePty, last: null as InstanceType<typeof FakePty> | null }
})
vi.mock('node-pty', () => ({ spawn: () => (fake.last = new fake.FakePty()) }))

const UUID = '5922bf80-e83f-42c5-88ba-23e67088edca'
const PROMPT = 'PS C:\\Users\\ruann> '
/** What Claude Code turns on: focus reports, any-motion mouse tracking, and the URXVT and SGR encodings. */
const TUI_ON = '\x1b[?1004h\x1b[?1003h\x1b[?1015h\x1b[?1006h'
/** The reports a browser sends for those: focus in, mouse moves (URXVT, as in the screenshot, and SGR). */
const REPORTS = ['\x1b[I', '\x1b[555;1;26M', '\x1b[555;2;26M\x1b[555;3;26M', '\x1b[<35;40;12M', '\x1b[O']

const live: Session[] = []
afterEach(() => { for (const s of live.splice(0)) s.dispose() })

function make(over: { shell?: string; resume?: { id: string; cwd: string } } = {}) {
  const s = new Session({
    id: 's1', projectId: 'p1', projectName: 'demo', slot: 1, cwd: process.cwd(), command: null,
    url: 'http://127.0.0.1:7331', token: null, scrollback: 100, shell: over.shell ?? 'powershell.exe',
    ...(over.resume ? { resume: over.resume } : {}),
  })
  live.push(s)
  const pty = fake.last!
  const sent: string[] = []
  s.onData = (d) => { sent.push(d) }
  return { s, pty, sent }
}

/** The mirror parses what it is written on a later turn. */
const parsed = (): Promise<void> => new Promise((r) => setTimeout(r, 30))
const typed = (pty: { written: string[] }): string => pty.written.join('')
const reportsOn = (s: Session): boolean => /\x1b\[\?100[34]h/.test(s.serialize())

describe('focus and mouse reports a Claude Code left on (Bug 8)', () => {
  it('a TUI turned on 1003+1015+1004 and ended without turning them off: mouse moves and focus changes reach nothing', async () => {
    // Restarted or resumed: a fresh PTY, while the browser still has the old one's modes.
    const { s, pty, sent } = make()
    pty.print(PROMPT)
    await parsed()
    for (const r of REPORTS) s.write(r)
    expect(typed(pty)).toBe('')
    // The browser is told to stop.
    expect(sent.join('')).toContain('\x1b[?1004l\x1b[?1003l')
  })

  it('once a report is on the line it no longer reads as a prompt: the ones after it are dropped all the same', async () => {
    const { s, pty } = make()
    // Claude Code's modes still on in the mirror (it crashed, a while after turning them on), and junk already on the prompt line.
    pty.print(`${TUI_ON}  ? for shortcuts`)
    await new Promise((r) => setTimeout(r, 550))
    pty.print(`\r\n${PROMPT}[I[555;1;26M`)
    await parsed()
    expect(s.atShellPrompt()).toBe(false)
    for (const r of REPORTS) s.write(r)
    expect(typed(pty)).toBe('')
  })

  it('a Claude Code that is up still gets its reports, and a user\'s keys still reach the shell', async () => {
    const { s, pty } = make()
    pty.print(`${PROMPT}claude\r\n${TUI_ON}\u256d\u2500\u2500\u256e\r\n\u2502 > \u2502\r\n\u2570\u2500\u2500\u256f\r\n  ? for shortcuts`)
    await parsed()
    s.write('\x1b[I')
    s.write('\x1b[555;1;26M')
    s.write('hello')
    expect(pty.written).toEqual(['\x1b[I', '\x1b[555;1;26M', 'hello'])
  })

  it('a report right after Claude Code turned them on reaches it, before the mirror has parsed that, and the browser is left alone', async () => {
    const { s, pty, sent } = make()
    pty.print(PROMPT)
    await parsed()
    // Its startup redraw, with the modes in it: the browser has it, the mirror has not parsed it yet.
    pty.print(`${TUI_ON}╭──╮\r\n│ > │`)
    s.write('\x1b[<64;40;12M')
    expect(pty.written).toEqual(['\x1b[<64;40;12M'])
    expect(sent.join('')).not.toContain('\x1b[?1003l')
  })

  it('its SessionEnd turns them off in the mirror and in the browser; a /clear does not', async () => {
    const inbox = new Inbox(() => 1, () => 'card')
    const end = (s: Session, reason: string) =>
      routeHook({ inbox, session: s, event: 'SessionEnd', payload: { hook_event_name: 'SessionEnd', reason }, signal: new AbortController().signal })

    const cleared = make()
    cleared.pty.print(`${TUI_ON}  ? for shortcuts`)
    await parsed()
    await end(cleared.s, 'clear')
    await parsed()
    expect(reportsOn(cleared.s)).toBe(true)

    const { s, pty, sent } = make()
    pty.print(`${TUI_ON}  ? for shortcuts`)
    await parsed()
    expect(reportsOn(s)).toBe(true)
    await end(s, 'prompt_input_exit')
    await parsed()
    expect(reportsOn(s)).toBe(false)
    expect(sent.join('')).toContain('\x1b[?1004l')
  })

  it('an unexpected exit turns them off too, and what a browser reports after it reaches nothing', async () => {
    const { s, pty, sent } = make()
    pty.print(`${TUI_ON}  ? for shortcuts`)
    await parsed()
    pty.exit(1)
    await parsed()
    expect(reportsOn(s)).toBe(false)
    expect(sent.join('')).toContain('\x1b[?1004l')
    for (const r of REPORTS) s.write(r)
    expect(typed(pty)).toBe('')
  })
})

describe('tring types its resume on a clean line (Bug 8)', () => {
  it('a focus report before the resume is typed is dropped, and the resume goes in without a leading "["', async () => {
    const { s, pty } = make({ resume: { id: UUID, cwd: process.cwd() } })
    // The browser reports focus before PowerShell has even drawn its prompt.
    s.write('\x1b[I')
    pty.print(PROMPT)
    await new Promise((r) => setTimeout(r, 500))
    expect(typed(pty)).toBe(`claude --resume ${UUID}\r`)
  })

  it('junk already on the prompt line is cleared first: Escape alone in PowerShell, Ctrl+U in a POSIX shell', async () => {
    const ps = make({ resume: { id: UUID, cwd: process.cwd() } })
    ps.pty.print(`${PROMPT}[I[I`)
    const sh = make({ shell: '/bin/bash', resume: { id: UUID, cwd: process.cwd() } })
    sh.pty.print('ruan@box:~/src/api$ [I')
    await new Promise((r) => setTimeout(r, 650))
    expect(ps.pty.written).toEqual(['\x1b', `claude --resume ${UUID}\r`])
    expect(sh.pty.written.filter((w) => w.includes('--resume'))).toEqual([`\x15claude --resume ${UUID}\r`])
  })
})

describe('prompts queued while a tile comes back (T15)', () => {
  it('a resume that finds no conversation drops every queued prompt, and tells each waiter why', async () => {
    // Restored asleep: parked, and brought back by the first prompt for it.
    const s = new Session({
      id: 's9', projectId: 'p1', projectName: 'demo', slot: 9, cwd: process.cwd(), command: null,
      url: 'http://127.0.0.1:7331', token: null, scrollback: 100, shell: 'powershell.exe',
      resume: { id: UUID, cwd: process.cwd() }, asleep: true,
    })
    live.push(s)
    const pty = fake.last!
    const typed: string[] = []
    const dropped: string[] = []
    s.whenUp(() => typed.push('one'), (why) => dropped.push(`one: ${why}`))
    s.whenUp(() => typed.push('two'), (why) => dropped.push(`two: ${why}`))
    expect(s.waking).toBe(true)
    pty.print(`${PROMPT}claude --resume ${UUID}\r\nNo conversation found with session ID: ${UUID}\r\n${PROMPT}`)
    expect(typed).toEqual([])
    expect(dropped).toHaveLength(2)
    expect(dropped[0]).toBe(`one: claude --resume found no conversation ${UUID}, so its Claude Code did not come back`)
    expect(s.waking).toBe(false)
    // Nothing left to drop on exit.
    pty.exit(1)
    expect(dropped).toHaveLength(2)
  })

  it('a tile that exits while its queue waits tells each waiter', () => {
    const s = new Session({
      id: 's8', projectId: 'p1', projectName: 'demo', slot: 8, cwd: process.cwd(), command: null,
      url: 'http://127.0.0.1:7331', token: null, scrollback: 100, shell: 'powershell.exe',
      resume: { id: UUID, cwd: process.cwd() }, asleep: true,
    })
    live.push(s)
    const dropped: string[] = []
    s.whenUp(() => {}, (why) => dropped.push(why))
    fake.last!.exit(1)
    expect(dropped).toEqual(['its process exited (code 1) before Claude Code was back'])
  })
})

describe('promptInput', () => {
  it('is what follows a prompt, \'\' for a bare one, and null for no prompt', () => {
    expect(promptInput('PS C:\\Users\\ruann> ')).toBe('')
    expect(promptInput('PS C:\\Users\\ruann> [I[I[555;1;26M')).toBe('[I[I[555;1;26M')
    expect(promptInput('C:\\Windows>dir')).toBe('dir')
    expect(promptInput('ruan@box:~/src/api$ claude')).toBe('claude')
    expect(promptInput('  ? for shortcuts')).toBeNull()
    expect(promptInput('\u2502 > \u2502')).toBeNull()
  })
})
