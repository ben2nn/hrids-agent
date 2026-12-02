import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { QueryEngine } from '../../src/core/QueryEngine.js'
import { ToolRegistry } from '../../src/core/ToolRegistry.js'
import { PermissionManager } from '../../src/core/PermissionManager.js'
import { buildTool } from '../../src/core/Tool.js'
import { ScriptedProvider, textTurn, toolTurn } from '../helpers/scriptedProvider.js'
import { collectEvents } from '../helpers/eventRecorder.js'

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

describe('step-boundary steer', () => {
  it('在下一个 Step 开始前注入插话，而不是等整个 run 结束', async () => {
    const provider = new ScriptedProvider([
      toolTurn([{ id: 'tc1', name: 'echo', input: {} }]),
      textTurn('已处理插话'),
    ])
    const engine = new QueryEngine({
      provider,
      systemPrompt: ['test'],
      registry: new ToolRegistry().registerAll([echo]),
      permissions: new PermissionManager('craft', async () => true),
      maxTurns: 5,
    })

    const steers = [null, '[用户插话] 请先看 tests']
    engine.setSteerPoller(() => steers.shift() ?? null)

    const events = await collectEvents(engine.run('开始'))
    const messages = engine.store.getMessages()
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant'])
    expect(messages[3]?.content).toBe('[用户插话] 请先看 tests')
    expect(events.filter(e => e.type === 'done')).toHaveLength(1)
  })
})
