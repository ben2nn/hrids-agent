import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { QueryEngine } from '../../src/core/QueryEngine.js'
import { ToolRegistry } from '../../src/core/ToolRegistry.js'
import { PermissionManager } from '../../src/core/PermissionManager.js'
import { getGoalStore, resetGoalStore } from '../../src/runtime/goals/goal.js'
import { ScriptedProvider, textTurn } from '../helpers/scriptedProvider.js'
import { collectEvents } from '../helpers/eventRecorder.js'
import { resetTestHome } from '../helpers/tempHome.js'

function makeEngine(provider: ScriptedProvider, sessionId?: string) {
  return new QueryEngine({
    provider,
    systemPrompt: ['test'],
    registry: new ToolRegistry(),
    permissions: new PermissionManager('craft', async () => true),
    maxTurns: 2,
    ...(sessionId ? { sessionId } : {}),
  })
}

describe('Goal integration', () => {
  beforeEach(() => {
    resetTestHome()
    resetGoalStore()
  })

  afterEach(() => {
    resetGoalStore()
  })

  it('run 消耗一个回合，结束后写入 lastOutcome', async () => {
    const store = getGoalStore()
    const goal = await store.create({ description: '完成目标', maxRounds: 2 })
    const engine = makeEngine(new ScriptedProvider([textTurn('ok')]))
    await collectEvents(engine.run('开始'))
    expect(store.get(goal.id)?.rounds).toBe(1)
    expect(store.get(goal.id)?.lastOutcome).toBe('ok')
  })

  it('回合耗尽后拒绝新 run 并返回错误事件', async () => {
    const store = getGoalStore()
    await store.create({ description: '一次性目标', maxRounds: 1 })
    await collectEvents(makeEngine(new ScriptedProvider([textTurn('first')])).run('开始'))

    const events = await collectEvents(makeEngine(new ScriptedProvider([textTurn('second')])).run('继续'))
    expect(events.some(e => e.type === 'error' && e.message.includes('目标无法开始新回合'))).toBe(true)
  })

  it('目标按会话隔离：其他会话不受影响', async () => {
    const store = getGoalStore()
    await store.create({ description: 's1 目标', sessionId: 's1', maxRounds: 1 })
    const events = await collectEvents(makeEngine(new ScriptedProvider([textTurn('ok')]), 's2').run('开始'))
    expect(events.some(e => e.type === 'text_delta' && e.delta === 'ok')).toBe(true)
    expect(events.some(e => e.type === 'error')).toBe(false)
  })
})
