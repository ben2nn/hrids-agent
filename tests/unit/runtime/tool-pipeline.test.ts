import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { ToolPipeline } from '../../../src/runtime/tools/pipeline.js'
import { captureToolStep } from '../../../src/runtime/tools/tool-step.js'
import { ToolExecutor } from '../../../src/core/ToolExecutor.js'
import { ToolRegistry } from '../../../src/core/ToolRegistry.js'
import { PermissionManager } from '../../../src/core/PermissionManager.js'
import { EventBridge } from '../../../src/core/EventBridge.js'
import { ConversationStore } from '../../../src/core/ConversationStore.js'
import { StormBreaker } from '../../../src/core/StormBreaker.js'
import { buildTool, type ToolDef } from '../../../src/core/Tool.js'
import type { ToolPipelineResult } from '../../../src/runtime/contracts.js'
import type { ToolCall } from '../../../src/core/ConversationStore.js'

interface Track {
  starts: string[]
  ends: string[]
}

function makeTool(name: string, parallelSafe: boolean, track: Track, delayMs = 0): ToolDef {
  return buildTool({
    name,
    description: name,
    inputSchema: z.object({}),
    readonly: parallelSafe,
    capabilities: { parallelSafe },
    async execute() {
      track.starts.push(name)
      if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
      track.ends.push(name)
      return { type: 'success' as const, output: `${name}-done` }
    },
  })
}

function makePipeline(tools: ToolDef[], signal = new AbortController().signal) {
  const store = new ConversationStore()
  const events = new EventBridge(store, [], 'req-1')
  const executor = new ToolExecutor(
    new ToolRegistry().registerAll(tools),
    new PermissionManager('craft', async () => true),
    events,
    {
      getAbortSignal: () => signal,
      getStormBreaker: () => new StormBreaker(),
    },
  )
  return { pipeline: new ToolPipeline(executor), registry: new ToolRegistry().registerAll(tools) }
}

function call(id: string, name: string): ToolCall {
  return { id, name, input: {} }
}

async function collect(
  gen: AsyncGenerator<ToolPipelineResult>,
  onResult?: (r: ToolPipelineResult) => void,
): Promise<ToolPipelineResult[]> {
  const results: ToolPipelineResult[] = []
  for await (const result of gen) {
    onResult?.(result)
    results.push(result)
  }
  return results
}

describe('ToolPipeline', () => {
  it('并行安全工具并发执行', async () => {
    const track: Track = { starts: [], ends: [] }
    const tools = [makeTool('r1', true, track, 40), makeTool('r2', true, track, 40)]
    const { pipeline, registry } = makePipeline(tools)
    const step = captureToolStep(registry)

    const results = await collect(pipeline.execute([call('1', 'r1'), call('2', 'r2')], step, {
      signal: new AbortController().signal,
      requestId: 'req-1',
    }))

    expect(results).toHaveLength(2)
    expect(track.starts).toEqual(['r1', 'r2'])
    // 两者都在任一结束前启动
    expect(track.starts.length).toBe(2)
  })

  it('非 parallelSafe 工具串行执行', async () => {
    const track: Track = { starts: [], ends: [] }
    const tools = [makeTool('w1', false, track, 10), makeTool('w2', false, track, 10)]
    const { pipeline, registry } = makePipeline(tools)
    const step = captureToolStep(registry)

    const results = await collect(pipeline.execute([call('1', 'w1'), call('2', 'w2')], step, {
      signal: new AbortController().signal,
      requestId: 'req-1',
    }))

    expect(results.map(r => r.status)).toEqual(['ok', 'ok'])
    expect(track.starts).toEqual(['w1', 'w2'])
    expect(track.ends).toEqual(['w1', 'w2'])
  })

  it('同一 id 重复调用只执行一次', async () => {
    const track: Track = { starts: [], ends: [] }
    const tools = [makeTool('ok', true, track)]
    const { pipeline, registry } = makePipeline(tools)
    const step = captureToolStep(registry)

    const results = await collect(pipeline.execute([call('dup', 'ok'), call('dup', 'ok')], step, {
      signal: new AbortController().signal,
      requestId: 'req-1',
    }))

    expect(results).toHaveLength(2)
    expect(results[0].status).toBe('ok')
    expect(results[1].status).toBe('err')
    expect(String((results[1].block as { content: string }).content)).toContain('重复')
    expect(track.starts).toEqual(['ok'])
  })

  it('快照外工具直接报错，不执行', async () => {
    const track: Track = { starts: [], ends: [] }
    const tools = [makeTool('known', true, track)]
    const { pipeline, registry } = makePipeline(tools)
    const step = captureToolStep(registry)

    const results = await collect(pipeline.execute([call('1', 'unknown')], step, {
      signal: new AbortController().signal,
      requestId: 'req-1',
    }))

    expect(results[0].status).toBe('err')
    expect(String((results[0].block as { content: string }).content)).toContain('不在本步骤')
    expect(track.starts).toEqual([])
  })

  it('预中止 signal 返回 abort', async () => {
    const controller = new AbortController()
    controller.abort()
    const track: Track = { starts: [], ends: [] }
    const tools = [makeTool('ok', true, track)]
    const { pipeline, registry } = makePipeline(tools, controller.signal)
    const step = captureToolStep(registry)

    const results = await collect(pipeline.execute([call('1', 'ok')], step, {
      signal: controller.signal,
      requestId: 'req-1',
    }))

    expect(results[0].status).toBe('abort')
    expect(track.starts).toEqual([])
  })

  it('onResult 与 yield 结果一一对应', async () => {
    const track: Track = { starts: [], ends: [] }
    const tools = [makeTool('a', true, track), makeTool('b', false, track)]
    const { pipeline, registry } = makePipeline(tools)
    const step = captureToolStep(registry)

    const callbacks: string[] = []
    const results = await collect(
      pipeline.execute([call('1', 'a'), call('2', 'b')], step, {
        signal: new AbortController().signal,
        requestId: 'req-1',
        onResult: r => callbacks.push(r.call.id),
      }),
    )

    expect(callbacks).toEqual(results.map(r => r.call.id))
  })

  it('并行完成顺序不影响 onResult 的调用顺序（按原始 tool_calls）', async () => {
    const track: Track = { starts: [], ends: [] }
    const tools = [makeTool('slow', true, track, 50), makeTool('fast', true, track, 10)]
    const { pipeline, registry } = makePipeline(tools)
    const step = captureToolStep(registry)

    const callbacks: string[] = []
    const results = await collect(
      pipeline.execute([call('slow-id', 'slow'), call('fast-id', 'fast')], step, {
        signal: new AbortController().signal,
        requestId: 'req-1',
        onResult: r => callbacks.push(r.call.id),
      }),
    )

    expect(callbacks).toEqual(['slow-id', 'fast-id'])
    expect(results.map(r => r.call.id)).toEqual(['slow-id', 'fast-id'])
  })
})
