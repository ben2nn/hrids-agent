import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'unit',
    globals: true,
    environment: 'node',
    pool: 'forks',
    include: ['tests/unit/**/*.test.ts', 'src/**/*.test.ts'],
    exclude: ['node_modules', 'dist', '**/node_modules/**'],
    setupFiles: ['tests/setup.ts'],
    testTimeout: 10000,
    hookTimeout: 10000,
    passWithNoTests: false,
  },
})
