// AgentPool 集成测试：并发上限、结果回传、中止
import { describe, it, expect } from 'vitest'
import { AgentPool } from '../../src/core/coordinator/AgentPool.js'
import { MessageBus } from '../../src/core/coordinator/MessageBus.js'
import type { LLMProvider, StreamChunk } from '../../src/core/providers/types.js'

function echoProvider(opts: { delayMs?: number; onStart?: () => void; onEnd?: () => void } = {}): LLMProvider {
  return {
    name: 'echo',
    model: 'echo-model',
    modelType: 'llm',
    async *stream(messages): AsyncGenerator<StreamChunk> {
      opts.onStart?.()
      if (opts.delayMs) await new Promise(resolve => setTimeout(resolve, opts.delayMs))
      const lastUser = [...messages].reverse().find(m => m.role === 'user')
      const text = typeof lastUser?.content === 'string' ? lastUser.content : ''
      yield { type: 'text_delta', delta: `echo:${text}` }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      opts.onEnd?.()
    },
  }
}

describe('AgentPool', () => {
  it('并发执行多个子任务并回传各自结果', async () => {
    const pool = new AgentPool(echoProvider(), [], 3, new MessageBus())
    const id1 = pool.submit('a1', 'desc1', 'prompt-A', ['你是测试子智能体'])
    const id2 = pool.submit('a2', 'desc2', 'prompt-B', ['你是测试子智能体'])

    const tasks = await pool.waitAll([id1, id2], 10000)
    const byName = new Map(tasks.map(t => [t.name, t]))

    expect(byName.get('a1')?.status).toBe('completed')
    expect(byName.get('a1')?.result).toContain('echo:prompt-A')
    expect(byName.get('a2')?.status).toBe('completed')
    expect(byName.get('a2')?.result).toContain('echo:prompt-B')
  })

  it('遵守 maxConcurrent 并发上限', async () => {
    let active = 0
    let maxActive = 0
    const pool = new AgentPool(
      echoProvider({
        delayMs: 80,
        onStart: () => { active++; maxActive = Math.max(maxActive, active) },
        onEnd: () => { active-- },
      }),
      [],
      1,
      new MessageBus(),
    )

    const ids = [1, 2, 3].map(i => pool.submit(`s${i}`, `d${i}`, `p${i}`, ['sys']))
    const tasks = await pool.waitAll(ids, 15000)

    expect(tasks.every(t => t.status === 'completed')).toBe(true)
    expect(maxActive).toBe(1)
  })

  it('abort 中止运行中的子任务', async () => {
    const pool = new AgentPool(echoProvider({ delayMs: 5000 }), [], 1, new MessageBus())
    const id = pool.submit('slow', 'slow task', 'slow prompt', ['sys'])

    // 等待任务进入 running
    await new Promise(resolve => setTimeout(resolve, 50))
    pool.abort(id)

    const task = await pool.wait(id, 2000)
    expect(task.status).toBe('failed')
    expect(task.error).toContain('中止')
  })

  it('取消排队中的任务：不执行、不产生副作用', async () => {
    // 记录 provider 实际收到的 prompt，验证被取消任务从未执行
    const seenPrompts: string[] = []
    const provider: LLMProvider = {
      name: 'recording',
      model: 'rec-model',
      modelType: 'llm',
      async *stream(messages): AsyncGenerator<StreamChunk> {
        const lastUser = [...messages].reverse().find(m => m.role === 'user')
        seenPrompts.push(typeof lastUser?.content === 'string' ? lastUser.content : '')
        await new Promise(resolve => setTimeout(resolve, 200))
        yield { type: 'text_delta', delta: 'ok' }
        yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      },
    }

    const pool = new AgentPool(provider, [], 1, new MessageBus())
    const id1 = pool.submit('first', 'd1', 'prompt-ONE', ['sys'])
    const id2 = pool.submit('second', 'd2', 'prompt-TWO', ['sys'])
    // id2 仍在排队（并发上限 1，id1 占用槽位）→ 取消
    pool.abort(id2)

    const cancelled = await pool.wait(id2, 2000)
    expect(cancelled.status).toBe('failed')
    expect(cancelled.error).toContain('已取消')

    await pool.wait(id1, 5000)
    // 被取消任务的 prompt 从未到达 provider
    expect(seenPrompts).toEqual(['prompt-ONE'])
  })
})
