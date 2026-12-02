// projections 预算函数的属性测试（fast-check）
//
// 验证上下文预算优化的不变量：
//   1. truncateToolResult：短内容恒等；长内容保留 head 前缀与 tail 后缀并标注截断
//   2. pruneOldToolResults：保护区（最近 PRUNE_PROTECT_COUNT 条 tool 消息）永不被替换
//   3. applyToolResultBudget：被替换的条目必为占位符，且替换只发生在保护区之外

import { describe, it, expect } from 'vitest'
import fc from 'fast-check'
import {
  truncateToolResult,
  pruneOldToolResults,
  applyToolResultBudget,
} from '../../src/core/projections.js'
import type { ChatMessage } from '../../../src/core/ConversationStore.js'

const longStringArb = fc.string({ minLength: 1, maxLength: 5000 })
const toolMsgArb = longStringArb.map(
  (content): ChatMessage => ({ role: 'tool', content, tool_call_id: 'tc', timestamp: 1 }),
)

describe('truncateToolResult 属性', () => {
  it('短内容恒等返回', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 50 }), fc.integer({ min: 100, max: 500 }), (content, max) => {
        expect(truncateToolResult(content, max)).toBe(content)
      }),
    )
  })

  it('长内容保留 head 前缀与 tail 后缀，并标注截断信息', () => {
    fc.assert(
      fc.property(longStringArb, fc.integer({ min: 200, max: 1000 }), (content, max) => {
        const result = truncateToolResult(content, max)
        if (content.length <= max) {
          expect(result).toBe(content)
          return
        }
        const tailReserve = Math.min(512, Math.floor(max * 0.15))
        const headChars = max - tailReserve
        expect(result.startsWith(content.slice(0, headChars))).toBe(true)
        expect(result.endsWith(content.slice(-tailReserve))).toBe(true)
        expect(result).toContain('... [已截断')
      }),
    )
  })
})

describe('pruneOldToolResults 属性', () => {
  it('保护区（最近 N 条 tool 消息）内容永不被替换', () => {
    fc.assert(
      fc.property(
        fc.array(toolMsgArb, { minLength: 1, maxLength: 80 }),
        (msgs) => {
          const { messages } = pruneOldToolResults(msgs)
          const boundary = Math.max(0, msgs.length - 40) // PRUNE_PROTECT_COUNT = 40
          for (let i = boundary; i < msgs.length; i++) {
            expect(messages[i]?.content).toBe(msgs[i]?.content)
          }
        },
      ),
      { numRuns: 200 },
    )
  })
})

describe('applyToolResultBudget 属性', () => {
  it('替换只发生在保护区之外，且被替换条目必为占位符', () => {
    fc.assert(
      fc.property(
        fc.array(toolMsgArb, { minLength: 1, maxLength: 80 }),
        (msgs) => {
          const { messages, prunedIds } = applyToolResultBudget(msgs)
          const boundary = Math.max(0, msgs.length - 40)
          for (let i = boundary; i < msgs.length; i++) {
            expect(messages[i]?.content).toBe(msgs[i]?.content)
          }
          for (let i = 0; i < boundary; i++) {
            if (messages[i]?.content !== msgs[i]?.content) {
              expect(messages[i]?.content).toBe('[旧工具输出已清除以节省上下文空间]')
              expect(prunedIds.has(msgs[i]?.tool_call_id ?? '')).toBe(true)
            }
          }
        },
      ),
      { numRuns: 200 },
    )
  })
})
