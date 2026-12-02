// 运行契约 —— 运行机制先行的核心类型
//
// 这些类型只依赖 core 的既有类型，不依赖 QueryEngine / SessionManager / 具体入口。
// M0 先定义契约；M1/M2 由 RequestRuntime / ToolPipeline 实现。

import type { ChatMessage, ContentBlock, ToolCall } from '../core/ConversationStore.js'
import type { ToolDef } from '../core/Tool.js'
import type { TokenUsage } from '../core/CostTracker.js'
import type { LlmError } from '../core/LlmError.js'
import type { MediaAttachment } from '../core/MediaProcessor.js'
import type { StreamChunk } from '../core/providers/types.js'

// ── Turn / Step ──────────────────────────────────────────────

export type TurnPhase =
  | 'created'
  | 'starting'
  | 'appending'
  | 'stepStarting'
  | 'requesting'
  | 'batching'
  | 'acting'
  | 'ending'
  | 'continuing'
  | 'finishing'
  | 'finished'
  | 'aborting'
  | 'steering'

export type TurnOutcome = 'done' | 'failed' | 'aborted' | 'blocked'
export type StepOutcome = 'continue' | 'done' | 'failed' | 'aborted' | 'blocked'

export interface TurnState {
  turn: number
  step: number
  phase: TurnPhase
  outcome?: TurnOutcome
  reason?: string
}

export type TurnAction =
  | { type: 'start' }
  | { type: 'append' }
  | { type: 'stepStart' }
  | { type: 'request' }
  | { type: 'batch' }
  | { type: 'act' }
  | { type: 'end' }
  | { type: 'continue' }
  | { type: 'finish'; outcome: TurnOutcome; reason?: string }
  | { type: 'abort'; reason?: string }
  | { type: 'steer' }

// ── Inbox ───────────────────────────────────────────────────
// 注意：以下为队列的目标语义。当前实现中 AgentLoop 仅消费 steer
//（Step 边界 pollSteer），submit/notify/inject 由宿主层消费，
// 详见 runtime/inbox/inbox.ts 头部的"当前消费点"说明。

export type InboxItemKind = 'user' | 'system' | 'steer' | 'notify' | 'inject'

export interface InboxItem {
  id: string
  kind: InboxItemKind
  content: string | ContentBlock[]
  attachments?: MediaAttachment[]
  source?: {
    platform?: string
    chatId?: string
    cron?: string
  }
  createdAt: number
}

export type InboxTarget = 'next-turn' | 'next-step' | 'notify' | 'inject'

// ── LLM 请求 ─────────────────────────────────────────────────

export interface LlmRequest {
  messages: ChatMessage[]
  tools: ToolDef[]
  systemPrompt: string[]
  maxTokens: number
  signal: AbortSignal
  requestId: string
}

export type LlmFinishReason = 'stop' | 'max_tokens' | 'tool_use' | 'error' | 'aborted'

export interface LlmResult {
  fullText: string
  thinkingText: string
  thinkingSignature?: string
  toolCalls: ToolCall[]
  usage: TokenUsage
  finishReason: LlmFinishReason
  error?: LlmError
}

/** RequestRuntime 的流式输出：原始 chunk 或最终结果 */
export type RequestStreamItem =
  | { type: 'chunk'; chunk: StreamChunk }
  | { type: 'result'; result: LlmResult }

// ── Tool ─────────────────────────────────────────────────────

/** 一个模型步骤声明的工具定义快照；本批只执行快照中的工具 */
export interface ToolStep {
  names: readonly string[]
  definitions: ReadonlyMap<string, ToolDef>
}

export type ToolStatus = 'ok' | 'err' | 'timeout' | 'abort' | 'denied'

export interface ToolPipelineResult {
  call: ToolCall
  block: ContentBlock
  status: ToolStatus
  outputPreview?: string
  errorSummary?: string
  durationMs?: number
  /** 由 Pipeline 合成（未知工具/重复/中止），非 ToolExecutor 产出 */
  synthetic?: boolean
}
