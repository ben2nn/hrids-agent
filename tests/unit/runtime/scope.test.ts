import { describe, it, expect } from 'vitest'
import { getAgentScope, runWithRuntimeScope } from '../../../src/runtime/scope.js'
import { getCurrentAgentId, runWithAgentName } from '../../../src/core/coordinator/agentContext.js'
import { getFileLeaseManager } from '../../../src/core/FileLeaseManager.js'

describe('RuntimeScope', () => {
  it('嵌套作用域传递 Agent 身份与深度', () => {
    const result = runWithRuntimeScope({
      appId: 'app',
      sessionId: 's1',
      agent: { agentId: 'a1', name: 'main', role: 'orchestrator', depth: 0 },
    }, () => {
      const parent = getAgentScope()
      const child = runWithRuntimeScope({
        agent: { agentId: 'a2', name: 'child', role: 'leaf', depth: 1, parentSessionId: 's1' },
      }, () => getAgentScope())
      return { parent, child }
    })

    expect(result.parent).toMatchObject({ agentId: 'a1', role: 'orchestrator', depth: 0 })
    expect(result.child).toMatchObject({ agentId: 'a2', role: 'leaf', depth: 1 })
  })

  it('不传 agent 时继承父作用域', () => {
    const result = runWithRuntimeScope({
      sessionId: 's1',
      agent: { agentId: 'a1', name: 'main', role: 'main', depth: 0 },
    }, () => runWithRuntimeScope({ cwd: '/tmp' }, () => ({
      agent: getAgentScope(),
      scope: undefined,
    })))

    expect(result.agent).toMatchObject({ agentId: 'a1', depth: 0 })
  })

  it('资源归属优先使用 RuntimeScope.agentId，并与 task id 一致', () => {
    runWithRuntimeScope({
      agent: { agentId: 'task-1', name: 'subagent', role: 'leaf', depth: 1 },
    }, () => {
      expect(getCurrentAgentId()).toBe('task-1')
      expect(getFileLeaseManager().acquire(getCurrentAgentId()!, '/tmp/file.txt').granted).toBe(true)
    })

    expect(getFileLeaseManager().releaseAll('task-1')).toBe(1)
  })

  it('无 RuntimeScope 时回退到 agentName', () => {
    runWithAgentName('legacy-name', () => {
      expect(getCurrentAgentId()).toBe('legacy-name')
    })
  })
})
