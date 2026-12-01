import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'integration',
    globals: true,
    environment: 'node',
    pool: 'forks',
    include: ['tests/integration/**/*.test.ts'],
    exclude: ['node_modules', 'dist', '**/node_modules/**'],
    setupFiles: ['tests/setup.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    passWithNoTests: false,
  },
})
