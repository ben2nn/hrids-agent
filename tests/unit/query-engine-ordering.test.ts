// 回归 R-4：assistant(tool_calls) 必须先于对应 tool 结果落盘
import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { QueryEngine } from '../../src/core/QueryEngine.js'
import { ToolRegistry } from '../../src/core/ToolRegistry.js'
import { PermissionManager } from '../../src/core/PermissionManager.js'
import { ScriptedProvider, toolTurn, textTurn } from '../helpers/scriptedProvider.js'
import { collectEvents } from '../helpers/eventRecorder.js'
import { buildTool, type ToolDef } from '../../src/core/Tool.js'

const instantTool: ToolDef = buildTool({
  name: 'instant',
  description: '立即返回的测试工具',
  inputSchema: z.object({}),
  readonly: true,
  async execute() {
    return { type: 'success' as const, output: 'instant-result' }
  },
})

function makeEngine(provider: ScriptedProvider) {
  return new QueryEngine({
    provider,
    systemPrompt: ['test'],
    registry: new ToolRegistry().register(instantTool),
    permissions: new PermissionManager('craft', async () => true),
    maxTurns: 5,
  })
}

describe('QueryEngine 消息落盘顺序', () => {
  it('assistant(tool_calls) 先于 tool 结果', async () => {
    const provider = new ScriptedProvider([
      toolTurn([{ id: 'tc-1', name: 'instant', input: {} }]),
      textTurn('完成'),
    ])
    const engine = makeEngine(provider)
    await collectEvents(engine.run('执行一次工具'))

    const messages = engine.store.getMessages()
    const assistantIndex = messages.findIndex(
      m => m.role === 'assistant' && (m.tool_calls?.length ?? 0) > 0,
    )
    const toolIndex = messages.findIndex(m => m.role === 'tool' && m.tool_call_id === 'tc-1')
    const userIndex = messages.findIndex(m => m.role === 'user' && m.content === '执行一次工具')

    expect(userIndex).toBeGreaterThanOrEqual(0)
    expect(assistantIndex).toBeGreaterThanOrEqual(0)
    expect(toolIndex).toBeGreaterThanOrEqual(0)
    expect(assistantIndex).toBeLessThan(toolIndex)
    expect(userIndex).toBeLessThan(assistantIndex)
  })

  it('多个工具结果全部位于 assistant 消息之后', async () => {
    const provider = new ScriptedProvider([
      toolTurn([
        { id: 'tc-a', name: 'instant', input: {} },
        { id: 'tc-b', name: 'instant', input: {} },
      ]),
      textTurn('完成'),
    ])
    const engine = makeEngine(provider)
    await collectEvents(engine.run('并行执行'))

    const messages = engine.store.getMessages()
    const assistantIndex = messages.findIndex(
      m => m.role === 'assistant' && (m.tool_calls?.length ?? 0) === 2,
    )
    const toolIndexes = messages
      .map((m, i) => (m.role === 'tool' ? i : -1))
      .filter(i => i >= 0)

    expect(assistantIndex).toBeGreaterThanOrEqual(0)
    expect(toolIndexes).toHaveLength(2)
    for (const index of toolIndexes) {
      expect(assistantIndex).toBeLessThan(index)
    }
  })
})
