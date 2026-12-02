// 经验记录与规则评估 —— 学习闭环的数据入口
//
// 设计原则：
//   - 只记录可观测事实：结果、轮次、工具错误、用量、耗时
//   - 规则评估先于 LLM 评估，保证离线可复现
//   - 不记录完整 prompt/工具输出，避免二次泄露

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import { getConfigDir } from '../core/Config.js'
import { logger } from '../core/logger.js'

const log = logger.child({ component: 'experience-store' })

export type ExperienceOutcome = 'done' | 'failed' | 'aborted' | 'blocked'
export type FailureCategory =
  | 'none'
  | 'provider_error'
  | 'tool_error'
  | 'turn_limit'
  | 'budget'
  | 'abort'
  | 'unknown'

export type ExperienceVerdict = 'success' | 'partial' | 'failed'

export interface ExperienceRecord {
  ts: string
  sessionId?: string
  requestId: string
  model: string
  provider: string
  status: string
  outcome: ExperienceOutcome
  turns: number
  toolCalls: number
  toolErrors: number
  inputTokens: number
  outputTokens: number
  costUsd: number
  durationMs: number
  failureCategory: FailureCategory
  score: number
  verdict: ExperienceVerdict
  reasons: string[]
}

export interface ExperienceSummary {
  total: number
  success: number
  partial: number
  failed: number
  avgScore: number
  toolErrorRate: number
  byCategory: Record<string, number>
}

export interface Evaluation {
  score: number
  verdict: ExperienceVerdict
  reasons: string[]
}

/**
 * 规则评估：不依赖 LLM，结果稳定可回放。
 * 后续可在其之上增加 LLM Evaluator，但不得修改基础分数语义。
 */
export function evaluateExperience(input: {
  status: string
  outcome: ExperienceOutcome
  turns: number
  toolErrors: number
}): Evaluation {
  const reasons: string[] = []

  if (input.status === 'ok') {
    if (input.toolErrors === 0) {
      return { score: 1, verdict: 'success', reasons: ['completed without tool errors'] }
    }
    reasons.push(`${input.toolErrors} tool error(s) recovered`)
    return { score: 0.7, verdict: 'partial', reasons }
  }

  if (input.status === 'turn') {
    reasons.push('reached turn limit before completion')
    return { score: 0.5, verdict: 'partial', reasons }
  }

  if (input.status === 'budget') {
    reasons.push('budget exhausted before completion')
    return { score: 0.4, verdict: 'partial', reasons }
  }

  if (input.status === 'abort') {
    reasons.push('run aborted')
    return { score: 0.2, verdict: 'failed', reasons }
  }

  reasons.push('run failed')
  return { score: 0, verdict: 'failed', reasons }
}

export function classifyFailure(status: string, toolErrors: number): FailureCategory {
  if (status === 'ok') return toolErrors > 0 ? 'tool_error' : 'none'
  if (status === 'turn') return 'turn_limit'
  if (status === 'budget') return 'budget'
  if (status === 'abort') return 'abort'
  if (status === 'err') return toolErrors > 0 ? 'tool_error' : 'provider_error'
  return 'unknown'
}

export class ExperienceStore {
  constructor(private readonly filePath?: string) {}

  get path(): string {
    return this.filePath ?? join(getConfigDir(), 'learning', 'experience.jsonl')
  }

  record(record: ExperienceRecord): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      appendFileSync(this.path, JSON.stringify(record) + '\n', 'utf-8')
    } catch (err) {
      log.warn('写入 experience 失败', { error: String(err) })
    }
  }

  list(limit?: number): ExperienceRecord[] {
    if (!existsSync(this.path)) return []
    const records: ExperienceRecord[] = []
    try {
      for (const raw of readFileSync(this.path, 'utf-8').split('\n')) {
        const line = raw.trim()
        if (!line) continue
        try {
          const parsed = JSON.parse(line) as ExperienceRecord
          if (parsed && typeof parsed.requestId === 'string') records.push(parsed)
        } catch {
          // 损坏行跳过
        }
      }
    } catch {
      return []
    }
    return limit === undefined ? records : records.slice(-limit)
  }

  summarize(records: ExperienceRecord[] = this.list()): ExperienceSummary {
    const summary: ExperienceSummary = {
      total: records.length,
      success: 0,
      partial: 0,
      failed: 0,
      avgScore: 0,
      toolErrorRate: 0,
      byCategory: {},
    }
    let scoreSum = 0
    let runsWithToolErrors = 0
    for (const record of records) {
      scoreSum += record.score
      if (record.verdict === 'success') summary.success++
      else if (record.verdict === 'partial') summary.partial++
      else summary.failed++
      if (record.toolErrors > 0) runsWithToolErrors++
      summary.byCategory[record.failureCategory] = (summary.byCategory[record.failureCategory] ?? 0) + 1
    }
    if (records.length > 0) {
      summary.avgScore = scoreSum / records.length
      summary.toolErrorRate = runsWithToolErrors / records.length
    }
    return summary
  }
}

let globalStore: ExperienceStore | null = null

export function getExperienceStore(): ExperienceStore {
  if (!globalStore) globalStore = new ExperienceStore()
  return globalStore
}

export function resetExperienceStore(): void {
  globalStore = null
}
