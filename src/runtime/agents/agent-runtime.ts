// AgentRuntime —— 单个子 Agent 的隔离运行单元
//
// 隔离内容：
//   - 独立 ToolRegistry / PermissionManager / QueryEngine
//   - 独立 RuntimeScope（agentId/role/depth/parentSessionId）
//   - 独立 sessionId（ephemeral-*），不污染父会话
//   - 取消只影响本单元
//
// 不包含独立 Inbox：子 Agent 以单次任务执行，输入由父 Agent 提供。

import { QueryEngine } from '../../core/QueryEngine.js'
import { ToolRegistry } from '../../core/ToolRegistry.js'
import { PermissionManager } from '../../core/PermissionManager.js'
import type { ToolDef } from '../../core/Tool.js'
import type { LLMProvider } from '../../core/providers/types.js'
import { runWithRuntimeScope, type AgentRole } from '../scope.js'
import { runWithCwd } from '../../core/cwd.js'
import { runWithAgentName } from '../../core/coordinator/agentContext.js'
import { runWithSession } from '../../core/sessionContext.js'
import { Inbox } from '../inbox/inbox.js'
import type { InboxItem } from '../contracts.js'

export interface AgentRuntimeOptions {
  provider: LLMProvider
  tools: ToolDef[]
  systemPrompt: string[]
  maxTurns: number
  agentId: string
  name: string
  role: AgentRole
  depth: number
  parentSessionId?: string
}

export interface AgentRunResult {
  text: string
  error?: string
}

export class AgentRuntime {
  readonly engine: QueryEngine
  readonly agentId: string
  readonly sessionId: string
  /** 子 Agent 独立输入队列：父 Agent 可 steer/inject，在 Step 边界消费 */
  readonly inbox = new Inbox()

  private constructor(
    private readonly opts: AgentRuntimeOptions,
    engine: QueryEngine,
  ) {
    this.engine = engine
    this.agentId = opts.agentId
    this.sessionId = `ephemeral-${opts.agentId}`
  }

  static create(opts: AgentRuntimeOptions): AgentRuntime {
    const registry = new ToolRegistry().registerAll(opts.tools)
    const permissions = new PermissionManager('craft', async () => true)
    const engine = new QueryEngine({
      provider: opts.provider,
      systemPrompt: opts.systemPrompt,
      registry,
      permissions,
      maxTurns: opts.maxTurns,
      subagent: true,
    })
    return new AgentRuntime(opts, engine)
  }

  /** 在隔离作用域内执行一次任务，收集文本输出 */
  async run(prompt: string, cwd: string): Promise<AgentRunResult> {
    let text = ''
    let error: string | undefined

    // Step 边界消费父 Agent 的 steer/inject；steer 同时中断在途 LLM 请求
    this.engine.setSteerPoller(() => {
      const items = [...this.inbox.claim('inject'), ...this.inbox.claim('next-step')]
      return items.length > 0 ? items.map(item => inboxText(item)).join('\n\n') : null
    })
    this.inbox.setSteerHandler(() => this.engine.requestSteer())

    await runWithRuntimeScope({
      agent: {
        agentId: this.agentId,
        name: this.opts.name,
        role: this.opts.role,
        depth: this.opts.depth,
        parentSessionId: this.opts.parentSessionId,
      },
    }, () =>
      runWithCwd(cwd, () =>
        runWithAgentName(this.opts.name, () =>
          runWithSession(this.sessionId, async () => {
            for await (const ev of this.engine.run(prompt)) {
              if (ev.type === 'text_delta') text += ev.delta
              else if (ev.type === 'error') error = ev.message
            }
          })
        )
      )
    )
    return error === undefined ? { text } : { text, error }
  }

  abort(): void {
    this.inbox.abort('aborted')
    this.engine.abort()
  }

  private push(kind: 'steer' | 'inject', content: string): void {
    const item: InboxItem = {
      id: `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind,
      content,
      createdAt: Date.now(),
    }
    if (kind === 'steer') this.inbox.steer(item)
    else this.inbox.inject(item)
  }

  /** 父 Agent 纠偏：中断当前请求并在下一 Step 注入 */
  steer(content: string): void {
    this.push('steer', content)
  }

  /** 父 Agent 注入上下文：不打断当前回合 */
  inject(content: string): void {
    this.push('inject', content)
  }
}

function inboxText(item: InboxItem): string {
  if (typeof item.content === 'string') return item.content
  return item.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('')
}
