// 回归 F-8：ToolRegistry.dispatch() 必须执行工具级硬拦截
import { describe, it, expect, vi } from 'vitest'
import { z } from 'zod'
import { ToolRegistry } from '../../src/core/ToolRegistry.js'
import { buildTool, type ToolDef } from '../../src/core/Tool.js'

describe('ToolRegistry.dispatch 权限硬拦截', () => {
  it('checkPermission 拒绝时不执行工具', async () => {
    const execute = vi.fn(async () => ({ type: 'success' as const, output: 'should-not-run' }))
    const dangerous: ToolDef = buildTool({
      name: 'dangerous',
      description: 'dangerous',
      inputSchema: z.object({ command: z.string() }),
      async execute(input) {
        return execute(input)
      },
      async checkPermission() {
        return { granted: false as const, reason: '命令包含危险模式' }
      },
    })

    const registry = new ToolRegistry().register(dangerous)
    const result = await registry.dispatch('dangerous', { command: 'rm -rf /' })

    expect(result.type).toBe('error')
    expect((result as { type: 'error'; message: string }).message).toContain('危险模式')
    expect(execute).not.toHaveBeenCalled()
  })

  it('checkPermission 通过时正常执行', async () => {
    const execute = vi.fn(async () => ({ type: 'success' as const, output: 'ok' }))
    const safe: ToolDef = buildTool({
      name: 'safe',
      description: 'safe',
      inputSchema: z.object({}),
      async execute() {
        return execute()
      },
      async checkPermission() {
        return { granted: true as const }
      },
    })

    const registry = new ToolRegistry().register(safe)
    const result = await registry.dispatch('safe', {})
    expect(result).toEqual({ type: 'success', output: 'ok' })
    expect(execute).toHaveBeenCalledOnce()
  })
})
