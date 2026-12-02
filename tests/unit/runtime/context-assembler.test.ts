import { describe, it, expect } from 'vitest'
import { ContextAssembler, renderTodoContext } from '../../../src/runtime/context/assembler.js'
import type { ChatMessage } from '../../../src/core/ConversationStore.js'
import type { Todo } from '../../../src/tools/TodoTool.js'

function todo(partial: Partial<Todo>): Todo {
  return {
    id: '1',
    content: '任务',
    status: 'pending',
    priority: 'medium',
    createdAt: 1,
    ...partial,
  }
}

describe('ContextAssembler', () => {
  it('system prompt hash 稳定；内容变化才计一次 rebuild', () => {
    const assembler = new ContextAssembler()
    const sections = ['identity', 'tools']
    expect(assembler.buildSystemPrompt(sections)).toBe(sections)
    expect(assembler.promptRebuildCount).toBe(0)
    const firstHash = assembler.promptHash

    assembler.buildSystemPrompt(sections)
    expect(assembler.promptHash).toBe(firstHash)
    expect(assembler.promptRebuildCount).toBe(0)

    assembler.buildSystemPrompt(['identity', 'tools-v2'])
    expect(assembler.promptRebuildCount).toBe(1)
  })

  it('无 todo 时不产生运行时上下文', () => {
    const assembler = new ContextAssembler()
    expect(assembler.buildRuntimeContext({ todo: null })).toBeNull()
    expect(assembler.buildRuntimeContext({ todo: [] })).toBeNull()
  })

  it('渲染进行中任务、验收标准与完成指令', () => {
    const context = renderTodoContext([
      todo({ id: '1', content: '已完成', status: 'completed' }),
      todo({
        id: '2',
        content: '正在做',
        status: 'in_progress',
        acceptance: ['测试通过', '无回归'],
        context: '来自用户需求',
        dependsOn: ['1'],
      }),
    ])
    expect(context).toContain('进度：1/2')
    expect(context).toContain('[2] 正在做')
    expect(context).toContain('背景：来自用户需求')
    expect(context).toContain('依赖：1')
    expect(context).toContain('测试通过')
    expect(context).toContain("todo_update(id='2', status='completed', confirmations=[true, true])")
  })

  it('attachRuntimeContext 附着到最后一条 user 消息且不修改原数组', () => {
    const assembler = new ContextAssembler()
    const messages: ChatMessage[] = [
      { role: 'user', content: 'hello', timestamp: 1 },
      { role: 'assistant', content: 'hi', timestamp: 2 },
      { role: 'user', content: 'continue', timestamp: 3 },
    ]
    const result = assembler.attachRuntimeContext(messages, 'CTX')
    expect(result).not.toBe(messages)
    expect(result[2].content).toBe('continue\n\nCTX')
    expect(messages[2].content).toBe('continue')
    expect(result[0].content).toBe('hello')
  })

  it('没有 user 消息时追加一条 user 上下文', () => {
    const assembler = new ContextAssembler()
    const result = assembler.attachRuntimeContext(
      [{ role: 'assistant', content: 'hi', timestamp: 1 }],
      'CTX',
    )
    expect(result).toHaveLength(2)
    expect(result[1]).toMatchObject({ role: 'user', content: 'CTX' })
  })

  it('reset 清空统计', () => {
    const assembler = new ContextAssembler()
    assembler.buildSystemPrompt(['a'])
    assembler.buildSystemPrompt(['b'])
    expect(assembler.promptRebuildCount).toBe(1)
    assembler.reset()
    expect(assembler.promptHash).toBeNull()
    expect(assembler.promptRebuildCount).toBe(0)
  })
})
