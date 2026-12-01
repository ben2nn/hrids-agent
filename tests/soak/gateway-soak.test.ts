// 浸泡测试：多会话并发、多轮对话、无未捕获异常
// 本地默认短跑；nightly 通过 SOAK_SESSIONS / SOAK_ROUNDS 放大。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { startGateway, type GatewayHandle, type WsHandle } from '../helpers/gatewayHarness.js'

const SESSIONS = Number(process.env.SOAK_SESSIONS ?? 2)
const ROUNDS = Number(process.env.SOAK_ROUNDS ?? 3)

const unhandled: unknown[] = []
process.on('unhandledRejection', reason => unhandled.push(reason))

function startFakeProvider(): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    req.resume()
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
    send({ choices: [{ delta: { content: 'ok' } }] })
    send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } })
    res.write('data: [DONE]\n\n')
    res.end()
  })

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1` })
    })
  })
}

describe('浸泡：Gateway 多会话多轮', () => {
  let gateway: GatewayHandle
  let fake: { server: Server; baseUrl: string }
  const sessionIds: string[] = []
  const sockets: WsHandle[] = []

  beforeAll(async () => {
    fake = await startFakeProvider()
    gateway = await startGateway()
  })

  afterAll(async () => {
    for (const ws of sockets) {
      try { await ws.close() } catch { /* ignore */ }
    }
    for (const id of sessionIds) {
      try { await gateway.fetch(`/sessions/${id}`, { method: 'DELETE' }) } catch { /* ignore */ }
    }
    await gateway.stop()
    await new Promise<void>(resolve => fake.server.close(() => resolve()))
  })

  it(`${SESSIONS} 个会话 × ${ROUNDS} 轮对话全部完成`, async () => {
    const rssBefore = process.memoryUsage().rss

    for (let i = 0; i < SESSIONS; i++) {
      const res = await gateway.fetch('/sessions', {
        method: 'POST',
        body: JSON.stringify({
          provider: 'ollama',
          model: 'soak-model',
          baseUrl: fake.baseUrl,
          permissionMode: 'craft',
        }),
      })
      expect(res.status).toBe(200)
      const session = await res.json() as { id: string }
      sessionIds.push(session.id)
      sockets.push(await gateway.connect(session.id))
    }

    await Promise.all(sockets.map(async (ws, index) => {
      await ws.waitFor(m => m.type === 'ready')
      for (let round = 0; round < ROUNDS; round++) {
        const before = ws.messages.filter(m => m.type === 'done').length
        ws.send({ type: 'message', content: `round-${index}-${round}` })
        await ws.waitFor(
          m => m.type === 'done' && ws.messages.filter(x => x.type === 'done').length > before,
          15000,
        )
      }
    }))

    const rssAfter = process.memoryUsage().rss
    const growthMb = Math.round((rssAfter - rssBefore) / 1024 / 1024)
    console.log(`[soak] sessions=${SESSIONS} rounds=${ROUNDS} rssGrowth=${growthMb}MB`)

    expect(unhandled).toEqual([])
    expect(growthMb).toBeLessThan(512)
    for (const ws of sockets) {
      expect(ws.messages.filter(m => m.type === 'done')).toHaveLength(ROUNDS)
    }
  }, 300000)
})
