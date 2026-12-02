// 运行作用域 —— App / Session / Agent 的上下文传播
//
// 仅新增 Agent 级作用域；现有 cwd / sessionContext 的 ALS 继续保留，
// 避免一次性替换所有调用链。

import { AsyncLocalStorage } from 'async_hooks'

export type AgentRole = 'main' | 'leaf' | 'orchestrator'

export interface AgentScope {
  agentId: string
  name: string
  role: AgentRole
  depth: number
  parentSessionId?: string
}

export interface RuntimeScope {
  appId?: string
  sessionId?: string
  cwd?: string
  agent?: AgentScope
}

const scopeStorage = new AsyncLocalStorage<RuntimeScope>()

export function runWithRuntimeScope<T>(scope: RuntimeScope, fn: () => T): T {
  const parent = scopeStorage.getStore()
  return scopeStorage.run({
    ...parent,
    ...scope,
    agent: scope.agent ?? parent?.agent,
  }, fn)
}

export function getRuntimeScope(): RuntimeScope | undefined {
  return scopeStorage.getStore()
}

export function getAgentScope(): AgentScope | undefined {
  return scopeStorage.getStore()?.agent
}

export function getCurrentAgentDepth(): number {
  return getAgentScope()?.depth ?? 0
}
