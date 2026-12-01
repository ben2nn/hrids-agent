import { describe, it, expect } from 'vitest'
import { RequestRuntime } from '../../../src/runtime/llm/request-runtime.js'
import type { LlmRequest, LlmResult, RequestStreamItem } from '../../../src/runtime/contracts.js'
import { ScriptedProvider, toolTurn } from '../../helpers/scriptedProvider.js'

function makeRequest(signal = new AbortController().signal): LlmRequest {
  return {
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    systemPrompt: ['sys'],
    maxTokens: 128,
    signal,
    requestId: 'req-1',
  }
}

async function collect(gen: AsyncGenerator<RequestStreamItem>): Promise<{
  chunks: RequestStreamItem[]
  result: LlmResult
}> {
  const chunks: RequestStreamItem[] = []
  let result: LlmResult | undefined
  for await (const item of gen) {
    chunks.push(item)
    if (item.type === 'result') result = item.result
  }
  if (!result) throw new Error('未收到 LlmResult')
  return { chunks, result }
}

describe('RequestRuntime', () => {
  it('聚合文本、thinking、usage 与完成原因', async () => {
    const provider = new ScriptedProvider([
      { text: '你好', thinking: '思考', usage: { inputTokens: 10, outputTokens: 5 } },
    ])
    const { chunks, result } = await collect(new RequestRuntime(provider).stream(makeRequest()))

    expect(result.fullText).toBe('你好')
    expect(result.thinkingText).toBe('思考')
    expect(result.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    })
    expect(result.finishReason).toBe('stop')
    expect(chunks.some(c => c.type === 'chunk' && c.chunk.type === 'text_delta')).toBe(true)
  })

  it('聚合工具调用并标记 tool_use', async () => {
    const provider = new ScriptedProvider([
      toolTurn([{ id: 'tc1', name: 'file_read', input: { path: 'a.txt' } }]),
    ])
    const { result } = await collect(new RequestRuntime(provider).stream(makeRequest()))

    expect(result.toolCalls).toEqual([{ id: 'tc1', name: 'file_read', input: { path: 'a.txt' } }])
    expect(result.finishReason).toBe('tool_use')
  })

  it('stop_reason=max_tokens 归一化为 max_tokens', async () => {
    const provider = new ScriptedProvider([
      { text: 'partial', stopReason: 'max_tokens' },
    ])
    const { result } = await collect(new RequestRuntime(provider).stream(makeRequest()))
    expect(result.finishReason).toBe('max_tokens')
  })

  it('provider 抛错时返回 LlmResult.error', async () => {
    const provider = new ScriptedProvider([{ error: new Error('boom') }])
    const { result } = await collect(new RequestRuntime(provider).stream(makeRequest()))

    expect(result.finishReason).toBe('error')
    expect(result.error).toBeDefined()
    expect(result.error!.message).toContain('boom')
  })

  it('abort 后返回 aborted，不抛未捕获异常', async () => {
    const provider = new ScriptedProvider([{ text: 'late', delayMs: 200 }])
    const controller = new AbortController()
    const promise = collect(new RequestRuntime(provider).stream(makeRequest(controller.signal)))
    controller.abort()

    const { result } = await promise
    expect(result.finishReason).toBe('aborted')
    expect(result.error).toBeUndefined()
  })

  it('空响应完成原因为 stop', async () => {
    const provider = new ScriptedProvider([{ empty: true }])
    const { result } = await collect(new RequestRuntime(provider).stream(makeRequest()))
    expect(result.fullText).toBe('')
    expect(result.finishReason).toBe('stop')
  })

  it('多轮 usage 累加', async () => {
    const provider = new ScriptedProvider([
      {
        chunks: [
          { type: 'text_delta', delta: 'a' },
          { type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } },
          { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } },
          { type: 'done' },
        ],
      },
    ])
    const { result } = await collect(new RequestRuntime(provider).stream(makeRequest()))
    expect(result.usage.inputTokens).toBe(5)
    expect(result.usage.outputTokens).toBe(3)
  })
})
