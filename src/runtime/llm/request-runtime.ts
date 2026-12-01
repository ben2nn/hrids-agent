// RequestRuntime —— 一次 LLM 请求的生命周期
//
// 职责：
//   - 调用 Provider.stream，聚合 text/thinking/toolCall/usage
//   - 把 done / stop_reason 归一化为稳定 finishReason
//   - abort 时返回部分结果，不抛未捕获异常
//   - 错误包装为 LlmError
// 不负责重试：重试仍由 FallbackProvider / 后续 Agent 层处理。

import { LlmError } from '../../core/LlmError.js'
import type { LLMProvider } from '../../core/providers/types.js'
import type { TokenUsage } from '../../core/CostTracker.js'
import type {
  LlmFinishReason,
  LlmRequest,
  LlmResult,
  RequestStreamItem,
} from '../contracts.js'

const EMPTY_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
}

function addUsage(target: TokenUsage, delta: Partial<TokenUsage>): void {
  target.inputTokens += delta.inputTokens ?? 0
  target.outputTokens += delta.outputTokens ?? 0
  target.cacheReadTokens += delta.cacheReadTokens ?? 0
  target.cacheWriteTokens += delta.cacheWriteTokens ?? 0
}

export class RequestRuntime {
  constructor(private provider: LLMProvider) {}

  setProvider(provider: LLMProvider): void {
    this.provider = provider
  }

  async *stream(request: LlmRequest): AsyncGenerator<RequestStreamItem> {
    let fullText = ''
    let thinkingText = ''
    let thinkingSignature: string | undefined
    const toolCalls: LlmResult['toolCalls'] = []
    const usage: TokenUsage = { ...EMPTY_USAGE }
    let hitMaxOutputTokens = false

    try {
      for await (const chunk of this.provider.stream(
        request.messages as unknown as import('../../core/providers/types.js').ChatMessage[],
        request.tools,
        request.systemPrompt,
        request.maxTokens,
        request.signal,
      )) {
        if (request.signal.aborted) break

        switch (chunk.type) {
          case 'text_delta':
            fullText += chunk.delta ?? ''
            break
          case 'thinking_delta':
            thinkingText += chunk.delta ?? ''
            break
          case 'tool_call':
            if (chunk.toolCall) toolCalls.push(chunk.toolCall)
            break
          case 'usage':
            if (chunk.usage) addUsage(usage, chunk.usage)
            break
          case 'stop_reason':
            if (chunk.stopReason === 'max_tokens') hitMaxOutputTokens = true
            break
          case 'done':
            if (chunk.thinkingSignature) thinkingSignature = chunk.thinkingSignature
            break
        }

        yield { type: 'chunk', chunk }
      }

      const finishReason: LlmFinishReason = request.signal.aborted
        ? 'aborted'
        : hitMaxOutputTokens
          ? 'max_tokens'
          : toolCalls.length > 0
            ? 'tool_use'
            : 'stop'

      yield {
        type: 'result',
        result: {
          fullText,
          thinkingText,
          ...(thinkingSignature ? { thinkingSignature } : {}),
          toolCalls,
          usage,
          finishReason,
        },
      }
    } catch (err) {
      const aborted = request.signal.aborted
      const llmError = aborted ? undefined : LlmError.fromUnknown(err)
      yield {
        type: 'result',
        result: {
          fullText,
          thinkingText,
          ...(thinkingSignature ? { thinkingSignature } : {}),
          toolCalls,
          usage,
          finishReason: aborted ? 'aborted' : 'error',
          ...(llmError ? { error: llmError } : {}),
        },
      }
    }
  }
}
