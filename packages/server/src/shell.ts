/**
 * Which shell to spawn, and how to hand it a command.
 *
 * Windows has no $SHELL, so the POSIX default would spawn /bin/bash and fail
 * every session. And `-c` is a POSIX convention: PowerShell wants -Command,
 * cmd wants /c, and wsl.exe wants a shell of its own to pass it to.
 */

// Split on both separators rather than path.basename: that only treats "\\"
// as a separator when running ON Windows, so the same shell string would be
// read two different ways depending on the host. A shell's name should not.
function base(shell: string): string {
  const name = shell.split(/[\\/]/).pop() ?? shell
  return name.toLowerCase().replace(/\.exe$/, '')
}

export function defaultShell(): string {
  const override = process.env['TRING_SHELL']
  if (override) return override
  if (process.platform === 'win32') {
    // Present on every supported Windows and what developers expect. COMSPEC
    // is the fallback only if PowerShell has been removed.
    return 'powershell.exe'
  }
  return process.env['SHELL'] ?? '/bin/bash'
}

/** Args that make `shell` run `command`. */
export function commandArgs(shell: string, command: string): string[] {
  switch (base(shell)) {
    case 'powershell':
    case 'pwsh':
      return ['-NoLogo', '-Command', command]
    case 'cmd':
      return ['/c', command]
    case 'wsl':
      // A Windows-native app driving WSL shells — the arrangement chosen in
      // the spec, reachable with `tring --shell wsl.exe`.
      return ['-e', 'bash', '-lc', command]
    default:
      return ['-c', command]
  }
}

/** True when `cd <path>` is the right way to move this shell. */
export function usesPosixCd(shell: string): boolean {
  const b = base(shell)
  return b !== 'cmd' && b !== 'powershell' && b !== 'pwsh'
}

/** Single-quote a path for a POSIX shell, including paths containing quotes. */
export function shQuote(p: string): string {
  return `'${p.replace(/'/g, `'\\''`)}'`
}

/**
 * A screen line that is a shell's prompt with nothing typed after it, so no
 * program is running in the terminal: PowerShell's `PS C:\dir>`, cmd's
 * `C:\dir>`, a POSIX `user@host:~/dir$` (a venv's `(env) ` before it), or a
 * bare `$`. Claude Code's screen never ends on one: its last line is its
 * input box or the hints under it. A prompt this does not know reads as
 * "not a prompt", which only makes tring wait rather than type.
 */
export function isShellPrompt(line: string): boolean {
  const l = line.trim()
  return /^PS [^>]*>$/.test(l) ||
    /^[A-Za-z]:\\[^>]*>$/.test(l) ||
    /^(\([^)]*\) )?[\w.-]+@[\w.-]+[: ][^$#%]*[$#%]$/.test(l) ||
    /^[$#%]$/.test(l)
}

/**
 * What is typed after a shell's prompt on this line: '' for a bare prompt,
 * null when the line is no prompt at all. The prompts are isShellPrompt's.
 */
export function promptInput(line: string): string | null {
  const l = line.trim()
  // PowerShell's and cmd's end at `>`, and cmd's input follows it without a space.
  const win = /^(?:PS [^>]*>|[A-Za-z]:\\[^>]*>)(.*)$/.exec(l)
  if (win) return win[1]!.trim()
  const posix = /^(?:(?:\([^)]*\) )?[\w.-]+@[\w.-]+[: ][^$#%]*[$#%]|[$#%])(?:\s(.*))?$/.exec(l)
  return posix ? (posix[1] ?? '').trim() : null
}

/** Args for a plain interactive shell, with no command to run. */
export function interactiveArgs(shell: string): string[] {
  switch (base(shell)) {
    case 'powershell':
    case 'pwsh':
      return ['-NoLogo']
    default:
      return []
  }
}
