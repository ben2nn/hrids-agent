// M8：AgentLoop 钩子与请求级 usage 持久化
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { QueryEngine } from '../../src/core/QueryEngine.js'
import { ToolRegistry } from '../../src/core/ToolRegistry.js'
import { PermissionManager } from '../../src/core/PermissionManager.js'
import { buildTool } from '../../src/core/Tool.js'
import { getGlobalHooks, resetGlobalHooks } from '../../src/runtime/hooks/registry.js'
import { getUsageStore, resetUsageStore } from '../../src/runtime/telemetry/usage-store.js'
import { getExperienceStore, resetExperienceStore } from '../../src/learning/experience.js'
import { ScriptedProvider, textTurn, toolTurn } from '../helpers/scriptedProvider.js'
import { collectEvents } from '../helpers/eventRecorder.js'
import { getTestConfigDir } from '../helpers/tempHome.js'

const echoTool = buildTool({
  name: 'echo',
  description: 'echo',
  inputSchema: z.object({}),
  readonly: true,
  capabilities: { parallelSafe: true },
  async execute() {
    return { type: 'success' as const, output: 'echo-ok' }
  },
})

function makeEngine(provider: ScriptedProvider) {
  return new QueryEngine({
    provider,
    systemPrompt: ['test-system'],
    registry: new ToolRegistry().registerAll([echoTool]),
    permissions: new PermissionManager('craft', async () => true),
    maxTurns: 5,
    sessionId: 's-telemetry',
  })
}

describe('AgentLoop hooks / usage telemetry', () => {
  beforeEach(() => {
    resetGlobalHooks()
    rmSync(join(getTestConfigDir(), 'usage'), { recursive: true, force: true })
    rmSync(join(getTestConfigDir(), 'learning'), { recursive: true, force: true })
    resetUsageStore()
    resetExperienceStore()
  })

  afterEach(() => {
    resetGlobalHooks()
    resetUsageStore()
  })

  it('按 turn/step/request/tool 顺序触发生命周期钩子', async () => {
    const seen: string[] = []
    const hooks = getGlobalHooks()
    hooks.on('turn:start', () => { seen.push('turn:start') })
    hooks.on('step:start', () => { seen.push('step:start') })
    hooks.on('request:start', () => { seen.push('request:start') })
    hooks.on('request:end', () => { seen.push('request:end') })
    hooks.on('tool:start', () => { seen.push('tool:start') })
    hooks.on('tool:end', () => { seen.push('tool:end') })
    hooks.on('step:end', () => { seen.push('step:end') })
    hooks.on('turn:end', () => { seen.push('turn:end') })

    const provider = new ScriptedProvider([
      toolTurn([{ id: 'call-1', name: 'echo', input: {} }], { inputTokens: 20, outputTokens: 10 }),
      textTurn('完成', { inputTokens: 10, outputTokens: 5 }),
    ])
    await collectEvents(makeEngine(provider).run('开始'))

    expect(seen).toEqual([
      'turn:start',
      'step:start', 'request:start', 'request:end', 'tool:start', 'tool:end', 'step:end',
      'step:start', 'request:start', 'request:end', 'step:end',
      'turn:end',
    ])
  })

  it('请求结束写入 usage 记录并可汇总', async () => {
    const provider = new ScriptedProvider([
      toolTurn([{ id: 'call-1', name: 'echo', input: {} }], { inputTokens: 20, outputTokens: 10 }),
      textTurn('完成', { inputTokens: 10, outputTokens: 5 }),
    ])
    await collectEvents(makeEngine(provider).run('开始'))

    const records = getUsageStore().list().filter(r => r.sessionId === 's-telemetry')
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      requestId: expect.any(String),
      model: 'scripted-model',
      provider: 'scripted',
      inputTokens: 30,
      outputTokens: 15,
      turns: 2,
      toolCalls: 1,
      status: 'ok',
    })
    expect(records[0]!.durationMs).toBeGreaterThanOrEqual(0)

    const summary = getUsageStore().summarize(records)
    expect(summary).toMatchObject({
      requests: 1,
      inputTokens: 30,
      outputTokens: 15,
      toolCalls: 1,
    })

    const experience = getExperienceStore().list().filter(r => r.sessionId === 's-telemetry')
    expect(experience).toHaveLength(1)
    expect(experience[0]).toMatchObject({
      status: 'ok',
      verdict: 'success',
      score: 1,
      toolErrors: 0,
      failureCategory: 'none',
    })
  })

  it('钩子异常不影响主流程与用量记录', async () => {
    const hooks = getGlobalHooks()
    hooks.on('request:start', () => { throw new Error('hook boom') })
    hooks.on('tool:start', async () => { throw new Error('async boom') })

    const provider = new ScriptedProvider([
      toolTurn([{ id: 'call-1', name: 'echo', input: {} }]),
      textTurn('完成'),
    ])
    const events = await collectEvents(makeEngine(provider).run('开始'))

    expect(events.some(e => e.type === 'error' && e.message.includes('hook boom'))).toBe(false)
    expect(events.some(e => e.type === 'done')).toBe(true)
    expect(getUsageStore().list().filter(r => r.sessionId === 's-telemetry')).toHaveLength(1)
  })

  it('provider 错误时 usage 与 turn:end 标记为失败', async () => {
    const outcomes: string[] = []
    getGlobalHooks().on('turn:end', (payload) => { outcomes.push(payload.outcome) })

    const provider = new ScriptedProvider([{ error: 'boom' }])
    await collectEvents(makeEngine(provider).run('开始'))

    const records = getUsageStore().list().filter(r => r.sessionId === 's-telemetry')
    expect(records).toHaveLength(1)
    expect(records[0]!.status).toBe('err')
    expect(outcomes).toEqual(['failed'])

    const experience = getExperienceStore().list().filter(r => r.sessionId === 's-telemetry')
    expect(experience).toHaveLength(1)
    expect(experience[0]).toMatchObject({
      status: 'err',
      verdict: 'failed',
      score: 0,
      failureCategory: 'provider_error',
    })
  })
})
