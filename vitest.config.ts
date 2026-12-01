import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    pool: 'forks',
    // 默认套件 = 单元 + 集成（E2E/Soak 由独立脚本按需运行）
    include: ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts', 'src/**/*.test.ts'],
    exclude: ['node_modules', 'dist', '**/node_modules/**'],
    setupFiles: ['tests/setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/**/*.d.ts'],
      reportsDirectory: './coverage',
      thresholds: {
        statements: 38,
        branches: 65,
        functions: 45,
        lines: 38,
      },
    },
    testTimeout: 10000,
    hookTimeout: 10000,
    passWithNoTests: false,
  },
})
