import { describe, it, expect } from 'vitest'
import { detectQuirks } from '../src/workflow/handoff.ts'

describe('what tring can tell about a worktree before an agent trips over it', () => {
  const base = { root: 'C:\\src\\driver', worktreeHasModules: true, rootHasModules: true }

  it('on Windows, flags npm scripts that set variables POSIX-style', () => {
    const scripts = { test: 'NODE_ENV=test vitest run', build: 'tsc -b', 'test:e2e': 'npm run build && PORT=0 node e2e.js' }
    const [q] = detectQuirks({ ...base, platform: 'win32', scripts })
    expect(q).toMatch(/^npm scripts test, test:e2e set variables POSIX-style/)
    expect(q).toContain('Git Bash')
    expect(detectQuirks({ ...base, platform: 'linux', scripts })).toEqual([])
    expect(detectQuirks({ ...base, platform: 'win32', scripts: { test: 'vitest run', lint: 'eslint . --max-warnings=0' } })).toEqual([])
  })

  it('flags a worktree without node_modules beside a checkout that has them', () => {
    expect(detectQuirks({ ...base, platform: 'win32', scripts: { test: 'vitest run' }, worktreeHasModules: false }))
      .toEqual(['This worktree has no node_modules; the main checkout (C:\\src\\driver) has. Run `npm ci` here, or set NODE_PATH=C:\\src\\driver\\node_modules for tools such as vitest.'])
    // Not a node project: nothing to say.
    expect(detectQuirks({ ...base, platform: 'win32', scripts: null, worktreeHasModules: false })).toEqual([])
  })
})
