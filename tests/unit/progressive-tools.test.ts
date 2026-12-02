import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { QueryEngine } from '../../src/core/QueryEngine.js'
import { ToolRegistry } from '../../src/core/ToolRegistry.js'
import { PermissionManager } from '../../src/core/PermissionManager.js'
import { buildTool } from '../../src/core/Tool.js'
import { ScriptedProvider, toolTurn, textTurn } from '../helpers/scriptedProvider.js'
import { collectEvents } from '../helpers/eventRecorder.js'

const reader = buildTool({
  name: 'reader',
  description: 'read',
  inputSchema: z.object({}),
  readonly: true,
  capabilities: { parallelSafe: true },
  async execute() { return { type: 'success' as const, output: 'ok' } },
})

const bash = buildTool({
  name: 'bash',
  description: 'run',
  inputSchema: z.object({ command: z.string() }),
  readonly: false,
  capabilities: { parallelSafe: false },
  async execute() { return { type: 'success' as const, output: 'ok' } },
})

const todoWrite = buildTool({
  name: 'todo_write',
  description: 'todo',
  inputSchema: z.object({}),
  readonly: false,
  planSafe: true,
  async execute() { return { type: 'success' as const, output: 'ok' } },
})

describe('progressive tool disclosure', () => {
  it('开启后第一轮只暴露只读+规划工具，第二轮开放全部', async () => {
    const provider = new ScriptedProvider([
      toolTurn([{ id: 't1', name: 'reader', input: {} }]),
      toolTurn([{ id: 't2', name: 'bash', input: { command: 'ls' } }]),
      textTurn('完成'),
    ])
    const engine = new QueryEngine({
      provider,
      systemPrompt: ['sys'],
      registry: new ToolRegistry().registerAll([reader, bash, todoWrite]),
      permissions: new PermissionManager('ask', async () => true),
      maxTurns: 5,
      progressiveTools: true,
    })
    await collectEvents(engine.run('任务'))

    expect(provider.calls).toHaveLength(3)
    const first = provider.calls[0]!.tools.map(t => t.name).sort()
    const second = provider.calls[1]!.tools.map(t => t.name).sort()
    expect(first).toEqual(['reader', 'todo_write'])
    expect(second).toContain('bash')
    expect(second).toContain('reader')
  })

  it('未开启时全量暴露', async () => {
    const provider = new ScriptedProvider([textTurn('ok')])
    const engine = new QueryEngine({
      provider,
      systemPrompt: ['sys'],
      registry: new ToolRegistry().registerAll([reader, bash, todoWrite]),
      permissions: new PermissionManager('ask', async () => true),
      maxTurns: 2,
    })
    await collectEvents(engine.run('任务'))
    expect(provider.calls[0]!.tools.map(t => t.name).sort()).toEqual(['bash', 'reader', 'todo_write'])
  })
})
