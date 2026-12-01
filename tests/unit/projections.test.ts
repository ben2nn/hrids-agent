import { describe, it, expect } from 'vitest'
import {
  projectForDisplay,
  projectForLLM,
  applyToolResultBudget,
  pruneOldToolResults,
  pruneOldImageBlocks,
  estimateEventTokens,
  MAX_TOOL_RESULT_CHARS,
} from '../../src/core/projections.js'
import type { ChatMessage, ContentBlock } from '../../src/core/ConversationStore.js'

// 当前投影层的输入是 ChatMessage[]（LLM 格式），不再是旧的 ConversationEvent[]。

function userMsg(content: string, ts = 1000): ChatMessage {
  return { role: 'user', content, timestamp: ts }
}

function assistantMsg(
  text: string,
  toolCalls?: Array<{ id: string; name: string; input: unknown }>,
  ts = 2000,
): ChatMessage {
  return {
    role: 'assistant',
    content: text,
    timestamp: ts,
    ...(toolCalls ? { tool_calls: toolCalls } : {}),
  }
}

function toolMsg(
  toolCallId: string,
  content: string,
  isError = false,
  ts = 3000,
): ChatMessage {
  return {
    role: 'tool',
    tool_call_id: toolCallId,
    name: 'test',
    content,
    is_error: isError,
    timestamp: ts,
  }
}

describe('projectForDisplay', () => {
  it('用户消息生成 user 气泡', () => {
    const result = projectForDisplay([userMsg('hello')])
    expect(result).toHaveLength(1)
    expect(result[0].role).toBe('user')
    expect(result[0].content).toBe('hello')
  })

  it('助手消息生成 assistant 气泡', () => {
    const result = projectForDisplay([assistantMsg('hi there')])
    expect(result).toHaveLength(1)
    expect(result[0].role).toBe('assistant')
    expect(result[0].content).toBe('hi there')
  })

  it('助手空文本且无工具调用不生成气泡', () => {
    const result = projectForDisplay([assistantMsg('')])
    expect(result).toHaveLength(0)
  })

  it('助手工具调用生成工具卡片并关联结果', () => {
    const result = projectForDisplay([
      assistantMsg('text', [{ id: 'tc1', name: 'bash', input: { command: 'ls' } }]),
      toolMsg('tc1', 'file1.txt\nfile2.txt'),
    ])
    expect(result).toHaveLength(1)
    const card = result[0].toolCards?.[0]
    expect(card).toBeDefined()
    expect(card!.name).toBe('bash')
    expect(card!.status).toBe('success')
    expect(card!.result).toContain('file1.txt')
  })

  it('工具错误状态正确标记', () => {
    const result = projectForDisplay([
      assistantMsg('', [{ id: 'tc1', name: 'bash', input: {} }]),
      toolMsg('tc1', 'error msg', true),
    ])
    expect(result).toHaveLength(1)
    expect(result[0].toolCards![0].status).toBe('error')
  })

  it('tool 消息不直接生成展示消息', () => {
    expect(projectForDisplay([toolMsg('tc1', 'output')])).toHaveLength(0)
  })

  it('cron 触发的用户消息标记 isCron', () => {
    const msg: ChatMessage = {
      ...userMsg('cron task'),
      trigger: 'cron',
      cronDescription: 'daily check',
    }
    const result = projectForDisplay([msg])
    expect(result[0].isCron).toBe(true)
    expect(result[0].cronDescription).toBe('daily check')
  })

  it('保留 thinking 内容', () => {
    const result = projectForDisplay([
      { role: 'assistant', content: 'answer', thinking: 'reasoning', timestamp: 1 },
    ])
    expect(result[0].thinking).toBe('reasoning')
  })

  it('压缩摘要作为普通 user 消息展示', () => {
    const result = projectForDisplay([userMsg('[上下文压缩摘要]\n之前的对话')])
    expect(result).toHaveLength(1)
    expect(result[0].content).toContain('上下文压缩摘要')
  })
})

describe('projectForLLM', () => {
  it('当前架构下是恒等透传，裁剪由引擎显式调用', () => {
    const messages = [
      userMsg('hello'),
      assistantMsg('response'),
      toolMsg('tc1', 'output'),
    ]
    expect(projectForLLM(messages)).toEqual(messages)
  })
})

describe('applyToolResultBudget', () => {
  it('未超预算的消息不变', () => {
    const messages = [toolMsg('tc1', 'short')]
    const { messages: result, prunedIds } = applyToolResultBudget(messages)
    expect(result).toEqual(messages)
    expect(prunedIds.size).toBe(0)
  })

  it('单条过大的 tool_result 被截断', () => {
    const bigContent = 'x'.repeat(MAX_TOOL_RESULT_CHARS + 5000)
    const { messages: result } = applyToolResultBudget([toolMsg('tc1', bigContent)])
    const content = result[0].content as string
    expect(content.length).toBeLessThan(bigContent.length)
    expect(content).toContain('已截断')
    // head + tail 策略：保留尾部内容
    expect(content.endsWith('x')).toBe(true)
  })
})

describe('pruneOldToolResults', () => {
  it('保护最近的消息不被 prune', () => {
    const messages = [toolMsg('tc1', 'x'.repeat(1000))]
    const { prunedIds } = pruneOldToolResults(messages, 10)
    expect(prunedIds.size).toBe(0)
  })

  it('旧的大的 tool_result 被替换为占位符', () => {
    const messages = Array.from({ length: 50 }, (_, i) =>
      toolMsg(`tc${i}`, 'x'.repeat(1000), false, i),
    )
    const { messages: result, prunedIds } = pruneOldToolResults(messages, 5)
    expect(prunedIds.size).toBeGreaterThan(0)
    expect(result[0].content).toContain('已清除')
    // 最后 5 条不应被 prune
    const last = result[result.length - 1].content as string
    expect(last).not.toContain('已清除')
  })
})

describe('pruneOldImageBlocks', () => {
  const imageBlock: ContentBlock = {
    type: 'image',
    source: { type: 'base64', mediaType: 'image/png', data: 'abc' },
  }

  it('保护最近的图片不被替换', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: [imageBlock], timestamp: 1 }]
    expect(pruneOldImageBlocks(messages, 10)).toEqual(messages)
  })

  it('旧图片被替换为文字占位符', () => {
    const messages: ChatMessage[] = Array.from({ length: 20 }, (_, i) => ({
      role: 'user' as const,
      content: [{ ...imageBlock }],
      timestamp: i,
    }))
    const result = pruneOldImageBlocks(messages, 3)
    const first = (result[0].content as ContentBlock[])[0]
    expect(first.type).toBe('text')
    expect((first as { type: 'text'; text: string }).text).toContain('图片已从上下文中移除')
  })
})

describe('estimateEventTokens', () => {
  it('用户消息估算 token', () => {
    expect(estimateEventTokens([userMsg('hello world')])).toBeGreaterThan(0)
  })

  it('助手消息含工具调用估算', () => {
    const messages = [assistantMsg('text', [{ id: 'tc1', name: 'bash', input: { command: 'ls' } }])]
    expect(estimateEventTokens(messages)).toBeGreaterThan(0)
  })

  it('空消息返回 0', () => {
    expect(estimateEventTokens([])).toBe(0)
  })

  it('CJK 文本按更高 token 密度估算', () => {
    const ascii = estimateEventTokens([userMsg('a'.repeat(100))])
    const cjk = estimateEventTokens([userMsg('中'.repeat(100))])
    expect(cjk).toBeGreaterThan(ascii)
  })
})
