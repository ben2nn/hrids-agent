import { describe, it, expect, beforeEach } from 'vitest'
import {
  HookRegistry,
  getGlobalHooks,
  resetGlobalHooks,
} from '../../../src/runtime/hooks/registry.js'

describe('HookRegistry', () => {
  let hooks: HookRegistry

  beforeEach(() => {
    hooks = new HookRegistry()
  })

  it('按注册顺序触发同步与异步 handler', async () => {
    const order: string[] = []
    hooks.on('turn:start', () => { order.push('a') })
    hooks.on('turn:start', async () => {
      await Promise.resolve()
      order.push('b')
    })

    await hooks.emit('turn:start', { requestId: 'r1', trigger: 'user' })
    expect(order).toEqual(['a', 'b'])
  })

  it('返回的取消函数可移除 handler', async () => {
    let calls = 0
    const off = hooks.on('tool:end', () => { calls++ })
    await hooks.emit('tool:end', {
      requestId: 'r1', toolId: 't1', toolName: 'echo', status: 'ok',
    })
    off()
    await hooks.emit('tool:end', {
      requestId: 'r1', toolId: 't1', toolName: 'echo', status: 'ok',
    })
    expect(calls).toBe(1)
    expect(hooks.listenerCount('tool:end')).toBe(0)
  })

  it('handler 抛错时 fail-open，后续 handler 仍执行', async () => {
    const order: string[] = []
    hooks.on('turn:end', () => { throw new Error('boom') })
    hooks.on('turn:end', () => { order.push('after') })

    await expect(hooks.emit('turn:end', {
      requestId: 'r1',
      outcome: 'done',
      status: 'ok',
      turns: 1,
      toolCalls: 0,
      durationMs: 1,
      costUsd: 0,
    })).resolves.toBeUndefined()
    expect(order).toEqual(['after'])
  })

  it('全局单例可重置', async () => {
    const first = getGlobalHooks()
    const seen: string[] = []
    first.on('request:start', () => { seen.push('first') })

    resetGlobalHooks()
    const second = getGlobalHooks()
    expect(second).not.toBe(first)

    await second.emit('request:start', {
      requestId: 'r1', model: 'm', provider: 'p',
    })
    expect(seen).toEqual([])
  })
})
