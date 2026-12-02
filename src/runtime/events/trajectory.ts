// 轨迹导出 —— 将 session.jsonl 事实源转换为可查询/可评测的结构
import { join } from 'path'
import { getConfigDir } from '../../core/Config.js'
import { isValidSessionId } from '../../core/SessionStore.js'
import type { ChatMessage } from '../../core/ConversationStore.js'
import { SessionLog, type SessionEvent } from './session-log.js'

export interface TrajectoryExport {
  sessionId: string
  eventCount: number
  messages: ChatMessage[]
  events: readonly SessionEvent[]
}

export const TRAJECTORY_SCHEMA = 'hrids-trajectory/v1'

/** 评测/回归用导出格式：稳定 schema + 消息 + 事件 */
export interface EvaluationRecord {
  schema: typeof TRAJECTORY_SCHEMA
  sessionId: string
  eventCount: number
  messageCount: number
  messages: ChatMessage[]
  events: readonly SessionEvent[]
}

export function toEvaluationRecord(trajectory: TrajectoryExport): EvaluationRecord {
  return {
    schema: TRAJECTORY_SCHEMA,
    sessionId: trajectory.sessionId,
    eventCount: trajectory.eventCount,
    messageCount: trajectory.messages.length,
    messages: trajectory.messages,
    events: trajectory.events,
  }
}

export function loadTrajectoryFromDir(sessionDir: string, sessionId = ''): TrajectoryExport | null {
  const log = new SessionLog()
  if (!log.load(sessionDir)) return null
  return {
    sessionId,
    eventCount: log.getEventCount(),
    messages: log.deriveMessages(),
    events: log.getEvents(),
  }
}

export function loadTrajectory(sessionId: string): TrajectoryExport | null {
  if (!isValidSessionId(sessionId)) return null
  return loadTrajectoryFromDir(join(getConfigDir(), 'sessions', sessionId), sessionId)
}
