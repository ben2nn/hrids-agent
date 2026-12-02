import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentPool, registerAgentTaskNotifier, type AgentTask } from '../../src/core/coordinator/AgentPool.js'
import { MessageBus } from '../../src/core/coordinator/MessageBus.js'
import { _resetConfigCache } from '../../src/core/Config.js'
import { getTestConfigDir, resetTestHome } from '../helpers/tempHome.js'
import type { LLMProvider, StreamChunk } from '../../src/core/providers/types.js'

function dynamicProvider(): LLMProvider {
  return {
    name: 'dyn',
    model: 'dyn-model',
    modelType: 'llm',
    async *stream(messages): AsyncGenerator<StreamChunk> {
      const last = [...messages].reverse().find(m => m.role === 'user')
      const text = typeof last?.content === 'string' ? last.content : ''
      const payload = text.includes('JSON') ? '{"summary":"done"}' : 'plain text'
      yield { type: 'text_delta', delta: payload }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    },
  }
}

describe('AgentPool output schema / parent notification', () => {
  let pool: AgentPool
  let notified: Array<{ parent: string; task: AgentTask }>
  let dispose: () => void

  beforeAll(() => {
    resetTestHome()
    writeFileSync(join(getTestConfigDir(), 'config.yaml'), [
      'multiAgent:',
      '  allowRecursiveAgent: true',
      '  maxSpawnDepth: 2',
    ].join('\n'), 'utf-8')
    _resetConfigCache()
    pool = new AgentPool(dynamicProvider(), [], 3, new MessageBus())
    notified = []
    dispose = registerAgentTaskNotifier((parent, task) => {
      notified.push({ parent, task })
    })
  })

  afterAll(() => {
    dispose()
    _resetConfigCache()
  })

  it('schema 通过且后台完成时通知父会话', async () => {
    const id = pool.submit('a1', 'd', '任务 JSON', ['sys'], undefined, 'parent-s', undefined, {
      outputSchema: {
        type: 'object',
        required: ['summary'],
        properties: { summary: { type: 'string' } },
      },
      notifyParent: true,
    })
    const task = await pool.wait(id, 5000)
    expect(task.status).toBe('completed')
    expect(task.schemaValid).toBe(true)
    expect(notified).toHaveLength(1)
    expect(notified[0]!.parent).toBe('parent-s')
    expect(notified[0]!.task.id).toBe(id)
  }, 10000)

  it('schema 不匹配时保留原文并标记失败，且不通知', async () => {
    const id = pool.submit('a2', 'd', '普通任务', ['sys'], undefined, 'parent-s', undefined, {
      outputSchema: { type: 'object', required: ['summary'] },
      notifyParent: false,
    })
    const task = await pool.wait(id, 5000)
    expect(task.status).toBe('completed')
    expect(task.schemaValid).toBe(false)
    expect(task.result).toBe('plain text')
    expect(notified).toHaveLength(1)
  }, 10000)
})
