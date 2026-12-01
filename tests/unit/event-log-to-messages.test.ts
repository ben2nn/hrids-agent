// 事件日志 → 消息投影：同时兼容 KernelEvent 与旧格式
import { describe, it, expect } from 'vitest'
import { eventLogToMessages } from '../../src/core/ConversationStore.js'
import type { KernelEvent } from '../../src/core/KernelEvent.js'

describe('eventLogToMessages', () => {
  it('转换 KernelEvent 格式的用户/助手/工具/压缩事件', () => {
    const events: KernelEvent[] = [
      { type: 'user_message', ts: 1, content: 'hello' },
      { type: 'assistant_message', ts: 2, text: 'hi', thinking: 'think' },
      { type: 'tool_result', ts: 3, toolCallId: 'tc1', toolName: 'bash', durationMs: 10, status: 'ok', outputPreview: 'ok-output' },
      { type: 'session_compacted', ts: 4, summary: '之前的内容' },
    ]
    const messages = eventLogToMessages(events)
    expect(messages[0]).toMatchObject({ role: 'user', content: 'hello', timestamp: 1 })
    expect(messages[1]).toMatchObject({ role: 'assistant', content: 'hi', thinking: 'think', timestamp: 2 })
    expect(messages[2]).toMatchObject({ role: 'tool', content: 'ok-output', tool_call_id: 'tc1', is_error: false })
    expect(messages[3].content).toContain('上下文压缩')
    expect(messages[4].content).toContain('已了解')
  })

  it('兼容旧格式事件', () => {
    const messages = eventLogToMessages([
      {
        type: 'user_message', id: 'u1', timestamp: 1,
        content: '旧消息', images: ['a.png'], trigger: 'cron', cronDescription: 'daily',
      },
      {
        type: 'assistant_message', id: 'a1', timestamp: 2,
        text: '旧回复', toolCalls: [{ id: 'tc1', name: 'bash', input: { command: 'ls' } }],
      },
      {
        type: 'tool_result', id: 'tr1', timestamp: 3,
        toolCallId: 'tc1', toolName: 'bash', content: 'file.txt', isError: false,
      },
      { type: 'compact', id: 'c1', timestamp: 4, summary: '旧摘要' },
    ])
    expect(messages[0]).toMatchObject({ role: 'user', content: '旧消息', images: ['a.png'], trigger: 'cron' })
    expect(messages[1].tool_calls).toHaveLength(1)
    expect(messages[2]).toMatchObject({ role: 'tool', content: 'file.txt', is_error: false })
    expect(messages[3].content).toContain('旧摘要')
  })

  it('跳过不产生消息的事件类型', () => {
    const events: KernelEvent[] = [
      { type: 'request_started', ts: 1, mode: 'ask', model: 'm' },
      { type: 'tool_intent', ts: 2, toolCallId: 'tc1', toolName: 'bash', input: {} },
      { type: 'error', ts: 3, message: 'boom', recoverable: true },
    ]
    expect(eventLogToMessages(events)).toHaveLength(0)
  })

  it('KernelEvent tool_result 错误状态从 status 推导', () => {
    const messages = eventLogToMessages([
      { type: 'tool_result', ts: 1, toolCallId: 'tc1', toolName: 'bash', durationMs: 1, status: 'err', errorSummary: 'failed' },
    ])
    expect(messages[0]).toMatchObject({ role: 'tool', content: 'failed', is_error: true })
  })
})
