/**
 * 关键行为回归测试
 *
 * 历史上这里是一份"缺陷存在性验证"清单。随着缺陷修复与架构演进，
 * 该文件已改写为**当前期望行为**的回归测试，避免测试继续锁定已修复的 bug。
 */
import { describe, it, expect } from 'vitest'
import { appendFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { CostTracker } from '../../src/core/CostTracker.js'
import { ConversationStore } from '../../src/core/ConversationStore.js'
import {
  projectForLLM,
  applyToolResultBudget,
} from '../../src/core/projections.js'
import type { ChatMessage } from '../../src/core/ConversationStore.js'

function tempSessionDir(): string {
  return mkdtempSync(join(tmpdir(), 'hrids-session-'))
}

describe('CostTracker', () => {
  it('reset 后成本归零，不跨请求累积', () => {
    const tracker = new CostTracker('claude-sonnet-4-5')
    tracker.add({ inputTokens: 500_000, outputTokens: 200_000 })
    expect(tracker.getCostUsd()).toBeGreaterThan(0)

    tracker.reset()
    expect(tracker.getCostUsd()).toBe(0)
    expect(tracker.getUsage().inputTokens).toBe(0)

    tracker.add({ inputTokens: 1000, outputTokens: 100 })
    expect(tracker.getCostUsd()).toBeGreaterThan(0)
  })

  it('未知模型返回 0 成本且不抛错', () => {
    const tracker = new CostTracker('totally-unknown-model')
    tracker.add({ inputTokens: 1000, outputTokens: 1000 })
    expect(tracker.getCostUsd()).toBe(0)
  })
})

describe('ConversationStore 持久化', () => {
  it('追加写入不会覆盖已有消息', () => {
    const dir = tempSessionDir()
    try {
      const writer = new ConversationStore(dir)
      writer.appendMessage({ role: 'user', content: '第一条', timestamp: 1 })
      writer.appendMessage({ role: 'assistant', content: '第一条回复', timestamp: 2 })

      const reader = new ConversationStore()
      reader.loadFromDisk(dir)
      const messages = reader.getMessages()
      expect(messages).toHaveLength(2)
      expect(messages[0].content).toBe('第一条')
      expect(messages[1].content).toBe('第一条回复')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('全量替换后不残留 .tmp 文件', () => {
    const dir = tempSessionDir()
    try {
      const store = new ConversationStore(dir)
      store.appendMessage({ role: 'user', content: 'old', timestamp: 1 })
      store.replaceMessages([
        { role: 'user', content: 'summary', timestamp: 2 },
        { role: 'assistant', content: '', timestamp: 3 },
      ])

      const file = join(dir, 'session.jsonl')
      expect(existsSync(file)).toBe(true)
      expect(existsSync(file + '.tmp')).toBe(false)

      const reloaded = new ConversationStore()
      reloaded.loadFromDisk(dir)
      const contents = reloaded.getMessages().map(m => m.content)
      expect(contents).toContain('summary')
      expect(contents).not.toContain('old')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('损坏的 JSONL 行被跳过，不影响其余消息加载', () => {
    const dir = tempSessionDir()
    try {
      const store = new ConversationStore(dir)
      store.appendMessage({ role: 'user', content: 'valid', timestamp: 1 })
      const file = join(dir, 'messages.jsonl')
      appendFileSync(file, '{ this is not json }\n', 'utf-8')

      const reader = new ConversationStore()
      reader.loadFromDisk(dir)
      expect(reader.getMessages().map(m => m.content)).toContain('valid')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('上下文投影', () => {
  it('projectForLLM 原样透传，裁剪由引擎显式调用', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'hello', timestamp: 1 },
      { role: 'assistant', content: 'hi', timestamp: 2 },
    ]
    expect(projectForLLM(messages)).toEqual(messages)
  })

  it('applyToolResultBudget 截断超大工具结果', () => {
    const huge = 'x'.repeat(30000)
    const messages: ChatMessage[] = [
      { role: 'tool', tool_call_id: 'tc1', name: 'bash', content: huge, timestamp: 1 },
    ]
    const { messages: budgeted } = applyToolResultBudget(messages)
    const content = budgeted[0].content as string
    expect(content.length).toBeLessThan(huge.length)
    expect(content).toContain('已截断')
  })
})

describe('命令执行安全', () => {
  it('execFileSync 不解释 shell 元字符', () => {
    const payload = 'hello; rm -rf /'
    const result = execFileSync(
      process.execPath,
      ['-e', 'process.stdout.write(process.argv[1])', payload],
      { encoding: 'utf-8' },
    )
    expect(result).toBe(payload)
  })
})
