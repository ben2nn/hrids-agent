// 异步测试辅助：事件收集与条件等待
import type { RuntimeEvent } from '../../src/core/RuntimeEvent.js'

/** 消费异步生成器并收集全部 RuntimeEvent */
export async function collectEvents(
  gen: AsyncGenerator<RuntimeEvent>,
): Promise<RuntimeEvent[]> {
  const events: RuntimeEvent[] = []
  for await (const event of gen) events.push(event)
  return events
}

export function eventTypes(events: RuntimeEvent[]): string[] {
  return events.map(e => e.type)
}

export function findEvent<T extends RuntimeEvent['type']>(
  events: RuntimeEvent[],
  type: T,
): Extract<RuntimeEvent, { type: T }> | undefined {
  return events.find((e): e is Extract<RuntimeEvent, { type: T }> => e.type === type)
}

export function filterEvents<T extends RuntimeEvent['type']>(
  events: RuntimeEvent[],
  type: T,
): Array<Extract<RuntimeEvent, { type: T }>> {
  return events.filter((e): e is Extract<RuntimeEvent, { type: T }> => e.type === type)
}

export interface WaitForOptions {
  timeoutMs?: number
  intervalMs?: number
  description?: string
}

/** 轮询等待条件成立；超时抛出带诊断信息的错误 */
export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  opts: WaitForOptions = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 3000
  const intervalMs = opts.intervalMs ?? 20
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await condition()) return
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  throw new Error(`waitFor 超时（${timeoutMs}ms）: ${opts.description ?? '条件未满足'}`)
}
