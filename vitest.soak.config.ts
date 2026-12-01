import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'soak',
    globals: true,
    environment: 'node',
    pool: 'forks',
    include: ['tests/soak/**/*.test.ts'],
    exclude: ['node_modules', 'dist', '**/node_modules/**'],
    setupFiles: ['tests/setup.ts'],
    testTimeout: 300000,
    hookTimeout: 300000,
    passWithNoTests: false,
  },
})
