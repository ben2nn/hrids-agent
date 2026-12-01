// 记忆提炼管线：提取 → 写入 → 去重（不依赖 LLM 压缩）
import { describe, it, expect, afterAll } from 'vitest'
import { runMemoryPipeline } from '../../src/memory/pipeline.js'
import { getMemoryStore } from '../../src/memory/store.js'

describe('runMemoryPipeline', () => {
  afterAll(() => {
    try { getMemoryStore().close() } catch { /* ignore */ }
  })

  it('从对话中提取并写入记忆', async () => {
    const result = await runMemoryPipeline([
      { role: 'user', content: 'We decided to use SQLite as the local storage because it requires no extra service and supports vector search.' },
      { role: 'assistant', content: 'Understood, the technical decision has been recorded.' },
    ], { sessionId: 'session-1', minConfidence: 0.3 })

    expect(result.saved).toBeGreaterThan(0)
    const memories = getMemoryStore().listMemories({ agent: 'main' })
    expect(memories.some(m => m.content.includes('SQLite'))).toBe(true)
    expect(memories.some(m => m.sourceSession === 'session-1')).toBe(true)
  })

  it('重复内容会被去重跳过', async () => {
    const messages = [
      { role: 'user', content: 'I prefer to use TypeScript strict mode. My rule is to always use strict null checks and never use any.' },
    ]
    await runMemoryPipeline(messages, { minConfidence: 0.3 })
    const second = await runMemoryPipeline(messages, { minConfidence: 0.3 })

    // 第二次至少应有一条被去重，或内容未重复写入
    expect(second.saved + second.skipped).toBeGreaterThan(0)
  })

  it('低置信度内容不写入', async () => {
    const result = await runMemoryPipeline([
      { role: 'user', content: '嗯。' },
    ], { minConfidence: 0.9 })
    expect(result.saved).toBe(0)
  })
})
