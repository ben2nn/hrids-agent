// E2E：工具调用 + 权限询问 → 批准 → 文件落盘
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startGateway, type GatewayHandle } from '../helpers/gatewayHarness.js'

function startFakeToolProvider(): Promise<{ server: Server; baseUrl: string; calls: () => number }> {
  let callCount = 0
  const server = createServer((req, res) => {
    req.resume()
    callCount++
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`)

    if (callCount === 1) {
      const args = JSON.stringify({ path: 'hello.txt', content: 'from e2e' })
      send({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_1',
              function: { name: 'file_write', arguments: args },
            }],
          },
        }],
      })
      send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10 } })
    } else {
      send({ choices: [{ delta: { content: '文件已写入' } }] })
      send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 5 } })
    }
    res.write('data: [DONE]\n\n')
    res.end()
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1`, calls: () => callCount })
    })
  })
}

describe('E2E：权限流程', () => {
  let gateway: GatewayHandle
  let fake: { server: Server; baseUrl: string; calls: () => number }
  let sessionCwd: string

  beforeAll(async () => {
    fake = await startFakeToolProvider()
    gateway = await startGateway()
    sessionCwd = mkdtempSync(join(tmpdir(), 'hrids-e2e-cwd-'))
  })

  afterAll(async () => {
    await gateway.stop()
    await new Promise<void>(resolve => fake.server.close(() => resolve()))
    rmSync(sessionCwd, { recursive: true, force: true })
  })

  it('ask 模式下 permission_request → 批准 → file_write 执行 → done', async () => {
    const createRes = await gateway.fetch('/sessions', {
      method: 'POST',
      body: JSON.stringify({
        provider: 'ollama',
        model: 'fake-tool-model',
        baseUrl: fake.baseUrl,
        permissionMode: 'ask',
        cwd: sessionCwd,
      }),
    })
    expect(createRes.status).toBe(200)
    const session = await createRes.json() as { id: string }

    const ws = await gateway.connect(session.id)
    try {
      await ws.waitFor(m => m.type === 'ready')
      ws.send({ type: 'message', content: '写一个文件' })

      const permission = await ws.waitFor(m => m.type === 'permission_request', 10000)
      expect(permission.toolName).toBe('file_write')
      expect(permission.key).toBeTruthy()

      ws.send({
        type: 'permission_reply',
        key: permission.key,
        granted: true,
        session: true,
        ruleContent: permission.ruleContent,
      })

      const toolEnd = await ws.waitFor(m => m.type === 'tool_end', 10000)
      expect(toolEnd.toolName).toBe('file_write')
      expect(toolEnd.status).toBe('success')
      expect(String(toolEnd.result)).toContain('hello.txt')

      await ws.waitFor(m => m.type === 'done', 10000)
    } finally {
      await ws.close()
    }

    const file = join(sessionCwd, 'hello.txt')
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('from e2e')
    expect(fake.calls()).toBeGreaterThanOrEqual(2)

    await gateway.fetch(`/sessions/${session.id}`, { method: 'DELETE' })
  }, 30000)
})
