// AgentLoop 单元测试 —— 用可控的 fake host 驱动 Turn 状态机与退出状态判定
//
// 覆盖：自然完成 / 心跳 DONE 清洗 / steer 插话注入 / 预算超限 /
//       分级压缩触发 / turn_limit / 用户中止
// 工具批执行路径由 tool-pipeline.test.ts / tool-executor.test.ts 覆盖，此处不重复。

import { describe, it, expect, vi } from 'vitest'
import { AgentLoop, type AgentLoopHost } from '../../../src/runtime/loop/agent-loop.js'
import { ConversationStore } from '../../../src/core/ConversationStore.js'
import { CostTracker } from '../../../src/core/CostTracker.js'
import { StormBreaker } from '../../../src/core/StormBreaker.js'
import { HookRegistry } from '../../../src/runtime/hooks/registry.js'
import { HEARTBEAT_DONE } from '../../../src/core/coordinator/coordinatorPrompt.js'
import type { LLMProvider } from '../../../src/core/providers/types.js'
import type { ToolExecutor } from '../../../src/core/ToolExecutor.js'
import type { ToolRegistry } from '../../../src/core/ToolRegistry.js'
import type { RequestRuntime } from '../../../src/runtime/llm/request-runtime.js'
import type { ToolPipeline } from '../../../src/runtime/tools/pipeline.js'
import type { UsageStore } from '../../../src/runtime/telemetry/usage-store.js'
import type { ExperienceStore } from '../../../src/learning/experience.js'
import type { RuntimeEvent } from '../../../src/core/RuntimeEvent.js'

interface StreamResultSpec {
  fullText?: string
  thinkingText?: string
  toolCalls?: Array<{ id: string; name: string; input: unknown }>
  hitMaxOutputTokens?: boolean
}

interface HostOverrides {
  pollSteerQueue?: string[]
  estimatedTokens?: number
  maxBudgetUsd?: number
  maxTurns?: number
  heartbeat?: 'break' | 'continue'
  streamResults?: StreamResultSpec[]
  onBudgetExceededInStream?: (host: AgentLoopHost, events: import('../../../src/core/EventBridge.js').EventBridge) => void
}

function buildHost(overrides: HostOverrides = {}) {
  const store = new ConversationStore()
  const costs = new CostTracker('claude-sonnet-4-5')
  const abortController = new AbortController()
  const steerQueue = overrides.pollSteerQueue ?? []

  const host: AgentLoopHost = {
    store,
    config: {
      provider: { name: 'fake', model: 'fake-model' } as unknown as LLMProvider,
      permissions: { getMode: () => 'ask' },
      maxTurns: overrides.maxTurns,
      maxBudgetUsd: overrides.maxBudgetUsd,
      autoCompactThreshold: 100000,
      sessionId: 'session-test',
    },
    costs,
    abortController,
    toolExecutor: {
      resetCounter: () => {},
      updateEvents: () => {},
      getTotalToolCalls: () => 0,
    } as unknown as ToolExecutor,
    registry: {} as unknown as ToolRegistry,
    requestRuntime: {} as unknown as RequestRuntime,
    toolPipeline: { reset: () => {}, execute: () => { throw new Error('unexpected tool call in this test') } } as unknown as ToolPipeline,
    stormBreaker: new StormBreaker(),
    hooks: new HookRegistry(),
    usageStore: { record: vi.fn() } as unknown as UsageStore,
    experienceStore: { record: vi.fn() } as unknown as ExperienceStore,
    pollSteer: () => steerQueue.shift() ?? null,
    recordGoalRound: vi.fn(),

    requestId: 'req-test',
    trigger: 'user',
    cronDescription: undefined,
    activeTodoSnapshot: null,

    onBeforeSend: null,
    onAfterSend: null,
    onBeforeCompact: null,

    warmTodoSnapshot: () => {},
    getEstimatedTokens: () => overrides.estimatedTokens ?? 1000,
    preprocessUserMessage: async (text) => text,
    generateCompactSummary: vi.fn(async () => 'test-summary'),
    compactHistory: vi.fn((summary: string, events: import('../../../src/core/EventBridge.js').EventBridge) => {
      store.replaceMessages(
        [
          { role: 'user', content: `[上下文压缩摘要]\n${summary}`, timestamp: Date.now() },
          { role: 'assistant', content: '', timestamp: Date.now() },
        ],
        { type: 'compaction', summary },
      )
      events.sessionCompacted(summary)
      events.assistantMessage('')
    }),
    compactHistoryPartial: vi.fn((_summary: string, _keepRatio: number, _events: import('../../../src/core/EventBridge.js').EventBridge) => {}),
    resolveHeartbeat: vi.fn(() => ({ action: overrides.heartbeat ?? 'break', newRecoveryCount: 0, newIntentRecoveryCount: 0 })),
    streamOneTurn: async function* (_turns: number, _budget: number | undefined, events: import('../../../src/core/EventBridge.js').EventBridge) {
      if (overrides.onBudgetExceededInStream) {
        overrides.onBudgetExceededInStream(host, events)
      }
      const results = overrides.streamResults ?? [{ fullText: '测试回复' }]
      for (const r of results) {
        yield {
          type: '__llm_result__' as const,
          fullText: r.fullText ?? '',
          thinkingText: r.thinkingText ?? '',
          toolCalls: r.toolCalls ?? [],
          hitMaxOutputTokens: r.hitMaxOutputTokens ?? false,
        }
      }
    },
  }
  return { host, store, costs, steerQueue }
}

async function collect(loop: AgentLoop): Promise<RuntimeEvent[]> {
  const out: RuntimeEvent[] = []
  for await (const ev of loop.run('测试消息')) out.push(ev)
  return out
}

/** request_ended 是纯审计事件（EventBridge 只写 store 不进 UI 流），从事件日志读取 */
function endedStatus(store: ConversationStore): string | undefined {
  const ev = store.getEventLog().find(e => e.type === 'request_ended')
  return ev && 'status' in ev ? ev.status : undefined
}

const typesOf = (events: RuntimeEvent[]) => events.map(e => e.type)

describe('AgentLoop（fake host）', () => {
  it('自然完成：无工具调用且心跳 break → completed，事件含 done 与 ok 收尾', async () => {
    const { host, store } = buildHost()
    const events = await collect(new AgentLoop(host))

    expect(events.at(-1)?.type).toBe('done')
    expect(endedStatus(store)).toBe('ok')

    const roles = store.getMessages().map(m => m.role)
    expect(roles).toEqual(['user', 'assistant'])
    expect(store.getMessages()[1]?.content).toBe('测试回复')
  })

  it('心跳 DONE 标记在 assistant 消息落盘前被清洗', async () => {
    const { host, store } = buildHost({
      streamResults: [{ fullText: `任务完成 ${HEARTBEAT_DONE}` }],
    })
    await collect(new AgentLoop(host))

    const assistant = store.getMessages().find(m => m.role === 'assistant')
    expect(assistant?.content).toBe('任务完成')
    expect(String(assistant?.content)).not.toContain(HEARTBEAT_DONE)
  })

  it('Step 边界消费 steer 插话：作为 user 消息注入且位于 assistant 之前', async () => {
    const { host, store } = buildHost({ pollSteerQueue: ['插话内容'] })
    await collect(new AgentLoop(host))

    const msgs = store.getMessages()
    const steerIdx = msgs.findIndex(m => m.role === 'user' && m.content === '插话内容')
    const assistantIdx = msgs.findIndex(m => m.role === 'assistant')
    expect(steerIdx).toBeGreaterThan(0)          // 在首条用户消息之后
    expect(steerIdx).toBeLessThan(assistantIdx)  // 在 assistant 之前注入
  })

  it('预算超限：streamOneTurn 期间触发 budget_exceeded → 退出状态 budget，不再写入 assistant', async () => {
    const { host, store } = buildHost({
      maxBudgetUsd: 0.001,
      onBudgetExceededInStream: (h, events) => {
        h.costs.add({ inputTokens: 1_000_000 }) // sonnet $3/M → $3，远超 $0.001
        events.usage(1_000_000, 0, h.costs.getCostUsd())
        events.budgetExceeded(h.costs.getCostUsd(), 0.001)
      },
    })
    const events = await collect(new AgentLoop(host))

    expect(typesOf(events)).toContain('budget_exceeded')
    expect(endedStatus(store)).toBe('budget')
    expect(store.getMessages().some(m => m.role === 'assistant')).toBe(false)
  })

  it('分级压缩：tokens 超过 normal 阈值 → 调用 generateCompactSummary 与 compactHistoryPartial，产出 compact_done', async () => {
    const { host } = buildHost({ estimatedTokens: 60000 }) // > 100000*0.5，< 0.7 → normal 档
    const events = await collect(new AgentLoop(host))

    expect(host.generateCompactSummary).toHaveBeenCalled()
    expect(host.compactHistoryPartial).toHaveBeenCalledWith('test-summary', 0.5, expect.anything())
    expect(typesOf(events)).toContain('compact_done')
  })

  it('turn_limit：心跳 continue 且步数耗尽 → 注入继续提示，退出状态 turn', async () => {
    const { host, store } = buildHost({ maxTurns: 1, heartbeat: 'continue' })
    const events = await collect(new AgentLoop(host))

    expect(typesOf(events)).toContain('turn_limit')
    expect(typesOf(events)).toContain('interrupted')
    expect(endedStatus(store)).toBe('turn')
    const injected = store.getMessages().find(m => m.role === 'user' && String(m.content).includes('最大轮次限制'))
    expect(injected).toBeDefined()
  })

  it('用户中止：abort 信号置位 → interrupted(user_abort) + 注入中止提示', async () => {
    const { host, store } = buildHost()
    host.abortController.abort()
    const events = await collect(new AgentLoop(host))

    const interrupted = events.find(e => e.type === 'interrupted')
    expect(interrupted && 'reason' in interrupted && interrupted.reason).toBe('user_abort')
    const injected = store.getMessages().find(m => m.role === 'user' && String(m.content).includes('任务被用户中止'))
    expect(injected).toBeDefined()
  })

  it('收尾统一记录：usageStore/experienceStore/recordGoalRound 各调用一次', async () => {
    const { host } = buildHost()
    await collect(new AgentLoop(host))

    expect(host.usageStore.record).toHaveBeenCalledTimes(1)
    expect(host.experienceStore.record).toHaveBeenCalledTimes(1)
    expect(host.recordGoalRound).toHaveBeenCalledTimes(1)
  })

  it('流式期间周期排空缓冲：text_delta 在 generator 结束前到达消费者', async () => {
    // gate 模式：generator 先写 buffer 再挂起，只有 tick drain 在流转时
    // 消费者才能收到 text_delta 并放行——若退化为"结束后批量 flush"则死锁超时
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const { host } = buildHost()
    host.streamOneTurn = async function* (_turns, _budget, events) {
      events.textDelta('早到的文本')
      await gate
      yield {
        type: '__llm_result__' as const,
        fullText: '完整回复',
        thinkingText: '',
        toolCalls: [],
        hitMaxOutputTokens: false,
      }
    }

    const deltas: string[] = []
    for await (const ev of new AgentLoop(host).run('hi')) {
      if (ev.type === 'text_delta') {
        deltas.push(ev.delta)
        release()
      }
    }
    expect(deltas).toContain('早到的文本')
  })

  it('压缩摘要失败 → 不替换历史，产出 error 事件进入冷却', async () => {
    const { host, store } = buildHost({ estimatedTokens: 60000 }) // 触发 normal 压缩档
    host.generateCompactSummary = vi.fn(async () => { throw new Error('摘要 LLM 不可用') })

    const events = await collect(new AgentLoop(host))

    expect(host.compactHistoryPartial).not.toHaveBeenCalled()
    expect(host.compactHistory).not.toHaveBeenCalled()
    const errEvent = events.find(e => e.type === 'error')
    expect(errEvent && 'message' in errEvent && errEvent.message).toContain('压缩')
    // 历史保持完整：原始 user 消息未被摘要替换
    expect(store.getMessages().some(m => m.role === 'user' && m.content === '测试消息')).toBe(true)
  })
})
