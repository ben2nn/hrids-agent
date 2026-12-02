import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { loadConfig, _resetConfigCache } from '../../src/core/Config.js'
import { getTestConfigDir, resetTestHome } from '../helpers/tempHome.js'

describe('Config secret refs', () => {
  beforeEach(() => {
    resetTestHome()
    process.env.HRIDS_TEST_KEY = 'sk-test-primary'
    process.env.HRIDS_TEST_FALLBACK_KEY = 'sk-test-fallback'
    writeFileSync(join(getTestConfigDir(), 'config.yaml'), [
      'apiKey: "${HRIDS_TEST_KEY}"',
      'llm:',
      '  fallbacks:',
      '    - provider: openai',
      '      models: [gpt-4o]',
      '      apiKey: "env:HRIDS_TEST_FALLBACK_KEY"',
    ].join('\n'), 'utf-8')
    _resetConfigCache()
  })

  afterEach(() => {
    delete process.env.HRIDS_TEST_KEY
    delete process.env.HRIDS_TEST_FALLBACK_KEY
    _resetConfigCache()
  })

  it('将 ${ENV} / env:ENV 解析为环境变量值', () => {
    const config = loadConfig()
    expect(config.apiKey).toBe('sk-test-primary')
    expect(config.llm?.fallbacks?.[0]?.apiKey).toBe('sk-test-fallback')
  })

  it('环境变量缺失时解析为空字符串，不保留占位符', () => {
    delete process.env.HRIDS_TEST_KEY
    const config = loadConfig()
    expect(config.apiKey).toBe('')
  })
})
