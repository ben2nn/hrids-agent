// OpenAIProvider SSE 解析测试：分片文本、工具调用累积、错误处理
import { describe, it, expect, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { OpenAIProvider } from '../../src/core/providers/OpenAIProvider.js'
import type { StreamChunk } from '../../src/core/providers/types.js'

interface FakeServer {
  server: Server
  baseUrl: string
  requests: Array<Record<string, unknown>>
}

async function startServer(
  handler: (res: import('node:http').ServerResponse, body: Record<string, unknown>, call: number) => void,
): Promise<FakeServer> {
  const requests: Array<Record<string, unknown>> = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c as Buffer))
    req.on('end', () => {
      let body: Record<string, unknown> = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) } catch { /* ignore */ }
      requests.push(body)
      handler(res, body, requests.length)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return { server, baseUrl: `http://127.0.0.1:${port}/v1`, requests }
}

function sse(res: import('node:http').ServerResponse, obj: unknown): void {
  res.write(`data: ${JSON.stringify(obj)}\n\n`)
}

async function collect(gen: AsyncGenerator<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []
  for await (const chunk of gen) out.push(chunk)
  return out
}

describe('OpenAIProvider', () => {
  let fake: FakeServer | null = null

  afterEach(async () => {
    if (fake) {
      await new Promise<void>(resolve => fake!.server.close(() => resolve()))
      fake = null
    }
  })

  it('解析分片文本、usage 与结束原因', async () => {
    fake = await startServer((res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      // 故意把一个 JSON 行拆成两次 write
      res.write('data: {"choices":[{"delta":{"cont')
      res.write('ent":"你"}}]}\n\n')
      sse(res, { choices: [{ delta: { content: '好' } }] })
      sse(res, { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 3 } })
      res.write('data: [DONE]\n\n')
      res.end()
    })

    const provider = new OpenAIProvider({ apiKey: 'k', baseUrl: fake.baseUrl, model: 'test-model' })
    const chunks = await collect(provider.stream(
      [{ role: 'user', content: 'hi' }], [], ['system prompt'], 128,
    ))

    expect(chunks.filter(c => c.type === 'text_delta').map(c => c.delta).join('')).toBe('你好')
    expect(chunks.find(c => c.type === 'usage')?.usage).toEqual({ inputTokens: 7, outputTokens: 3 })
    expect(chunks.find(c => c.type === 'stop_reason')?.stopReason).toBe('stop')
    expect(chunks[chunks.length - 1].type).toBe('done')

    // 请求体包含 system / max_tokens / stream
    const body = fake.requests[0]
    expect(body.model).toBe('test-model')
    expect(body.max_tokens).toBe(128)
    expect(body.stream).toBe(true)
    expect((body.messages as Array<{ role: string }>)[0].role).toBe('system')
  })

  it('累积跨 chunk 的工具调用参数', async () => {
    fake = await startServer((res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'file_read', arguments: '{"path"' } }] } }] })
      sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"a.txt"}' } }] } }] })
      sse(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })
      res.write('data: [DONE]\n\n')
      res.end()
    })

    const provider = new OpenAIProvider({ apiKey: 'k', baseUrl: fake.baseUrl, model: 'test-model' })
    const chunks = await collect(provider.stream(
      [{ role: 'user', content: 'read' }], [], ['sys'], 128,
    ))

    const toolCall = chunks.find(c => c.type === 'tool_call')?.toolCall
    expect(toolCall).toEqual({ id: 'call_1', name: 'file_read', input: { path: 'a.txt' } })
  })

  it('非 2xx 响应抛出带状态码的错误', async () => {
    fake = await startServer((res) => {
      res.writeHead(429, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'rate limited' }))
    })

    const provider = new OpenAIProvider({ apiKey: 'k', baseUrl: fake.baseUrl, model: 'test-model' })
    await expect(collect(provider.stream(
      [{ role: 'user', content: 'hi' }], [], ['sys'], 64,
    ))).rejects.toThrow(/429/)
  })

  it('abort 后停止消费流', async () => {
    fake = await startServer((res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      // 延迟发送，给 abort 留出时间
      setTimeout(() => {
        try {
          sse(res, { choices: [{ delta: { content: 'late' } }] })
          res.write('data: [DONE]\n\n')
          res.end()
        } catch { /* ignore */ }
      }, 200)
    })

    const controller = new AbortController()
    const provider = new OpenAIProvider({ apiKey: 'k', baseUrl: fake.baseUrl, model: 'test-model' })
    const gen = provider.stream([{ role: 'user', content: 'hi' }], [], ['sys'], 64, controller.signal)
    controller.abort()

    await expect(collect(gen)).rejects.toBeTruthy()
  })
})
