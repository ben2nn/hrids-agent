// 回归测试：clear() 必须同步清空 messages.jsonl 派生缓存（审查 P1 修复）
//
// 旧实现只清空 session.jsonl（事实源），messages.jsonl 残留旧消息；
// 下次 loadFromDisk 时走"session.jsonl 为空但缓存有数据"迁移分支，
// 把已清空的消息复活并重新导入事实源。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { ConversationStore } from '../../src/core/ConversationStore.js'
import { readJsonl } from '../helpers/tempHome.js'

describe('ConversationStore.clear() 缓存一致性', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hrids-clear-test-'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function newStore(): ConversationStore {
    const store = new ConversationStore(tmpDir)
    store.loadFromDisk(tmpDir)
    return store
  }

  it('clear 后重新加载：消息与事件均为空，旧消息不复活', () => {
    const store = newStore()
    store.appendMessage({ role: 'user', content: '旧消息-1', timestamp: Date.now() })
    store.appendMessage({ role: 'assistant', content: '旧回复-1', timestamp: Date.now() })
    expect(store.getMessageCount()).toBe(2)

    store.clear()
    expect(store.getMessageCount()).toBe(0)

    // 模拟进程重启后重新加载
    const reloaded = new ConversationStore()
    reloaded.loadFromDisk(tmpDir)
    expect(reloaded.getMessageCount()).toBe(0)
    expect(reloaded.getEventCount()).toBe(0)
  })

  it('clear 后 session.jsonl 与 messages.jsonl 磁盘文件均为空', () => {
    const store = newStore()
    store.appendMessage({ role: 'user', content: '旧消息-2', timestamp: Date.now() })

    store.clear()

    expect(readJsonl(join(tmpDir, 'session.jsonl'))).toHaveLength(0)
    expect(readJsonl(join(tmpDir, 'messages.jsonl'))).toHaveLength(0)
  })

  it('clear 后继续追加消息 → 重启加载只见新消息', () => {
    const store = newStore()
    store.appendMessage({ role: 'user', content: '旧消息-3', timestamp: Date.now() })
    store.clear()
    store.appendMessage({ role: 'user', content: '新消息', timestamp: Date.now() })

    const reloaded = new ConversationStore()
    reloaded.loadFromDisk(tmpDir)
    expect(reloaded.getMessageCount()).toBe(1)
    expect(String(reloaded.getMessages()[0]?.content)).toBe('新消息')
  })
})
