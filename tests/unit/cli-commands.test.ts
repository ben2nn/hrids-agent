import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runUsageCommand } from '../../src/cli/commands/usage.js'
import { runLearningCommand } from '../../src/cli/commands/learning.js'
import { runTrajectoryCommand } from '../../src/cli/commands/trajectory.js'
import { runSessionsCommand } from '../../src/cli/commands/sessions.js'
import { runGoalsCommand } from '../../src/cli/commands/goals.js'
import { UsageStore, resetUsageStore } from '../../src/runtime/telemetry/usage-store.js'
import { resetExperienceStore } from '../../src/learning/experience.js'
import { getGoalStore, resetGoalStore } from '../../src/runtime/goals/goal.js'
import { getTestConfigDir, resetTestHome } from '../helpers/tempHome.js'

function capture(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = []
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '))
  })
  return fn().finally(() => spy.mockRestore()).then(() => lines)
}

describe('CLI commands', () => {
  beforeEach(() => {
    resetTestHome()
    resetUsageStore()
    resetExperienceStore()
    resetGoalStore()
  })

  afterEach(() => {
    resetUsageStore()
    resetExperienceStore()
    resetGoalStore()
  })

  it('usage：无记录时提示，有记录时汇总', async () => {
    expect((await capture(() => runUsageCommand())).join('\n')).toContain('暂无用量记录')

    const store = new UsageStore(join(getTestConfigDir(), 'usage', 'usage.jsonl'))
    store.record({
      ts: '2026-12-01T00:00:00.000Z',
      requestId: 'r1',
      model: 'm',
      provider: 'p',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.001,
      turns: 1,
      toolCalls: 0,
      durationMs: 100,
      status: 'ok',
    })
    // 全局 store 指向同一目录
    const lines = await capture(() => runUsageCommand({ json: true }))
    const parsed = JSON.parse(lines.join('\n'))
    expect(parsed.summary.requests).toBe(1)
  })

  it('learning：无记录时提示，有记录时输出评分与反思', async () => {
    expect((await capture(() => runLearningCommand())).join('\n')).toContain('暂无经验记录')

    const file = join(getTestConfigDir(), 'learning', 'experience.jsonl')
    mkdirSync(join(file, '..'), { recursive: true })
    const records = [
      { status: 'err', verdict: 'failed', score: 0, failureCategory: 'provider_error' },
      { status: 'err', verdict: 'failed', score: 0, failureCategory: 'provider_error' },
    ]
    writeFileSync(file, records.map(r => JSON.stringify({
      ts: '2026-12-01T00:00:00.000Z', requestId: 'r', model: 'm', provider: 'p',
      outcome: 'failed', turns: 1, toolCalls: 0, toolErrors: 0, inputTokens: 1, outputTokens: 1,
      costUsd: 0, durationMs: 1, reasons: [], ...r,
    })).join('\n') + '\n', 'utf-8')

    const lines = await capture(() => runLearningCommand({ json: true }))
    const parsed = JSON.parse(lines.join('\n'))
    expect(parsed.summary.failed).toBe(2)
    expect(parsed.lessons.map((l: { id: string }) => l.id)).toContain('provider-unstable')
  })

  it('trajectory：无会话时提示，有会话时导出 v1 评测格式', async () => {
    const empty = await capture(() => runTrajectoryCommand())
    expect(empty.join('\n')).toContain('没有可导出的会话')

    const sessionId = 's-cli-test'
    const dir = join(getTestConfigDir(), 'sessions', sessionId)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.jsonl'), [
      JSON.stringify({ $schema: 'hrids-session/v2' }),
      JSON.stringify({ type: 'user_message', seq: 1, ts: 1, schemaVersion: 2, surfaceOp: 'append', message: { role: 'user', content: 'hi' } }),
    ].join('\n') + '\n', 'utf-8')

    const lines = await capture(() => runTrajectoryCommand({ sessionId, json: true }))
    const parsed = JSON.parse(lines.join('\n'))
    expect(parsed.schema).toBe('hrids-trajectory/v1')
    expect(parsed.messageCount).toBe(1)
  })

  it('sessions：无会话时提示', async () => {
    const lines = await capture(() => runSessionsCommand({ limit: 10 }))
    expect(lines.join('\n')).toContain('没有保存的会话')
  })

  it('goals：创建、列表、完成后不再 active', async () => {
    const created = await capture(() => runGoalsCommand({
      action: 'create', description: '完成重构', maxRounds: 2,
    }))
    expect(created.join('\n')).toContain('已创建目标')

    const listed = await capture(() => runGoalsCommand({ action: 'list' }))
    expect(listed.join('\n')).toContain('完成重构')

    const goal = getGoalStore().list()[0]!
    await capture(() => runGoalsCommand({ action: 'complete', id: goal.id }))
    expect(getGoalStore().get(goal.id)?.status).toBe('completed')
    expect(getGoalStore().activeForSession(undefined)).toBeUndefined()
  })
})
