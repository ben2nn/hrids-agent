// E2E：Gateway + WebSocket + 真实 HTTP Provider（本地假 OpenAI 兼容服务）
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { startGateway, type GatewayHandle } from '../helpers/gatewayHarness.js'

function startFakeOpenAI(): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    if (!req.url?.endsWith('/chat/completions')) {
      res.statusCode = 404
      res.end('not found')
      return
    }

    // 消费请求体，避免 keep-alive 问题
    req.resume()
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })

    const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
    send({ choices: [{ delta: { content: '你好，' } }] })
    send({ choices: [{ delta: { content: '我是测试模型' } }] })
    send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 8 } })
    res.write('data: [DONE]\n\n')
    res.end()
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1` })
    })
  })
}

describe('E2E：Gateway 对话主链路', () => {
  let gateway: GatewayHandle
  let fake: { server: Server; baseUrl: string }

  beforeAll(async () => {
    fake = await startFakeOpenAI()
    gateway = await startGateway()
  })

  afterAll(async () => {
    await gateway.stop()
    await new Promise<void>(resolve => fake.server.close(() => resolve()))
  })

  it('发送消息 → 流式文本 → done → 历史可查', async () => {
    const createRes = await gateway.fetch('/sessions', {
      method: 'POST',
      body: JSON.stringify({
        provider: 'ollama',
        model: 'fake-model',
        baseUrl: fake.baseUrl,
        permissionMode: 'craft',
      }),
    })
    expect(createRes.status).toBe(200)
    const session = await createRes.json() as { id: string }

    const ws = await gateway.connect(session.id)
    try {
      await ws.waitFor(m => m.type === 'ready')
      ws.send({ type: 'message', content: '你好' })

      const delta = await ws.waitFor(m => m.type === 'text_delta', 10000)
      expect(String(delta.delta).length).toBeGreaterThan(0)
      await ws.waitFor(m => m.type === 'done', 10000)

      // 历史接口能看到用户消息与助手回复
      const historyRes = await gateway.fetch(`/sessions/${session.id}/messages`)
      expect(historyRes.status).toBe(200)
      const history = await historyRes.json() as Array<{ type: string; content?: string }>
      expect(history.some(m => m.type === 'user' && m.content?.includes('你好'))).toBe(true)
      expect(history.some(m => m.type === 'assistant' && m.content?.includes('我是测试模型'))).toBe(true)
    } finally {
      await ws.close()
    }

    await gateway.fetch(`/sessions/${session.id}`, { method: 'DELETE' })
  }, 30000)
})
