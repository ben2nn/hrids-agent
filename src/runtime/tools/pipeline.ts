// ToolPipeline —— 一个 Step 内的工具批执行
//
// 复用 ToolExecutor 的单工具三阶段（校验/权限/执行/后处理）与 ToolScheduler 的
// parallelSafe 分批；本模块负责：
//   - 按 ToolStep 快照解析工具（快照外工具直接报错）
//   - 同一 Turn 内 toolCall.id 去重
//   - 并行批次并发、串行批次顺序
//   - 每个结果通过 onResult 立即回调（供调用方即时落盘）

import type { ToolCall, ContentBlock } from '../../core/ConversationStore.js'
import type { ToolExecutor } from '../../core/ToolExecutor.js'
import { partitionToolCalls } from '../../core/ToolScheduler.js'
import type { ToolPipelineResult, ToolStep } from '../contracts.js'

export interface ToolPipelineContext {
  signal: AbortSignal
  requestId: string
  /** 每个结果完成时立即回调（用于即时落盘/事件） */
  onResult?: (result: ToolPipelineResult) => void
}

export class ToolPipeline {
  private executedIds = new Set<string>()

  constructor(private executor: ToolExecutor) {}

  /** 新一轮请求开始时清空去重状态 */
  reset(): void {
    this.executedIds.clear()
  }

  async *execute(
    calls: ToolCall[],
    step: ToolStep,
    ctx: ToolPipelineContext,
  ): AsyncGenerator<ToolPipelineResult> {
    const ordered: Array<ToolPipelineResult | undefined> = new Array(calls.length)
    const indexById = new Map<string, number>()
    const unique: ToolCall[] = []
    let flushIndex = 0

    // 结果按“原始调用顺序”回调给调用方（落盘顺序必须与 tool_calls 一致）；
    // 并行批次可以乱序完成，但只有前缀连续时就 flush。
    const flushOrdered = (): void => {
      while (ordered[flushIndex]) {
        ctx.onResult?.(ordered[flushIndex]!)
        flushIndex++
      }
    }

    for (let index = 0; index < calls.length; index++) {
      const call = calls[index]
      if (this.executedIds.has(call.id)) {
        ordered[index] = errorResult(call, `重复的工具调用（id=${call.id}），已忽略`)
        continue
      }
      this.executedIds.add(call.id)
      indexById.set(call.id, index)
      unique.push(call)
    }
    flushOrdered()

    const batches = partitionToolCalls(unique, [...step.definitions.values()])

    for (const batch of batches) {
      if (ctx.signal.aborted) {
        for (const call of batch.calls) {
          const aborted = errorResult(call, '任务已被中止', 'abort')
          const index = indexById.get(call.id)
          if (index !== undefined) ordered[index] = aborted
        }
        flushOrdered()
        continue
      }

      if (batch.parallel) {
        const pending = new Map<number, Promise<ToolPipelineResult>>()
        batch.calls.forEach((call, callIndex) => {
          pending.set(callIndex, this.runOne(call, step, ctx))
        })

        // 完成顺序可以乱序，但 onResult 只按原始调用顺序 flush
        while (pending.size > 0) {
          const settled = await Promise.race(
            [...pending.entries()].map(async ([callIndex, promise]) => ({ callIndex, result: await promise })),
          )
          pending.delete(settled.callIndex)
          const index = indexById.get(settled.result.call.id)
          if (index !== undefined) ordered[index] = settled.result
          flushOrdered()
        }
      } else {
        for (const call of batch.calls) {
          if (ctx.signal.aborted) {
            const aborted = errorResult(call, '任务已被中止', 'abort')
            const index = indexById.get(call.id)
            if (index !== undefined) ordered[index] = aborted
            flushOrdered()
            continue
          }
          const result = await this.runOne(call, step, ctx)
          const index = indexById.get(call.id)
          if (index !== undefined) ordered[index] = result
          flushOrdered()
        }
      }
    }

    flushOrdered()

    // 按原始调用顺序输出
    for (const result of ordered) {
      if (result) yield result
    }
  }

  private async runOne(
    call: ToolCall,
    step: ToolStep,
    ctx: ToolPipelineContext,
  ): Promise<ToolPipelineResult> {
    if (ctx.signal.aborted) {
      return errorResult(call, '任务已被中止', 'abort')
    }

    if (!step.definitions.has(call.name)) {
      return errorResult(call, `工具 "${call.name}" 不在本步骤的工具快照中（可能已被移除或尚未启用）`)
    }

    const result = await this.executor.execute(call)
    return {
      call,
      block: result.block,
      status: result.status,
      outputPreview: result.outputPreview,
      errorSummary: result.errorSummary,
      durationMs: result.durationMs,
    }
  }
}

function errorResult(call: ToolCall, message: string, status: ToolPipelineResult['status'] = 'err'): ToolPipelineResult {
  const block: ContentBlock = {
    type: 'tool_result',
    tool_use_id: call.id,
    content: message,
    is_error: true,
  }
  return {
    call,
    block,
    status,
    errorSummary: message,
    synthetic: true,
  }
}
