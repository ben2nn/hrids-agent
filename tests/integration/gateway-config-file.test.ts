// Gateway 集成回归：/api/config-file 脱敏往返 + 跨站写请求防护（审查 P0 修复）
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { startGateway, type GatewayHandle } from '../helpers/gatewayHarness.js'
import { getTestConfigDir, resetTestHome } from '../helpers/tempHome.js'

const CONFIG_YAML = [
  'model: deepseek-chat',
  'apiKey: sk-super-secret-123',
  'gateway:',
  '  port: 3282',
  '  token: gw-token-abc',
].join('\n')

describe('Gateway /api/config-file 安全回归', () => {
  let gateway: GatewayHandle

  beforeAll(async () => {
    resetTestHome()
    writeFileSync(`${getTestConfigDir()}/config.yaml`, CONFIG_YAML, 'utf-8')
    gateway = await startGateway()
  })

  afterAll(async () => {
    await gateway.stop()
    resetTestHome()
  })

  it('GET /api/config-file 不返回任何密钥明文，秘密字段为 ***', async () => {
    const res = await gateway.fetch('/api/config-file')
    expect(res.status).toBe(200)
    const body = await res.json() as { content: string }
    expect(body.content).not.toContain('sk-super-secret-123')
    expect(body.content).not.toContain('gw-token-abc')
    expect(body.content).toContain('***')
    expect(body.content).toContain('deepseek-chat')
  })

  it('PUT 保存：*** 占位符回填为磁盘原值，新字段正常写入', async () => {
    const res = await gateway.fetch('/api/config-file', {
      method: 'PUT',
      body: JSON.stringify({
        content: [
          'model: new-model',
          'apiKey: "***"',
          'gateway:',
          '  port: 3282',
          '  token: "***"',
          'agent:',
          '  maxTurns: 42',
        ].join('\n'),
      }),
    })
    expect(res.status).toBe(200)

    const onDisk = readFileSync(`${getTestConfigDir()}/config.yaml`, 'utf-8')
    // 密钥与 token 保留原值（可能是 ${ENV} 引用）
    expect(onDisk).toContain('sk-super-secret-123')
    expect(onDisk).toContain('gw-token-abc')
    // 非秘密修改生效
    expect(onDisk).toContain('new-model')
    expect(onDisk).toContain('maxTurns: 42')
  })

  it('PUT 保存：用户填入新密钥 → 直接采用新值', async () => {
    const res = await gateway.fetch('/api/config-file', {
      method: 'PUT',
      body: JSON.stringify({ content: 'model: m\napiKey: sk-rotated-key\n' }),
    })
    expect(res.status).toBe(200)
    const onDisk = readFileSync(`${getTestConfigDir()}/config.yaml`, 'utf-8')
    expect(onDisk).toContain('sk-rotated-key')
    expect(onDisk).not.toContain('sk-super-secret-123')
  })

  it('跨站写请求（Origin 与 Host 不一致）被 403 拒绝', async () => {
    const res = await gateway.fetch('/api/config-file', {
      method: 'PUT',
      headers: { Origin: 'https://evil.example' },
      body: JSON.stringify({ content: 'model: hacked\n' }),
    })
    expect(res.status).toBe(403)
    // 磁盘未被篡改
    const onDisk = readFileSync(`${getTestConfigDir()}/config.yaml`, 'utf-8')
    expect(onDisk).toContain('sk-rotated-key')
    expect(onDisk).not.toContain('hacked')
  })

  it('同源写请求（Origin 与 Host 一致）不受影响', async () => {
    const res = await gateway.fetch('/api/config-file', {
      method: 'PUT',
      headers: { Origin: gateway.baseUrl },
      body: JSON.stringify({ content: `model: same-origin-ok\napiKey: "***"\n` }),
    })
    expect(res.status).toBe(200)
    const onDisk = existsSync(`${getTestConfigDir()}/config.yaml`)
      ? readFileSync(`${getTestConfigDir()}/config.yaml`, 'utf-8')
      : ''
    expect(onDisk).toContain('same-origin-ok')
  })
})
