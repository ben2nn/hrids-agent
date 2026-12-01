import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'e2e',
    globals: true,
    environment: 'node',
    pool: 'forks',
    include: ['tests/e2e/**/*.test.ts'],
    exclude: ['node_modules', 'dist', '**/node_modules/**'],
    setupFiles: ['tests/setup.ts'],
    testTimeout: 60000,
    hookTimeout: 60000,
    passWithNoTests: false,
  },
})
