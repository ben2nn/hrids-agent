// ToolExecutor 生命周期测试：校验、权限、执行、超时、中止、风暴拦截
import { describe, it, expect, vi } from 'vitest'
import { z } from 'zod'
import { ToolExecutor } from '../../src/core/ToolExecutor.js'
import { ToolRegistry } from '../../src/core/ToolRegistry.js'
import { PermissionManager } from '../../src/core/PermissionManager.js'
import { EventBridge } from '../../src/core/EventBridge.js'
import { ConversationStore } from '../../src/core/ConversationStore.js'
import { StormBreaker } from '../../src/core/StormBreaker.js'
import { buildTool, type ToolDef } from '../../src/core/Tool.js'
import type { RuntimeEvent } from '../../src/core/RuntimeEvent.js'

function makeExecutor(opts: {
  tools: ToolDef[]
  mode?: 'ask' | 'craft' | 'plan'
  signal?: AbortSignal
  defaultToolTimeoutMs?: number
  onPermissionRequest?: (req: { toolName: string; description: string; isReadonly: boolean }) => Promise<boolean>
}) {
  const store = new ConversationStore()
  const runtime: RuntimeEvent[] = []
  const events = new EventBridge(store, runtime, 'req-test')
  const permissions = new PermissionManager(opts.mode ?? 'craft', async () => true)
  const stormBreaker = new StormBreaker()
  const executor = new ToolExecutor(
    new ToolRegistry().registerAll(opts.tools),
    permissions,
    events,
    {
      getAbortSignal: () => opts.signal ?? new AbortController().signal,
      getStormBreaker: () => stormBreaker,
      defaultToolTimeoutMs: opts.defaultToolTimeoutMs,
      getOnPermissionRequest: () => opts.onPermissionRequest,
    },
  )
  return { executor, store, runtime, permissions }
}

function successTool(name = 'ok', readonly = true): ToolDef {
  return buildTool({
    name,
    description: name,
    inputSchema: z.object({}),
    readonly,
    async execute() {
      return { type: 'success' as const, output: `${name}-output` }
    },
  })
}

describe('ToolExecutor', () => {
  it('未知工具返回错误结果', async () => {
    const { executor } = makeExecutor({ tools: [] })
    const result = await executor.execute({ id: 'tc1', name: 'missing', input: {} })
    expect(result.status).toBe('err')
    expect(result.block).toMatchObject({ type: 'tool_result', is_error: true })
    expect(String((result.block as { content: string }).content)).toContain('未找到工具')
  })

  it('成功执行并写入事件', async () => {
    const { executor, store, runtime } = makeExecutor({ tools: [successTool()] })
    const result = await executor.execute({ id: 'tc1', name: 'ok', input: {} })

    expect(result.status).toBe('ok')
    expect(result.block).toMatchObject({ type: 'tool_result', tool_use_id: 'tc1', is_error: false })
    expect(String((result.block as { content: string }).content)).toContain('ok-output')

    const eventTypes = store.getEventLog().map(e => e.type)
    expect(eventTypes).toContain('tool_intent')
    expect(eventTypes).toContain('tool_confirm')
    expect(eventTypes).toContain('tool_result')
    expect(runtime.map(e => e.type)).toContain('tool_start')
    expect(runtime.map(e => e.type)).toContain('tool_end')
  })

  it('工具级硬拦截优先于权限模式', async () => {
    const denied = buildTool({
      name: 'denied',
      description: 'denied',
      inputSchema: z.object({}),
      async execute() { return { type: 'success' as const, output: 'should-not-run' } },
      async checkPermission() { return { granted: false as const, reason: '危险命令' } },
    })
    const { executor } = makeExecutor({ tools: [denied], mode: 'craft' })
    const result = await executor.execute({ id: 'tc1', name: 'denied', input: {} })

    expect(result.status).toBe('err')
    expect(String((result.block as { content: string }).content)).toContain('危险命令')
  })

  it('plan 模式拒绝写操作并发送 plan_blocked', async () => {
    const writeTool = successTool('writer', false)
    const { executor, store } = makeExecutor({ tools: [writeTool], mode: 'plan' })
    const result = await executor.execute({ id: 'tc1', name: 'writer', input: {} })

    expect(result.status).toBe('err')
    expect(store.getEventLog().some(e => e.type === 'policy_plan_blocked')).toBe(true)
    expect(String((result.block as { content: string }).content)).toContain('规划模式')
  })

  it('Zod 校验失败返回可读错误', async () => {
    const strict = buildTool({
      name: 'strict',
      description: 'strict',
      inputSchema: z.object({ text: z.string() }),
      readonly: true,
      async execute() { return { type: 'success' as const, output: 'ok' } },
    })
    const { executor } = makeExecutor({ tools: [strict] })
    const result = await executor.execute({ id: 'tc1', name: 'strict', input: {} })

    expect(result.status).toBe('err')
    expect(String((result.block as { content: string }).content)).toContain('参数校验失败')
  })

  it('超时返回 timeout 错误', async () => {
    const slow = buildTool({
      name: 'slow',
      description: 'slow',
      inputSchema: z.object({}),
      readonly: true,
      async execute() {
        await new Promise(resolve => setTimeout(resolve, 500))
        return { type: 'success' as const, output: 'late' }
      },
    })
    const { executor } = makeExecutor({ tools: [slow], defaultToolTimeoutMs: 30 })
    const result = await executor.execute({ id: 'tc1', name: 'slow', input: {} })

    expect(result.status).toBe('err')
    expect(String((result.block as { content: string }).content)).toContain('超时')
  })

  it('abort 后返回中止错误', async () => {
    const controller = new AbortController()
    controller.abort()
    const slow = buildTool({
      name: 'slow2',
      description: 'slow2',
      inputSchema: z.object({}),
      readonly: true,
      async execute() {
        await new Promise(resolve => setTimeout(resolve, 500))
        return { type: 'success' as const, output: 'late' }
      },
    })
    const { executor } = makeExecutor({ tools: [slow], signal: controller.signal, defaultToolTimeoutMs: 5000 })
    const result = await executor.execute({ id: 'tc1', name: 'slow2', input: {} })

    expect(result.status).toBe('abort')
    expect(String((result.block as { content: string }).content)).toContain('中止')
  })

  it('重复相同调用触发 Storm Breaker', async () => {
    const { executor } = makeExecutor({ tools: [successTool('repeat')] })
    const call = () => executor.execute({ id: `tc-${Math.random()}`, name: 'repeat', input: {} })

    await call()
    await call()
    await call()
    const blocked = await call()

    expect(blocked.status).toBe('err')
    expect(String((blocked.block as { content: string }).content)).toContain('Storm Breaker')
  })

  it('工具执行异常被转换为错误结果', async () => {
    const throwing = buildTool({
      name: 'boom',
      description: 'boom',
      inputSchema: z.object({}),
      readonly: true,
      async execute() { throw new Error('boom!') },
    })
    const { executor } = makeExecutor({ tools: [throwing] })
    const result = await executor.execute({ id: 'tc1', name: 'boom', input: {} })

    expect(result.status).toBe('err')
    expect(String((result.block as { content: string }).content)).toContain('boom!')
  })

  // ── 权限收敛：规则层先行，UI 回调只处理规则未决的请求 ──────────────

  it('craft 模式下注册了 UI 回调也不再弹窗，直接放行', async () => {
    const writeTool = successTool('craft-writer', false)
    const uiAsk = vi.fn(async () => true)
    const { executor } = makeExecutor({ tools: [writeTool], mode: 'craft', onPermissionRequest: uiAsk })
    const result = await executor.execute({ id: 'tc1', name: 'craft-writer', input: {} })

    expect(result.status).toBe('ok')
    expect(uiAsk).not.toHaveBeenCalled()
  })

  it('ask 模式下 alwaysDeny 规则优先于 UI 回调，回调不被调用', async () => {
    const writeTool = successTool('rule-deny-writer', false)
    const { executor, permissions } = makeExecutor({
      tools: [writeTool],
      mode: 'ask',
      onPermissionRequest: vi.fn(async () => true), // 即使 UI 想放行
    })
    try {
      await permissions.denyPermanent('rule-deny-writer')
      const result = await executor.execute({ id: 'tc1', name: 'rule-deny-writer', input: {} })

      expect(result.status).toBe('err')
      expect(String((result.block as { content: string }).content)).toContain('权限规则拒绝')
      expect(String((result.block as { content: string }).content)).toContain('rule-deny-writer')
    } finally {
      permissions.clearRules('rule-deny-writer')
    }
  })

  it('ask 模式规则未决时 UI 回调裁决，批准后写入会话批准', async () => {
    const writeTool = successTool('ask-writer', false)
    const uiAsk = vi.fn(async () => true)
    const { executor } = makeExecutor({ tools: [writeTool], mode: 'ask', onPermissionRequest: uiAsk })

    const first = await executor.execute({ id: 'tc1', name: 'ask-writer', input: {} })
    expect(first.status).toBe('ok')
    expect(uiAsk).toHaveBeenCalledTimes(1)

    // 第二次调用命中会话批准，不再询问
    const second = await executor.execute({ id: 'tc2', name: 'ask-writer', input: {} })
    expect(second.status).toBe('ok')
    expect(uiAsk).toHaveBeenCalledTimes(1)
  })
})
