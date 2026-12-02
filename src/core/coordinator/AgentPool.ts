// 智能体池 —— 管理并发运行的多个子智能体
import type { QueryEngine } from '../QueryEngine.js'
import { MessageBus } from './MessageBus.js'
import { getGlobalCwd } from '../cwd.js'
import { getAgentScope, type AgentRole } from '../../runtime/scope.js'
import type { LLMProvider } from '../providers/index.js'
import type { ToolDef } from '../Tool.js'
import type { AgentProfile } from '../Config.js'
import { loadConfig } from '../Config.js'
import { getFileLeaseManager } from '../FileLeaseManager.js'
import { validateOutputSchema } from '../../runtime/agents/output-schema.js'
import { AgentRuntime } from '../../runtime/agents/agent-runtime.js'
import { createAgentProvider } from '../providers/agent-provider.js'

// 默认排除的子智能体工具（可被配置覆盖）
const DEFAULT_SUB_AGENT_EXCLUDED_TOOLS = new Set(['todo_write', 'todo_update', 'todo_append', 'todo_reset'])

// 子智能体禁止使用的工具：交互类、嵌套智能体类、团队管理类、调度类
const SUB_AGENT_DENY_LIST = new Set([
  'ask_user', 'decision',
  'agent', 'agent_spawn', 'agent_wait', 'agent_cancel', 'agent_list',
  'team_create', 'team_join', 'team_leave', 'team_wait', 'team_list', 'team_spawn',
  'receive_message', 'send_message',
  'schedule_cron',
])

/** 从配置或默认值获取工具排除列表 */
function getDeniedTools(): Set<string> {
  try {
    const config = loadConfig()
    if (config.toolPermissions?.defaultDenyList) {
      return new Set(config.toolPermissions.defaultDenyList)
    }
  } catch { /* 配置不可用，使用默认 */ }
  return DEFAULT_SUB_AGENT_EXCLUDED_TOOLS
}

/** 获取允许的工具列表（合并用户配置 denyList + 子智能体专用黑名单） */
function filterToolsForAgent(
  baseTools: ToolDef[],
  allowedTools?: string[],
  deniedTools?: Set<string>,
  opts: { allowAgentTools?: boolean } = {},
): ToolDef[] {
  const deny = new Set(SUB_AGENT_DENY_LIST)
  if (opts.allowAgentTools) {
    for (const name of ['agent', 'agent_spawn', 'agent_wait', 'agent_cancel', 'agent_list']) {
      deny.delete(name)
    }
  }

  // 显式传入 allowedTools 时以它为准，但仍过滤子智能体黑名单
  if (allowedTools) {
    return baseTools.filter(t => allowedTools.includes(t.name) && !deny.has(t.name))
  }
  const denied = deniedTools ?? getDeniedTools()
  const merged = new Set([...denied, ...deny])
  return baseTools.filter(t => !merged.has(t.name))
}

// 信号量：替代忙等待轮询，用 Promise 队列实现无 CPU 消耗的并发控制
class Semaphore {
  private permits: number
  private queue: Array<() => void> = []

  constructor(permits: number) {
    this.permits = permits
  }

  async acquire(timeoutMs = 300_000): Promise<void> {
    if (this.permits > 0) {
      this.permits--
      return
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.queue.indexOf(resolver)
        if (idx !== -1) this.queue.splice(idx, 1)
        reject(new Error(`获取并发槽位超时（${timeoutMs / 1000}s），当前池已满`))
      }, timeoutMs)
      const resolver = () => { clearTimeout(timer); resolve() }
      this.queue.push(resolver)
    })
  }

  release(): void {
    const next = this.queue.shift()
    if (next) {
      next()
    } else {
      this.permits++
    }
  }
}

export type AgentStatus = 'pending' | 'running' | 'completed' | 'failed'

export interface AgentTask {
  id: string
  name: string
  description: string
  prompt: string
  status: AgentStatus
  result?: string
  error?: string
  startedAt?: number
  completedAt?: number
  engine?: QueryEngine
  /** 隔离运行单元（含独立 Inbox/Registry/Scope） */
  runtime?: AgentRuntime
  role: AgentRole
  depth: number
  /** 输出契约（JSON Schema 子集）；未设置则不校验 */
  outputSchema?: unknown
  /** 校验结果；未设置 outputSchema 时为 undefined */
  schemaValid?: boolean
  schemaErrors?: string[]
  /** 后台任务完成时是否需要通知父会话 Inbox */
  notifyParent?: boolean
}

type AgentTaskNotifier = (parentSessionId: string, task: AgentTask) => void

const taskNotifiers = new Set<AgentTaskNotifier>()

/** 注册父会话完成通知器；返回取消函数 */
export function registerAgentTaskNotifier(notifier: AgentTaskNotifier): () => void {
  taskNotifiers.add(notifier)
  return () => { taskNotifiers.delete(notifier) }
}

function notifyTaskCompletion(parentSessionId: string | undefined, task: AgentTask): void {
  if (!parentSessionId || !task.notifyParent) return
  for (const notifier of taskNotifiers) {
    try {
      notifier(parentSessionId, task)
    } catch {
      // 通知失败不影响任务结果
    }
  }
}

export class AgentPool {
  private tasks = new Map<string, AgentTask>()
  // Promise 通知：任务完成时 resolve 所有等待者，替代 200ms 轮询
  private taskResolvers = new Map<string, Array<(task: AgentTask) => void>>()
  private bus: MessageBus
  private provider: LLMProvider
  private baseTools: ToolDef[]
  private semaphore: Semaphore
  // 已取消但尚未获得并发槽位的任务：runTask 获得槽位后检查并跳过执行
  private cancelledTaskIds = new Set<string>()

  constructor(
    provider: LLMProvider,
    baseTools: ToolDef[],
    maxConcurrent = 5,
    bus: MessageBus,
  ) {
    this.provider = provider
    this.baseTools = baseTools
    this.semaphore = new Semaphore(maxConcurrent)
    this.bus = bus
  }

  submit(
    name: string,
    description: string,
    prompt: string,
    systemPrompt: string[],
    allowedTools?: string[],
    parentSessionId?: string,
    profile?: AgentProfile,
    opts: { role?: AgentRole; depth?: number; outputSchema?: unknown; notifyParent?: boolean } = {},
  ): string {
    const id = `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`

    const config = loadConfig()
    const maxSpawnDepth = config.multiAgent?.maxSpawnDepth ?? 2
    const allowRecursive = config.multiAgent?.allowRecursiveAgent === true
    const parentDepth = getAgentScope()?.depth ?? 0
    const depth = opts.depth ?? parentDepth + 1
    const requestedRole: AgentRole = opts.role
      ?? profile?.role
      ?? (profile?.metadata?.role === 'orchestrator' ? 'orchestrator' : 'leaf')
    const allowAgentTools = requestedRole === 'orchestrator'
      && allowRecursive
      && depth < maxSpawnDepth
    const role: AgentRole = allowAgentTools ? 'orchestrator' : 'leaf'

    // 工具权限：显式传入 allowedTools > profile.allowedTools > 配置 denyList
    const effectiveAllowed = allowedTools ?? profile?.allowedTools
    const tools = filterToolsForAgent(this.baseTools, effectiveAllowed, undefined, { allowAgentTools })

    const task: AgentTask = {
      id,
      name,
      description,
      prompt,
      status: 'pending',
      role,
      depth,
      ...(opts.outputSchema !== undefined ? { outputSchema: opts.outputSchema } : {}),
      ...(opts.notifyParent === true ? { notifyParent: true } : {}),
    }
    this.tasks.set(id, task)
    this.bus.register(name)

    this.runTask(task, tools, systemPrompt, parentSessionId, profile).catch(err => {
      if (task.status === 'pending') {
        task.status = 'failed'
        task.error = String(err)
        task.completedAt = Date.now()
        this._notifyWaiters(task)
      }
    })

    return id
  }

  // 等待指定任务完成（Promise 通知，无轮询）
  async wait(id: string, timeoutMs = 300000): Promise<AgentTask> {
    const task = this.tasks.get(id)
    if (!task) throw new Error(`任务 ${id} 不存在`)
    if (task.status === 'completed' || task.status === 'failed') return task

    return new Promise<AgentTask>((resolve, reject) => {
      const timer = setTimeout(() => {
        const resolvers = this.taskResolvers.get(id) ?? []
        this.taskResolvers.set(id, resolvers.filter(r => r !== resolver))
        reject(new Error(`任务 ${id} 超时（${timeoutMs}ms）`))
      }, timeoutMs)

      const resolver = (t: AgentTask) => {
        clearTimeout(timer)
        resolve(t)
      }

      const resolvers = this.taskResolvers.get(id) ?? []
      resolvers.push(resolver)
      this.taskResolvers.set(id, resolvers)
    })
  }

  async waitAll(ids: string[], timeoutMs = 300000): Promise<AgentTask[]> {
    return Promise.all(ids.map(id => this.wait(id, timeoutMs)))
  }

  getTask(id: string): AgentTask | undefined {
    return this.tasks.get(id)
  }

  getTaskByName(name: string): AgentTask | undefined {
    return Array.from(this.tasks.values()).find(t => t.name === name)
  }

  listTasks(): AgentTask[] {
    return Array.from(this.tasks.values())
  }

  getRunningCount(): number {
    return Array.from(this.tasks.values()).filter(t => t.status === 'running').length
  }

  abort(id: string) {
    const task = this.tasks.get(id)
    if (!task) return
    if (task.engine) {
      task.runtime?.abort()
      task.engine.abort()
      task.status = 'failed'
      task.error = '已中止'
      task.completedAt = Date.now()
      this._notifyWaiters(task)
      return
    }
    // 排队中（尚未获得并发槽位、engine 未创建）：标记取消，
    // runTask 获得槽位后检查并跳过执行，避免"取消的任务后续仍执行并产生文件副作用"
    if (task.status === 'pending') {
      this.cancelledTaskIds.add(task.id)
      task.status = 'failed'
      task.error = '已取消（排队中）'
      task.completedAt = Date.now()
      this.bus.unregister(task.name)
      this._notifyWaiters(task)
    }
  }

  /** 父 Agent 纠偏子 Agent：中断当前请求并在下一 Step 注入 */
  steerTask(id: string, content: string): boolean {
    const task = this.tasks.get(id)
    if (!task?.runtime) return false
    task.runtime.steer(content)
    return true
  }

  /** 父 Agent 注入上下文：不打断子 Agent 当前回合 */
  injectTask(id: string, content: string): boolean {
    const task = this.tasks.get(id)
    if (!task?.runtime) return false
    task.runtime.inject(content)
    return true
  }

  private _notifyWaiters(task: AgentTask) {
    const resolvers = this.taskResolvers.get(task.id) ?? []
    resolvers.forEach(r => r(task))
    this.taskResolvers.delete(task.id)
    // 任务完成后延迟 5 分钟清理，保留一段时间供查询（如 getTask / listTasks）
    if (task.status === 'completed' || task.status === 'failed') {
      setTimeout(() => {
        this.tasks.delete(task.id)
      }, 5 * 60 * 1000)
    }
  }

  private async runTask(task: AgentTask, tools: ToolDef[], systemPrompt: string[], parentSessionId?: string, profile?: AgentProfile) {
    let acquired = false
    try {
      await this.semaphore.acquire()
      acquired = true
    } catch (err) {
      task.status = 'failed'
      task.error = `获取并发槽位失败: ${String(err)}`
      task.completedAt = Date.now()
      this._notifyWaiters(task)
      notifyTaskCompletion(parentSessionId, task)
      return
    }

    // 排队期间被 agent_cancel 取消：释放槽位，不执行（取消时的状态/通知已由 abort() 处理）
    if (this.cancelledTaskIds.has(task.id)) {
      this.cancelledTaskIds.delete(task.id)
      if (acquired) this.semaphore.release()
      getFileLeaseManager().releaseAll(task.id)
      return
    }

    task.status = 'running'
    task.startedAt = Date.now()

    // 注入记忆快照：优先使用父会话的会话级记忆，降级到全局记忆
    // 这样 Gateway 多会话场景下，子智能体继承的是正确的父会话记忆，而非其他用户的数据
    let finalSystemPrompt: string[] = [...systemPrompt]
    try {
      const { getMemoryStackForSession, getMemoryStack } = await import('../../memory/index.js')
      const stack = parentSessionId
        ? getMemoryStackForSession(parentSessionId)
        : getMemoryStack()
      const stats = await stack.status()
      if (stats.totalMemories > 0) {
        const { summary } = stack.wakeUp()
        finalSystemPrompt = [
          ...systemPrompt,
          `## 继承自父智能体的记忆上下文\n\n${summary}`,
        ]
      }
    } catch { /* 记忆系统不可用时静默跳过 */ }

    const maxTurns = profile?.maxTurns ?? loadConfig().multiAgent?.defaultMaxTurns ?? 30
    const agentProvider = createAgentProvider(profile, this.provider, loadConfig())
    const runtime = AgentRuntime.create({
      provider: agentProvider,
      tools,
      systemPrompt: finalSystemPrompt,
      maxTurns,
      agentId: task.id,
      name: task.name,
      role: task.role,
      depth: task.depth,
      parentSessionId,
    })
    task.engine = runtime.engine
    task.runtime = runtime

    try {
      // 子智能体继承父会话 cwd，但在隔离作用域与独立 session 中运行
      const runResult = await runtime.run(task.prompt, getGlobalCwd())
      if (runResult.error !== undefined) {
        task.status = 'failed'
        task.error = runResult.error
        task.completedAt = Date.now()
        this.bus.unregister(task.name)
        this._notifyWaiters(task)
        return
      }
      task.result = runResult.text
      if (task.outputSchema !== undefined) {
        const validation = validateOutputSchema(task.outputSchema, runResult.text)
        task.schemaValid = validation.valid
        task.schemaErrors = validation.errors
      }
      task.status = 'completed'
    } catch (err) {
      task.status = 'failed'
      task.error = String(err)
    } finally {
      task.completedAt = Date.now()
      // 文件租约按 RuntimeScope.agentId（task.id）归属，任务结束统一释放
      getFileLeaseManager().releaseAll(task.id)
      notifyTaskCompletion(parentSessionId, task)
      this.bus.unregister(task.name)
      if (acquired) this.semaphore.release()
      this._notifyWaiters(task)
    }
  }
}
