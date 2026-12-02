// Goal —— 持续目标对象（目标 + 预算 + 轮次策略）
//
// 设计：
//   - 目标按会话隔离：sessionId 缺省表示 CLI 全局目标
//   - 每次 run 消耗一个 Goal Round；达到 maxRounds 后拒绝新回合
//   - 累计费用；达到 maxBudgetUsd 后拒绝新回合
//   - 仅影响调度，不改变权限/安全策略；状态变更由用户/上层触发

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { randomBytes } from 'crypto'
import { getConfigDir } from '../../core/Config.js'
import { logger } from '../../core/logger.js'

const log = logger.child({ component: 'goal-store' })

export type GoalStatus = 'active' | 'completed' | 'abandoned'

export interface Goal {
  id: string
  sessionId?: string
  description: string
  status: GoalStatus
  /** 最大回合数；达到后不再允许新 run */
  maxRounds: number
  /** 已消耗回合数 */
  rounds: number
  /** 最大累计费用；0 表示不限制 */
  maxBudgetUsd: number
  /** 已累计费用 */
  costUsd: number
  createdAt: string
  updatedAt: string
  /** 最近一次回合结果摘要 */
  lastOutcome?: string
}

export interface BeginRoundResult {
  allowed: boolean
  reason?: string
  goal?: Goal
}

export const DEFAULT_MAX_ROUNDS = 10

export class GoalStore {
  private lock: Promise<void> = Promise.resolve()

  constructor(private readonly filePath?: string) {}

  get path(): string {
    return this.filePath ?? join(getConfigDir(), 'goals.json')
  }

  list(sessionId?: string): Goal[] {
    const goals = this.load()
    if (sessionId === undefined) return goals
    return goals.filter(g => g.sessionId === sessionId)
  }

  get(id: string): Goal | undefined {
    return this.load().find(g => g.id === id)
  }

  /** 返回该会话当前 active 目标：优先会话专属，否则回退全局目标 */
  activeForSession(sessionId?: string): Goal | undefined {
    const active = this.load().filter(g => g.status === 'active')
    if (sessionId !== undefined) {
      const specific = active.find(g => g.sessionId === sessionId)
      if (specific) return specific
    }
    return active.find(g => g.sessionId === undefined)
  }

  async create(input: {
    description: string
    sessionId?: string
    maxRounds?: number
    maxBudgetUsd?: number
  }): Promise<Goal> {
    const now = new Date().toISOString()
    const goal: Goal = {
      id: `goal-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      description: input.description.trim().slice(0, 500),
      status: 'active',
      maxRounds: Math.max(1, Math.min(input.maxRounds ?? DEFAULT_MAX_ROUNDS, 100)),
      rounds: 0,
      maxBudgetUsd: Math.max(0, input.maxBudgetUsd ?? 0),
      costUsd: 0,
      createdAt: now,
      updatedAt: now,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    }
    await this.mutate(goals => [...goals, goal])
    return goal
  }

  /** 每次 run 开始时调用：检查预算/轮次并消耗一个回合 */
  async beginRound(id: string): Promise<BeginRoundResult> {
    let result: BeginRoundResult = { allowed: false, reason: `目标不存在: ${id}` }
    await this.mutate(goals => {
      const goal = goals.find(g => g.id === id)
      if (!goal) return goals
      if (goal.status !== 'active') {
        result = { allowed: false, reason: `目标状态为 ${goal.status}`, goal }
        return goals
      }
      if (goal.rounds >= goal.maxRounds) {
        result = { allowed: false, reason: `已达到目标轮次上限（${goal.maxRounds}）`, goal }
        return goals
      }
      if (goal.maxBudgetUsd > 0 && goal.costUsd >= goal.maxBudgetUsd) {
        result = { allowed: false, reason: `已达到目标预算上限（$${goal.maxBudgetUsd}）`, goal }
        return goals
      }
      goal.rounds += 1
      goal.updatedAt = new Date().toISOString()
      result = { allowed: true, goal }
      return goals
    })
    return result
  }

  /** run 结束后累计费用 */
  async recordRound(id: string, opts: { costUsd: number; outcome: string }): Promise<void> {
    await this.mutate(goals => {
      const goal = goals.find(g => g.id === id)
      if (!goal) return goals
      goal.costUsd += Math.max(0, opts.costUsd)
      goal.lastOutcome = opts.outcome
      goal.updatedAt = new Date().toISOString()
      return goals
    })
  }

  async setStatus(id: string, status: Exclude<GoalStatus, 'active'>): Promise<Goal | undefined> {
    let updated: Goal | undefined
    await this.mutate(goals => {
      const goal = goals.find(g => g.id === id)
      if (!goal) return goals
      goal.status = status
      goal.updatedAt = new Date().toISOString()
      updated = goal
      return goals
    })
    return updated
  }

  private load(): Goal[] {
    if (!existsSync(this.path)) return []
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf-8'))
      return Array.isArray(parsed) ? parsed as Goal[] : []
    } catch {
      return []
    }
  }

  private async mutate(fn: (goals: Goal[]) => Goal[]): Promise<void> {
    const prev = this.lock
    let release!: () => void
    this.lock = new Promise<void>(resolve => { release = resolve })
    await prev
    try {
      const next = fn(this.load())
      mkdirSync(dirname(this.path), { recursive: true })
      const tmp = `${this.path}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf-8')
      renameSync(tmp, this.path)
    } catch (err) {
      log.warn('写入 goals 失败', { error: String(err) })
    } finally {
      release()
    }
  }
}

let globalStore: GoalStore | null = null

export function getGoalStore(): GoalStore {
  if (!globalStore) globalStore = new GoalStore()
  return globalStore
}

export function resetGoalStore(): void {
  globalStore = null
}
