// EventBridge：审计事件 / 运行时事件 / 双写分流
import { describe, it, expect } from 'vitest'
import { EventBridge } from '../../src/core/EventBridge.js'
import { ConversationStore } from '../../src/core/ConversationStore.js'
import type { RuntimeEvent } from '../../src/core/RuntimeEvent.js'

describe('EventBridge', () => {
  it('只写审计事件：user/tool/model 不进入 runtime', () => {
    const store = new ConversationStore()
    const runtime: RuntimeEvent[] = []
    const events = new EventBridge(store, runtime, 'req-1')

    events.userMessage('hi', 'user')
    events.toolIntent('tc1', 'bash', { command: 'ls' }, '执行 ls')
    events.toolResult('tc1', 'bash', 12, 'ok', 'output')
    events.modelTurnStarted('model', 'provider')
    events.modelTurnEnded(100, 10, 5)

    const types = store.getEventLog().map(e => e.type)
    expect(types).toEqual([
      'user_message',
      'tool_intent',
      'tool_result',
      'model_turn_started',
      'model_turn_ended',
    ])
    expect(runtime).toHaveLength(0)
  })

  it('只推运行时事件：text/thinking/tool_start 不写审计', () => {
    const store = new ConversationStore()
    const runtime: RuntimeEvent[] = []
    const events = new EventBridge(store, runtime, 'req-1')

    events.textDelta('a')
    events.thinkingDelta('b')
    events.toolStart('tc1', 'bash', {}, '执行')
    events.toolEnd('tc1', 'bash', { type: 'success', output: 'ok' })
    events.usage(10, 5, 0.001)
    events.done()

    expect(store.getEventCount()).toBe(0)
    expect(runtime.map(e => e.type)).toEqual([
      'text_delta', 'thinking_delta', 'tool_start', 'tool_end', 'usage', 'done',
    ])
  })

  it('双写事件同时进入审计与运行时', () => {
    const store = new ConversationStore()
    const runtime: RuntimeEvent[] = []
    const events = new EventBridge(store, runtime, 'req-1')

    events.error('boom', true)
    events.budgetExceeded(1.2, 1)
    events.turnLimit(50, 50)
    events.compactDone('summary')
    events.toolProgress('tc1', 'bash', 'line')

    const types = store.getEventLog().map(e => e.type)
    expect(types).toContain('error')
    expect(types).toContain('policy_budget_blocked')
    expect(types).toContain('policy_turn_limit')
    expect(types).toContain('session_compacted')
    expect(types).toContain('tool_progress')
    expect(runtime.map(e => e.type)).toEqual([
      'error', 'budget_exceeded', 'turn_limit', 'compact_done', 'tool_log',
    ])
  })

  it('事件自动携带 requestId', () => {
    const store = new ConversationStore()
    const events = new EventBridge(store, [], 'req-42')
    events.requestStarted('craft', 'model')
    expect(store.getEventLog()[0]).toMatchObject({ type: 'request_started', requestId: 'req-42' })
  })
})
