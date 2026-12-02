// ContextAssembler —— 稳定 system prompt + 请求级动态上下文
//
// 设计：
//   - system prompt 在一次会话内字节稳定；唯一重建点是压缩
//   - 实时 todo / 工具进度等动态内容不写 system prompt，
//     而是附着到本次 LLM 请求的副本（user 消息），不污染持久历史
//   - 记录 prompt hash / rebuild 次数，供缓存指标使用

import { createHash } from 'crypto'
import type { ChatMessage, ContentBlock } from '../../core/ConversationStore.js'
import type { Todo } from '../../tools/TodoTool.js'
import type { Goal } from '../goals/goal.js'
import { logger } from '../../core/logger.js'

const log = logger.child({ component: 'context-assembler' })

export interface RuntimeContextOptions {
  todo?: Todo[] | null
  goal?: Goal | null
}

export class ContextAssembler {
  private lastSystemHash: string | null = null
  private rebuildCount = 0
  private lastRuntimeContextHash: string | null = null

  /** 返回稳定的 system prompt（当前实现不修改内容，只记录 hash） */
  buildSystemPrompt(sections: string[]): string[] {
    const hash = hashSections(sections)
    if (this.lastSystemHash !== null && this.lastSystemHash !== hash) {
      this.rebuildCount++
      log.info('system prompt 重建', { from: this.lastSystemHash, to: hash, rebuildCount: this.rebuildCount })
    }
    this.lastSystemHash = hash
    return sections
  }

  get promptHash(): string | null {
    return this.lastSystemHash
  }

  get promptRebuildCount(): number {
    return this.rebuildCount
  }

  /** 渲染请求级动态上下文；无内容返回 null */
  buildRuntimeContext(opts: RuntimeContextOptions): string | null {
    const parts: string[] = []
    const goalContext = renderGoalContext(opts.goal ?? null)
    if (goalContext) parts.push(goalContext)
    const todoContext = renderTodoContext(opts.todo ?? null)
    if (todoContext) parts.push(todoContext)

    const context = parts.length > 0 ? parts.join('\n\n') : null
    if (!context) {
      this.lastRuntimeContextHash = null
      return null
    }
    this.lastRuntimeContextHash = createHash('sha1').update(context).digest('hex').slice(0, 16)
    return context
  }

  get runtimeContextHash(): string | null {
    return this.lastRuntimeContextHash
  }

  /**
   * 把动态上下文附着到本次请求的消息副本。
   * - 优先附着到最后一条 user 消息，避免额外 role 交替
   * - 不修改原始消息数组
   */
  attachRuntimeContext(messages: readonly ChatMessage[], context: string | null): ChatMessage[] {
    if (!context) return [...messages]

    const copy = messages.map(message => ({ ...message }))
    for (let i = copy.length - 1; i >= 0; i--) {
      if (copy[i].role !== 'user') continue
      const message = copy[i]
      copy[i] = {
        ...message,
        content: appendTextBlock(message.content, context),
      }
      return copy
    }

    // 没有 user 消息（极少见）：作为独立 user 消息追加
    copy.push({ role: 'user', content: context, timestamp: Date.now() })
    return copy
  }

  reset(): void {
    this.lastSystemHash = null
    this.rebuildCount = 0
    this.lastRuntimeContextHash = null
  }
}

function appendTextBlock(content: ChatMessage['content'], text: string): string | ContentBlock[] {
  if (typeof content === 'string' || content == null) {
    return content ? `${content}\n\n${text}` : text
  }
  return [...content, { type: 'text', text }]
}

function hashSections(sections: readonly string[]): string {
  return createHash('sha1').update(sections.join('\n\n')).digest('hex').slice(0, 16)
}

/**
 * 将 Goal 渲染为动态上下文。
 * 只进入本次请求，不写入 system prompt，也不持久化。
 */
export function renderGoalContext(goal: Goal | null): string | null {
  if (!goal || goal.status !== 'active') return null
  const lines = [
    '## 当前目标',
    goal.description,
    `回合：${goal.rounds}/${goal.maxRounds}（每次 run 消耗 1 回合）`,
  ]
  if (goal.maxBudgetUsd > 0) {
    lines.push(`预算：$${goal.costUsd.toFixed(4)} / $${goal.maxBudgetUsd}`)
  }
  if (goal.lastOutcome) {
    lines.push(`上一回合结果：${goal.lastOutcome}`)
  }
  return lines.join('\n')
}

/**
 * 将任务快照渲染为动态上下文。
 * 该内容只进入本次请求，不写入 system prompt，也不持久化。
 */
export function renderTodoContext(snapshot: Todo[] | null): string | null {
  if (snapshot === null) return null

  try {
    const active = snapshot.filter(t => t.status !== 'completed')
    if (active.length === 0) {
      if (snapshot.length === 0) return null
      return `## 当前任务状态（实时）\n进度：${snapshot.length}/${snapshot.length}（全部完成）\n请直接输出最终结果，不要再调用任何任务工具。`
    }

    const completedCount = snapshot.filter(t => t.status === 'completed').length
    const lines: string[] = [
      '## 当前任务状态（实时）',
      `进度：${completedCount}/${snapshot.length}`,
    ]

    for (const t of active) {
      const icon = t.status === 'in_progress' ? '▸' : '○'
      lines.push(`${icon} [${t.id}] ${t.content}`)

      if (t.status === 'in_progress') {
        if (t.context) lines.push(`  背景：${t.context}`)
        if (t.dependsOn && t.dependsOn.length > 0) lines.push(`  依赖：${t.dependsOn.join(', ')}`)
        if (t.acceptance && t.acceptance.length > 0) {
          lines.push('  验收标准：')
          t.acceptance.forEach((a, i) => lines.push(`    □ [${i}] ${a}`))
        }
      }
    }

    const inProgress = active.find(t => t.status === 'in_progress')
    if (inProgress) {
      lines.push(`当前执行中：「${inProgress.content}」（id: ${inProgress.id}）`)
      if (inProgress.acceptance && inProgress.acceptance.length > 0) {
        const trueArr = inProgress.acceptance.map(() => 'true').join(', ')
        lines.push(`完成后调用：todo_update(id='${inProgress.id}', status='completed', confirmations=[${trueArr}])`)
      } else {
        lines.push(`完成后调用：todo_update(id='${inProgress.id}', status='completed')`)
      }
    }

    return lines.join('\n')
  } catch {
    return null
  }
}
