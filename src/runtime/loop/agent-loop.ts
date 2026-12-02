// AgentLoop —— Turn/Step 状态机驱动的运行时编排
//
// M3：把 QueryEngine.run() 的隐式循环改为显式 Turn 状态机。
// 行为逻辑仍通过 AgentLoopHost 回调到现有实现，保证 legacy/v2 可对比、可回滚。

import type { ChatMessage, ContentBlock, ImageSource } from '../../core/ConversationStore.js'
import type { ConversationStore } from '../../core/ConversationStore.js'
import { EventBridge } from '../../core/EventBridge.js'
import type { CostTracker } from '../../core/CostTracker.js'
import type { ToolExecutor } from '../../core/ToolExecutor.js'
import type { ToolRegistry } from '../../core/ToolRegistry.js'
import type { StormBreaker } from '../../core/StormBreaker.js'
import type { RuntimeEvent } from '../../core/RuntimeEvent.js'
import type { Todo } from '../../tools/TodoTool.js'
import type { LLMProvider } from '../../core/providers/types.js'
import type { RequestRuntime } from '../llm/request-runtime.js'
import type { ToolPipeline } from '../tools/pipeline.js'
import { captureToolStep } from '../tools/tool-step.js'
import type { HookRegistry } from '../hooks/registry.js'
import type { UsageStore } from '../telemetry/usage-store.js'
import {
  classifyFailure,
  evaluateExperience,
  type ExperienceStore,
} from '../../learning/experience.js'
import {
  createTurnState,
  finishTurn,
  transition,
} from './turn-machine.js'
import type { TurnOutcome, TurnState } from '../contracts.js'
import { CompactionService } from '../compaction/service.js'
import { logger, modelLog } from '../../core/logger.js'
import {
  DEFAULT_MAX_TURNS,
  DEFAULT_AUTO_COMPACT_THRESHOLD,
  BUDGET_WARN_RATIO,
  STREAM_DRAIN_TICK_MS,
} from '../../core/engine-constants.js'
import { HEARTBEAT_CONTINUE, HEARTBEAT_DONE } from '../../core/coordinator/coordinatorPrompt.js'

const log = logger.child({ component: 'agent-loop' })

export interface AgentLoopConfig {
  provider: LLMProvider
  maxTokens?: number
  maxTurns?: number
  maxBudgetUsd?: number
  autoCompactThreshold?: number
  sessionCwd?: string
  sessionId?: string
  subagent?: boolean
  permissions: {
    getMode(): 'ask' | 'craft' | 'plan'
  }
}

export interface LlmStepResult {
  type: '__llm_result__'
  fullText: string
  thinkingText: string
  thinkingSignature?: string
  toolCalls: Array<{ id: string; name: string; input: unknown }>
  hitMaxOutputTokens: boolean
}

export interface HeartbeatDecision {
  action: 'break' | 'continue'
  newRecoveryCount: number
  newIntentRecoveryCount: number
}

export interface AgentLoopHost {
  store: ConversationStore
  config: AgentLoopConfig
  costs: CostTracker
  abortController: AbortController
  toolExecutor: ToolExecutor
  registry: ToolRegistry
  requestRuntime: RequestRuntime
  toolPipeline: ToolPipeline
  stormBreaker: StormBreaker
  hooks: HookRegistry
  usageStore: UsageStore
  experienceStore: ExperienceStore
  /** Step 边界插话轮询；返回 null 表示无新输入 */
  pollSteer: () => string | null
  /** 请求结束后累计 Goal 费用（无 active Goal 时为空实现） */
  recordGoalRound: (costUsd: number, status: string) => void

  readonly requestId: string | undefined
  readonly trigger: 'user' | 'cron'
  readonly cronDescription: string | undefined
  activeTodoSnapshot: Todo[] | null

  onBeforeSend: ((message: string) => Promise<void>) | null
  onAfterSend: (() => void) | null
  onBeforeCompact: ((summary: string) => Promise<void>) | null

  warmTodoSnapshot(): void
  getEstimatedTokens(): number
  preprocessUserMessage(text: string): Promise<string | ContentBlock[]>
  generateCompactSummary(): Promise<string>
  compactHistory(summary: string, events: EventBridge): void
  compactHistoryPartial(summary: string, keepRatio: number, events: EventBridge): void
  resolveHeartbeat(
    fullText: string,
    hitMaxOutputTokens: boolean,
    recoveryCount: number,
    intentRecoveryCount: number,
    turns: number,
    maxTurns: number,
    events: EventBridge,
  ): HeartbeatDecision
  streamOneTurn(
    turns: number,
    maxBudgetUsd: number | undefined,
    events: EventBridge,
  ): AsyncGenerator<RuntimeEvent | LlmStepResult>
}

type ExitStatus =
  | 'completed'
  | 'error'
  | 'aborted'
  | 'turn_limit'
  | 'budget_exceeded'
  | 'permission_denied'

export interface LoopUserMessage {
  role: 'user'
  content: string | ContentBlock[]
  timestamp?: number
  requestId?: string
}

export class AgentLoop {
  private host: AgentLoopHost
  private compaction = new CompactionService()

  constructor(host: AgentLoopHost) {
    this.host = host
  }

  async *run(userMessage: string | LoopUserMessage): AsyncGenerator<RuntimeEvent> {
    const {
      store, config, costs, abortController, toolExecutor, stormBreaker,
    } = this.host

    const requestStartTime = Date.now()
    costs.reset()
    const costBefore = costs.getCostUsd()
    const usageBefore = costs.getUsage()
    let exitStatus: ExitStatus = 'completed'
    // 循环是否因"自然完成"（最后一步无工具调用）而 break：
    // 恰好在第 maxTurns 步完成时，不能误判为 turn_limit 并注入"请继续"
    let naturalDone = false
    let toolErrorCount = 0
    toolExecutor.resetCounter()
    stormBreaker.reset()

    const runtimeBuffer: RuntimeEvent[] = []
    const requestId = this.host.requestId ?? `req-${Date.now()}`
    const events = new EventBridge(store, runtimeBuffer, requestId)
    toolExecutor.updateEvents(events)
    toolExecutor.resetCounter()

    const drainRuntimeBuffer = (): RuntimeEvent[] => {
      const items = [...runtimeBuffer]
      runtimeBuffer.length = 0
      return items
    }

    const injectSteer = (text: string): void => {
      store.appendMessage({
        role: 'user',
        content: text,
        timestamp: Date.now(),
        requestId,
      })
      events.userMessage(text, 'user')
      log.debug('插话已注入', { length: text.length })
    }

    const msgText = typeof userMessage === 'string'
      ? userMessage
      : (Array.isArray(userMessage.content)
          ? userMessage.content
              .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
              .map(b => b.text).join('')
          : String(userMessage.content))

    if (this.host.onBeforeSend) {
      try { await this.host.onBeforeSend(msgText) } catch { /* 钩子失败不阻断 */ }
    }

    let processedContent: string | ContentBlock[] = typeof userMessage === 'string'
      ? userMessage
      : userMessage.content

    if (typeof processedContent === 'string' && config.sessionCwd) {
      try {
        processedContent = await this.host.preprocessUserMessage(processedContent)
      } catch (err) {
        log.warn('图片预处理失败', { error: String(err) })
      }
    }

    const hasImageBlocks = Array.isArray(processedContent) &&
      processedContent.some(b => b.type === 'image')
    const originalText = typeof userMessage === 'string' ? userMessage : msgText

    if (hasImageBlocks) {
      store.setLatestPreprocessed(Array.isArray(processedContent) ? processedContent as ContentBlock[] : null)
    }

    store.appendMessage({
      role: 'user',
      content: originalText,
      timestamp: Date.now(),
      requestId,
      trigger: this.host.trigger,
      cronDescription: this.host.cronDescription,
      images: hasImageBlocks
        ? (processedContent as ContentBlock[])
            .filter(b => b.type === 'image')
            .map(b => ((b as { type: 'image'; source: ImageSource }).source.url) ?? '')
        : undefined,
    })
    events.userMessage(originalText, this.host.trigger, this.host.cronDescription)
    events.requestStarted(config.permissions.getMode(), config.provider.model ?? 'unknown')

    const sessionId = config.sessionId
    const hooks = this.host.hooks
    await hooks.emit('turn:start', { sessionId, requestId, trigger: this.host.trigger })

    this.host.warmTodoSnapshot()

    const isCraftMode = config.permissions.getMode() === 'craft'
    const maxTurns = (!config.subagent && isCraftMode) ? Infinity : (config.maxTurns ?? DEFAULT_MAX_TURNS)
    const maxBudgetUsd = config.maxBudgetUsd
    const autoCompactThreshold = config.autoCompactThreshold ?? DEFAULT_AUTO_COMPACT_THRESHOLD

    let state: TurnState = createTurnState(1)
    state = transition(state, { type: 'start' })
    state = transition(state, { type: 'append' })

    let lastCompactLevel = -1
    let lastKnownInputTokens = 0
    let maxOutputTokensRecoveryCount = 0
    let intentRecoveryCount = 0

    try {
      while (state.step < maxTurns) {
        if (abortController.signal.aborted) {
          exitStatus = 'aborted'
          break
        }

        state = transition(state, { type: 'stepStart' })
        const turns = state.step

        await hooks.emit('step:start', { sessionId, requestId, turn: state.turn, step: turns })

        // Step 边界消费插话：当前 LLM 请求结束后立即注入，而不是等整个 run 结束
        const steerText = this.host.pollSteer()
        if (steerText && steerText.trim()) {
          injectSteer(steerText)
        }

        log.debug(`第 ${turns} 轮开始`, {
          messageCount: store.getMessageCount(),
          estimatedTokens: this.host.getEstimatedTokens(),
          lastKnownInputTokens,
          maxTurns: (!config.subagent && isCraftMode) ? 'unlimited' : maxTurns,
          subagent: !!config.subagent,
        })

        // 成本预算检查
        if (maxBudgetUsd !== undefined) {
          const spent = costs.getCostUsd()
          if (spent >= maxBudgetUsd) {
            events.budgetExceeded(spent, maxBudgetUsd)
            exitStatus = 'budget_exceeded'
            for (const ev of drainRuntimeBuffer()) yield ev
            break
          } else if (spent >= maxBudgetUsd * BUDGET_WARN_RATIO) {
            events.budgetWarn(spent, maxBudgetUsd, spent / maxBudgetUsd)
          }
        }

        // 分级 auto-compact（CompactionService 负责决策与失败冷却）
        const tokenCount = lastKnownInputTokens > 0
          ? lastKnownInputTokens
          : this.host.getEstimatedTokens()
        const latestHasImage = store.getLatestPreprocessed() !== null

        const decision = this.compaction.decide(
          tokenCount,
          autoCompactThreshold,
          latestHasImage,
          lastCompactLevel,
        )

        if (decision) {
          const level = decision.level
          log.info(`auto-compact 触发: ${level.name}（tokens: ${tokenCount}, 阈值: ${Math.round(autoCompactThreshold * level.ratio)}）`)
          events.compactStart()
          for (const ev of drainRuntimeBuffer()) yield ev

          try {
            const summary = await this.host.generateCompactSummary()
            if (this.host.onBeforeCompact) {
              try {
                await this.host.onBeforeCompact(summary)
              } catch (err) {
                // 归档失败不阻断压缩：否则归档持续失败会永久阻塞上下文回收，
                // 会话涨到绝对上限。但必须可见——压缩将遮蔽旧历史，归档缺失
                // 意味着该段历史不可从归档还原。
                log.warn('压缩前归档失败，该段压缩历史将无法从归档还原', { error: String(err) })
                events.error(`压缩前归档失败: ${String(err)}`, true)
              }
            }

            if (level.keepRecent === 0) {
              this.host.compactHistory(summary, events)
            } else {
              this.host.compactHistoryPartial(summary, level.keepRecent, events)
            }

            lastCompactLevel = decision.index
            lastKnownInputTokens = 0
            this.compaction.recordSuccess()
            events.compactDone(summary)
          } catch (err) {
            this.compaction.recordFailure()
            log.warn('auto-compact 失败，进入冷却', {
              error: String(err),
              cooldownMs: this.compaction.cooldownRemainingMs,
            })
            events.error(`上下文压缩失败: ${String(err)}`, true)
          }
          for (const ev of drainRuntimeBuffer()) yield ev
        }

        let fullText = ''
        let thinkingText = ''
        let thinkingSignature: string | undefined
        const toolCalls: Array<{ id: string; name: string; input: unknown }> = []
        let hitMaxOutputTokens = false
        let llmError = false

        state = transition(state, { type: 'request' })

        const model = config.provider.model ?? 'unknown'
        const providerName = config.provider.name ?? 'unknown'
        // 同步计价模型：FallbackProvider 切换后 provider.model 指向当前模型，
        // 不同步会导致费用/预算按旧模型价格计算
        costs.setModel(model)
        const usageAtRequestStart = costs.getUsage()
        const costAtRequestStart = costs.getCostUsd()
        await hooks.emit('request:start', {
          sessionId, requestId, model, provider: providerName,
        })

        // streamOneTurn 只 yield 最终结果（__llm_result__），流式 delta 写入事件缓冲。
        // 这里用 tick 竞争在流式期间周期排空缓冲——否则 text_delta 会堆积到
        // 整轮 LLM 响应结束后一次性 flush，退化为"批量伪流式"，UI 无打字机效果
        const streamIterator = this.host.streamOneTurn(turns, maxBudgetUsd, events)[Symbol.asyncIterator]()
        let pendingNext: Promise<IteratorResult<RuntimeEvent | LlmStepResult>> = streamIterator.next()
        while (true) {
          let tickTimer: ReturnType<typeof setTimeout> | undefined
          const raced = await Promise.race([
            pendingNext.then(result => ({ kind: 'next' as const, result })),
            new Promise<{ kind: 'tick' }>(resolve => { tickTimer = setTimeout(() => resolve({ kind: 'tick' }), STREAM_DRAIN_TICK_MS) }),
          ])
          if (tickTimer) clearTimeout(tickTimer)

          if (raced.kind === 'tick') {
            for (const ev of drainRuntimeBuffer()) yield ev
            continue
          }
          if (raced.result.done) break
          const ev = raced.result.value
          pendingNext = streamIterator.next()

          if ('type' in ev && ev.type === '__llm_result__') {
            fullText = ev.fullText
            thinkingText = ev.thinkingText
            thinkingSignature = ev.thinkingSignature
            toolCalls.push(...ev.toolCalls)
            hitMaxOutputTokens = ev.hitMaxOutputTokens
            const apiInputTokens = costs.getUsage().inputTokens
            if (apiInputTokens > 0) lastKnownInputTokens = apiInputTokens
          } else if (ev.type === 'error') {
            yield ev
            exitStatus = 'error'
            llmError = true
          } else if (ev.type === 'interrupted') {
            yield ev
            exitStatus = 'error'
            llmError = true
          } else if (ev.type === 'usage') {
            if (ev.inputTokens > 0) lastKnownInputTokens = ev.inputTokens
            yield ev
          } else if (ev.type === 'budget_exceeded') {
            exitStatus = 'budget_exceeded'
            yield ev
            break
          }
        }
        // 结束后仍需排空缓冲：从中识别 error/中断/预算事件，否则 finally 会把失败请求记为 ok
        for (const ev of drainRuntimeBuffer()) {
          if (ev.type === 'error' || ev.type === 'interrupted') {
            exitStatus = 'error'
            llmError = true
          } else if (ev.type === 'budget_exceeded') {
            exitStatus = 'budget_exceeded'
          } else if (ev.type === 'usage' && ev.inputTokens > 0) {
            lastKnownInputTokens = ev.inputTokens
          }
          yield ev
        }

        const usageAfterRequest = costs.getUsage()
        await hooks.emit('request:end', {
          sessionId,
          requestId,
          model,
          provider: providerName,
          inputTokens: usageAfterRequest.inputTokens - usageAtRequestStart.inputTokens,
          outputTokens: usageAfterRequest.outputTokens - usageAtRequestStart.outputTokens,
          costUsd: costs.getCostUsd() - costAtRequestStart,
        })

        if (llmError || exitStatus === 'budget_exceeded') {
          await hooks.emit('step:end', {
            sessionId, requestId, turn: state.turn, step: turns,
            outcome: llmError ? 'failed' : 'aborted',
          })
          break
        }

        // 先写 assistant 消息，再执行工具，保证消息顺序合法
        const cleanText = fullText
          .replace(HEARTBEAT_DONE, '')
          .replace(HEARTBEAT_CONTINUE, '')
          .trim()

        if (cleanText || thinkingText || toolCalls.length > 0) {
          const assistantMsg: ChatMessage = {
            role: 'assistant',
            content: cleanText || null,
            thinking: thinkingText || undefined,
            thinkingSignature: thinkingSignature || undefined,
            tool_calls: toolCalls.length > 0
              ? toolCalls.map(tc => ({ id: tc.id, name: tc.name, input: tc.input }))
              : undefined,
            timestamp: Date.now(),
            requestId,
          }
          store.appendMessage(assistantMsg)
          modelLog.write('[agent-loop] 写入 assistant ChatMessage', {
            textLen: cleanText.length,
            thinkingLen: thinkingText.length,
            toolCount: toolCalls.length,
          })
        }

        events.assistantMessage(
          cleanText,
          thinkingText || undefined,
          toolCalls.length > 0 ? toolCalls.length : undefined,
        )

        if (!cleanText && !thinkingText && toolCalls.length === 0) {
          modelLog.write('[agent-loop] 跳过写入（无内容）', {
            fullTextLen: fullText.length,
            thinkingLen: thinkingText.length,
          })
        }

        if (hasImageBlocks && turns === 1) {
          store.setLatestPreprocessed(null)
        }

        if (toolCalls.length > 0) {
          state = transition(state, { type: 'batch' })
          state = transition(state, { type: 'act' })
          toolErrorCount += yield* this.executeTools(toolCalls, requestId, events, drainRuntimeBuffer)
        }

        state = transition(state, { type: 'end' })

        if (toolCalls.length === 0) {
          // 请求级 steer 可能刚中断了本次 LLM 调用：立即注入并继续，而不是结束 run
          const steerAfterRequest = this.host.pollSteer()
          if (steerAfterRequest && steerAfterRequest.trim()) {
            injectSteer(steerAfterRequest)
            await hooks.emit('step:end', {
              sessionId, requestId, turn: state.turn, step: turns, outcome: 'continue',
            })
            state = transition(state, { type: 'continue' })
            continue
          }

          const heartbeat = this.host.resolveHeartbeat(
            fullText,
            hitMaxOutputTokens,
            maxOutputTokensRecoveryCount,
            intentRecoveryCount,
            turns,
            maxTurns,
            events,
          )
          maxOutputTokensRecoveryCount = heartbeat.newRecoveryCount
          intentRecoveryCount = heartbeat.newIntentRecoveryCount
          for (const ev of drainRuntimeBuffer()) yield ev
          if (heartbeat.action === 'continue') {
            await hooks.emit('step:end', {
              sessionId, requestId, turn: state.turn, step: turns, outcome: 'continue',
            })
            state = transition(state, { type: 'continue' })
            continue
          }
          await hooks.emit('step:end', {
            sessionId, requestId, turn: state.turn, step: turns, outcome: 'done',
          })
          naturalDone = true
          break
        }

        await hooks.emit('step:end', {
          sessionId,
          requestId,
          turn: state.turn,
          step: turns,
          outcome: abortController.signal.aborted ? 'aborted' : 'continue',
        })
        state = transition(state, { type: 'continue' })
        if (abortController.signal.aborted) break
      }

      // 仅当循环因步数耗尽退出（而非自然完成/中止/预算耗尽）才判 turn_limit。
      // 旧条件 `state.step >= maxTurns` 会把恰好在最后一步自然完成的任务误判为 turn_limit，
      // 进而触发上层自动续跑，形成无意义的额外 LLM 消耗。
      if (exitStatus === 'completed' && !naturalDone && state.step >= maxTurns) {
        exitStatus = 'turn_limit'
        events.turnLimit(state.step, maxTurns)
        events.interrupted('turn_limit', `已达到最大执行轮次 ${maxTurns}，任务可能未完成。发送"继续"可恢复执行。`)
        for (const ev of drainRuntimeBuffer()) yield ev
        const turnLimitMsg = `[系统提示] 任务因达到最大轮次限制（${maxTurns} 轮）而中断，尚未完成。请继续执行剩余工作。`
        store.appendMessage({ role: 'user', content: turnLimitMsg, timestamp: Date.now(), requestId })
        events.userMessage(turnLimitMsg, 'user')
      }

      if (abortController.signal.aborted) {
        exitStatus = 'aborted'
        events.interrupted('user_abort', '任务已被中止。发送"继续"可恢复执行。')
        for (const ev of drainRuntimeBuffer()) yield ev
        const abortMsg = '[系统提示] 任务被用户中止。如需继续，请发送指令。'
        store.appendMessage({ role: 'user', content: abortMsg, timestamp: Date.now(), requestId })
        events.userMessage(abortMsg, 'user')
      }
    } catch (err) {
      exitStatus = 'error'
      events.error(`消息处理失败: ${String(err)}`)
      for (const ev of drainRuntimeBuffer()) yield ev
    } finally {
      state = finishTurn(state, outcomeOf(exitStatus), exitStatus)
      const usageAfter = costs.getUsage()
      const statusMap: Record<ExitStatus, string> = {
        completed: 'ok',
        permission_denied: 'err',
        turn_limit: 'turn',
        budget_exceeded: 'budget',
        aborted: 'abort',
        error: 'err',
      }
      const status = statusMap[exitStatus]
      const inputDelta = usageAfter.inputTokens - usageBefore.inputTokens
      const outputDelta = usageAfter.outputTokens - usageBefore.outputTokens
      const costDelta = costs.getCostUsd() - costBefore
      const toolCallsTotal = toolExecutor.getTotalToolCalls()
      const durationMs = Date.now() - requestStartTime

      this.host.recordGoalRound(costDelta, status)

      events.requestEnded(
        status,
        state.step,
        toolCallsTotal,
        durationMs,
        inputDelta,
        outputDelta,
        costDelta,
      )

      this.host.usageStore.record({
        ts: new Date().toISOString(),
        sessionId,
        requestId,
        model: config.provider.model ?? 'unknown',
        provider: config.provider.name ?? 'unknown',
        inputTokens: inputDelta,
        outputTokens: outputDelta,
        cacheReadTokens: usageAfter.cacheReadTokens - usageBefore.cacheReadTokens,
        cacheWriteTokens: usageAfter.cacheWriteTokens - usageBefore.cacheWriteTokens,
        costUsd: costDelta,
        turns: state.step,
        toolCalls: toolCallsTotal,
        durationMs,
        status,
      })

      const outcome = outcomeOf(exitStatus)
      const evaluation = evaluateExperience({
        status,
        outcome,
        turns: state.step,
        toolErrors: toolErrorCount,
      })
      this.host.experienceStore.record({
        ts: new Date().toISOString(),
        sessionId,
        requestId,
        model: config.provider.model ?? 'unknown',
        provider: config.provider.name ?? 'unknown',
        status,
        outcome,
        turns: state.step,
        toolCalls: toolCallsTotal,
        toolErrors: toolErrorCount,
        inputTokens: inputDelta,
        outputTokens: outputDelta,
        costUsd: costDelta,
        durationMs,
        failureCategory: classifyFailure(status, toolErrorCount),
        ...evaluation,
      })

      await hooks.emit('turn:end', {
        sessionId,
        requestId,
        outcome,
        status,
        turns: state.step,
        toolCalls: toolCallsTotal,
        durationMs,
        costUsd: costDelta,
      })

      if (this.host.onAfterSend) {
        try { this.host.onAfterSend() } catch { /* 钩子失败不阻断 */ }
      }
      events.done()
      for (const ev of drainRuntimeBuffer()) yield ev
    }
  }

  private async *executeTools(
    toolCalls: Array<{ id: string; name: string; input: unknown }>,
    requestId: string,
    events: EventBridge,
    drainRuntimeBuffer: () => RuntimeEvent[],
  ): AsyncGenerator<RuntimeEvent, number> {
    this.host.toolPipeline.reset()
    const toolStep = captureToolStep(this.host.registry)
    const sessionId = this.host.config.sessionId
    const hooks = this.host.hooks
    const hookTasks: Promise<void>[] = []
    const toolStartedAt = new Map<string, number>()
    let toolErrors = 0

    for (const call of toolCalls) {
      toolStartedAt.set(call.id, Date.now())
      hookTasks.push(hooks.emit('tool:start', {
        sessionId, requestId, toolId: call.id, toolName: call.name, input: call.input,
      }))
    }

    const iterator = this.host.toolPipeline.execute(toolCalls, toolStep, {
      signal: this.host.abortController.signal,
      requestId,
      onResult: (toolResult) => {
        if (toolResult.status !== 'ok') toolErrors++
        const startedAt = toolStartedAt.get(toolResult.call.id)
        hookTasks.push(hooks.emit('tool:end', {
          sessionId,
          requestId,
          toolId: toolResult.call.id,
          toolName: toolResult.call.name,
          status: toolResult.status,
          durationMs: startedAt === undefined ? undefined : Date.now() - startedAt,
          errorSummary: toolResult.errorSummary,
        }))
        if (toolResult.synthetic) {
          events.toolStart(toolResult.call.id, toolResult.call.name, toolResult.call.input, `工具 ${toolResult.call.name}`)
          events.toolEnd(toolResult.call.id, toolResult.call.name, {
            type: 'error',
            message: toolResult.errorSummary ?? '工具调用失败',
          })
          events.toolResult(
            toolResult.call.id,
            toolResult.call.name,
            0,
            toolResult.status === 'abort' ? 'abort' : 'err',
            undefined,
            toolResult.errorSummary,
          )
        }
        if (toolResult.block.type === 'tool_result') {
          this.host.store.appendMessage({
            role: 'tool',
            tool_call_id: toolResult.call.id,
            name: toolResult.call.name,
            content: toolResult.block.content,
            is_error: toolResult.block.is_error === true,
            timestamp: Date.now(),
            requestId,
          })
        }
      },
    })[Symbol.asyncIterator]()

    let pendingNext = iterator.next()
    while (true) {
      const raced = await Promise.race([
        pendingNext.then(result => ({ kind: 'next' as const, result })),
        new Promise<{ kind: 'tick' }>(resolve => setTimeout(() => resolve({ kind: 'tick' }), 100)),
      ])

      if (raced.kind === 'tick') {
        for (const ev of drainRuntimeBuffer()) yield ev
        continue
      }
      if (raced.result.done) break
      for (const ev of drainRuntimeBuffer()) yield ev
      pendingNext = iterator.next()
    }

    for (const ev of drainRuntimeBuffer()) yield ev
    await Promise.all(hookTasks)
    return toolErrors
  }
}

function outcomeOf(status: ExitStatus): TurnOutcome {
  switch (status) {
    case 'completed': return 'done'
    case 'aborted':
    case 'budget_exceeded': return 'aborted'
    case 'turn_limit':
    case 'permission_denied': return 'blocked'
    case 'error': return 'failed'
  }
}
