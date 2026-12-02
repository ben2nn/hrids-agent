import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GoalStore } from '../../../src/runtime/goals/goal.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeStore(): GoalStore {
  const dir = mkdtempSync(join(tmpdir(), 'hrids-goal-'))
  dirs.push(dir)
  return new GoalStore(join(dir, 'goals.json'))
}

describe('GoalStore', () => {
  it('创建并按会话查询 active 目标', async () => {
    const store = makeStore()
    const goal = await store.create({ description: '完成重构', sessionId: 's1', maxRounds: 3 })
    expect(store.activeForSession('s1')?.id).toBe(goal.id)
    expect(store.activeForSession('s2')).toBeUndefined()
    expect(store.list()).toHaveLength(1)
    expect(store.list('s1')).toHaveLength(1)
  })

  it('回合耗尽后拒绝新回合', async () => {
    const store = makeStore()
    const goal = await store.create({ description: '任务', maxRounds: 2 })
    expect((await store.beginRound(goal.id)).allowed).toBe(true)
    expect((await store.beginRound(goal.id)).allowed).toBe(true)
    const third = await store.beginRound(goal.id)
    expect(third.allowed).toBe(false)
    expect(third.reason).toContain('轮次上限')
    expect(store.get(goal.id)?.rounds).toBe(2)
  })

  it('预算耗尽后拒绝新回合，recordRound 累计费用', async () => {
    const store = makeStore()
    const goal = await store.create({ description: '任务', maxRounds: 5, maxBudgetUsd: 0.01 })
    expect((await store.beginRound(goal.id)).allowed).toBe(true)
    await store.recordRound(goal.id, { costUsd: 0.02, outcome: 'ok' })
    const next = await store.beginRound(goal.id)
    expect(next.allowed).toBe(false)
    expect(next.reason).toContain('预算上限')
    expect(store.get(goal.id)?.costUsd).toBeCloseTo(0.02)
  })

  it('完成/放弃后不再允许新回合', async () => {
    const store = makeStore()
    const goal = await store.create({ description: '任务' })
    await store.setStatus(goal.id, 'completed')
    const result = await store.beginRound(goal.id)
    expect(result.allowed).toBe(false)
    expect(result.reason).toContain('completed')
    expect(store.activeForSession(undefined)).toBeUndefined()
  })
})
