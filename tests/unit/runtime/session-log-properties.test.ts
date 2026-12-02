// SessionLog 折叠的属性测试（fast-check）
//
// 验证事实源日志的两个核心不变量：
//   1. 任意 append 序列折叠（deriveMessages）恒等于输入消息序列，且折叠幂等
//   2. compaction replace 遮蔽后，折叠结果 = replace 提供的消息集（无论遮蔽了多少旧事件）

import { describe, it, expect } from 'vitest'
import fc from 'fast-check'
import { SessionLog } from '../../../src/runtime/events/session-log.js'
import type { ChatMessage } from '../../../src/core/ConversationStore.js'

const msgArb = fc.record({
  role: fc.constantFrom('user', 'assistant'),
  text: fc.string({ maxLength: 40 }),
})

function toMessage(spec: { role: 'user' | 'assistant'; text: string }): ChatMessage {
  return { role: spec.role, content: spec.text, timestamp: 1234 }
}

const asKey = (m: ChatMessage) => `${m.role}:${m.content}`

describe('SessionLog 折叠属性（fast-check）', () => {
  it('任意 append 序列折叠恒等于输入，且 deriveMessages 幂等', () => {
    fc.assert(
      fc.property(fc.array(msgArb, { maxLength: 50 }), (specs) => {
        const log = new SessionLog()
        const expected = specs.map(toMessage)
        for (const m of expected) log.appendMessage(m, { save: false })

        const d1 = log.deriveMessages()
        const d2 = log.deriveMessages()

        expect(d1.map(asKey)).toEqual(expected.map(asKey))
        expect(d1.map(asKey)).toEqual(d2.map(asKey)) // 幂等
      },
      ),
      { numRuns: 200 },
    )
  })

  it('compaction replace 遮蔽后，折叠结果 = replace 提供的消息集', () => {
    fc.assert(
      fc.property(
        fc.array(msgArb, { maxLength: 30 }),
        fc.array(msgArb, { maxLength: 30 }),
        (oldSpecs, newSpecs) => {
          const log = new SessionLog()
          for (const spec of oldSpecs) log.appendMessage(toMessage(spec), { save: false })

          const replacement = newSpecs.map(toMessage)
          log.replaceMessages(replacement, { type: 'compaction', summary: 'attr-test' })

          expect(log.deriveMessages().map(asKey)).toEqual(replacement.map(asKey))
        },
      ),
      { numRuns: 200 },
    )
  })
})
