// trajectory 子命令 —— 导出会话轨迹（session.jsonl 事实源）
import { listSessions } from '../../core/SessionStore.js'
import { loadTrajectory, toEvaluationRecord } from '../../runtime/events/trajectory.js'

export interface TrajectoryCommandOpts {
  sessionId?: string
  limit?: number
  json?: boolean
}

export async function runTrajectoryCommand(opts: TrajectoryCommandOpts = {}): Promise<void> {
  const sessionId = opts.sessionId ?? listSessions()[0]?.id
  if (!sessionId) {
    console.log('没有可导出的会话。')
    return
  }

  const trajectory = loadTrajectory(sessionId)
  if (!trajectory) {
    console.error(`会话不存在或没有 session.jsonl: ${sessionId}`)
    process.exitCode = 1
    return
  }

  const limit = opts.limit ?? 20
  const events = trajectory.events.slice(-limit)

  if (opts.json) {
    console.log(JSON.stringify(toEvaluationRecord(trajectory), null, 2))
    return
  }

  console.log(`会话 ${sessionId}`)
  console.log(`  事件: ${trajectory.eventCount}  消息: ${trajectory.messages.length}`)
  console.log(`  最近 ${events.length} 个事件:`)
  for (const event of events) {
    const type = event.type
    const op = event.surfaceOp ? ` [${event.surfaceOp}]` : ''
    const summary = event.type === 'user_message'
      ? String(event.message.content ?? '').slice(0, 80)
      : event.type === 'assistant_message'
        ? String(event.message.content ?? '').slice(0, 80)
        : event.type === 'system_message'
          ? String(event.message.content ?? '').slice(0, 80)
          : event.type === 'tool_result'
            ? String(event.message.name ?? '')
            : event.type === 'compaction'
              ? String(event.summary ?? '').slice(0, 80)
              : ''
    console.log(`  #${event.seq} ${type}${op}${summary ? `  ${summary}` : ''}`)
  }
}
