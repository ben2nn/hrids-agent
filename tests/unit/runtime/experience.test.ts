import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ExperienceStore,
  classifyFailure,
  evaluateExperience,
  type ExperienceRecord,
} from '../../../src/learning/experience.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeStore(): ExperienceStore {
  const dir = mkdtempSync(join(tmpdir(), 'hrids-exp-'))
  dirs.push(dir)
  return new ExperienceStore(join(dir, 'experience.jsonl'))
}

function record(overrides: Partial<ExperienceRecord> = {}): ExperienceRecord {
  return {
    ts: '2026-12-01T00:00:00.000Z',
    requestId: 'r1',
    model: 'm',
    provider: 'p',
    status: 'ok',
    outcome: 'done',
    turns: 1,
    toolCalls: 0,
    toolErrors: 0,
    inputTokens: 10,
    outputTokens: 5,
    costUsd: 0.001,
    durationMs: 100,
    failureCategory: 'none',
    score: 1,
    verdict: 'success',
    reasons: [],
    ...overrides,
  }
}

describe('experience evaluator', () => {
  it('成功 / 工具错误 / 轮次 / 预算 / 中止的规则评分', () => {
    expect(evaluateExperience({ status: 'ok', outcome: 'done', turns: 1, toolErrors: 0 }))
      .toMatchObject({ score: 1, verdict: 'success' })
    expect(evaluateExperience({ status: 'ok', outcome: 'done', turns: 1, toolErrors: 2 }))
      .toMatchObject({ score: 0.7, verdict: 'partial' })
    expect(evaluateExperience({ status: 'turn', outcome: 'blocked', turns: 5, toolErrors: 0 }))
      .toMatchObject({ score: 0.5, verdict: 'partial' })
    expect(evaluateExperience({ status: 'budget', outcome: 'aborted', turns: 2, toolErrors: 0 }))
      .toMatchObject({ score: 0.4, verdict: 'partial' })
    expect(evaluateExperience({ status: 'abort', outcome: 'aborted', turns: 1, toolErrors: 0 }))
      .toMatchObject({ score: 0.2, verdict: 'failed' })
    expect(evaluateExperience({ status: 'err', outcome: 'failed', turns: 1, toolErrors: 0 }))
      .toMatchObject({ score: 0, verdict: 'failed' })
  })

  it('失败分类', () => {
    expect(classifyFailure('ok', 0)).toBe('none')
    expect(classifyFailure('ok', 1)).toBe('tool_error')
    expect(classifyFailure('err', 0)).toBe('provider_error')
    expect(classifyFailure('err', 1)).toBe('tool_error')
    expect(classifyFailure('turn', 0)).toBe('turn_limit')
    expect(classifyFailure('budget', 0)).toBe('budget')
    expect(classifyFailure('abort', 0)).toBe('abort')
  })
})

describe('ExperienceStore', () => {
  it('追加记录并汇总', () => {
    const store = makeStore()
    store.record(record({ requestId: 'r1', score: 1, verdict: 'success' }))
    store.record(record({ requestId: 'r2', score: 0.4, verdict: 'partial', toolErrors: 1, failureCategory: 'budget' }))
    store.record(record({ requestId: 'r3', score: 0, verdict: 'failed', failureCategory: 'provider_error' }))

    const summary = store.summarize()
    expect(summary.total).toBe(3)
    expect(summary.success).toBe(1)
    expect(summary.partial).toBe(1)
    expect(summary.failed).toBe(1)
    expect(summary.avgScore).toBeCloseTo(1.4 / 3)
    expect(summary.toolErrorRate).toBeCloseTo(1 / 3)
    expect(summary.byCategory.provider_error).toBe(1)
    expect(store.list(1).map(r => r.requestId)).toEqual(['r3'])
  })

  it('跳过损坏行', () => {
    const store = makeStore()
    mkdirSync(join(store.path, '..'), { recursive: true })
    writeFileSync(store.path, [
      JSON.stringify(record({ requestId: 'r1' })),
      '{ broken',
      JSON.stringify(record({ requestId: 'r2' })),
    ].join('\n'), 'utf-8')
    expect(store.list().map(r => r.requestId)).toEqual(['r1', 'r2'])
  })
})
