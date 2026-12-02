import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { AgentRuntime } from '../../src/runtime/agents/agent-runtime.js'
import { createAgentProvider } from '../../src/core/providers/agent-provider.js'
import { buildTool } from '../../src/core/Tool.js'
import { ScriptedProvider, toolTurn, textTurn } from '../helpers/scriptedProvider.js'
import type { AgentProfile, AgentConfig } from '../../src/core/Config.js'
import type { LLMProvider } from '../../src/core/providers/types.js'

const echo = buildTool({
  name: 'echo',
  description: 'echo',
  inputSchema: z.object({}),
  readonly: true,
  capabilities: { parallelSafe: true },
  async execute() {
    return { type: 'success' as const, output: 'ok' }
  },
})

function baseProvider(): LLMProvider {
  return { name: 'base', model: 'base-model', modelType: 'llm', async *stream() { yield { type: 'done' } } }
}

describe('agent capabilities', () => {
  it('createAgentProvider：无模型字段复用父 Provider', () => {
    const config = {} as AgentConfig
    const base = baseProvider()
    const profile: AgentProfile = { name: 'p', description: 'd' }
    expect(createAgentProvider(profile, base, config)).toBe(base)
    expect(createAgentProvider(undefined, base, config)).toBe(base)
  })

  it('createAgentProvider：创建失败回退父 Provider', () => {
    const config = { customProviders: [] } as unknown as AgentConfig
    const base = baseProvider()
    const profile: AgentProfile = { name: 'p', description: 'd', model: 'm', provider: 'no-such-provider' }
    expect(createAgentProvider(profile, base, config)).toBe(base)
  })

  it('AgentRuntime 在 Step 边界消费父 Agent 的 steer', async () => {
    const provider = new ScriptedProvider([
      toolTurn([{ id: 'tc1', name: 'echo', input: {} }]),
      textTurn('已按插话调整'),
    ])
    const runtime = AgentRuntime.create({
      provider,
      tools: [echo],
      systemPrompt: ['sys'],
      maxTurns: 5,
      agentId: 'agent-x',
      name: 'child',
      role: 'leaf',
      depth: 1,
    })

    runtime.inject('先看 tests')
    const result = await runtime.run('任务', process.cwd())
    expect(result.error).toBeUndefined()
    expect(result.text).toBe('已按插话调整')

    const messages = runtime.engine.store.getMessages()
    expect(messages.map(m => m.role)).toEqual(['user', 'user', 'assistant', 'tool', 'assistant'])
    expect(messages[0]?.content).toBe('任务')
    expect(messages[1]?.content).toBe('先看 tests')
  })

  it('AgentRuntime abort 后引擎停止', async () => {
    const provider = {
      name: 'slow', model: 'slow', modelType: 'llm',
      async *stream(_m: unknown, _t: unknown, _s: unknown, _max: unknown, signal?: AbortSignal) {
        while (!signal?.aborted) {
          await new Promise(r => setTimeout(r, 10))
          yield { type: 'text_delta', delta: '.' }
        }
      },
    } as unknown as LLMProvider
    const runtime = AgentRuntime.create({
      provider, tools: [], systemPrompt: ['sys'], maxTurns: 2,
      agentId: 'agent-y', name: 'child', role: 'leaf', depth: 1,
    })
    const runPromise = runtime.run('任务', process.cwd())
    await new Promise(r => setTimeout(r, 40))
    runtime.abort()
    await Promise.race([runPromise, new Promise(r => setTimeout(r, 1000))])
    expect(runtime.engine.isRunning()).toBe(false)
  }, 5000)
})
