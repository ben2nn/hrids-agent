// 回归测试：轮次上限判定与子智能体 Goal 隔离（审查 P1 修复）
//
// 1. 恰好在第 maxTurns 步自然完成（无工具调用）的任务，不得误判为 turn_limit
//    —— 旧逻辑会注入"请继续"用户消息并触发上层无护栏自动续跑。
// 2. 真正在上限处仍有工具调用的任务，仍正确判为 turn_limit。
// 3. subagent 引擎不得消耗全局 Goal 回合（activeForSession 的全局回退）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { z } from 'zod'
import { QueryEngine } from '../../src/core/QueryEngine.js'
import { ToolRegistry } from '../../src/core/ToolRegistry.js'
import { PermissionManager } from '../../src/core/PermissionManager.js'
import type { ToolDef } from '../../src/core/Tool.js'
import { getGoalStore, resetGoalStore } from '../../src/runtime/goals/goal.js'
import { ScriptedProvider, toolTurn, textTurn } from '../helpers/scriptedProvider.js'
import { collectEvents } from '../helpers/eventRecorder.js'
import { resetTestHome } from '../helpers/tempHome.js'

// audit 落盘 mock（工具执行路径）
vi.mock('../../src/core/audit.js', () => ({ auditLog: vi.fn() }))

const echoTool: ToolDef<z.ZodTypeAny> = {
  name: 'echo_test',
  description: '回声工具（测试用）',
  inputSchema: z.object({ text: z.string() }),
  readonly: true,
  async execute(input: { text: string }) {
    return { type: 'success', output: `echo:${input.text}` }
  },
}

function makeEngine(provider: ScriptedProvider, opts: { maxTurns?: number; subagent?: boolean } = {}) {
  return new QueryEngine({
    provider,
    systemPrompt: ['test'],
    registry: new ToolRegistry().registerAll([echoTool]),
    // ask 模式：maxTurns 生效（craft 模式循环无上限，readonly 工具免询问）
    permissions: new PermissionManager('ask', async () => true),
    maxTurns: opts.maxTurns ?? 2,
    ...(opts.subagent ? { subagent: true } : {}),
  })
}

describe('轮次上限判定回归', () => {
  beforeEach(() => {
    resetTestHome()
    resetGoalStore()
  })

  afterEach(() => {
    resetGoalStore()
  })

  it('恰好在第 maxTurns 步自然完成 → 判为 completed，不注入"请继续"', async () => {
    // maxTurns=2：第 1 步工具调用，第 2 步纯文本 → 自然完成且 step === maxTurns
    const provider = new ScriptedProvider([
      toolTurn([{ id: 'tc-1', name: 'echo_test', input: { text: 'hi' } }]),
      textTurn('任务完成'),
    ])
    const engine = makeEngine(provider, { maxTurns: 2 })
    const events = await collectEvents(engine.run('开始'))

    expect(events.some(e => e.type === 'turn_limit')).toBe(false)
    expect(events.some(e => e.type === 'interrupted')).toBe(false)
    // 历史中不得出现自动续跑注入的系统提示
    const historyText = engine.getHistory().map(m => String(m.content)).join('\n')
    expect(historyText).not.toContain('任务因达到最大轮次限制')
    expect(historyText).toContain('任务完成')
  })

  it('上限处仍有工具调用 → 正确判为 turn_limit', async () => {
    const provider = new ScriptedProvider([
      toolTurn([{ id: 'tc-1', name: 'echo_test', input: { text: 'a' } }]),
      toolTurn([{ id: 'tc-2', name: 'echo_test', input: { text: 'b' } }]),
    ])
    const engine = makeEngine(provider, { maxTurns: 2 })
    const events = await collectEvents(engine.run('开始'))

    expect(events.some(e => e.type === 'turn_limit')).toBe(true)
    const historyText = engine.getHistory().map(m => String(m.content)).join('\n')
    expect(historyText).toContain('任务因达到最大轮次限制')
  })

  it('中途自然完成（step < maxTurns）→ 不受影响，判为 completed', async () => {
    const provider = new ScriptedProvider([textTurn('一次就完成')])
    const engine = makeEngine(provider, { maxTurns: 5 })
    const events = await collectEvents(engine.run('开始'))

    expect(events.some(e => e.type === 'turn_limit')).toBe(false)
    expect(events.some(e => e.type === 'done')).toBeDefined()
  })
})

describe('子智能体不消耗 Goal 回合', () => {
  beforeEach(() => {
    resetTestHome()
    resetGoalStore()
  })

  afterEach(() => {
    resetGoalStore()
  })

  it('subagent 引擎运行后全局 Goal rounds 不变', async () => {
    const store = getGoalStore()
    await store.create({ description: '全局目标', maxRounds: 5 })

    // 子引擎：不带 sessionId 且 subagent: true —— 旧逻辑会经 activeForSession(undefined)
    // 回退到全局目标并 beginRound 消耗回合
    await collectEvents(makeEngine(new ScriptedProvider([textTurn('子任务结果')]), { subagent: true }).run('子任务'))
    expect(store.list()[0]?.rounds).toBe(0)
  })

  it('主引擎仍正常消耗 Goal 回合（行为不回退）', async () => {
    const store = getGoalStore()
    await store.create({ description: '全局目标', maxRounds: 5 })

    await collectEvents(makeEngine(new ScriptedProvider([textTurn('ok')])).run('开始'))
    expect(store.list()[0]?.rounds).toBe(1)
  })
})
