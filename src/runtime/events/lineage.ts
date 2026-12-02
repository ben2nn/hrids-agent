// 会话 lineage —— fork 与 undo
//
// 设计：
//   - fork：从源会话事实源派生消息，导入新会话目录；源会话只读不动
//   - undo：用 replace surface 把历史截断到指定消息数；原事件永久保留，可回放
//   - 只操作 session.jsonl（事实源）；messages.jsonl 缓存由加载逻辑按需派生

import { join } from 'path'
import { existsSync } from 'fs'
import { getConfigDir } from '../../core/Config.js'
import { saveSessionMeta, loadSessionMeta, generateSessionId, isValidSessionId } from '../../core/SessionStore.js'
import type { ChatMessage } from '../../core/ConversationStore.js'
import { SessionLog } from './session-log.js'

export interface ForkResult {
  sourceSessionId: string
  newSessionId: string
  messageCount: number
}

export function forkSession(sourceSessionId: string, opts: { newSessionId?: string } = {}): ForkResult {
  if (!isValidSessionId(sourceSessionId)) throw new Error(`非法会话 ID: ${sourceSessionId}`)
  const newSessionId = opts.newSessionId ?? generateSessionId()
  if (!isValidSessionId(newSessionId)) throw new Error(`非法会话 ID: ${newSessionId}`)

  const sessionsDir = join(getConfigDir(), 'sessions')
  const sourceDir = join(sessionsDir, sourceSessionId)
  const sourceLog = new SessionLog(sourceDir)
  if (!sourceLog.load()) {
    throw new Error(`源会话不存在或没有 session.jsonl: ${sourceSessionId}`)
  }

  const messages: ChatMessage[] = sourceLog.deriveMessages()
  const targetDir = join(sessionsDir, newSessionId)
  if (existsSync(join(targetDir, 'session.jsonl'))) {
    throw new Error(`目标会话已存在: ${newSessionId}`)
  }
  const targetLog = new SessionLog(targetDir)
  targetLog.importMessages(messages)

  const sourceMeta = loadSessionMeta(sourceSessionId)
  saveSessionMeta(newSessionId, {
    model: sourceMeta?.model,
    workDir: sourceMeta?.workDir,
    title: sourceMeta?.title ? `${sourceMeta.title}（fork）` : `fork:${sourceSessionId}`,
    messageCount: messages.length,
    lastUserMessage: sourceMeta?.lastUserMessage,
  })

  return { sourceSessionId, newSessionId, messageCount: messages.length }
}

export function undoSession(sessionId: string, keepMessages: number): { removed: number; remaining: number } {
  if (!isValidSessionId(sessionId)) throw new Error(`非法会话 ID: ${sessionId}`)
  if (!Number.isInteger(keepMessages) || keepMessages < 0) {
    throw new Error('keepMessages 必须是非负整数')
  }

  const dir = join(getConfigDir(), 'sessions', sessionId)
  const log = new SessionLog(dir)
  if (!log.load()) {
    throw new Error(`会话不存在或没有 session.jsonl: ${sessionId}`)
  }

  const messages = log.deriveMessages()
  if (keepMessages > messages.length) {
    throw new Error(`保留条数（${keepMessages}）超过当前消息数（${messages.length}）`)
  }

  const remaining = messages.slice(0, keepMessages)
  log.replaceMessages(remaining, { type: 'session_reset', reason: 'undo' })
  return { removed: messages.length - remaining.length, remaining: remaining.length }
}
