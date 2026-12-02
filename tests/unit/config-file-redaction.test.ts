// 回归测试：config.yaml 脱敏与 *** 回填（审查 P0 修复）
//
// 旧 GET /api/config-file 返回 config.yaml 原文（含全部密钥），
// 与 /mcp 的脱敏策略冲突；PUT 直接落盘提交内容。
// 修复后：GET 深度脱敏；PUT 中 *** 占位符用磁盘原值（含 ${ENV} 引用）回填。
import { describe, it, expect } from 'vitest'
import { redactConfigDeep, restoreRedacted } from '../../src/gateway/server.js'

describe('redactConfigDeep', () => {
  it('脱敏任意层级的秘密字段', () => {
    const config = {
      model: 'deepseek-chat',
      apiKey: 'sk-top-secret',
      llm: { fallbacks: [{ provider: 'anthropic', apiKey: 'sk-anthropic', models: ['claude'] }] },
      gateway: { token: 'gw-token-xyz', port: 3282, users: [{ username: 'alice', password: 'pw-123' }] },
      customProviders: [{ name: 'acme', apiKey: 'sk-acme', baseUrl: 'https://acme.example' }],
    }
    const redacted = redactConfigDeep(config) as Record<string, unknown>

    expect(redacted.model).toBe('deepseek-chat')
    expect(redacted.apiKey).toBe('***')
    const llm = redacted.llm as { fallbacks: Array<{ apiKey: string; provider: string }> }
    expect(llm.fallbacks[0].apiKey).toBe('***')
    expect(llm.fallbacks[0].provider).toBe('anthropic')
    const gateway = redacted.gateway as { token: string; port: number; users: Array<{ password: string; username: string }> }
    expect(gateway.token).toBe('***')
    expect(gateway.port).toBe(3282)
    expect(gateway.users[0].password).toBe('***')
    expect(gateway.users[0].username).toBe('alice')
    expect((redacted.customProviders as Array<{ apiKey: string }>)[0].apiKey).toBe('***')
  })

  it('不误伤普通字段（maxTokens / timeoutMs 等）', () => {
    const config = { agent: { maxTokens: 8096, maxTurns: 50 }, multiAgent: { defaultTimeoutMs: 300000 } }
    const redacted = redactConfigDeep(config) as typeof config
    expect(redacted.agent.maxTokens).toBe(8096)
    expect(redacted.agent.maxTurns).toBe(50)
    expect(redacted.multiAgent.defaultTimeoutMs).toBe(300000)
  })

  it('MCP env 对象整体隐藏值（键名保留）', () => {
    const config = {
      mcpServers: [{ name: 'fs', command: 'npx', args: ['--token=abc123', '-y'], env: { API_KEY: 'k1', MODE: 'debug' } }],
    }
    const redacted = redactConfigDeep(config) as { mcpServers: Array<{ env: Record<string, string>; args: string[] }> }
    expect(redacted.mcpServers[0].env.API_KEY).toBe('***')
    expect(redacted.mcpServers[0].env.MODE).toBe('***')
    // args 走 redactMcpConfig 同款规则，此处不重复处理，保持原样
    expect(redacted.mcpServers[0].args).toEqual(['--token=abc123', '-y'])
  })

  it('${ENV} 引用值本身同样被脱敏（引用不出服务器）', () => {
    const redacted = redactConfigDeep({ apiKey: '${SECRET_KEY}' }) as { apiKey: string }
    expect(redacted.apiKey).toBe('***')
  })
})

describe('restoreRedacted', () => {
  it('*** 占位符用磁盘原值回填（含 ${ENV} 引用）', () => {
    const existing = {
      apiKey: '${SECRET_KEY}',
      gateway: { token: 'real-token' },
    }
    const submitted = {
      apiKey: '***',
      model: 'new-model',
      gateway: { token: '***' },
    }
    const restored = restoreRedacted(submitted, existing) as typeof existing & { model: string }
    expect(restored.apiKey).toBe('${SECRET_KEY}')
    expect(restored.gateway.token).toBe('real-token')
    expect(restored.model).toBe('new-model')
  })

  it('用户填入新值 → 采用新值', () => {
    const restored = restoreRedacted({ apiKey: 'sk-brand-new' }, { apiKey: 'sk-old' }) as { apiKey: string }
    expect(restored.apiKey).toBe('sk-brand-new')
  })

  it('嵌套数组按位置回填，长度不一致不崩溃', () => {
    const existing = { fallbacks: [{ apiKey: 'sk-a' }, { apiKey: 'sk-b' }] }
    const submitted = { fallbacks: [{ apiKey: '***' }, { apiKey: '***' }, { apiKey: 'sk-c' }] }
    const restored = restoreRedacted(submitted, existing) as { fallbacks: Array<{ apiKey: string }> }
    expect(restored.fallbacks[0].apiKey).toBe('sk-a')
    expect(restored.fallbacks[1].apiKey).toBe('sk-b')
    expect(restored.fallbacks[2].apiKey).toBe('sk-c')
  })

  it('非秘密字段不受影响，嵌套结构完整保留', () => {
    const existing = { agent: { maxTurns: 50, apiKey: 'real' }, model: 'm1' }
    const submitted = { agent: { maxTurns: 99, apiKey: '***' }, model: 'm2' }
    const restored = restoreRedacted(submitted, existing) as typeof existing
    expect(restored.agent.maxTurns).toBe(99)
    expect(restored.agent.apiKey).toBe('real')
    expect(restored.model).toBe('m2')
  })
})
