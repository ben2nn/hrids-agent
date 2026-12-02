// 运行循环行为回归（v2 单一循环）
import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { QueryEngine, type QueryEngineConfig } from '../../src/core/QueryEngine.js'
import { ToolRegistry } from '../../src/core/ToolRegistry.js'
import { PermissionManager } from '../../src/core/PermissionManager.js'
import { buildTool, type ToolDef } from '../../src/core/Tool.js'
import { ScriptedProvider, textTurn, toolTurn, type ScriptedTurn } from '../helpers/scriptedProvider.js'
import { collectEvents } from '../helpers/eventRecorder.js'
import type { RuntimeEvent } from '../../src/core/RuntimeEvent.js'

const echoTool: ToolDef = buildTool({
  name: 'echo',
  description: 'echo',
  inputSchema: z.object({}),
  readonly: true,
  capabilities: { parallelSafe: true },
  async execute() {
    return { type: 'success' as const, output: 'echo-ok' }
  },
})

function makeEcho(name: string): ToolDef {
  return buildTool({
    name,
    description: name,
    inputSchema: z.object({}),
    readonly: true,
    capabilities: { parallelSafe: true },
    async execute() {
      return { type: 'success' as const, output: `${name}-ok` }
    },
  })
}

function makeEngine(
  provider: ScriptedProvider,
  opts: {
    tools?: ToolDef[]
    permissionMode?: 'ask' | 'craft' | 'plan'
    overrides?: Partial<QueryEngineConfig>
  } = {},
) {
  return new QueryEngine({
    provider,
    systemPrompt: ['test-system'],
    registry: new ToolRegistry().registerAll(opts.tools ?? [echoTool]),
    permissions: new PermissionManager(opts.permissionMode ?? 'craft', async () => true),
    maxTurns: 5,
    ...opts.overrides,
  })
}

async function runScenario(
  turns: ScriptedTurn[],
  opts: {
    tools?: ToolDef[]
    model?: string
    permissionMode?: 'ask' | 'craft' | 'plan'
    overrides?: Partial<QueryEngineConfig>
  } = {},
): Promise<{
  messages: ReturnType<QueryEngine['store']['getMessages']>
  eventTypes: string[]
  events: RuntimeEvent[]
  text: string
  usage: { inputTokens: number; outputTokens: number }
}> {
  const provider = new ScriptedProvider(turns, { model: opts.model })
  const engine = makeEngine(provider, {
    tools: opts.tools,
    permissionMode: opts.permissionMode,
    overrides: opts.overrides,
  })
  const events = await collectEvents(engine.run('请执行任务'))

  return {
    messages: engine.store.getMessages(),
    eventTypes: events.map(e => e.type),
    events,
    text: events
      .filter((e): e is { type: 'text_delta'; delta: string } => e.type === 'text_delta')
      .map(e => e.delta)
      .join(''),
    usage: {
      inputTokens: engine.costs.getUsage().inputTokens,
      outputTokens: engine.costs.getUsage().outputTokens,
    },
  }
}

describe('runtime behavior (v2)', () => {
  it('纯文本回合', async () => {
    const result = await runScenario([textTurn('你好，这是回复')])
    expect(result.messages.map(m => m.role)).toEqual(['user', 'assistant'])
    expect(result.text).toBe('你好，这是回复')
    expect(result.eventTypes).toContain('text_delta')
    expect(result.eventTypes).toContain('done')
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
  })

  it('工具调用回合：assistant(tool_calls) 在 tool 结果之前', async () => {
    const result = await runScenario([
      toolTurn([{ id: 'tc1', name: 'echo', input: {} }]),
      textTurn('工具已完成'),
    ])
    expect(result.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    const assistantIdx = result.messages.findIndex(m => m.role === 'assistant' && (m.tool_calls?.length ?? 0) > 0)
    const toolIdx = result.messages.findIndex(m => m.role === 'tool')
    expect(assistantIdx).toBeGreaterThanOrEqual(0)
    expect(toolIdx).toBeGreaterThan(assistantIdx)
    expect(result.text).toBe('工具已完成')
    expect(result.eventTypes).toContain('tool_start')
    expect(result.eventTypes).toContain('tool_end')
  })

  it('多工具并行：结果按原始调用顺序落盘', async () => {
    const result = await runScenario([
      toolTurn([
        { id: 'tc1', name: 'echo-a', input: {} },
        { id: 'tc2', name: 'echo-b', input: {} },
      ]),
      textTurn('两个工具都完成'),
    ], { tools: [makeEcho('echo-a'), makeEcho('echo-b')] })

    const toolMessages = result.messages.filter(m => m.role === 'tool')
    expect(toolMessages.map(m => m.name)).toEqual(['echo-a', 'echo-b'])
    expect(result.text).toBe('两个工具都完成')
  })

  it('Provider 错误：写入恢复提示并返回错误事件', async () => {
    const result = await runScenario([{ error: new Error('boom') }])
    expect(result.messages).toHaveLength(2)
    expect(String(result.messages[1]?.content)).toContain('boom')
    expect(result.eventTypes).toContain('error')
    expect(result.eventTypes).toContain('interrupted')
    expect(result.eventTypes).toContain('done')
  })

  it('轮次上限', async () => {
    const result = await runScenario([
      toolTurn([{ id: 'tc1', name: 'echo', input: {} }]),
      toolTurn([{ id: 'tc2', name: 'echo', input: {} }]),
      toolTurn([{ id: 'tc3', name: 'echo', input: {} }]),
    ], { permissionMode: 'ask', overrides: { maxTurns: 2 } })

    expect(result.eventTypes).toContain('turn_limit')
    expect(result.messages).toHaveLength(6)
    expect(String(result.messages.at(-1)?.content)).toContain('最大轮次')
  })

  it('预算超限', async () => {
    const result = await runScenario([
      textTurn('预算测试', { inputTokens: 1000, outputTokens: 10 }),
    ], { model: 'claude-sonnet-4-5', overrides: { maxBudgetUsd: 0.001 } })

    expect(result.eventTypes).toContain('budget_exceeded')
    expect(result.messages).toHaveLength(1)
    expect(result.usage).toEqual({ inputTokens: 1000, outputTokens: 10 })
  })
})
