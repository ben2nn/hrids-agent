// Gateway 集成测试：健康检查、鉴权、会话生命周期、WebSocket 控制消息
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startGateway, type GatewayHandle } from '../helpers/gatewayHarness.js'

const OLLAMA_SESSION = {
  provider: 'ollama',
  model: 'llama3',
  baseUrl: 'http://127.0.0.1:1/v1',
  permissionMode: 'craft' as const,
}

describe('Gateway（无鉴权）', () => {
  let gateway: GatewayHandle

  beforeAll(async () => {
    gateway = await startGateway()
  })

  afterAll(async () => {
    await gateway.stop()
  })

  it('GET /health 返回 ok', async () => {
    const res = await gateway.fetch('/health')
    expect(res.status).toBe(200)
    const body = await res.json() as { status: string; authMode: string }
    expect(body.status).toBe('ok')
    expect(body.authMode).toBe('none')
  })

  it('GET /sessions 初始为空数组', async () => {
    const res = await gateway.fetch('/sessions')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([])
  })

  it('创建会话 → WS 连接 → set_cwd → 删除会话', async () => {
    const createRes = await gateway.fetch('/sessions', {
      method: 'POST',
      body: JSON.stringify(OLLAMA_SESSION),
    })
    expect(createRes.status).toBe(200)
    const session = await createRes.json() as { id: string; status: string; permissionMode: string }
    expect(session.id).toBeTruthy()
    expect(session.permissionMode).toBe('craft')

    const ws = await gateway.connect(session.id)
    try {
      const ready = await ws.waitFor(m => m.type === 'ready')
      expect(ready.sessionId).toBe(session.id)

      // F-1 回归：set_cwd 不再因 ESM require 抛异常
      ws.send({ type: 'set_cwd', cwd: process.cwd() })
      const changed = await ws.waitFor(m => m.type === 'cwd_changed')
      expect(changed.cwd).toBe(process.cwd())

      ws.send({ type: 'set_cwd', cwd: 'not-a-real-directory-xyz' })
      const error = await ws.waitFor(m => m.type === 'error')
      expect(String(error.message)).toContain('路径不存在')
    } finally {
      await ws.close()
    }

    const singleRes = await gateway.fetch(`/sessions/${session.id}`)
    expect(singleRes.status).toBe(200)

    const deleteRes = await gateway.fetch(`/sessions/${session.id}`, { method: 'DELETE' })
    expect(deleteRes.status).toBe(200)

    const goneRes = await gateway.fetch(`/sessions/${session.id}`)
    expect(goneRes.status).toBe(404)
  })

  it('拒绝非法 resume 会话 ID', async () => {
    const res = await gateway.fetch('/sessions', {
      method: 'POST',
      body: JSON.stringify({ ...OLLAMA_SESSION, resume: '../../evil' }),
    })
    expect(res.status).toBe(400)
  })

  it('访问不存在的会话返回 404', async () => {
    const res = await gateway.fetch('/sessions/no-such-session')
    expect(res.status).toBe(404)
  })
})

describe('Gateway（静态 Token 鉴权）', () => {
  let gateway: GatewayHandle
  const token = 'test-secret-token'

  beforeAll(async () => {
    gateway = await startGateway({ authToken: token })
  })

  afterAll(async () => {
    await gateway.stop()
  })

  it('/health 无需鉴权', async () => {
    const res = await gateway.fetch('/health')
    expect(res.status).toBe(200)
    const body = await res.json() as { authMode: string }
    expect(body.authMode).toBe('token')
  })

  it('受保护接口缺少 token 返回 401', async () => {
    const res = await gateway.fetch('/sessions')
    expect(res.status).toBe(401)
  })

  it('携带正确 token 可通过', async () => {
    const res = await gateway.fetch('/sessions', {}, token)
    expect(res.status).toBe(200)
  })

  it('错误 token 返回 401', async () => {
    const res = await gateway.fetch('/sessions', {}, 'wrong-token')
    expect(res.status).toBe(401)
  })
})
