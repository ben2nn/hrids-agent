// HookRegistry —— 运行期生命周期钩子
//
// 设计：
//   - fail-open：钩子异常只记录日志，绝不影响主流程
//   - 支持 sync/async handler
//   - 全局单例供 telemetry/学习模块订阅

import { logger } from '../../core/logger.js'

const log = logger.child({ component: 'hooks' })

export interface HookPayloadMap {
  'session:start': { sessionId: string; model: string; permissionMode: string }
  'session:end': { sessionId: string; reason: string }
  'turn:start': { sessionId?: string; requestId: string; trigger: 'user' | 'cron' }
  'turn:end': {
    sessionId?: string
    requestId: string
    outcome: 'done' | 'failed' | 'aborted' | 'blocked'
    status: string
    turns: number
    toolCalls: number
    durationMs: number
    costUsd: number
  }
  'step:start': { sessionId?: string; requestId: string; turn: number; step: number }
  'step:end': { sessionId?: string; requestId: string; turn: number; step: number; outcome: string }
  'request:start': { sessionId?: string; requestId: string; model: string; provider: string }
  'request:end': { sessionId?: string; requestId: string; model: string; provider: string; inputTokens: number; outputTokens: number; costUsd: number }
  'tool:start': { sessionId?: string; requestId: string; toolId: string; toolName: string; input: unknown }
  'tool:end': { sessionId?: string; requestId: string; toolId: string; toolName: string; status: string; durationMs?: number; errorSummary?: string }
}

export type HookName = keyof HookPayloadMap
export type HookHandler<K extends HookName> = (payload: HookPayloadMap[K]) => void | Promise<void>

export class HookRegistry {
  private handlers = new Map<HookName, Set<HookHandler<HookName>>>()

  /** 注册钩子，返回取消函数 */
  on<K extends HookName>(name: K, handler: HookHandler<K>): () => void {
    const set = this.handlers.get(name) ?? new Set()
    set.add(handler as HookHandler<HookName>)
    this.handlers.set(name, set)
    return () => this.off(name, handler)
  }

  off<K extends HookName>(name: K, handler: HookHandler<K>): void {
    this.handlers.get(name)?.delete(handler as HookHandler<HookName>)
  }

  /** 触发钩子；异常 fail-open */
  async emit<K extends HookName>(name: K, payload: HookPayloadMap[K]): Promise<void> {
    const handlers = this.handlers.get(name)
    if (!handlers || handlers.size === 0) return
    for (const handler of handlers) {
      try {
        await handler(payload)
      } catch (err) {
        log.warn('hook 执行失败', { hook: name, error: String(err) })
      }
    }
  }

  clear(): void {
    this.handlers.clear()
  }

  listenerCount(name: HookName): number {
    return this.handlers.get(name)?.size ?? 0
  }
}

let globalHooks = new HookRegistry()

export function getGlobalHooks(): HookRegistry {
  return globalHooks
}

/** 测试用：重置全局钩子注册表 */
export function resetGlobalHooks(): void {
  globalHooks = new HookRegistry()
}
