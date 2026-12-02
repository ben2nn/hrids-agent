// goals 子命令 —— 管理持续目标（Goal）
import { getGoalStore } from '../../runtime/goals/goal.js'

export interface GoalsCommandOpts {
  action?: 'list' | 'create' | 'complete' | 'abandon'
  id?: string
  description?: string
  session?: string
  maxRounds?: number
  maxBudgetUsd?: number
}

export async function runGoalsCommand(opts: GoalsCommandOpts = {}): Promise<void> {
  const store = getGoalStore()
  const action = opts.action ?? 'list'

  if (action === 'create') {
    if (!opts.description) {
      console.error('创建目标需要 --description')
      process.exitCode = 1
      return
    }
    const goal = await store.create({
      description: opts.description,
      sessionId: opts.session,
      maxRounds: opts.maxRounds,
      maxBudgetUsd: opts.maxBudgetUsd,
    })
    console.log(`已创建目标 ${goal.id}（${goal.rounds}/${goal.maxRounds} 回合，预算 ${goal.maxBudgetUsd > 0 ? `$${goal.maxBudgetUsd}` : '不限'}）`)
    return
  }

  if (action === 'complete' || action === 'abandon') {
    if (!opts.id) {
      console.error(`${action} 需要 --id`)
      process.exitCode = 1
      return
    }
    const goal = await store.setStatus(opts.id, action === 'complete' ? 'completed' : 'abandoned')
    if (!goal) {
      console.error(`目标不存在: ${opts.id}`)
      process.exitCode = 1
      return
    }
    console.log(`目标 ${goal.id} 已${action === 'complete' ? '完成' : '放弃'}`)
    return
  }

  const goals = store.list(opts.session)
  if (goals.length === 0) {
    console.log('没有目标。使用 `goals create --description "..."` 创建。')
    return
  }
  console.log('目标列表:')
  for (const goal of goals) {
    const status = goal.status === 'active' ? '●' : goal.status === 'completed' ? '✓' : '×'
    const budget = goal.maxBudgetUsd > 0 ? `  $${goal.costUsd.toFixed(4)}/$${goal.maxBudgetUsd}` : ''
    console.log(`  ${status} ${goal.id}  ${goal.rounds}/${goal.maxRounds} 回合${budget}  ${goal.description}`)
  }
}
