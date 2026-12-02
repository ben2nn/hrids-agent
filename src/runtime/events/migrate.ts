// session.jsonl schema 迁移
//
// v1 → v2:
//   - 统一事件类型：user/assistant/tool/system → *_message / tool_result
//   - 兼容旧字段 content/role，补齐 message/seq/ts/surfaceOp
//   - 新事件带 schemaVersion: 2；无法识别的记录返回 null（由加载方跳过）

import type { ChatMessage } from '../../core/ConversationStore.js'
import type { SessionEvent, SessionMessageType, SurfaceOp } from './session-log.js'

export const SESSION_SCHEMA_VERSION = 2

const TYPE_ALIASES: Record<string, SessionMessageType> = {
  user: 'user_message',
  assistant: 'assistant_message',
  tool: 'tool_result',
  system: 'system_message',
  user_message: 'user_message',
  assistant_message: 'assistant_message',
  tool_result: 'tool_result',
  system_message: 'system_message',
}

const ROLE_BY_TYPE: Record<SessionMessageType, ChatMessage['role']> = {
  user_message: 'user',
  assistant_message: 'assistant',
  tool_result: 'tool',
  system_message: 'system',
}

export function migrateSessionEvent(raw: unknown, fallbackSeq: number): SessionEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const type = typeof record.type === 'string' ? record.type : ''
  const seq = typeof record.seq === 'number' ? record.seq : fallbackSeq
  const ts = typeof record.ts === 'number' ? record.ts : 0
  const explicitSurfaceOp = normalizeSurfaceOp(record.surfaceOp)

  if (type === 'compaction' || type === 'session_reset') {
    const messages = Array.isArray(record.messages)
      ? record.messages as ChatMessage[]
      : []
    const surfaceOp = explicitSurfaceOp ?? {
      op: 'replace' as const,
      startSeq: 0,
      endSeq: Math.max(0, seq - 1),
    }
    const base = {
      seq, ts, schemaVersion: SESSION_SCHEMA_VERSION,
      surfaceOp,
      ...(typeof record.requestId === 'string' ? { requestId: record.requestId } : {}),
      messages,
    }
    return type === 'compaction'
      ? { ...base, type, ...(typeof record.summary === 'string' ? { summary: record.summary } : {}) }
      : { ...base, type, ...(typeof record.reason === 'string' ? { reason: record.reason } : {}) }
  }

  const normalizedType = TYPE_ALIASES[type]
  if (!normalizedType) return null

  const message = normalizeMessage(record, normalizedType)
  if (!message) return null

  return {
    seq,
    ts,
    type: normalizedType,
    schemaVersion: SESSION_SCHEMA_VERSION,
    surfaceOp: explicitSurfaceOp ?? 'append',
    ...(typeof record.requestId === 'string' ? { requestId: record.requestId } : {}),
    message,
  }
}

function normalizeMessage(record: Record<string, unknown>, type: SessionMessageType): ChatMessage | null {
  if (record.message && typeof record.message === 'object') {
    return record.message as ChatMessage
  }
  if (record.content === undefined && record.role === undefined) return null
  const role = typeof record.role === 'string' ? record.role : ROLE_BY_TYPE[type]
  return {
    role: role as ChatMessage['role'],
    content: (record.content ?? null) as ChatMessage['content'],
    ...(typeof record.tool_call_id === 'string' ? { tool_call_id: record.tool_call_id } : {}),
    ...(typeof record.name === 'string' ? { name: record.name } : {}),
    ...(record.is_error === true ? { is_error: true } : {}),
    ...(typeof record.timestamp === 'number' ? { timestamp: record.timestamp } : {}),
  }
}

function normalizeSurfaceOp(value: unknown): SurfaceOp | undefined {
  if (value === 'append') return 'append'
  if (value && typeof value === 'object') {
    const op = value as Record<string, unknown>
    if (op.op === 'replace' && typeof op.startSeq === 'number' && typeof op.endSeq === 'number') {
      return { op: 'replace', startSeq: op.startSeq, endSeq: op.endSeq }
    }
  }
  return undefined
}
