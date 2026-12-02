// 经验反思（规则版）—— 从 ExperienceRecord 提炼可执行 lesson
//
// 原则：
//   - 只读经验记录，不调用 LLM；输出稳定、可复现
//   - lesson 只是建议，不能自动修改权限或安全策略
//   - 后续可叠加 LLM Reflector，但不得改变基础规则语义

import type { ExperienceRecord } from './experience.js'

export type LessonKind = 'reliability' | 'efficiency' | 'cost' | 'planning'

export interface Lesson {
  id: string
  kind: LessonKind
  severity: 'info' | 'warn' | 'high'
  message: string
  suggestion: string
  evidence: { count: number; total: number }
}

export function reflectExperiences(records: ExperienceRecord[]): Lesson[] {
  const total = records.length
  if (total === 0) return []

  const lessons: Lesson[] = []
  const count = (fn: (r: ExperienceRecord) => boolean) => records.filter(fn).length

  const providerErrors = count(r => r.failureCategory === 'provider_error')
  if (providerErrors >= 2) {
    lessons.push({
      id: 'provider-unstable',
      kind: 'reliability',
      severity: 'high',
      message: `Provider 失败 ${providerErrors} 次`,
      suggestion: '检查 llm.fallbacks 配置与 API Key 额度；考虑增加备用 Provider',
      evidence: { count: providerErrors, total },
    })
  }

  const toolErrors = count(r => r.toolErrors > 0)
  if (toolErrors >= 2) {
    lessons.push({
      id: 'tool-errors-frequent',
      kind: 'reliability',
      severity: 'warn',
      message: `含工具错误的运行 ${toolErrors} 次`,
      suggestion: '优先校验工具参数与路径边界；对高频失败工具补充使用说明',
      evidence: { count: toolErrors, total },
    })
  }

  const turnLimits = count(r => r.failureCategory === 'turn_limit')
  if (turnLimits >= 2) {
    lessons.push({
      id: 'turn-limit-frequent',
      kind: 'planning',
      severity: 'warn',
      message: `达到轮次上限 ${turnLimits} 次`,
      suggestion: '任务拆分不足：先 todo 规划再执行，或提高 maxTurns',
      evidence: { count: turnLimits, total },
    })
  }

  const budgetHits = count(r => r.failureCategory === 'budget')
  if (budgetHits >= 1) {
    lessons.push({
      id: 'budget-exhausted',
      kind: 'cost',
      severity: 'warn',
      message: `预算耗尽 ${budgetHits} 次`,
      suggestion: '配置 agent.auxiliaryModel 处理摘要/提炼，或降低上下文规模',
      evidence: { count: budgetHits, total },
    })
  }

  const aborted = count(r => r.failureCategory === 'abort')
  if (aborted >= 3) {
    lessons.push({
      id: 'abort-frequent',
      kind: 'efficiency',
      severity: 'info',
      message: `用户中止 ${aborted} 次`,
      suggestion: '任务目标可能不清晰：先确认需求再执行，或用 steer 及时纠偏',
      evidence: { count: aborted, total },
    })
  }

  const avgScore = records.reduce((sum, r) => sum + r.score, 0) / total
  if (avgScore < 0.5) {
    lessons.push({
      id: 'low-average-score',
      kind: 'reliability',
      severity: 'high',
      message: `平均完成度偏低（${avgScore.toFixed(2)}）`,
      suggestion: '检查失败分类与 prompt 质量；考虑拆分任务或降低单次目标',
      evidence: { count: Math.round((1 - avgScore) * total), total },
    })
  }

  return lessons
}
