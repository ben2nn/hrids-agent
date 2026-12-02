import { describe, it, expect } from 'vitest'
import { reflectExperiences } from '../../../src/learning/reflector.js'
import { createAuxiliaryProvider } from '../../../src/core/providers/auxiliary.js'
import type { ExperienceRecord } from '../../../src/learning/experience.js'
import type { ResolvedConfig } from '../../../src/core/Config.js'

function record(overrides: Partial<ExperienceRecord> = {}): ExperienceRecord {
  return {
    ts: '2026-12-01T00:00:00.000Z',
    requestId: 'r',
    model: 'm',
    provider: 'p',
    status: 'ok',
    outcome: 'done',
    turns: 1,
    toolCalls: 0,
    toolErrors: 0,
    inputTokens: 1,
    outputTokens: 1,
    costUsd: 0,
    durationMs: 1,
    failureCategory: 'none',
    score: 1,
    verdict: 'success',
    reasons: [],
    ...overrides,
  }
}

describe('reflectExperiences', () => {
  it('无记录返回空', () => {
    expect(reflectExperiences([])).toEqual([])
  })

  it('识别 provider 失败、工具错误、轮次上限、预算与低分', () => {
    const records = [
      record({ status: 'err', verdict: 'failed', score: 0, failureCategory: 'provider_error' }),
      record({ status: 'err', verdict: 'failed', score: 0, failureCategory: 'provider_error' }),
      record({ status: 'ok', verdict: 'partial', score: 0.7, toolErrors: 2, failureCategory: 'tool_error' }),
      record({ status: 'ok', verdict: 'partial', score: 0.7, toolErrors: 1, failureCategory: 'tool_error' }),
      record({ status: 'turn', verdict: 'partial', score: 0.5, failureCategory: 'turn_limit' }),
      record({ status: 'turn', verdict: 'partial', score: 0.5, failureCategory: 'turn_limit' }),
      record({ status: 'budget', verdict: 'partial', score: 0.4, failureCategory: 'budget' }),
    ]
    const lessons = reflectExperiences(records)
    expect(lessons.map(l => l.id)).toEqual(expect.arrayContaining([
      'provider-unstable', 'tool-errors-frequent', 'turn-limit-frequent',
      'budget-exhausted', 'low-average-score',
    ]))
    expect(lessons.find(l => l.id === 'provider-unstable')?.severity).toBe('high')
  })

  it('健康运行不产生高优 lesson', () => {
    const lessons = reflectExperiences([record(), record()])
    expect(lessons).toEqual([])
  })
})

describe('createAuxiliaryProvider', () => {
  it('未配置 auxiliaryModel 返回 null', () => {
    const config = { agent: {} } as unknown as ResolvedConfig
    expect(createAuxiliaryProvider(config)).toBeNull()
  })

  it('未知 provider 创建失败时回退 null', () => {
    const config = {
      agent: { auxiliaryModel: 'some-small-model' },
      provider: 'no-such-provider',
      customProviders: [],
    } as unknown as ResolvedConfig
    expect(createAuxiliaryProvider(config)).toBeNull()
  })
})
