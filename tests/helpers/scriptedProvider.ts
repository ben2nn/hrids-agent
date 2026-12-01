// 脚本化 LLM Provider —— 用于确定性测试 Agent 循环
//
// 设计目标：
// - 按调用轮次返回预设内容（文本 / thinking / 工具调用 / usage / 错误 / 延迟）
// - 记录每次调用的入参，便于断言上下文投影、工具列表、system prompt
// - 支持 AbortSignal，验证中止传播
import type {
  ChatMessage,
  LLMProvider,
  ModelType,
  StreamChunk,
} from '../../src/core/providers/types.js'
import type { ToolDef } from '../../src/core/Tool.js'

export interface ScriptedTurn {
  /** 纯文本增量 */
  text?: string
  /** thinking 增量 */
  thinking?: string
  /** 工具调用（可多个） */
  toolCalls?: Array<{ id: string; name: string; input: unknown }>
  /** usage 统计 */
  usage?: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
  }
  stopReason?: string
  /** 抛出的错误（字符串或 Error） */
  error?: string | Error
  /** 模拟空响应（不产出任何内容） */
  empty?: boolean
  /** 流式开始前延迟（ms） */
  delayMs?: number
  /** 自定义 chunk 序列，优先级高于上面的便捷字段 */
  chunks?: StreamChunk[]
}

export interface StreamCallRecord {
  messages: ChatMessage[]
  tools: ToolDef[]
  systemPrompt: string[]
  maxTokens: number
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}

export class ScriptedProvider implements LLMProvider {
  readonly name = 'scripted'
  readonly model: string
  readonly modelType: ModelType = 'llm'

  readonly calls: StreamCallRecord[] = []
  private readonly turns: ScriptedTurn[]

  constructor(turns: ScriptedTurn[], opts: { model?: string } = {}) {
    this.turns = turns
    this.model = opts.model ?? 'scripted-model'
  }

  /** 第 N 次调用使用的轮次；超出后重复最后一轮 */
  private turnFor(index: number): ScriptedTurn {
    const turn = this.turns[Math.min(index, this.turns.length - 1)]
    return turn ?? { empty: true }
  }

  async *stream(
    messages: ChatMessage[],
    tools: ToolDef[],
    systemPrompt: string[],
    maxTokens: number,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamChunk> {
    this.calls.push({
      messages: structuredClone(messages),
      tools: [...tools],
      systemPrompt: [...systemPrompt],
      maxTokens,
    })

    const turn = this.turnFor(this.calls.length - 1)
    if (turn.delayMs && turn.delayMs > 0) {
      await sleep(turn.delayMs, signal)
    }
    if (signal?.aborted) return

    if (turn.error) {
      throw turn.error instanceof Error ? turn.error : new Error(turn.error)
    }

    if (turn.chunks) {
      for (const chunk of turn.chunks) {
        if (signal?.aborted) return
        yield chunk
      }
      return
    }

    if (turn.empty) {
      yield { type: 'done' }
      return
    }

    if (turn.thinking) {
      yield { type: 'thinking_delta', delta: turn.thinking }
    }
    if (turn.text) {
      yield { type: 'text_delta', delta: turn.text }
    }
    for (const toolCall of turn.toolCalls ?? []) {
      if (signal?.aborted) return
      yield { type: 'tool_call', toolCall }
    }
    if (turn.usage) {
      yield { type: 'usage', usage: turn.usage }
    }
    if (turn.stopReason) {
      yield { type: 'stop_reason', stopReason: turn.stopReason }
    }
    yield { type: 'done' }
  }
}

// ── 便捷构造 ──────────────────────────────────────────────────

export function textTurn(text: string, usage = { inputTokens: 10, outputTokens: 5 }): ScriptedTurn {
  return { text, usage }
}

export function toolTurn(
  toolCalls: Array<{ id: string; name: string; input: unknown }>,
  usage = { inputTokens: 20, outputTokens: 10 },
): ScriptedTurn {
  return { toolCalls, usage }
}

/** 一次工具调用 + 下一次文本回复的常见两轮脚本 */
export function toolThenText(
  toolCalls: Array<{ id: string; name: string; input: unknown }>,
  reply: string,
): ScriptedTurn[] {
  return [toolTurn(toolCalls), textTurn(reply)]
}
