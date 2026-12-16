import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    // End-to-end runs (a daemon and a real Claude Code) go alone: `npm run test:e2e`.
    // Beside the unit files they starve the ones that time a real shell.
    exclude: [...configDefaults.exclude, '**/*.e2e.test.ts'],
    environment: 'node',
  },
})
