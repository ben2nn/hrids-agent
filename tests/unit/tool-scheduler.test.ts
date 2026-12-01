// 工具调度：parallelSafe 分区与引擎串行/并行行为
import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { partitionToolCalls } from '../../src/core/ToolScheduler.js'
import { QueryEngine } from '../../src/core/QueryEngine.js'
import { ToolRegistry } from '../../src/core/ToolRegistry.js'
import { PermissionManager } from '../../src/core/PermissionManager.js'
import { buildTool, type ToolDef } from '../../src/core/Tool.js'
import { ScriptedProvider } from '../helpers/scriptedProvider.js'
import { collectEvents } from '../helpers/eventRecorder.js'

function tool(name: string, parallelSafe: boolean, delayMs = 0): ToolDef {
  return buildTool({
    name,
    description: name,
    inputSchema: z.object({}),
    readonly: parallelSafe,
    capabilities: { parallelSafe },
    async execute() {
      if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
      return { type: 'success' as const, output: `${name}-done` }
    },
  })
}

describe('partitionToolCalls', () => {
  it('连续 parallelSafe 工具合并为并行批次', () => {
    const tools = [tool('a', true), tool('b', true), tool('c', false), tool('d', true)]
    const batches = partitionToolCalls(
      [
        { id: '1', name: 'a', input: {} },
        { id: '2', name: 'b', input: {} },
        { id: '3', name: 'c', input: {} },
        { id: '4', name: 'd', input: {} },
      ],
      tools,
    )
    expect(batches).toHaveLength(3)
    expect(batches[0]).toEqual({ parallel: true, calls: [
      { id: '1', name: 'a', input: {} },
      { id: '2', name: 'b', input: {} },
    ] })
    expect(batches[1].parallel).toBe(false)
    expect(batches[2].parallel).toBe(true)
  })

  it('未声明 parallelSafe 的工具按串行处理', () => {
    const unknown: ToolDef = buildTool({
      name: 'unknown',
      description: 'unknown',
      inputSchema: z.object({}),
      async execute() { return { type: 'success' as const, output: '' } },
    })
    const batches = partitionToolCalls(
      [{ id: '1', name: 'unknown', input: {} }],
      [unknown],
    )
    expect(batches[0].parallel).toBe(false)
  })
})

describe('QueryEngine 工具批次执行', () => {
  it('并行批次并发启动，串行批次在并行批次完成后开始', async () => {
    const starts: string[] = []
    const makeTracked = (name: string, parallelSafe: boolean, delayMs: number): ToolDef =>
      buildTool({
        name,
        description: name,
        inputSchema: z.object({}),
        readonly: parallelSafe,
        capabilities: { parallelSafe },
        async execute() {
          starts.push(`${name}:start:${Date.now()}`)
          if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
          starts.push(`${name}:end:${Date.now()}`)
          return { type: 'success' as const, output: name }
        },
      })

    const provider = new ScriptedProvider([
      { toolCalls: [
        { id: '1', name: 'r1', input: {} },
        { id: '2', name: 'r2', input: {} },
        { id: '3', name: 'w1', input: {} },
      ] },
      { text: 'done' },
    ])
    const engine = new QueryEngine({
      provider,
      systemPrompt: ['test'],
      registry: new ToolRegistry().registerAll([
        makeTracked('r1', true, 60),
        makeTracked('r2', true, 60),
        makeTracked('w1', false, 10),
      ]),
      permissions: new PermissionManager('craft', async () => true),
      maxTurns: 3,
    })

    await collectEvents(engine.run('batch test'))

    const index = (needle: string) => starts.findIndex(s => s === needle || s.startsWith(needle + ':'))
    const r1Start = index('r1:start')
    const r2Start = index('r2:start')
    const r1End = index('r1:end')
    const r2End = index('r2:end')
    const w1Start = index('w1:start')

    // 两个只读工具并发启动（都在对方结束前启动）
    expect(r1Start).toBeGreaterThanOrEqual(0)
    expect(r2Start).toBeGreaterThanOrEqual(0)
    expect(r1Start).toBeLessThan(r2End)
    expect(r2Start).toBeLessThan(r1End)
    // 写工具必须在两个只读工具都结束后才开始
    expect(w1Start).toBeGreaterThan(r1End)
    expect(w1Start).toBeGreaterThan(r2End)
  })
})
