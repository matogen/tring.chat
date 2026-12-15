import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, writeFile, chmod } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Session, claudeConversation, exitNote } from '../src/session.ts'
import { routeHook } from '../src/hook-route.ts'
import { Inbox } from '../src/inbox.ts'
import { typeBlock } from '../src/type-prompt.ts'

const live: Session[] = []
afterEach(() => { for (const s of live.splice(0)) s.dispose() })

function make(command?: string, idleMs = 200, token?: string | null): Session {
  const s = new Session({
    id: 's1', projectId: 'p1', projectName: 'demo', slot: 1,
    cwd: process.cwd(), command: command ?? null,
    url: 'http://127.0.0.1:7331', token: token ?? null, idleMs, scrollback: 100,
  })
  live.push(s)
  return s
}

async function waitFor(fn: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('timed out waiting for condition')
}

describe('Session', () => {
  it('runs a real shell, goes busy on sustained output, then done when quiet', async () => {
    const s = make()
    // 3000 bytes clears the sustained-output threshold in one burst.
    s.write("printf 'x%.0s' $(seq 1 3000); echo\n")
    await waitFor(() => s.tracker.status === 'busy')

    await waitFor(() => {
      s.tick(Date.now())
      return s.tracker.status === 'done'
    })
    expect(s.tracker.status).toBe('done')
  })

  it('replays what was printed via serialize()', async () => {
    const s = make()
    s.write('echo tring-replay-marker\n')
    await waitFor(() => s.serialize().includes('tring-replay-marker'))
    expect(s.serialize()).toContain('tring-replay-marker')
  })

  it('replays the mouse report encoding along with the tracking mode', async () => {
    const s = make()
    // What nvim, Claude Code and friends send: track drags, report in SGR.
    // The markers are computed so the echoed command line cannot match them.
    s.write("printf '\\033[?1002h\\033[?1006h'; echo mouse-$((40+2))\n")
    await waitFor(() => s.serialize().includes('mouse-42'))
    const replay = s.serialize()
    expect(replay).toContain('\x1b[?1002h')
    expect(replay).toContain('\x1b[?1006h')
    // And nothing is appended once no program asks for mouse reports.
    s.write("printf '\\033[?1002l'; echo mouse-$((40+3))\n")
    await waitFor(() => s.serialize().includes('mouse-43'))
    expect(s.serialize()).not.toContain('\x1b[?1002h')
    expect(s.serialize()).not.toContain('\x1b[?1006h')
  })

  it('turns off focus and mouse reports a Claude Code left on once the shell is back', async () => {
    const s = make()
    const sent: string[] = []
    s.onData = (d) => { sent.push(d) }
    // What a killed Claude Code leaves behind, then a prompt the tile knows.
    s.write("PS1='$ '; printf '\\033[?1004h\\033[?1003h\\033[?1006h'; echo modes-$((40+4))\n")
    await waitFor(() => s.serialize().includes('modes-44') && s.atShellPrompt())
    await waitFor(() => {
      s.tick(Date.now())
      return !s.serialize().includes('\x1b[?1004h') && !s.serialize().includes('\x1b[?1003h')
    })
    expect(s.serialize()).not.toContain('\x1b[?1006h')
    // Whoever is watching hears it too, not only the next replay.
    expect(sent.join('')).toContain('\x1b[?1004l\x1b[?1003l')
  })

  it('leaves the reports of a full-screen program alone', async () => {
    const s = make()
    s.write("PS1='$ '; printf '\\033[?1049h\\033[?1003h'; echo alt-$((40+5))\n")
    await waitFor(() => s.serialize().includes('alt-45'))
    s.tick(Date.now())
    expect(s.serialize()).toContain('\x1b[?1003h')
  })

  it('injects the env vars the Claude Code Stop hook depends on', async () => {
    const s = make()
    s.write('echo "[$TRING_SLOT|$TRING_PROJECT|$TRING_SESSION_ID]"\n')
    await waitFor(() => s.serialize().includes('[1|demo|s1]'))
    expect(s.serialize()).toContain('[1|demo|s1]')
  })

  it('hands the hook the token it now needs to authenticate with', async () => {
    const s = make(undefined, 200, 'f'.repeat(64))
    s.write('echo "[$TRING_TOKEN]"\n')
    await waitFor(() => s.serialize().includes(`[${'f'.repeat(64)}]`))
    expect(s.serialize()).toContain(`[${'f'.repeat(64)}]`)
  })

  it('leaves no stale TRING_TOKEN behind when the daemon has none', async () => {
    // The daemon copies its own environment into every shell, so a
    // TRING_TOKEN it inherited must not be passed off as this daemon's.
    const before = process.env['TRING_TOKEN']
    process.env['TRING_TOKEN'] = 'inherited-from-somewhere-else'
    try {
      const s = make(undefined, 200, null)
      s.write('echo "[${TRING_TOKEN:-unset}]"\n')
      await waitFor(() => s.serialize().includes('[unset]'))
      expect(s.serialize()).toContain('[unset]')
    } finally {
      if (before === undefined) delete process.env['TRING_TOKEN']
      else process.env['TRING_TOKEN'] = before
    }
  })

  it('reports the exit code and lands in exited', async () => {
    const s = make('exit 3')
    let code: number | null = null
    s.onExit = (c) => { code = c }
    await waitFor(() => s.tracker.status === 'exited')
    expect(code).toBe(3)
    expect(s.tracker.exitCode).toBe(3)
  })

  it('says on its screen that it exited, so its last frame does not pass for a live agent', async () => {
    const s = make('exit 3')
    await waitFor(() => s.tracker.status === 'exited')
    await waitFor(() => s.serialize().includes('exited with code 3'))
    // It never ran Claude, so there is no conversation to offer back.
    expect(s.serialize()).toContain('restart it from its tile')
    expect(s.serialize()).not.toContain('resume')
  })

  it('stays exited, with its code, when hooks arrive after its PTY has gone', async () => {
    const s = make('exit 3')
    await waitFor(() => s.tracker.status === 'exited')
    const inbox = new Inbox()
    for (const event of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'Notification']) {
      await routeHook({ inbox, session: s, event, payload: { session_id: '0f8e2a6c-1b2d-4c3e-9f4a-5b6c7d8e9f0a', cwd: process.cwd(), tool_name: 'Bash' }, signal: new AbortController().signal })
    }
    expect(s.tracker.status).toBe('exited')
    expect(s.tracker.exitCode).toBe(3)
    expect(typeBlock(s, [])).toBe('exited')
  })

  it('a resume that finds no conversation is said, and the tile no longer passes for a Claude tile', async () => {
    const s = make()
    const conv = { id: '0f8e2a6c-1b2d-4c3e-9f4a-5b6c7d8e9f0a', cwd: process.cwd() }
    // `claude` here is a shell function answering as Claude Code does for a missing
    // conversation (the phrase split, so the typed definition's echo does not carry it).
    s.write(process.platform === 'win32'
      ? `function claude { Write-Output ('No conversation' + ' found with session ID: ' + $args[-1]) }\r`
      : `claude() { echo "No conversation"" found with session ID: \${@: -1}"; }\n`)
    s.setClaude(conv)
    expect(s.park()).toBe(true)
    let changes = 0
    s.onClaudeChange = () => { changes++ }
    // Brought back: `claude --resume <id>` is typed into the shell.
    expect(s.unpark()).toBe(true)
    await waitFor(() => s.claude === null, 20_000)
    expect(s.lastError).toBe(`claude --resume found no conversation ${conv.id}`)
    expect(s.waking).toBe(false)
    expect(changes).toBeGreaterThan(0)
  })

  it('a live resume redrawing history that holds the words, before its hook, keeps its conversation and queue', async () => {
    const s = make()
    const conv = { id: '0f8e2a6c-1b2d-4c3e-9f4a-5b6c7d8e9f0a', cwd: process.cwd() }
    // `claude` redraws a conversation that once discussed a failed resume, then
    // stays running (no shell prompt follows), and has not sent its first hook.
    s.write(process.platform === 'win32'
      ? `function claude { Write-Output ('> earlier: No conversation' + ' found with session ID: ' + $args[-1]); Write-Output 'history-drawn'; Start-Sleep -Seconds 30 }\r`
      : `claude() { echo "> earlier: No conversation"" found with session ID: \${@: -1}"; echo history-drawn; sleep 30; }\n`)
    s.setClaude(conv)
    expect(s.park()).toBe(true)
    expect(s.unpark()).toBe(true)
    const queued: string[] = []
    s.whenUp(() => queued.push('carry on'))
    await waitFor(() => s.serialize().includes('history-drawn'), 20_000)
    await new Promise((r) => setTimeout(r, 300))
    expect(s.claude).toEqual(conv)
    expect(s.lastError).toBeNull()
    // Still waiting for its Claude Code to report in, the prompt with it.
    expect(s.waking).toBe(true)
    expect(queued).toEqual([])
  })

  it('stops watching once Claude Code has reported in: the words in its own output are not a failed resume', async () => {
    const s = make()
    const conv = { id: '0f8e2a6c-1b2d-4c3e-9f4a-5b6c7d8e9f0a', cwd: process.cwd() }
    s.write(process.platform === 'win32' ? 'function claude { Write-Output resumed }\r' : 'claude() { echo resumed; }\n')
    s.setClaude(conv)
    s.park()
    s.unpark()
    await waitFor(() => s.serialize().includes('resumed'))
    // Its SessionStart hook: Claude Code is up.
    s.agentAt(process.cwd())
    s.write(process.platform === 'win32'
      ? `Write-Output ('No conversation' + ' found, said the agent')\r`
      : `echo "No conversation"" found, said the agent"\n`)
    await waitFor(() => s.serialize().includes('said the agent'))
    expect(s.claude).toEqual(conv)
    expect(s.lastError).toBeNull()
  })

  it('ignores a resize once its shell has exited, keeping the screen it ended with', async () => {
    const s = make('exit 3')
    await waitFor(() => s.tracker.status === 'exited')
    const { cols, rows } = s
    expect(() => s.resize(cols + 10, rows + 5)).not.toThrow()
    expect([s.cols, s.rows]).toEqual([cols, rows])
  })

  /**
   * A stand-in for a full-screen app on a scroll: it waits for exactly one
   * three-byte sequence and then redraws far more than SUSTAINED_BYTES, all
   * inside a few milliseconds, which is the shape that was turning tiles
   * amber for work nobody had asked for.
   */
  const REDRAWS_ON_KEY =
    "printf 'ready\\n'; read -r -n 3 x; printf 'y%.0s' $(seq 1 8000); sleep 5"

  it('a wheel notch that makes an app redraw does not count as work', async () => {
    const s = make(REDRAWS_ON_KEY)
    await waitFor(() => s.serialize().includes('ready'))

    s.write('\x1b[A') // one notch, as an app on the alternate screen sees it
    await waitFor(() => s.serialize().includes('yyyyyyyy'))
    expect(s.tracker.status).toBe('idle')
  })

  it('the same redraw after a keystroke you meant does count', async () => {
    const s = make(REDRAWS_ON_KEY)
    await waitFor(() => s.serialize().includes('ready'))

    s.write('abc')
    await waitFor(() => s.tracker.status === 'busy')
    expect(s.tracker.status).toBe('busy')
  })

  it('suppresses a snapshot when the visible buffer has not changed', async () => {
    const s = make()
    s.write('echo snap\n')
    await waitFor(() => s.serialize().includes('snap'))
    expect(s.takeSnapshot()).not.toBeNull()
    expect(s.takeSnapshot()).toBeNull()
  })

  it('knows Claude Code runs in it only after a hook, and never while it is back at its shell\'s prompt', async () => {
    const s = make()
    await waitFor(() => s.atShellPrompt())
    expect(s.agentUp()).toBe(false)
    // A restored tile remembers its conversation before Claude Code is back, or when it never comes back.
    s.setClaude({ id: '0b9f3c1e-6a2d-4f3b-9c8e-1d2e3f4a5b6c', cwd: process.cwd() })
    expect(s.agentUp()).toBe(false)
    // A hook came once, but the tile is at its prompt again: Claude crashed back to the shell.
    s.agentAt(process.cwd())
    expect(s.agentUp()).toBe(false)
    // A program holds the terminal now, and has said it is Claude.
    s.write(process.platform === 'win32' ? 'Start-Sleep -Seconds 30\r' : 'sleep 30\n')
    await waitFor(() => !s.atShellPrompt())
    expect(s.agentUp()).toBe(true)
    // Its conversation ended (SessionEnd).
    s.agentAt(null)
    expect(s.agentUp()).toBe(false)
  })

  describe('reopening a Claude conversation', () => {
    const id = '0b9f3c1e-6a2d-4f3b-9c8e-1d2e3f4a5b6c'

    /** /bin/sh -i reads no rc file, so the fake `claude` first on PATH is the one run. */
    async function resumed(conv: unknown, command: string | null = null) {
      const bin = await mkdtemp(path.join(os.tmpdir(), 'tring-bin-'))
      await writeFile(path.join(bin, 'claude'), '#!/bin/sh\necho "FAKE-CLAUDE $*"\n')
      await chmod(path.join(bin, 'claude'), 0o755)
      const prev = process.env['PATH']
      process.env['PATH'] = `${bin}:${prev}`
      try {
        const s = new Session({
          id: 's1', projectId: 'p1', projectName: 'demo', slot: 1,
          cwd: process.cwd(), command, autorun: false, shell: '/bin/sh',
          url: 'http://127.0.0.1:7331', scrollback: 100, resume: conv as never,
        })
        live.push(s)
        return s
      } finally {
        process.env['PATH'] = prev
      }
    }

    it('types claude --resume into the shell and remembers the conversation', async () => {
      const s = await resumed({ id, cwd: process.cwd() })
      expect(s.claude).toEqual({ id, cwd: process.cwd() })
      await waitFor(() => s.serialize().includes(`FAKE-CLAUDE --resume ${id}`))
    })

    it('goes to the directory Claude was started in first', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-conv-'))
      const s = await resumed({ id, cwd: dir })
      await waitFor(() => s.serialize().includes(`FAKE-CLAUDE --resume ${id}`))
      s.write('echo "AT=$(pwd)"\n')
      await waitFor(() => s.serialize().includes(`AT=${dir}`))
    })

    it('never types an id that is not a UUID', async () => {
      const s = await resumed({ id: '$(touch /tmp/pwned)', cwd: process.cwd() })
      expect(s.claude).toBeNull()
      await new Promise((r) => setTimeout(r, 900))
      expect(s.serialize()).not.toContain('--resume')
    })

    it('leaves the prompt alone once the user has typed', async () => {
      const s = await resumed({ id, cwd: process.cwd() })
      s.write('echo mine\n')
      await new Promise((r) => setTimeout(r, 900))
      expect(s.serialize()).not.toContain('FAKE-CLAUDE')
    })
  })

  it("does not hand a tile the Claude session tring itself was started from", async () => {
    process.env['CLAUDE_CODE_SESSION_ID'] = 'parent'
    process.env['CLAUDE_CODE_CHILD_SESSION'] = '1'
    process.env['CLAUDE_CODE_USE_BEDROCK'] = 'kept'
    try {
      const s = make()
      s.write('echo "SID=[$CLAUDE_CODE_SESSION_ID] CHILD=[$CLAUDE_CODE_CHILD_SESSION] BR=[$CLAUDE_CODE_USE_BEDROCK]"\n')
      await waitFor(() => s.serialize().includes('SID=[] CHILD=[] BR=[kept]'))
    } finally {
      delete process.env['CLAUDE_CODE_SESSION_ID']
      delete process.env['CLAUDE_CODE_CHILD_SESSION']
      delete process.env['CLAUDE_CODE_USE_BEDROCK']
    }
  })

  it('validates conversations: UUID ids, absolute cwds only', () => {
    const id = '0b9f3c1e-6a2d-4f3b-9c8e-1d2e3f4a5b6c'
    expect(claudeConversation({ id, cwd: '/x' })).toEqual({ id, cwd: '/x' })
    expect(claudeConversation({ id, cwd: 'rel/x' })).toEqual({ id, cwd: '' })
    expect(claudeConversation({ id: 'nope', cwd: '/x' })).toBeNull()
    expect(claudeConversation(null)).toBeNull()
  })

  it('setClaude records, ignores repeats and junk, and forgets on null', () => {
    const s = make()
    let changes = 0
    s.onClaudeChange = () => changes++
    const conv = { id: '0b9f3c1e-6a2d-4f3b-9c8e-1d2e3f4a5b6c', cwd: '/x' }
    s.setClaude(conv)
    s.setClaude({ ...conv })
    s.setClaude({ id: 'bad', cwd: '/x' })
    expect(s.claude).toEqual(conv)
    s.setClaude(null)
    expect(s.claude).toBeNull()
    expect(changes).toBe(2)
  })
})

describe('exitNote', () => {
  it('says how it ended, and offers its conversation back only when it ran one', () => {
    expect(exitNote(1, true)).toBe('exited with code 1: restart it, or resume its conversation, from its tile')
    expect(exitNote(0, false)).toBe('exited with code 0: restart it from its tile')
    expect(exitNote(undefined, false)).toBe('exited: restart it from its tile')
  })
})
