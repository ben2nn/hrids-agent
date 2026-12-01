// 回归 R-12：部分压缩不能在 assistant(tool_calls) 与 tool 结果之间切断
import { describe, it, expect } from 'vitest'
import { QueryEngine } from '../../src/core/QueryEngine.js'
import { ToolRegistry } from '../../src/core/ToolRegistry.js'
import { PermissionManager } from '../../src/core/PermissionManager.js'
import type { ChatMessage } from '../../src/core/ConversationStore.js'
import { ScriptedProvider } from '../helpers/scriptedProvider.js'

function makeEngine() {
  return new QueryEngine({
    provider: new ScriptedProvider([{ text: 'ok' }]),
    systemPrompt: ['test'],
    registry: new ToolRegistry(),
    permissions: new PermissionManager('craft', async () => true),
  })
}

describe('compactHistoryPartial 边界', () => {
  it('保留区不能以孤立的 tool 消息开头', () => {
    const engine = makeEngine()
    const history: ChatMessage[] = [
      { role: 'user', content: 'u1', timestamp: 1 },
      { role: 'assistant', content: '', timestamp: 2, tool_calls: [{ id: 'tc1', name: 'x', input: {} }] },
      { role: 'tool', tool_call_id: 'tc1', name: 'x', content: 'r1', timestamp: 3 },
      { role: 'user', content: 'u2', timestamp: 4 },
      { role: 'assistant', content: '', timestamp: 5, tool_calls: [{ id: 'tc2', name: 'x', input: {} }] },
      { role: 'tool', tool_call_id: 'tc2', name: 'x', content: 'r2', timestamp: 6 },
      { role: 'user', content: 'u3', timestamp: 7 },
    ]
    engine.store.replaceMessages(history)

    // keepRatio=0.3 → 原始切分会保留 [tool(tc2), user(u3)]
    engine.compactHistoryPartial('摘要', 0.3)

    const after = engine.store.getMessages()
    const firstKept = after[2] // [0]=summary, [1]=placeholder assistant
    expect(firstKept.role).not.toBe('tool')

    // 若保留区包含 tool(tc2)，必须同时保留其 assistant(tc2)
    const hasTc2Result = after.some(m => m.role === 'tool' && m.tool_call_id === 'tc2')
    if (hasTc2Result) {
      const hasTc2Call = after.some(
        m => m.role === 'assistant' && m.tool_calls?.some(tc => tc.id === 'tc2'),
      )
      expect(hasTc2Call).toBe(true)
    }
  })

  it('保留区以 assistant(tool_calls) 开头时其工具结果仍存在', () => {
    const engine = makeEngine()
    engine.store.replaceMessages([
      { role: 'user', content: 'u1', timestamp: 1 },
      { role: 'assistant', content: '', timestamp: 2, tool_calls: [{ id: 'tc1', name: 'x', input: {} }] },
      { role: 'tool', tool_call_id: 'tc1', name: 'x', content: 'r1', timestamp: 3 },
      { role: 'user', content: 'u2', timestamp: 4 },
      { role: 'assistant', content: '', timestamp: 5, tool_calls: [{ id: 'tc2', name: 'x', input: {} }] },
      { role: 'tool', tool_call_id: 'tc2', name: 'x', content: 'r2', timestamp: 6 },
    ])

    engine.compactHistoryPartial('摘要', 0.5)

    const after = engine.store.getMessages()
    for (let i = 0; i < after.length; i++) {
      if (after[i].role !== 'assistant') continue
      for (const tc of after[i].tool_calls ?? []) {
        const hasResult = after.some(m => m.role === 'tool' && m.tool_call_id === tc.id)
        expect(hasResult).toBe(true)
      }
    }
  })
})
