import { describe, it, expect } from 'vitest'
import { QueryEngine } from '../../src/core/QueryEngine.js'
import { ToolRegistry } from '../../src/core/ToolRegistry.js'
import { PermissionManager } from '../../src/core/PermissionManager.js'
import type { LLMProvider, StreamChunk } from '../../src/core/providers/types.js'
import { collectEvents } from '../helpers/eventRecorder.js'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describe('request-level steer', () => {
  it('中断在途 LLM 请求，随后注入插话并继续同一 run', async () => {
    let calls = 0
    const provider = {
      name: 'slow',
      model: 'slow-model',
      modelType: 'llm',
      async *stream(_m: unknown, _t: unknown, _s: unknown, _max: unknown, signal?: AbortSignal): AsyncGenerator<StreamChunk> {
        calls++
        if (calls === 1) {
          yield { type: 'text_delta', delta: 'partial' }
          while (!signal?.aborted) await sleep(10)
          return
        }
        yield { type: 'text_delta', delta: 'final' }
        yield { type: 'done' }
      },
    } as unknown as LLMProvider

    const engine = new QueryEngine({
      provider,
      systemPrompt: ['test'],
      registry: new ToolRegistry(),
      permissions: new PermissionManager('craft', async () => true),
      maxTurns: 5,
    })
    const steers = [null, '[用户插话] 改一下方向']
    engine.setSteerPoller(() => steers.shift() ?? null)

    const eventsPromise = collectEvents(engine.run('开始'))
    await sleep(40)
    engine.requestSteer()
    const events = await eventsPromise

    const messages = engine.store.getMessages()
    expect(calls).toBe(2)
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(messages[1]?.content).toBe('partial')
    expect(messages[2]?.content).toBe('[用户插话] 改一下方向')
    expect(messages[3]?.content).toBe('final')
    expect(events.filter(e => e.type === 'done')).toHaveLength(1)
    expect(events.some(e => e.type === 'error')).toBe(false)
  }, 5000)
})
