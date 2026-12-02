import type { LLMProvider } from './providers/index.js'
import type { ToolDef } from './Tool.js'
import type { ToolRegistry } from './ToolRegistry.js'
import type { PermissionManager, PermissionRequest } from './PermissionManager.js'
import { CostTracker } from './CostTracker.js'
import { logger, modelLog } from './logger.js'
import { loadTodos, type Todo } from '../tools/TodoTool.js'
import { clearFileCache } from '../tools/FileReadTool.js'
import { extractMediaFromText } from './MediaProcessor.js'
import { HEARTBEAT_CONTINUE, HEARTBEAT_DONE } from './coordinator/coordinatorPrompt.js'
import {
  ConversationStore,
  type ChatMessage, type ContentBlock, type ImageSource,
} from './ConversationStore.js'
import { projectForDisplay, projectForLLM, estimateEventTokens, applyToolResultBudget, pruneOldToolResults, pruneOldImageBlocks } from './projections.js'

import { StormBreaker } from './StormBreaker.js'
import { EventBridge } from './EventBridge.js'
import { ToolExecutor } from './ToolExecutor.js'
import { RequestRuntime } from '../runtime/llm/request-runtime.js'
import { ToolPipeline } from '../runtime/tools/pipeline.js'
import { captureToolStep } from '../runtime/tools/tool-step.js'
import { AgentLoop, type AgentLoopHost } from '../runtime/loop/agent-loop.js'
import { ContextAssembler } from '../runtime/context/assembler.js'
import { getGlobalHooks } from '../runtime/hooks/registry.js'
import { getUsageStore } from '../runtime/telemetry/usage-store.js'
import { getExperienceStore } from '../learning/experience.js'
import { getGoalStore } from '../runtime/goals/goal.js'
import type { RuntimeEvent } from './RuntimeEvent.js'
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_MAX_TURNS,
  DEFAULT_AUTO_COMPACT_THRESHOLD,
  ABSOLUTE_MAX_MULTIPLIER,
  BUDGET_WARN_RATIO,
  SUB_AGENT_TOOL_TIMEOUT_MS,
  MAX_OUTPUT_TOKENS_RECOVERY_LIMIT,
  MAX_INTENT_RECOVERY_LIMIT,
} from './engine-constants.js'

const log = logger.child({ component: 'query-engine' })

/** 渐进式披露：第一步额外开放的非只读工具（规划/任务/交互类） */
const PROGRESSIVE_STEP1_TOOLS = new Set([
  'todo_write', 'todo_update', 'todo_append', 'todo_reset', 'todo_read',
  'plan_create', 'plan_read', 'plan_list',
  'skill', 'skill_list', 'skill_save',
  'ask_user', 'decision',
])

/**
 * 检测 LLM 输出是否为"意图声明"——说了要做某事但没实际执行。
 * 典型模式：短文本 + 包含意图动词 + 无实质内容。
 */
function isIntentDeclaration(text: string): boolean {
  const trimmed = text.trim()
  // 文本过长说明有实质内容，不是纯意图声明
  if (trimmed.length > 200) return false
  // 空文本不算
  if (trimmed.length === 0) return false

  // 意图声明模式：主语 + 意图动词
  const intentPatterns = [
    /我来[^\n]*[，。\n]/,          // 我来扫描...，/。/\n
    /^我来[^\n]{2,30}$/,           // 我来扫描项目
    /让我[^\n]*[，。\n]/,          // 让我看看...，
    /^让我[^\n]{2,30}$/,           // 让我检查一下
    /我需要[^\n]*(查看|分析|了解|检查|扫描|读取|确认|探索|研究)/,
    /需要[^\n]*(查看|分析|了解|检查|扫描|读取|确认|探索|研究)/,
    /接下来[^\n]*(分析|查看|检查|扫描|探索)/,
    /首先[^\n]*(了解|查看|分析|探索|扫描)/,
    /先[^\n]*(探索|了解|查看|分析|扫描)[^\n]*[，。]/,
    /我先[^\n]*然后/,              // 我先X，然后Y
    /并行[^\n]*(扫描|分析|查看|检查)/, // 并行扫描...
    // 英文模式（保守：仅匹配明确的"宣布后不动"句式，排除 let me know 等礼貌语）
    /^let me (check|look|scan|analyz|read|explor|find|search|inspect|take a look)/i,
    /^(i'll|i will) (check|look|scan|analyz|read|explor|find|search|inspect|take a look)/i,
    /i need to (check|look|analyz|read|explor|find|search|inspect|scan)/i,
    /^(first|next),? (let me|i'll|i will)/i,
  ]

  const matchCount = intentPatterns.filter(p => p.test(trimmed)).length
  // 短文本（<100字符）只要有 1 个意图模式就判定为意图声明
  // 较长文本（100-200字符）需要 2+ 个模式匹配
  return trimmed.length < 100 ? matchCount >= 1 : matchCount >= 2
}

export interface Message {
  role: 'user' | 'assistant'
  content: string | ContentBlock[]
  timestamp?: number
  requestId?: string
  trigger?: 'user' | 'cron'
  cronDescription?: string
}

export interface QueryEngineConfig {
  provider: LLMProvider
  systemPrompt: string[]
  registry: ToolRegistry
  permissions: PermissionManager
  maxTokens?: number
  maxTurns?: number
  maxBudgetUsd?: number
  autoCompactThreshold?: number
  sessionCwd?: string
  uploadsDir?: string
  sessionId?: string
  resumed?: boolean
  /** 标记为子智能体实例，禁用 maxTurns 无限覆盖并使用更短的工具超时 */
  subagent?: boolean
  /** 渐进式工具披露：第一步只暴露只读 + 规划类工具 */
  progressiveTools?: boolean
  /** 辅助模型：压缩摘要等后台任务优先使用；未配置沿用 provider */
  auxiliaryProvider?: LLMProvider
}

export class QueryEngine {
  private config: QueryEngineConfig
  readonly store: ConversationStore
  private abortController: AbortController
  private running = false
  readonly costs: CostTracker
  private previousSummary: string | null = null
  onBeforeCompact: ((summary: string) => Promise<void>) | null = null
  onBeforeSend: ((message: string) => Promise<void>) | null = null
  onAfterSend: (() => void) | null = null
  onPermissionRequest: ((req: PermissionRequest) => Promise<boolean>) | null = null
  private currentRequestId: string | null = null
  private currentTrigger: 'user' | 'cron' = 'user'
  private currentCronDescription: string | undefined = undefined
  private activeTodoSnapshot: Todo[] | null = null
  private stormBreaker = new StormBreaker()
  private chatMode = false
  /** Step 边界插话轮询：由 Inbox 提供，AgentLoop 在每个 Step 开始时消费 */
  private steerPoller: (() => string | null) | null = null
  /** 当前 LLM 请求的 AbortController；steer 只中断请求，不中断整个 run */
  private activeRequestController: AbortController | null = null
  /** 本次 run 绑定的 active Goal；结束时累计费用 */
  private activeGoalId: string | null = null

  /** ToolExecutor — 工具执行生命周期 */
  private toolExecutor: ToolExecutor
  /** RequestRuntime — LLM 请求生命周期（M1） */
  private requestRuntime: RequestRuntime
  /** ToolPipeline — 工具批调度（M2） */
  private toolPipeline: ToolPipeline
  /** ContextAssembler — 稳定 prompt + 请求级动态上下文（M6） */
  private contextAssembler = new ContextAssembler()

  constructor(config: QueryEngineConfig, store?: ConversationStore) {
    this.config = config
    this.store = store ?? new ConversationStore()
    this.abortController = new AbortController()
    this.costs = new CostTracker(config.provider.model)

    // 初始化 ToolExecutor（events 在 run() 中更新）
    this.toolExecutor = new ToolExecutor(
      config.registry,
      config.permissions,
      new EventBridge(this.store, []), // 临时实例，run() 时重建
      {
        getAbortSignal: () => this.abortController.signal,
        getStormBreaker: () => this.stormBreaker,
        getOnPermissionRequest: () => this.onPermissionRequest ?? undefined,
        onTodoSnapshotRefresh: (snapshot) => { this.activeTodoSnapshot = snapshot },
        defaultToolTimeoutMs: config.subagent ? SUB_AGENT_TOOL_TIMEOUT_MS : undefined,
      },
    )
    this.requestRuntime = new RequestRuntime(config.provider)
    this.toolPipeline = new ToolPipeline(this.toolExecutor)

    // 写入 session_opened 事件
    const events = new EventBridge(this.store, [])
    events.sessionOpened(config.sessionId ?? 'unknown', config.resumed ?? false)
  }

  setRequestId(requestId: string): void {
    this.currentRequestId = requestId
  }

  setTrigger(trigger: 'user' | 'cron', cronDescription?: string): void {
    this.currentTrigger = trigger
    this.currentCronDescription = cronDescription
  }

  // ── 摘要生成 ─────────────────────────────────────────────────────

  private serializeForSummary(displayMsgs: import('./ConversationStore.js').DisplayMessage[]): string {
    return displayMsgs.map(dm => {
      const role = dm.role === 'user' ? '用户' : '助手'
      const parts: string[] = []
      if (dm.content) parts.push(dm.content.slice(0, 3000))
      if (dm.toolCards) {
        for (const tc of dm.toolCards) {
          const args = JSON.stringify(tc.input)
          parts.push(`[工具调用: ${tc.name}(${args.length > 400 ? args.slice(0, 400) + '...' : args})]`)
        }
      }
      return `[${role}]: ${parts.join('\n')}`
    }).join('\n\n')
  }

  async generateCompactSummary(): Promise<string> {
    const contentToSummarize = this.serializeForSummary(projectForDisplay(this.store.getMessages()))

    let summaryPrompt: string
    if (this.previousSummary) {
      summaryPrompt = `你正在更新一份上下文压缩摘要。之前的压缩已生成以下摘要，现在有新的对话轮次需要合并进去。

## 上次摘要
${this.previousSummary}

## 新增对话内容
${contentToSummarize}

请按以下结构更新摘要。保留所有仍然相关的信息，将新进展合并进去，将"进行中"的工作标记为"已完成"（如果已完成）。

## 目标
[用户想要完成的事情]

## 约束与偏好
[用户偏好、编码风格、重要决策]

## 进展
### 已完成
[已完成的工作，包含具体文件路径、命令、结果]
### 进行中
[当前正在进行的工作]
### 受阻
[遇到的阻碍或问题]

## 关键决策
[重要的技术决策及原因]

## 相关文件
[已读取、修改或创建的文件，附简要说明]

## 下一步
[继续工作需要做的事情]

## 关键上下文
[不显式保留就会丢失的具体值、错误信息、配置细节]

只输出摘要正文，不要包含任何前言或前缀。`
    } else {
      summaryPrompt = `为后续助手创建一份结构化交接摘要，以便在早期对话轮次被压缩后继续工作。

## 待摘要的对话内容
${contentToSummarize}

请使用以下结构：

## 目标
[用户想要完成的事情]

## 约束与偏好
[用户偏好、编码风格、重要决策]

## 进展
### 已完成
[已完成的工作，包含具体文件路径、命令、结果]
### 进行中
[当前正在进行的工作]
### 受阻
[遇到的阻碍或问题]

## 关键决策
[重要的技术决策及原因]

## 相关文件
[已读取、修改或创建的文件，附简要说明]

## 下一步
[继续工作需要做的事情]

## 关键上下文
[不显式保留就会丢失的具体值、错误信息、配置细节]

只输出摘要正文，不要包含任何前言或前缀。`
    }

    let summary = ''
    const summaryProvider = this.config.auxiliaryProvider ?? this.config.provider
    try {
      for await (const chunk of summaryProvider.stream(
        [{ role: 'user', content: summaryPrompt }],
        [],
        ['你是一个对话摘要助手，请生成简洁准确的结构化摘要。'],
        DEFAULT_MAX_TOKENS,
      )) {
        if (chunk.type === 'text_delta' && chunk.delta) {
          summary += chunk.delta
        }
      }
    } catch (err) {
      const errMsg = err instanceof Error ? `${err.message}\n${err.stack}` : String(err)
      log.warn('摘要生成失败，中止本次压缩（CompactionService 将进入冷却后重试）', { error: errMsg })
      // 抛错而非用占位文本顶替：占位摘要会照常替换历史，导致 LLM 上下文全部丢失；
      // 抛错后由 AgentLoop 的压缩失败路径处理（recordFailure + 冷却 + error 事件），
      // 历史在冷却后重试压缩前保持完整
      throw new Error(`压缩摘要生成失败: ${errMsg}`)
    }

    if (!summary.trim()) {
      // 空摘要与失败同等对待：用它替换历史同样会丢失全部上下文
      log.warn('摘要生成返回空内容，中止本次压缩')
      throw new Error('压缩摘要生成返回空内容')
    }

    this.previousSummary = summary
    return summary
  }

  /** 渐进式工具披露：第一步只暴露只读 + 规划类工具，后续步骤开放全部 */
  private applyProgressiveDisclosure<T extends { readonly: boolean; name: string }>(
    tools: readonly T[],
    turn: number,
  ): T[] {
    if (!this.config.progressiveTools) return [...tools]
    if (this.config.permissions.getMode() === 'plan') return [...tools]
    if (turn > 1) return [...tools]
    return tools.filter(t => t.readonly || PROGRESSIVE_STEP1_TOOLS.has(t.name))
  }

  // ── 流式调用 LLM ─────────────────────────────────────────────────

  private async *streamOneTurn(
    turns: number,
    maxBudgetUsd: number | undefined,
    events: EventBridge,
  ): AsyncGenerator<RuntimeEvent | { type: '__llm_result__'; fullText: string; thinkingText: string; thinkingSignature?: string; toolCalls: Array<{ id: string; name: string; input: unknown }>; hitMaxOutputTokens: boolean }> {
    let result: import('../runtime/contracts.js').LlmResult | undefined

    const isPlanMode = this.config.permissions.getMode() === 'plan'
    const toolsForLLM = this.chatMode
      ? []
      : this.applyProgressiveDisclosure(
          this.config.registry.getToolsForLLM(isPlanMode),
          turns,
        )

    log.debug('调用 LLM stream', { model: this.config.provider.model, turn: turns })

    const systemPromptForThisTurn = this.contextAssembler.buildSystemPrompt(this.config.systemPrompt)

    const rawMessages = projectForLLM(this.store.getMessages())

    const { messages: afterOldPrune, prunedIds: oldPruned } = pruneOldToolResults(rawMessages)
    const { messages: afterBudget, prunedIds: budgetPruned } = applyToolResultBudget(afterOldPrune)
    const projectedMessages = pruneOldImageBlocks(afterBudget)

    // 实时 todo 作为请求级 user 上下文注入，不写 system prompt、不持久化
    const activeGoal = this.activeGoalId ? getGoalStore().get(this.activeGoalId) ?? null : null
    const runtimeContext = this.contextAssembler.buildRuntimeContext({
      todo: this.activeTodoSnapshot,
      goal: activeGoal,
    })
    const messagesForRequest = this.contextAssembler.attachRuntimeContext(projectedMessages, runtimeContext)

    for (const id of oldPruned) this.store.markToolCallPruned(id)
    for (const id of budgetPruned) this.store.markToolCallPruned(id)

    const llmStartTime = Date.now()
    events.modelTurnStarted(this.config.provider.model, this.config.provider.name ?? 'unknown')

    // 每个 LLM 请求独立 AbortController：steer 只中断当前请求，abort() 仍中断整个 run
    const requestController = new AbortController()
    this.activeRequestController = requestController
    const onRunAbort = () => requestController.abort()
    if (this.abortController.signal.aborted) requestController.abort()
    else this.abortController.signal.addEventListener('abort', onRunAbort, { once: true })

    try {
      for await (const item of this.requestRuntime.stream({
        messages: messagesForRequest as import('./providers/types.js').ChatMessage[],
        tools: toolsForLLM,
        systemPrompt: systemPromptForThisTurn,
        maxTokens: this.config.maxTokens ?? DEFAULT_MAX_TOKENS,
        signal: requestController.signal,
        requestId: this.currentRequestId ?? `req-${Date.now()}`,
      })) {
        if (item.type === 'result') {
          result = item.result
          break
        }

        const chunk = item.chunk
        if (chunk.type === 'thinking_delta' && chunk.delta) {
          modelLog.write('[stream] thinking_delta', { len: chunk.delta.length })
          events.thinkingDelta(chunk.delta)
        } else if (chunk.type === 'text_delta' && chunk.delta) {
          modelLog.write('[stream] text_delta', { len: chunk.delta.length })
          events.textDelta(chunk.delta)
        } else if (chunk.type === 'tool_call' && chunk.toolCall) {
          modelLog.write('[stream] tool_call', { name: chunk.toolCall.name, id: chunk.toolCall.id })
        } else if (chunk.type === 'done') {
          modelLog.write('[stream] provider done', {
            fullTextLen: result?.fullText.length ?? 0,
            toolCalls: result?.toolCalls.length ?? 0,
            thinkingSignature: !!chunk.thinkingSignature,
          })
        } else if (chunk.type === 'usage' && chunk.usage) {
          this.costs.add({
            inputTokens: chunk.usage.inputTokens,
            outputTokens: chunk.usage.outputTokens,
            cacheReadTokens: chunk.usage.cacheReadTokens ?? 0,
            cacheWriteTokens: chunk.usage.cacheWriteTokens ?? 0,
          })
          const costUsd = this.costs.getCostUsd()
          events.usage(chunk.usage.inputTokens, chunk.usage.outputTokens, costUsd)
          if (maxBudgetUsd !== undefined && costUsd >= maxBudgetUsd) {
            events.budgetExceeded(costUsd, maxBudgetUsd)
            return
          }
        }
      }

      const llmUsage = this.costs.getUsage()
      events.modelTurnEnded(Date.now() - llmStartTime, llmUsage.inputTokens, llmUsage.outputTokens)
    } catch (err) {
      const steerAbort = requestController.signal.aborted && !this.abortController.signal.aborted
      if (steerAbort) {
        // 用户插话导致当前请求中断：保留已收到的部分结果，由 AgentLoop 在下一步注入插话
        log.debug('LLM 请求因 steer 中断', { turn: turns })
      } else {
        const errMsg = String(err)
        log.error('LLM 请求失败', { turn: turns, error: errMsg })
        events.error(`LLM 请求失败: ${errMsg}`, !this.abortController.signal.aborted)
        events.interrupted('error', `LLM 请求失败: ${errMsg}`)
        if (!this.abortController.signal.aborted) {
          const recoveryMsg = `[系统提示] 上次执行因错误中断: ${errMsg}。请从中断处继续完成任务。`
          this.store.appendMessage({
            role: 'user', content: recoveryMsg,
            timestamp: Date.now(), requestId: this.currentRequestId ?? undefined,
          })
          events.userMessage(recoveryMsg, 'user')
        }
        return
      }
    } finally {
      this.abortController.signal.removeEventListener('abort', onRunAbort)
      if (this.activeRequestController === requestController) {
        this.activeRequestController = null
      }
    }

    if (result?.error) {
      const errMsg = result.error.message
      log.error('LLM 请求失败', { turn: turns, error: errMsg, code: result.error.code })
      events.error(`LLM 请求失败: ${errMsg}`, !this.abortController.signal.aborted)
      events.interrupted('error', `LLM 请求失败: ${errMsg}`)
      if (!this.abortController.signal.aborted) {
        const recoveryMsg = `[系统提示] 上次执行因错误中断: ${errMsg}。请从中断处继续完成任务。`
        this.store.appendMessage({
          role: 'user', content: recoveryMsg,
          timestamp: Date.now(), requestId: this.currentRequestId ?? undefined,
        })
        events.userMessage(recoveryMsg, 'user')
      }
      return
    }

    yield {
      type: '__llm_result__',
      fullText: result?.fullText ?? '',
      thinkingText: result?.thinkingText ?? '',
      thinkingSignature: result?.thinkingSignature,
      toolCalls: result?.toolCalls ?? [],
      hitMaxOutputTokens: result?.finishReason === 'max_tokens',
    }
  }

  // ── 心跳协议 ─────────────────────────────────────────────────────

  private resolveHeartbeat(
    fullText: string,
    hitMaxOutputTokens: boolean,
    recoveryCount: number,
    intentRecoveryCount: number,
    turns: number,
    maxTurns: number,
    events: EventBridge,
  ): { action: 'break' | 'continue'; newRecoveryCount: number; newIntentRecoveryCount: number } {
    log.debug('本轮无工具调用', { turn: turns, textLength: fullText.length })

    if (hitMaxOutputTokens && recoveryCount < MAX_OUTPUT_TOKENS_RECOVERY_LIMIT) {
      const newCount = recoveryCount + 1
      log.info('输出被截断，注入继续指令', { turn: turns, recovery: newCount })
      events.recoveryMaxOutput(newCount, MAX_OUTPUT_TOKENS_RECOVERY_LIMIT)
      this.store.appendMessage({
        role: 'user', content: '[系统内部] 输出已被截断。请直接从中断处继续，不要重复已输出的内容，不要道歉或解释。',
        timestamp: Date.now(), requestId: this.currentRequestId ?? undefined,
      })
      events.userMessage('[系统内部] 输出已被截断。请直接从中断处继续，不要重复已输出的内容，不要道歉或解释。', 'user')
      return { action: 'continue', newRecoveryCount: newCount, newIntentRecoveryCount: intentRecoveryCount }
    }

    if (fullText.includes(HEARTBEAT_DONE)) {
      log.debug('心跳协议：DONE，停止执行', { turn: turns })
      return { action: 'break', newRecoveryCount: recoveryCount, newIntentRecoveryCount: intentRecoveryCount }
    }

    const allTasksDone = this.activeTodoSnapshot !== null &&
      this.activeTodoSnapshot.length > 0 &&
      this.activeTodoSnapshot.every(t => t.status === 'completed')
    if (allTasksDone) {
      log.debug('任务系统确认全部完成，停止执行', { turn: turns })
      return { action: 'break', newRecoveryCount: recoveryCount, newIntentRecoveryCount: intentRecoveryCount }
    }

    if (fullText.includes(HEARTBEAT_CONTINUE)) {
      if (turns < maxTurns) {
        log.debug('心跳协议：CONTINUE（无工具调用），继续', { turn: turns })
        return { action: 'continue', newRecoveryCount: recoveryCount, newIntentRecoveryCount: intentRecoveryCount }
      }
      log.debug('心跳协议：CONTINUE 但已达轮次上限，停止', { turn: turns })
    }

    // 意图声明检测：LLM 说了"要做X"但没实际执行
    if (intentRecoveryCount < MAX_INTENT_RECOVERY_LIMIT && turns < maxTurns && isIntentDeclaration(fullText)) {
      const newCount = intentRecoveryCount + 1
      log.info('检测到意图声明，注入继续指令', { turn: turns, recovery: newCount, textLen: fullText.length })
      const recoveryMsg = `[系统内部] 你刚才只说了「${fullText.slice(0, 50)}」但没有调用任何工具。这是第 ${newCount}/${MAX_INTENT_RECOVERY_LIMIT} 次提醒。必须立即调用工具（如 file_read / file_edit / bash），禁止输出计划或意图声明。`
      this.store.appendMessage({
        role: 'user', content: recoveryMsg,
        timestamp: Date.now(), requestId: this.currentRequestId ?? undefined,
      })
      events.userMessage(recoveryMsg, 'user')
      return { action: 'continue', newRecoveryCount: recoveryCount, newIntentRecoveryCount: newCount }
    }

    log.debug('无工具调用无心跳标记，自然结束', { turn: turns })
    return { action: 'break', newRecoveryCount: recoveryCount, newIntentRecoveryCount: intentRecoveryCount }
  }

  // ── 媒体预处理 ───────────────────────────────────────────────────

  private async preprocessUserMessage(text: string): Promise<string | ContentBlock[]> {
    const cwd = this.config.sessionCwd ?? process.cwd()
    const { attachments, cleanText, errors } = await extractMediaFromText(text, cwd, this.config.uploadsDir)

    if (attachments.length === 0) {
      return text
    }

    const blocks: ContentBlock[] = []

    let textContent = cleanText
    if (errors.length > 0) {
      textContent += `\n\n[媒体加载失败]\n${errors.join('\n')}`
    }
    if (textContent.trim()) {
      blocks.push({ type: 'text', text: textContent })
    }

    for (const att of attachments) {
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          mediaType: att.mediaType as ImageSource['mediaType'],
          data: att.data,
        },
      })
    }

    return blocks
  }

  // ── 主循环 run() ─────────────────────────────────────────────────

  async *run(userMessage: string | Message): AsyncGenerator<RuntimeEvent> {
    // 唯一运行循环：AgentLoop（Turn 状态机）
    if (this.running) {
      log.warn('并发保护触发：上一个任务仍在执行中', { historyLength: this.store.getMessageCount() })
      yield { type: 'error', message: '上一个任务仍在执行中，请等待完成后再发送新消息' }
      return
    }
    this.running = true
    // 每次请求使用新的 AbortController：上一次 abort 不应污染后续消息
    this.abortController = new AbortController()

    // Goal 回合控制：预算/轮次耗尽时拒绝新回合
    // 子智能体不消耗 Goal 回合：否则一个用户回合派生 N 个子 Agent 会多耗 N 个回合，
    // 且无 sessionId 的子引擎会经 activeForSession 回退误挂到全局目标上
    const goalStore = getGoalStore()
    const goal = this.config.subagent ? undefined : goalStore.activeForSession(this.config.sessionId)
    if (goal) {
      const begin = await goalStore.beginRound(goal.id)
      if (!begin.allowed) {
        this.running = false
        yield { type: 'error', message: `目标无法开始新回合: ${begin.reason ?? '未知原因'}` }
        return
      }
      this.activeGoalId = goal.id
    }

    try {
      const loop = new AgentLoop(this.buildLoopHost())
      yield* loop.run(userMessage as never)
    } finally {
      this.running = false
      this.activeGoalId = null
    }
  }

  private buildLoopHost(): AgentLoopHost {
    const readRequestId = () => this.currentRequestId ?? undefined
    const readTrigger = () => this.currentTrigger
    const readCronDescription = () => this.currentCronDescription
    const readTodoSnapshot = () => this.activeTodoSnapshot
    const writeTodoSnapshot = (value: Todo[] | null) => { this.activeTodoSnapshot = value }

    return {
      store: this.store,
      config: this.config,
      costs: this.costs,
      abortController: this.abortController,
      toolExecutor: this.toolExecutor,
      registry: this.config.registry,
      requestRuntime: this.requestRuntime,
      toolPipeline: this.toolPipeline,
      stormBreaker: this.stormBreaker,
      hooks: getGlobalHooks(),
      usageStore: getUsageStore(),
      experienceStore: getExperienceStore(),
      pollSteer: () => this.steerPoller?.() ?? null,
      recordGoalRound: (costUsd, status) => {
        const id = this.activeGoalId
        if (!id) return
        void getGoalStore().recordRound(id, { costUsd, outcome: status })
      },

      get requestId() { return readRequestId() },
      get trigger() { return readTrigger() },
      get cronDescription() { return readCronDescription() },
      get activeTodoSnapshot() { return readTodoSnapshot() },
      set activeTodoSnapshot(value) { writeTodoSnapshot(value) },

      onBeforeSend: this.onBeforeSend,
      onAfterSend: this.onAfterSend,
      onBeforeCompact: this.onBeforeCompact,

      warmTodoSnapshot: () => {
        if (readTodoSnapshot() !== null) return
        try {
          const existing = loadTodos()
          if (existing.length > 0) {
            writeTodoSnapshot(existing)
            log.debug('任务快照预热：从磁盘读取到已有任务', { count: existing.length })
          }
        } catch {
          // 读取失败不影响主流程
        }
      },
      getEstimatedTokens: () => this.getEstimatedTokens(),
      preprocessUserMessage: (text) => this.preprocessUserMessage(text),
      generateCompactSummary: () => this.generateCompactSummary(),
      compactHistory: (summary, events) => this.compactHistory(summary, events),
      compactHistoryPartial: (summary, keepRatio, events) => this.compactHistoryPartial(summary, keepRatio, events),
      resolveHeartbeat: (fullText, hitMax, recovery, intentRecovery, turns, maxTurns, events) =>
        this.resolveHeartbeat(fullText, hitMax, recovery, intentRecovery, turns, maxTurns, events),
      streamOneTurn: (turns, maxBudgetUsd, events) => this.streamOneTurn(turns, maxBudgetUsd, events),
    }
  }


  // ── 公共方法 ─────────────────────────────────────────────────────

  abort() {
    this.activeRequestController?.abort()
    this.abortController.abort()
    this.running = false
  }

  /**
   * 请求级插话：只中断当前 LLM 请求，不结束整个 run。
   * 插话内容由 Inbox 在下一个 Step 边界注入。
   */
  requestSteer() {
    this.activeRequestController?.abort()
  }

  isRunning(): boolean {
    return this.running
  }

  approveSessionPermission(toolName: string, ruleContent?: string) {
    this.config.permissions.approveSession(toolName, ruleContent)
  }

  clearHistory() {
    this.store.clear()
    this.activeTodoSnapshot = null
    this.previousSummary = null
    this.contextAssembler.reset()
    clearFileCache()
  }

  /** 切换会话时同步引擎级的会话标识与内存状态（不触碰旧会话存储） */
  setSessionId(sessionId: string) {
    this.config = { ...this.config, sessionId }
    this.activeTodoSnapshot = null
    this.previousSummary = null
    this.contextAssembler.reset()
    clearFileCache()
  }

  /** 设置 Step 边界插话轮询（返回 null 表示无插话） */
  setSteerPoller(poller: (() => string | null) | null) {
    this.steerPoller = poller
  }

  /** 供测试/诊断读取 prompt 缓存指标 */
  getPromptStats(): { promptHash: string | null; rebuildCount: number; runtimeContextHash: string | null } {
    return {
      promptHash: this.contextAssembler.promptHash,
      rebuildCount: this.contextAssembler.promptRebuildCount,
      runtimeContextHash: this.contextAssembler.runtimeContextHash,
    }
  }

  getHistory(): Message[] {
    const messages = this.store.getMessages()
    const msgs: Message[] = []
    for (const msg of messages) {
      if (msg.role === 'user' || msg.role === 'assistant') {
        msgs.push({
          role: msg.role,
          content: msg.content ?? '',
          timestamp: msg.timestamp,
          requestId: msg.requestId,
          trigger: msg.trigger,
          cronDescription: msg.cronDescription,
        })
      }
    }
    return msgs
  }

  setHistory(messages: Message[]) {
    this.store.clear()
    this.activeTodoSnapshot = null
    this.previousSummary = null
    for (const msg of messages) {
      this.store.appendMessage({
        role: msg.role,
        content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
        timestamp: msg.timestamp,
        requestId: msg.requestId,
        trigger: msg.trigger,
        cronDescription: msg.cronDescription,
      })
    }
  }

  getDisplayMessages(): import('./ConversationStore.js').DisplayMessage[] {
    return projectForDisplay(this.store.getMessages())
  }

  setChatMode(on: boolean) { this.chatMode = on }
  setSystemPrompt(prompt: string[]) { this.config.systemPrompt = prompt }
  setProvider(provider: LLMProvider) {
    this.config.provider = provider
    this.requestRuntime.setProvider(provider)
  }
  getTools(): readonly ToolDef[] { return this.config.registry.getAll() }

  compactHistory(summary: string, events?: EventBridge) {
    this.store.replaceMessages(
      [
        { role: 'user', content: `[上下文压缩摘要]\n${summary}`, timestamp: Date.now(), requestId: this.currentRequestId ?? undefined },
        { role: 'assistant', content: '', timestamp: Date.now(), requestId: this.currentRequestId ?? undefined },
      ],
      { type: 'compaction', summary },
    )
    if (events) {
      events.sessionCompacted(summary)
      events.assistantMessage('')
    }
    try {
      this.activeTodoSnapshot = loadTodos()
    } catch {
      // 读取失败保持原快照
    }
  }

  /**
   * 部分压缩：用摘要替换旧消息，保留最近 keepRatio 比例的消息。
   * keepRatio=0.5 表示保留最近 50% 的消息，只 compact 旧的 50%。
   */
  compactHistoryPartial(summary: string, keepRatio: number, events?: EventBridge) {
    const allMessages = this.store.getMessages()
    const keepCount = Math.max(2, Math.floor(allMessages.length * keepRatio))
    // 压缩边界必须落在完整的消息组上：如果保留区以 tool 结果开头，
    // 向前回退到对应的 assistant(tool_calls)，避免产生孤立的 tool 消息。
    let keepStart = Math.max(0, allMessages.length - keepCount)
    while (keepStart > 0 && allMessages[keepStart]?.role === 'tool') {
      keepStart--
    }
    const oldMessages = allMessages.slice(0, keepStart)
    const recentMessages = allMessages.slice(keepStart)

    // 构建摘要消息 + 最近消息
    const summaryMsg: ChatMessage = {
      role: 'user',
      content: `[上下文压缩摘要 — 已压缩 ${oldMessages.length} 条消息]\n${summary}`,
      timestamp: Date.now(),
      requestId: this.currentRequestId ?? undefined,
    }
    const placeholderAssistant: ChatMessage = {
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
      requestId: this.currentRequestId ?? undefined,
    }

    this.store.replaceMessages([summaryMsg, placeholderAssistant, ...recentMessages], {
      type: 'compaction',
      summary,
    })

    if (events) {
      events.sessionCompacted(summary)
      events.assistantMessage('')
    }
    try {
      this.activeTodoSnapshot = loadTodos()
    } catch {
      // 读取失败保持原快照
    }
  }

  getEstimatedTokens(): number {
    return estimateEventTokens(this.store.getMessages())
  }
}
