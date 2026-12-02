// CompactionService —— 分级压缩决策与失败冷却
//
// 触发条件：
//   - 非图片上下文：tokens > threshold * level.ratio
//   - 绝对上限：tokens > threshold * ABSOLUTE_MAX_MULTIPLIER（即使有图片）
// 只升级不降级；失败进入冷却，冷却期内不重试。

import { ABSOLUTE_MAX_MULTIPLIER } from '../../core/engine-constants.js'

export interface CompactionLevel {
  ratio: number
  keepRecent: number
  name: 'normal' | 'aggressive' | 'emergency'
}

export interface CompactionDecision {
  index: number
  level: CompactionLevel
}

export const DEFAULT_COMPACTION_LEVELS: readonly CompactionLevel[] = [
  { ratio: 0.5, keepRecent: 0.5, name: 'normal' },
  { ratio: 0.7, keepRecent: 0.3, name: 'aggressive' },
  { ratio: 0.9, keepRecent: 0, name: 'emergency' },
]

export interface CompactionServiceOptions {
  levels?: readonly CompactionLevel[]
  /** 失败冷却（ms），默认 60s */
  cooldownMs?: number
}

export class CompactionService {
  private readonly levels: readonly CompactionLevel[]
  private readonly cooldownMs: number
  private failureUntil = 0

  constructor(opts: CompactionServiceOptions = {}) {
    this.levels = opts.levels ?? DEFAULT_COMPACTION_LEVELS
    this.cooldownMs = opts.cooldownMs ?? 60_000
  }

  /**
   * 计算当前应触发的最高级别。
   * @param lastLevel 已触发的最高级别（-1 表示尚未触发）
   */
  decide(
    tokenCount: number,
    autoCompactThreshold: number,
    latestHasImage: boolean,
    lastLevel: number,
    now = Date.now(),
  ): CompactionDecision | null {
    if (!this.canAttempt(now)) return null

    let targetLevel = -1
    for (let i = this.levels.length - 1; i >= 0; i--) {
      const threshold = autoCompactThreshold * this.levels[i].ratio
      if ((!latestHasImage && tokenCount > threshold) || tokenCount > autoCompactThreshold * ABSOLUTE_MAX_MULTIPLIER) {
        targetLevel = i
        break
      }
    }

    if (targetLevel <= lastLevel) return null
    return { index: targetLevel, level: this.levels[targetLevel] }
  }

  canAttempt(now = Date.now()): boolean {
    return now >= this.failureUntil
  }

  recordFailure(now = Date.now()): void {
    this.failureUntil = now + this.cooldownMs
  }

  recordSuccess(): void {
    this.failureUntil = 0
  }

  get cooldownRemainingMs(): number {
    return Math.max(0, this.failureUntil - Date.now())
  }
}
