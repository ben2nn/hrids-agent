import { describe, it, expect } from 'vitest'
import { CompactionService, DEFAULT_COMPACTION_LEVELS } from '../../../src/runtime/compaction/service.js'
import { ABSOLUTE_MAX_MULTIPLIER } from '../../../src/core/engine-constants.js'

describe('CompactionService', () => {
  it('按 0.5 / 0.7 / 0.9 选择最高级别', () => {
    const service = new CompactionService()
    const threshold = 1000
    expect(service.decide(400, threshold, false, -1)).toBeNull()
    expect(service.decide(600, threshold, false, -1)?.level.name).toBe('normal')
    expect(service.decide(800, threshold, false, -1)?.level.name).toBe('aggressive')
    expect(service.decide(950, threshold, false, -1)?.level.name).toBe('emergency')
  })

  it('不重复触发已触发的级别', () => {
    const service = new CompactionService()
    expect(service.decide(600, 1000, false, 0)).toBeNull()
    expect(service.decide(800, 1000, false, 0)?.index).toBe(1)
    expect(service.decide(800, 1000, false, 2)).toBeNull()
  })

  it('有图片时仅绝对上限触发', () => {
    const service = new CompactionService()
    const threshold = 1000
    // 0.5 阈值不触发（有图片）
    expect(service.decide(600, threshold, true, -1)).toBeNull()
    // 绝对上限 3x 触发
    expect(service.decide(threshold * ABSOLUTE_MAX_MULTIPLIER + 1, threshold, true, -1)?.level.name).toBe('emergency')
  })

  it('失败进入冷却，冷却后恢复', () => {
    const service = new CompactionService({ cooldownMs: 1000 })
    service.recordFailure(10_000)
    expect(service.canAttempt(10_500)).toBe(false)
    expect(service.decide(950, 1000, false, -1, 10_500)).toBeNull()
    expect(service.canAttempt(11_100)).toBe(true)
    expect(service.decide(950, 1000, false, -1, 11_100)?.level.name).toBe('emergency')
  })

  it('成功清除冷却', () => {
    const service = new CompactionService({ cooldownMs: 1000 })
    service.recordFailure(10_000)
    expect(service.canAttempt(10_500)).toBe(false)
    service.recordSuccess()
    expect(service.canAttempt(10_500)).toBe(true)
  })

  it('默认级别为 normal/aggressive/emergency', () => {
    expect(DEFAULT_COMPACTION_LEVELS.map(l => l.name)).toEqual(['normal', 'aggressive', 'emergency'])
  })
})
