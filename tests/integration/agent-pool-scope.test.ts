import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentPool } from '../../src/core/coordinator/AgentPool.js'
import { MessageBus } from '../../src/core/coordinator/MessageBus.js'
import { _resetConfigCache } from '../../src/core/Config.js'
import { runWithRuntimeScope } from '../../src/runtime/scope.js'
import { getTestConfigDir, resetTestHome } from '../helpers/tempHome.js'
import type { LLMProvider, StreamChunk } from '../../src/core/providers/types.js'

function echoProvider(): LLMProvider {
  return {
    name: 'echo',
    model: 'echo-model',
    modelType: 'llm',
    async *stream(messages): AsyncGenerator<StreamChunk> {
      const lastUser = [...messages].reverse().find(m => m.role === 'user')
      yield { type: 'text_delta', delta: `echo:${typeof lastUser?.content === 'string' ? lastUser.content : ''}` }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    },
  }
}

describe('AgentPool scope/role', () => {
  let pool: AgentPool

  beforeEach(() => {
    resetTestHome()
    writeFileSync(join(getTestConfigDir(), 'config.yaml'), [
      'multiAgent:',
      '  allowRecursiveAgent: true',
      '  maxSpawnDepth: 2',
    ].join('\n'), 'utf-8')
    _resetConfigCache()
    pool = new AgentPool(echoProvider(), [], 3, new MessageBus())
  })

  afterEach(() => {
    _resetConfigCache()
  })

  it('默认子任务为 leaf，深度为父深度 + 1', () => {
    const id = pool.submit('a1', 'd1', 'p1', ['sys'])
    const task = pool.getTask(id)!
    expect(task.role).toBe('leaf')
    expect(task.depth).toBe(1)
  })

  it('允许递归时可创建 orchestrator；达到 maxSpawnDepth 后强制 leaf', () => {
    const orchestratorId = pool.submit('o1', 'd2', 'p2', ['sys'], undefined, 's1', undefined, {
      role: 'orchestrator',
      depth: 1,
    })
    expect(pool.getTask(orchestratorId)!.role).toBe('orchestrator')
    expect(pool.getTask(orchestratorId)!.depth).toBe(1)

    const tooDeep = pool.submit('o2', 'd3', 'p3', ['sys'], undefined, 's1', undefined, {
      role: 'orchestrator',
      depth: 2,
    })
    expect(pool.getTask(tooDeep)!.role).toBe('leaf')
  })

  it('从当前 RuntimeScope 推导深度', () => {
    const id = runWithRuntimeScope({
      agent: { agentId: 'parent', name: 'parent', role: 'orchestrator', depth: 1 },
    }, () => pool.submit('child', 'd', 'p', ['sys'], undefined, 's1', undefined, {
      role: 'orchestrator',
    }))

    expect(pool.getTask(id)!.depth).toBe(2)
    expect(pool.getTask(id)!.role).toBe('leaf')
  })
})
