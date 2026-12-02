// E2E：Gateway 静态 Token 鉴权链路
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startGateway, type GatewayHandle } from '../helpers/gatewayHarness.js'

const TOKEN = 'e2e-secret-token'

describe('Gateway auth E2E', () => {
  let gateway: GatewayHandle

  beforeAll(async () => {
    gateway = await startGateway({ authToken: TOKEN })
  })

  afterAll(async () => {
    await gateway.stop()
  })

  it('/health 无需鉴权', async () => {
    const res = await gateway.fetch('/health')
    expect(res.status).toBe(200)
    const body = await res.json() as { status: string; authMode: string }
    expect(body.status).toBe('ok')
    expect(body.authMode).not.toBe('none')
  })

  it('/sessions 无 token 返回 401', async () => {
    const res = await gateway.fetch('/sessions')
    expect(res.status).toBe(401)
  })

  it('/sessions 错误 token 返回 401', async () => {
    const res = await gateway.fetch('/sessions', {}, 'wrong-token')
    expect(res.status).toBe(401)
  })

  it('/sessions 正确 token 可访问', async () => {
    const res = await gateway.fetch('/sessions', {}, TOKEN)
    expect(res.status).toBe(200)
    const list = await res.json() as unknown[]
    expect(Array.isArray(list)).toBe(true)
  })

  it('创建会话需要 token', async () => {
    const res = await gateway.fetch('/sessions', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', model: 'fake', permissionMode: 'craft' }),
    })
    expect(res.status).toBe(401)
  })
})
