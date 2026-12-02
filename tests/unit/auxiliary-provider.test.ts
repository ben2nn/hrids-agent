// 回归测试：辅助模型 provider 解析（审查 P1 修复）
//
// 旧实现用"主 provider/apiKey + auxiliaryModel 模型名"创建 Provider：
// 跨平台的模型名在创建时不会报错（只检查 key 存在），到运行时才失败，
// 此时只能降级为截断摘要 —— "创建失败回退主模型"的声明不成立。
// 修复后按模型名前缀推断 provider，并解析该平台自己的 key。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { writeFileSync } from 'node:fs'
import { _resetConfigCache } from '../../src/core/Config.js'
import type { ResolvedConfig } from '../../src/core/Config.js'
import { createAuxiliaryProvider } from '../../src/core/providers/auxiliary.js'
import { getTestConfigDir, resetTestHome } from '../helpers/tempHome.js'

function makeConfig(overrides: Partial<ResolvedConfig>): ResolvedConfig {
  return {
    agent: { auxiliaryModel: undefined },
    provider: undefined,
    apiKey: undefined,
    baseUrl: undefined,
    customProviders: [],
    ...overrides,
  } as ResolvedConfig
}

describe('createAuxiliaryProvider', () => {
  beforeEach(() => {
    resetTestHome()
  })

  afterEach(() => {
    // loadConfig 内部缓存指向测试目录，重置避免污染其他用例
    _resetConfigCache()
  })

  it('未配置 auxiliaryModel → 返回 null（沿用主模型）', () => {
    expect(createAuxiliaryProvider(makeConfig({ provider: 'deepseek', apiKey: 'sk-main' }))).toBeNull()
  })

  it('同平台模型 → 沿用主 provider 与主 key', () => {
    const provider = createAuxiliaryProvider(makeConfig({
      provider: 'deepseek',
      apiKey: 'sk-main',
      agent: { auxiliaryModel: 'deepseek-chat' },
    }))
    expect(provider).not.toBeNull()
    expect(provider?.name).toBe('deepseek')
    expect(provider?.model).toBe('deepseek-chat')
  })

  it('跨平台模型 → 按模型名推断 provider，并使用该平台自己的 key', () => {
    writeFileSync(`${getTestConfigDir()}/config.yaml`, [
      'llm:',
      '  fallbacks:',
      '    - provider: anthropic',
      '      models: [claude-3-5-haiku-20241022]',
      '      apiKey: sk-anthropic-fallback',
    ].join('\n'), 'utf-8')

    const provider = createAuxiliaryProvider(makeConfig({
      provider: 'deepseek',
      apiKey: 'sk-main',
      baseUrl: 'https://api.deepseek.com',
      agent: { auxiliaryModel: 'claude-3-5-haiku-20241022' },
    }))
    expect(provider).not.toBeNull()
    expect(provider?.name).toBe('anthropic')
    expect(provider?.model).toBe('claude-3-5-haiku-20241022')
    // 不得把主平台的 baseUrl 套在别家 provider 上
    expect((provider as { baseUrl?: string }).baseUrl).not.toBe('https://api.deepseek.com')
  })

  it('无法识别模型且未设置 provider → 创建失败，回退 null（主模型兜底）', () => {
    const provider = createAuxiliaryProvider(makeConfig({
      agent: { auxiliaryModel: 'totally-unknown-model-xyz' },
    }))
    expect(provider).toBeNull()
  })
})
