import { describe, it, expect, beforeEach } from 'vitest'
import { CostTracker } from '../../src/core/CostTracker.js'

describe('CostTracker', () => {
  let tracker: CostTracker

  beforeEach(() => {
    tracker = new CostTracker('claude-sonnet-4-5')
  })

  it('初始成本为 0', () => {
    expect(tracker.getCostUsd()).toBe(0)
  })

  it('累加 token 用量', () => {
    tracker.add({ inputTokens: 1000, outputTokens: 500 })
    const usage = tracker.getUsage()
    expect(usage.inputTokens).toBe(1000)
    expect(usage.outputTokens).toBe(500)
  })

  it('正确计算 claude-sonnet-4-5 成本', () => {
    // claude-sonnet-4-5: input=$3/M, output=$15/M
    tracker.add({ inputTokens: 1_000_000, outputTokens: 1_000_000 })
    expect(tracker.getCostUsd()).toBeCloseTo(18, 4) // $3 + $15
  })

  it('未知模型成本为 0', () => {
    const t = new CostTracker('unknown-model-xyz')
    t.add({ inputTokens: 100000, outputTokens: 100000 })
    expect(t.getCostUsd()).toBe(0)
  })

  it('内置价目表未收录的模型按 provider 注册表定价兜底', () => {
    // mimo-v2-pro 不在 MODEL_PRICING 中，但 xiaomi.yaml 声明了 inputPrice=1.0 / outputPrice=4.0
    const t = new CostTracker('mimo-v2-pro')
    t.add({ inputTokens: 1_000_000, outputTokens: 1_000_000 })
    expect(t.getCostUsd()).toBeCloseTo(5, 4) // $1 + $4
  })

  it('注册表兜底对带日期后缀的模型名按最长前缀匹配', () => {
    // claude-3-5-sonnet-20241022 走内置表；这里验证注册表路径的前缀匹配不干扰已有行为
    const t = new CostTracker('claude-sonnet-4-5-20260101')
    t.add({ inputTokens: 1_000_000, outputTokens: 0 })
    expect(t.getCostUsd()).toBeCloseTo(3, 4)
  })

  it('前缀匹配模型名（带日期后缀）', () => {
    const t = new CostTracker('claude-3-5-sonnet-20241022')
    t.add({ inputTokens: 1_000_000, outputTokens: 0 })
    expect(t.getCostUsd()).toBeCloseTo(3, 4)
  })

  it('setModel 后按新模型定价计算（FallbackProvider 切换同步）', () => {
    const t = new CostTracker('deepseek-chat') // input $0.07/M
    t.add({ inputTokens: 1_000_000 })
    expect(t.getCostUsd()).toBeCloseTo(0.07, 4)

    t.setModel('claude-sonnet-4-5') // input $3/M
    expect(t.getCostUsd()).toBeCloseTo(3, 4)
  })

  it('reset 后成本归零', () => {
    tracker.add({ inputTokens: 1000, outputTokens: 1000 })
    tracker.reset()
    expect(tracker.getCostUsd()).toBe(0)
    expect(tracker.getUsage().inputTokens).toBe(0)
  })

  it('getSummary 包含 token 数和费用', () => {
    tracker.add({ inputTokens: 500, outputTokens: 200 })
    const summary = tracker.getSummary()
    expect(summary).toContain('500')
    expect(summary).toContain('200')
  })

  it('多次 add 正确累加', () => {
    tracker.add({ inputTokens: 100 })
    tracker.add({ inputTokens: 200, outputTokens: 50 })
    expect(tracker.getUsage().inputTokens).toBe(300)
    expect(tracker.getUsage().outputTokens).toBe(50)
  })
})
