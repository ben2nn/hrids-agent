import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UsageStore, type UsageRecord } from '../../../src/runtime/telemetry/usage-store.js'

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    ts: '2026-12-01T00:00:00.000Z',
    requestId: 'req-1',
    model: 'claude-sonnet-4-5',
    provider: 'anthropic',
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 5,
    cacheWriteTokens: 0,
    costUsd: 0.001,
    turns: 1,
    toolCalls: 2,
    durationMs: 500,
    status: 'ok',
    ...overrides,
  }
}

describe('UsageStore', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function makeStore(): UsageStore {
    const dir = mkdtempSync(join(tmpdir(), 'hrids-usage-'))
    dirs.push(dir)
    return new UsageStore(join(dir, 'usage', 'usage.jsonl'))
  }

  it('追加记录并按 limit 读取最近条目', () => {
    const store = makeStore()
    store.record(record({ requestId: 'r1' }))
    store.record(record({ requestId: 'r2', outputTokens: 30 }))

    expect(store.list().map(r => r.requestId)).toEqual(['r1', 'r2'])
    expect(store.list(1).map(r => r.requestId)).toEqual(['r2'])
  })

  it('汇总总量与按模型分组', () => {
    const store = makeStore()
    store.record(record({ requestId: 'r1', model: 'm1' }))
    store.record(record({ requestId: 'r2', model: 'm1', inputTokens: 50 }))
    store.record(record({ requestId: 'r3', model: 'm2', outputTokens: 10 }))

    const summary = store.summarize()
    expect(summary.requests).toBe(3)
    expect(summary.inputTokens).toBe(250)
    expect(summary.outputTokens).toBe(50)
    expect(summary.toolCalls).toBe(6)
    expect(summary.costUsd).toBeCloseTo(0.003)
    expect(summary.byModel.m1).toMatchObject({
      requests: 2,
      inputTokens: 150,
      outputTokens: 40,
    })
    expect(summary.byModel.m2?.requests).toBe(1)
  })

  it('跳过损坏行', () => {
    const store = makeStore()
    const file = store.path
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, [
      JSON.stringify(record({ requestId: 'r1' })),
      '{ not json',
      JSON.stringify(record({ requestId: 'r2' })),
      '',
    ].join('\n'), 'utf-8')

    expect(store.list().map(r => r.requestId)).toEqual(['r1', 'r2'])
  })

  it('文件不存在时返回空结果', () => {
    const store = makeStore()
    expect(store.list()).toEqual([])
    expect(store.summarize().requests).toBe(0)
  })
})
