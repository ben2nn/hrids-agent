// M4：Gateway Inbox 队列 / steer / queue_status
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { startGateway, type GatewayHandle, type WsHandle } from '../helpers/gatewayHarness.js'

function startFakeProvider(delayMs = 150): Promise<{ server: Server; baseUrl: string }> {
  let calls = 0
  const server = createServer((req, res) => {
    req.resume()
    calls++
    const index = calls
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    const send = (obj: unknown) => {
      try { res.write(`data: ${JSON.stringify(obj)}\n\n`) } catch { /* ignore */ }
    }
    setTimeout(() => {
      send({ choices: [{ delta: { content: `reply-${index}` } }] })
      send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })
      try { res.write('data: [DONE]\n\n'); res.end() } catch { /* ignore */ }
    }, delayMs)
  })

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1` })
    })
  })
}

async function createSession(gateway: GatewayHandle, baseUrl: string): Promise<string> {
  const res = await gateway.fetch('/sessions', {
    method: 'POST',
    body: JSON.stringify({ provider: 'ollama', model: 'fake', baseUrl, permissionMode: 'craft' }),
  })
  expect(res.status).toBe(200)
  return (await res.json() as { id: string }).id
}

async function waitForDoneCount(ws: WsHandle, count: number): Promise<void> {
  await ws.waitFor(
    () => ws.messages.filter(m => m.type === 'done').length >= count,
    20000,
  )
}

describe('Gateway Inbox', () => {
  let gateway: GatewayHandle
  let fake: { server: Server; baseUrl: string }

  beforeAll(async () => {
    fake = await startFakeProvider(200)
    gateway = await startGateway()
  })

  afterAll(async () => {
    await gateway.stop()
    await new Promise<void>(resolve => fake.server.close(() => resolve()))
  })

  it('忙碌时排队，完成后依次执行', async () => {
    const sessionId = await createSession(gateway, fake.baseUrl)
    const ws = await gateway.connect(sessionId)
    try {
      await ws.waitFor(m => m.type === 'ready')
      ws.send({ type: 'message', content: 'first' })
      await ws.waitFor(m => m.type === 'request_start')

      ws.send({ type: 'message', content: 'second' })
      await ws.waitFor(m => m.type === 'queued')

      ws.send({ type: 'queue' })
      const queueStatus = await ws.waitFor(m => m.type === 'queue_status')
      expect(Number(queueStatus.nextTurn)).toBeGreaterThanOrEqual(1)

      await waitForDoneCount(ws, 2)

      const historyRes = await gateway.fetch(`/sessions/${sessionId}/messages`)
      const history = await historyRes.json() as Array<{ type: string; content?: string }>
      const userTexts = history.filter(m => m.type === 'user').map(m => m.content ?? '')
      expect(userTexts.some(t => t.includes('first'))).toBe(true)
      expect(userTexts.some(t => t.includes('second'))).toBe(true)
      const assistantTexts = history.filter(m => m.type === 'assistant').map(m => m.content ?? '')
      expect(assistantTexts.some(t => t.includes('reply-'))).toBe(true)
    } finally {
      await ws.close()
      await gateway.fetch(`/sessions/${sessionId}`, { method: 'DELETE' })
    }
  }, 30000)

  it('steer 进入下一轮，带插话标记', async () => {
    const sessionId = await createSession(gateway, fake.baseUrl)
    const ws = await gateway.connect(sessionId)
    try {
      await ws.waitFor(m => m.type === 'ready')
      ws.send({ type: 'message', content: 'first' })
      await ws.waitFor(m => m.type === 'request_start')

      ws.send({ type: 'steer', content: '中间插话' })
      const steered = await ws.waitFor(m => m.type === 'steer_queued')
      expect(String(steered.content)).toContain('中间插话')

      // 请求级 steer：中断当前 LLM 请求后在同一 run 内继续，只产生一次 done
      await waitForDoneCount(ws, 1)

      const historyRes = await gateway.fetch(`/sessions/${sessionId}/messages`)
      const history = await historyRes.json() as Array<{ type: string; content?: string }>
      const userTexts = history.filter(m => m.type === 'user').map(m => m.content ?? '')
      expect(userTexts.some(t => t.includes('[用户插话] 中间插话'))).toBe(true)
    } finally {
      await ws.close()
      await gateway.fetch(`/sessions/${sessionId}`, { method: 'DELETE' })
    }
  }, 30000)
})
