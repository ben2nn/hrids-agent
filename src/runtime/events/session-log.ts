// SessionLog —— 会话事实源（M5）
//
// 设计：
//   - session.jsonl 追加式保存 SessionEvent；seq 连续
//   - surface 事件带 append / replace 操作；压缩用 replace 遮蔽旧事件，不删除历史
//   - deriveMessages() 折叠 surface 得到 LLM 消息历史
//   - messages.jsonl 降级为派生缓存（ConversationStore 继续维护，兼容旧读取）

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { ChatMessage } from '../../core/ConversationStore.js'
import { migrateSessionEvent, SESSION_SCHEMA_VERSION } from './migrate.js'

export const SESSION_SCHEMA = 'hrids-session/v2'
const SESSION_MARKER = JSON.stringify({ $schema: SESSION_SCHEMA }) + '\n'

export type SurfaceOp =
  | 'append'
  | { op: 'replace'; startSeq: number; endSeq: number }

export type SessionMessageType = 'user_message' | 'assistant_message' | 'tool_result' | 'system_message'

interface SessionEventBase {
  seq: number
  ts: number
  /** 事件 schema 版本；v2 起写入 */
  schemaVersion?: number
  surfaceOp?: SurfaceOp
  requestId?: string
}

export type SessionEvent =
  | (SessionEventBase & { type: 'user_message'; message: ChatMessage })
  | (SessionEventBase & { type: 'assistant_message'; message: ChatMessage })
  | (SessionEventBase & { type: 'tool_result'; message: ChatMessage })
  | (SessionEventBase & { type: 'system_message'; message: ChatMessage })
  | (SessionEventBase & { type: 'compaction'; messages: ChatMessage[]; summary?: string })
  | (SessionEventBase & { type: 'session_reset'; messages: ChatMessage[]; reason?: string })

export type SessionMessageEvent = Extract<SessionEvent, { type: SessionMessageType }>

const MESSAGE_EVENT_TYPES = new Set<string>([
  'user_message',
  'assistant_message',
  'tool_result',
  'system_message',
])

export class SessionLog {
  private events: SessionEvent[] = []
  private seq = 0
  private dir: string | null = null
  private path: string | null = null
  private savedCount = 0

  constructor(sessionDir?: string) {
    if (sessionDir) this.bindStorage(sessionDir)
  }

  private bindStorage(sessionDir: string): void {
    this.dir = sessionDir
    this.path = join(sessionDir, 'session.jsonl')
  }

  hasStorage(): boolean {
    return this.path !== null
  }

  /** 加载 session.jsonl；返回 false 表示文件不存在 */
  load(sessionDir?: string): boolean {
    if (sessionDir) this.bindStorage(sessionDir)
    if (!this.path) return false
    if (!existsSync(this.path)) return false

    const content = readFileSync(this.path, 'utf-8')
    this.events = []
    this.seq = 0
    let startIdx = 0
    const lines = content.split('\n')
    if (lines[0]?.trim()) {
      try {
        const marker = JSON.parse(lines[0].trim())
        if (marker.$schema) startIdx = 1
      } catch { /* not a marker */ }
    }

    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i].trim()
      if (!line) continue
      try {
        const parsed = JSON.parse(line)
        const event = migrateSessionEvent(parsed, this.seq + 1)
        if (!event) continue
        this.events.push(event)
        this.seq = Math.max(this.seq, event.seq)
      } catch {
        process.stderr.write(`[session.jsonl] 第 ${i + 1} 行解析失败，已跳过\n`)
      }
    }
    this.savedCount = this.events.length
    return true
  }

  /** 从旧 messages.jsonl 迁移：生成 append surface 事件并写入 session.jsonl */
  importMessages(messages: ChatMessage[]): void {
    this.events = []
    this.seq = 0
    for (const message of messages) {
      this.appendMessage(message, { save: false })
    }
    this.rewrite()
  }

  appendMessage(message: ChatMessage, opts: { save?: boolean; requestId?: string } = {}): SessionMessageEvent {
    const type = this.messageTypeOf(message)
    const event = {
      type,
      seq: ++this.seq,
      ts: Date.now(),
      schemaVersion: SESSION_SCHEMA_VERSION,
      surfaceOp: 'append' as const,
      ...(opts.requestId ? { requestId: opts.requestId } : {}),
      message,
    } as SessionMessageEvent
    this.events.push(event)
    if (opts.save !== false) this.save()
    return event
  }

  /** 压缩/重置：用 replace surface 遮蔽旧事件，保留日志本身 */
  replaceMessages(
    messages: ChatMessage[],
    opts: { type?: 'compaction' | 'session_reset'; summary?: string; reason?: string } = {},
  ): SessionEvent {
    const endSeq = this.lastSurfaceSeq()
    const type = opts.type ?? 'session_reset'
    const event: SessionEvent = type === 'compaction'
      ? {
          type: 'compaction',
          seq: ++this.seq,
          ts: Date.now(),
          schemaVersion: SESSION_SCHEMA_VERSION,
          surfaceOp: { op: 'replace', startSeq: 0, endSeq },
          messages: [...messages],
          ...(opts.summary ? { summary: opts.summary } : {}),
        }
      : {
          type: 'session_reset',
          seq: ++this.seq,
          ts: Date.now(),
          schemaVersion: SESSION_SCHEMA_VERSION,
          surfaceOp: { op: 'replace', startSeq: 0, endSeq },
          messages: [...messages],
          ...(opts.reason ? { reason: opts.reason } : {}),
        }
    this.events.push(event)
    this.save()
    return event
  }

  /** 折叠 surface 事件，得到模型历史 */
  deriveMessages(): ChatMessage[] {
    let messages: ChatMessage[] = []
    for (const event of this.events) {
      if (!event.surfaceOp) continue
      if (event.surfaceOp === 'append') {
        if (MESSAGE_EVENT_TYPES.has(event.type) && 'message' in event) {
          messages.push(event.message)
        }
        continue
      }
      // replace
      if (event.type === 'compaction' || event.type === 'session_reset') {
        messages = [...event.messages]
      }
    }
    return messages
  }

  getEvents(): readonly SessionEvent[] {
    return this.events
  }

  getEventCount(): number {
    return this.events.length
  }

  lastSurfaceSeq(): number {
    for (let i = this.events.length - 1; i >= 0; i--) {
      if (this.events[i].surfaceOp) return this.events[i].seq
    }
    return 0
  }

  /** 清空并重写 session.jsonl（保留 schema marker） */
  reset(): void {
    this.events = []
    this.seq = 0
    this.rewrite()
  }

  save(): void {
    if (!this.path) return
    const newEvents = this.events.slice(this.savedCount)
    if (newEvents.length === 0) return
    this.ensureDir()
    const lines = newEvents.map(event => JSON.stringify(event)).join('\n') + '\n'
    if (!existsSync(this.path)) {
      appendFileSync(this.path, SESSION_MARKER + lines, 'utf-8')
    } else {
      appendFileSync(this.path, lines, 'utf-8')
    }
    this.savedCount = this.events.length
  }

  rewrite(): void {
    if (!this.path) return
    this.ensureDir()
    const tmp = this.path + '.tmp'
    const body = this.events.map(event => JSON.stringify(event)).join('\n') + '\n'
    writeFileSync(tmp, SESSION_MARKER + body, 'utf-8')
    renameSync(tmp, this.path)
    this.savedCount = this.events.length
  }

  private ensureDir(): void {
    if (this.dir && !existsSync(this.dir)) mkdirSync(this.dir, { recursive: true })
  }

  private messageTypeOf(message: ChatMessage): SessionMessageType {
    switch (message.role) {
      case 'user': return 'user_message'
      case 'assistant': return 'assistant_message'
      case 'tool': return 'tool_result'
      case 'system': return 'system_message'
    }
  }
}
