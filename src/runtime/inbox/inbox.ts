// Inbox —— 运行期输入队列
//
// 替代当前 QueryEngine 的 running 布尔量与 SessionManager 的 busy 拒绝逻辑。
// 语义对齐 Kimi Code / DeepSeek Harness：
//   - submit: 正常回合输入，空闲时立即调度，回合中排队
//   - steer:  插话，进入当前回合的下一 Step
//   - notify: 通知，不打断当前回合；到达 continuing 时结束当前回合并开新回合
//   - inject: 只加入模型上下文，不唤醒调度
//   - claim:  纯删除并返回（领取 ≠ 提交）
//
// ── 当前消费点（实现状态）────────────────────────────────────────
// AgentLoop 只直接消费 steer：Step 边界经 AgentLoopHost.pollSteer 领取
//（子智能体场景同时领取 inject），steer 提交时经 steerHandler 中断在途 LLM 请求。
// 其余队列由宿主实现消费：
//   - submit（next-turn）：Gateway SessionManager 的消息泵（busy 时入队、空闲时 pump）；
//     CLI 模式无排队（并发 run 由 QueryEngine.running 保护直接拒绝）
//   - notify：SessionManager 的子任务完成通知（仅父会话空闲时 pump，
//     即"不打断当前回合"）；AgentLoop 不消费 notify
//   - inject（父引擎场景）：暂无消费点，仅子智能体经 steerPoller 领取
// claim 是删除性读取：宿主与 Loop 不会重复消费同一条目。

import type { InboxItem, InboxTarget } from '../contracts.js'

export class Inbox {
  private nextTurnQueue: InboxItem[] = []
  private nextStepQueue: InboxItem[] = []
  private notifyQueue: InboxItem[] = []
  private injectQueue: InboxItem[] = []
  private held = true
  private steerHandler: (() => void) | null = null

  /** 当前是否暂停调度（恢复会话时先注入历史/提醒，再统一开始） */
  get isHeld(): boolean {
    return this.held
  }

  /** 注册 steer 通知（Loop 可据此中断当前请求） */
  setSteerHandler(handler: (() => void) | null): void {
    this.steerHandler = handler
  }

  releaseHold(): void {
    this.held = false
  }

  hold(): void {
    this.held = true
  }

  /** 正常提交；空闲时释放调度 */
  submit(item: InboxItem): void {
    this.nextTurnQueue.push(item)
    this.held = false
  }

  /** 插话；进入下一 Step，并通知 Loop 尝试中断当前请求 */
  steer(item: InboxItem): void {
    this.nextStepQueue.push(item)
    this.held = false
    this.steerHandler?.()
  }

  /** 通知；不打断当前回合，到达 continuing 时结束当前回合并开新回合 */
  notify(item: InboxItem): void {
    this.notifyQueue.push(item)
    this.held = false
  }

  /** 注入上下文；不唤醒调度 */
  inject(item: InboxItem): void {
    this.injectQueue.push(item)
  }

  /** 领取指定队列的全部/首条（纯删除） */
  claim(target: InboxTarget, all = true): InboxItem[] {
    const queue = this.queueOf(target)
    if (!queue) return []
    return all ? queue.splice(0, queue.length) : queue.splice(0, 1)
  }

  peek(target: InboxTarget): number {
    return this.queueOf(target)?.length ?? 0
  }

  /** 移除未消费的排队项 */
  cancel(id: string): boolean {
    for (const queue of this.allQueues()) {
      const idx = queue.findIndex(item => item.id === id)
      if (idx >= 0) {
        queue.splice(idx, 1)
        return true
      }
    }
    return false
  }

  /** 中止：默认清空待处理输入；keepInbox 保留队列 */
  abort(_reason?: string, keepInbox = false): InboxItem[] {
    const dropped = keepInbox ? [] : this.allQueues().flatMap(q => q.splice(0, q.length))
    this.held = true
    return dropped
  }

  reset(): void {
    for (const queue of this.allQueues()) queue.length = 0
    this.held = true
    this.steerHandler = null
  }

  private allQueues(): InboxItem[][] {
    return [this.nextTurnQueue, this.nextStepQueue, this.notifyQueue, this.injectQueue]
  }

  private queueOf(target: InboxTarget): InboxItem[] | undefined {
    switch (target) {
      case 'next-turn': return this.nextTurnQueue
      case 'next-step': return this.nextStepQueue
      case 'notify': return this.notifyQueue
      case 'inject': return this.injectQueue
      default: return undefined
    }
  }
}
