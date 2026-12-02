// fork / undo 子命令 —— 会话 lineage
import { forkSession, undoSession } from '../../runtime/events/lineage.js'
import { isValidSessionId } from '../../core/SessionStore.js'

export async function runForkCommand(sessionId: string, opts: { newSessionId?: string } = {}): Promise<void> {
  try {
    const result = forkSession(sessionId, opts)
    console.log(`已从 ${result.sourceSessionId} fork 出新会话 ${result.newSessionId}（${result.messageCount} 条消息）`)
    console.log(`恢复会话: hrids-agent chat --resume ${result.newSessionId}`)
  } catch (err) {
    console.error(`fork 失败: ${String(err)}`)
    process.exitCode = 1
  }
}

export async function runUndoCommand(sessionId: string, keep: number): Promise<void> {
  try {
    const result = undoSession(sessionId, keep)
    console.log(`已回退 ${sessionId}：移除 ${result.removed} 条消息，保留 ${result.remaining} 条（原事件仍在 session.jsonl 中，可回放）`)
  } catch (err) {
    console.error(`undo 失败: ${String(err)}`)
    process.exitCode = 1
  }
}

export function assertSessionId(sessionId: string): void {
  if (!isValidSessionId(sessionId)) {
    console.error(`非法会话 ID: ${sessionId}`)
    process.exit(1)
  }
}
