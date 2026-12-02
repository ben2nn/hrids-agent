// UsageStore —— 请求级用量持久化
//
// 设计：
//   - 追加式 JSONL（~/.hrids/usage/usage.jsonl），不阻塞主流程
//   - 每次请求结束时记录 tokens / 费用 / 轮次 / 工具调用 / 状态
//   - 读取时跳过损坏行，便于长期累积后仍可解析

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import { getConfigDir } from '../../core/Config.js'
import { logger } from '../../core/logger.js'

const log = logger.child({ component: 'usage-store' })

export interface UsageRecord {
  ts: string
  sessionId?: string
  requestId: string
  model: string
  provider: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsd: number
  turns: number
  toolCalls: number
  durationMs: number
  status: string
}

export interface UsageBucket {
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsd: number
  toolCalls: number
}

export interface UsageSummary extends UsageBucket {
  byModel: Record<string, UsageBucket>
}

export class UsageStore {
  constructor(private readonly filePath?: string) {}

  get path(): string {
    return this.filePath ?? join(getConfigDir(), 'usage', 'usage.jsonl')
  }

  /** 追加一条用量记录；失败只记日志，不影响请求 */
  record(record: UsageRecord): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      appendFileSync(this.path, JSON.stringify(record) + '\n', 'utf-8')
    } catch (err) {
      log.warn('写入 usage 失败', { error: String(err) })
    }
  }

  /** 读取最近 N 条记录（默认全部）；损坏行跳过 */
  list(limit?: number): UsageRecord[] {
    if (!existsSync(this.path)) return []
    const records: UsageRecord[] = []
    try {
      const lines = readFileSync(this.path, 'utf-8').split('\n')
      for (const raw of lines) {
        const line = raw.trim()
        if (!line) continue
        try {
          const parsed = JSON.parse(line) as UsageRecord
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

  summarize(records: UsageRecord[] = this.list()): UsageSummary {
    const empty = (): UsageBucket => ({
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      toolCalls: 0,
    })
    const total = empty()
    const byModel: Record<string, UsageBucket> = {}

    for (const r of records) {
      const bucket = byModel[r.model] ?? empty()
      for (const target of [total, bucket]) {
        target.requests += 1
        target.inputTokens += r.inputTokens || 0
        target.outputTokens += r.outputTokens || 0
        target.cacheReadTokens += r.cacheReadTokens || 0
        target.cacheWriteTokens += r.cacheWriteTokens || 0
        target.costUsd += r.costUsd || 0
        target.toolCalls += r.toolCalls || 0
      }
      byModel[r.model] = bucket
    }

    return { ...total, byModel }
  }
}

let globalStore: UsageStore | null = null

export function getUsageStore(): UsageStore {
  if (!globalStore) globalStore = new UsageStore()
  return globalStore
}

/** 测试用：重置全局实例 */
export function resetUsageStore(): void {
  globalStore = null
}
