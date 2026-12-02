import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionLog } from '../../../src/runtime/events/session-log.js'
import type { ChatMessage } from '../../../src/core/ConversationStore.js'

let dir: string | null = null
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

function tempDir(): string {
  dir = mkdtempSync(join(tmpdir(), 'hrids-session-log-'))
  return dir
}

function msg(role: ChatMessage['role'], content: string): ChatMessage {
  return { role, content, timestamp: 1 }
}

describe('SessionLog', () => {
  it('追加消息并按 append surface 派生', () => {
    const log = new SessionLog(tempDir())
    log.appendMessage(msg('user', 'hello'))
    log.appendMessage(msg('assistant', 'hi'))
    log.appendMessage(msg('tool', 'ok'))

    expect(log.deriveMessages().map(m => m.content)).toEqual(['hello', 'hi', 'ok'])
    expect(log.getEventCount()).toBe(3)
    expect(log.lastSurfaceSeq()).toBe(3)
  })

  it('replaceMessages 遮蔽旧事件但保留日志', () => {
    const log = new SessionLog(tempDir())
    log.appendMessage(msg('user', 'old-1'))
    log.appendMessage(msg('assistant', 'old-2'))
    expect(log.lastSurfaceSeq()).toBe(2)

    log.replaceMessages([msg('user', '[摘要]'), msg('assistant', '')], {
      type: 'compaction',
      summary: 'summary',
    })

    expect(log.getEventCount()).toBe(3) // 旧事件仍在
    expect(log.deriveMessages().map(m => m.content)).toEqual(['[摘要]', ''])
    expect(log.getEvents()[2]).toMatchObject({
      type: 'compaction',
      summary: 'summary',
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 2 },
    })
  })

  it('从磁盘重新加载后派生结果一致', () => {
    const sessionDir = tempDir()
    const log = new SessionLog(sessionDir)
    log.appendMessage(msg('user', 'a'))
    log.appendMessage(msg('assistant', 'b'))

    const reloaded = new SessionLog()
    expect(reloaded.load(sessionDir)).toBe(true)
    expect(reloaded.deriveMessages().map(m => m.content)).toEqual(['a', 'b'])
  })

  it('损坏行被跳过', () => {
    const sessionDir = tempDir()
    const log = new SessionLog(sessionDir)
    log.appendMessage(msg('user', 'valid'))

    const file = join(sessionDir, 'session.jsonl')
    const content = readFileSync(file, 'utf-8')
    writeFileSync(file, `${content}{bad json}\n${JSON.stringify({
      type: 'assistant_message',
      seq: 2,
      ts: 2,
      surfaceOp: 'append',
      message: msg('assistant', 'after-bad'),
    })}\n`, 'utf-8')

    const reloaded = new SessionLog()
    reloaded.load(sessionDir)
    expect(reloaded.deriveMessages().map(m => m.content)).toEqual(['valid', 'after-bad'])
  })

  it('importMessages 从旧缓存迁移', () => {
    const log = new SessionLog(tempDir())
    log.importMessages([msg('user', 'old-a'), msg('assistant', 'old-b')])
    expect(log.deriveMessages().map(m => m.content)).toEqual(['old-a', 'old-b'])
  })
})
