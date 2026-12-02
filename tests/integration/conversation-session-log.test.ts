import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConversationStore } from '../../src/core/ConversationStore.js'
import { loadSessionMessages } from '../../src/core/SessionStore.js'
import { testPath } from '../helpers/tempHome.js'

let dir: string | null = null
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

function tempDir(): string {
  dir = mkdtempSync(join(tmpdir(), 'hrids-session-m5-'))
  return dir
}

function readLines(file: string): string[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf-8').split('\n').filter(l => l.trim())
}

describe('ConversationStore + SessionLog', () => {
  it('追加消息只写 session.jsonl，messages.jsonl 在加载时派生', () => {
    const sessionDir = tempDir()
    const store = new ConversationStore(sessionDir)
    store.appendMessage({ role: 'user', content: 'hello', timestamp: 1 })
    store.appendMessage({ role: 'assistant', content: 'hi', timestamp: 2 })
    store.appendMessage({ role: 'tool', tool_call_id: 'tc1', name: 'echo', content: 'ok', timestamp: 3 })

    expect(existsSync(join(sessionDir, 'session.jsonl'))).toBe(true)
    // 不再是双写：messages.jsonl 由事实源按需派生
    expect(existsSync(join(sessionDir, 'messages.jsonl'))).toBe(false)

    const reloaded = new ConversationStore()
    reloaded.loadFromDisk(sessionDir)
    expect(reloaded.getMessages().map(m => m.content)).toEqual(['hello', 'hi', 'ok'])
    expect(existsSync(join(sessionDir, 'messages.jsonl'))).toBe(true)
  })

  it('旧会话只有 messages.jsonl 时自动迁移出 session.jsonl', () => {
    const sessionDir = tempDir()
    const file = join(sessionDir, 'messages.jsonl')
    const marker = JSON.stringify({ $schema: 'hrids-messages/v1' })
    const messages = [
      { role: 'user', content: 'legacy-user', timestamp: 1 },
      { role: 'assistant', content: 'legacy-assistant', timestamp: 2 },
    ]
    writeFileSync(file, `${marker}\n${messages.map(m => JSON.stringify(m)).join('\n')}\n`, 'utf-8')

    const store = new ConversationStore()
    store.loadFromDisk(sessionDir)
    expect(store.getMessages().map(m => m.content)).toEqual(['legacy-user', 'legacy-assistant'])
    expect(existsSync(join(sessionDir, 'session.jsonl'))).toBe(true)

    const reloaded = new ConversationStore()
    reloaded.loadFromDisk(sessionDir)
    expect(reloaded.getMessages().map(m => m.content)).toEqual(['legacy-user', 'legacy-assistant'])
  })

  it('压缩 replace 保留旧事件，派生结果为摘要 + 最近消息', () => {
    const sessionDir = tempDir()
    const store = new ConversationStore(sessionDir)
    store.appendMessage({ role: 'user', content: 'old-1', timestamp: 1 })
    store.appendMessage({ role: 'assistant', content: 'old-2', timestamp: 2 })
    store.appendMessage({ role: 'user', content: 'recent', timestamp: 3 })

    store.replaceMessages(
      [
        { role: 'user', content: '[摘要] old', timestamp: 4 },
        { role: 'assistant', content: '', timestamp: 5 },
        { role: 'user', content: 'recent', timestamp: 3 },
      ],
      { type: 'compaction', summary: 'old' },
    )

    const lines = readLines(join(sessionDir, 'session.jsonl'))
    // marker + 3 append + 1 compaction
    expect(lines).toHaveLength(5)
    expect(lines[4]).toContain('"type":"compaction"')
    expect(lines[4]).toContain('"op":"replace"')

    const reloaded = new ConversationStore()
    reloaded.loadFromDisk(sessionDir)
    expect(reloaded.getMessages().map(m => m.content)).toEqual(['[摘要] old', '', 'recent'])
  })

  it('clear 清空 session.jsonl 与缓存', () => {
    const sessionDir = tempDir()
    const store = new ConversationStore(sessionDir)
    store.appendMessage({ role: 'user', content: 'x', timestamp: 1 })
    store.clear()

    const reloaded = new ConversationStore()
    reloaded.loadFromDisk(sessionDir)
    expect(reloaded.getMessages()).toHaveLength(0)
    expect(readLines(join(sessionDir, 'session.jsonl'))).toHaveLength(1) // 仅 marker
  })

  it('SessionStore.loadSessionMessages 优先从 session.jsonl 派生', () => {
    const sessionId = 'm5-precedence'
    const sessionDir = testPath('sessions', sessionId)
    const store = new ConversationStore(sessionDir)
    store.appendMessage({ role: 'user', content: 'from-session-log', timestamp: 1 })

    // 人为写一份过期的 messages.jsonl 缓存
    writeFileSync(
      join(sessionDir, 'messages.jsonl'),
      `${JSON.stringify({ $schema: 'hrids-messages/v1' })}\n${JSON.stringify({ role: 'user', content: 'stale-cache', timestamp: 0 })}\n`,
      'utf-8',
    )

    const loaded = loadSessionMessages(sessionId)
    expect(loaded?.map(m => m.content)).toEqual(['from-session-log'])
  })
})
