// 会话初始化 —— 恢复旧会话或新建会话，初始化工作目录
// 仅保留非交互路径：会话 ID/工作目录的准备与存储绑定。
import { join } from 'path'
import { generateSessionId, isValidSessionId } from '../core/SessionStore.js'
import { getConfigDir } from '../core/Config.js'
import { setGlobalCwd } from '../core/cwd.js'
import type { QueryEngine } from '../core/QueryEngine.js'

export interface SessionSetupOpts {
  resume?: string
  newSession?: boolean
  cwd?: string
  agentCwd?: string
}

// ── 延迟会话创建 ──────────────────────────────────────────────────
// 启动时不创建会话存储，第一次提问时才初始化

export function prepareSession(opts: SessionSetupOpts): { sessionId: string; initialCwd: string } {
  const sessionId = opts.resume ?? generateSessionId()
  const initialCwd = opts.cwd ?? opts.agentCwd ?? process.cwd()
  setGlobalCwd(initialCwd)
  return { sessionId, initialCwd }
}

export function initSessionStorage(engine: QueryEngine, sessionId: string): void {
  if (!isValidSessionId(sessionId)) {
    throw new Error(`非法会话 ID: ${sessionId}`)
  }
  const sessionDir = join(getConfigDir(), 'sessions', sessionId)
  engine.store.switchStorage(sessionDir)
}
