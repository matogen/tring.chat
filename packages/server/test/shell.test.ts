import { describe, it, expect } from 'vitest'
import { commandArgs, defaultShell, interactiveArgs, isShellPrompt } from '../src/shell.ts'

describe('shell resolution', () => {
  it('passes commands the way each shell expects', () => {
    expect(commandArgs('/bin/bash', 'echo hi')).toEqual(['-c', 'echo hi'])
    expect(commandArgs('/usr/bin/zsh', 'echo hi')).toEqual(['-c', 'echo hi'])
    expect(commandArgs('powershell.exe', 'echo hi')).toEqual(['-NoLogo', '-Command', 'echo hi'])
    expect(commandArgs('pwsh', 'echo hi')).toEqual(['-NoLogo', '-Command', 'echo hi'])
    expect(commandArgs('C:\\Windows\\System32\\cmd.exe', 'echo hi')).toEqual(['/c', 'echo hi'])
  })

  it('drives a WSL shell from a Windows-native daemon', () => {
    expect(commandArgs('wsl.exe', 'echo hi')).toEqual(['-e', 'bash', '-lc', 'echo hi'])
  })

  it('matches on the basename, so a full path works and case does not matter', () => {
    expect(commandArgs('C:\\Program Files\\PowerShell\\7\\PWSH.EXE', 'x'))
      .toEqual(['-NoLogo', '-Command', 'x'])
  })

  it('starts PowerShell without its banner, and other shells bare', () => {
    expect(interactiveArgs('powershell.exe')).toEqual(['-NoLogo'])
    expect(interactiveArgs('/bin/bash')).toEqual([])
  })

  it('honours TRING_SHELL over the platform default', () => {
    const prev = process.env['TRING_SHELL']
    process.env['TRING_SHELL'] = '/usr/bin/fish'
    try {
      expect(defaultShell()).toBe('/usr/bin/fish')
    } finally {
      if (prev === undefined) delete process.env['TRING_SHELL']
      else process.env['TRING_SHELL'] = prev
    }
  })

  it('falls back to $SHELL on this platform rather than a hardcoded path', () => {
    expect(defaultShell()).toBe(process.env['SHELL'] ?? '/bin/bash')
  })
})

describe('isShellPrompt', () => {
  it('knows a bare prompt: PowerShell, cmd, a POSIX shell', () => {
    for (const line of [
      'PS C:\\Matogen\\Internal Matogen\\bampro.worktrees\\CHV-2864-4>',
      'PS C:\\Users\\User> ',
      'C:\\Windows\\System32>',
      'ruan@box:~/src/api$',
      'root@box:/srv# ',
      '(.venv) ruan@box:~/src/api$',
      '$',
    ]) expect(isShellPrompt(line), line).toBe(true)
  })

  it("is not a prompt with a command typed after it, or Claude Code's own screen", () => {
    for (const line of [
      'PS C:\\Users\\User> claude --resume 0b9f3c1e-6a2d-4f3b-9c8e-1d2e3f4a5b6c',
      'ruan@box:~/src/api$ claude',
      '  ? for shortcuts',
      '  ⏵⏵ auto mode on (shift+tab to cycle)',
      '│ >                                                       │',
      '╰──────────────────────────────────────────────────────────╯',
      '> ',
      'tring restarted, and reopened this conversation. You were coding CHV-2864-4.',
      '',
    ]) expect(isShellPrompt(line), line).toBe(false)
  })
})
