import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionLog } from '../../../src/runtime/events/session-log.js'
import { forkSession, undoSession } from '../../../src/runtime/events/lineage.js'
import { loadSessionMeta } from '../../../src/core/SessionStore.js'
import { getTestConfigDir } from '../../helpers/tempHome.js'

function sourceDirOf(id: string): string {
  return join(getTestConfigDir(), 'sessions', id)
}

function writeSession(id: string, messages: Array<{ role: 'user' | 'assistant'; content: string }>): void {
  const dir = sourceDirOf(id)
  mkdirSync(dir, { recursive: true })
  const log = new SessionLog(dir)
  for (const message of messages) {
    log.appendMessage({ ...message, timestamp: 1 })
  }
}

describe('session lineage', () => {
  afterEach(() => {
    const dir = getTestConfigDir()
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
  })

  it('fork 派生新会话，源会话不动', () => {
    writeSession('src-1', [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
    ])

    const result = forkSession('src-1', { newSessionId: 'fork-1' })
    expect(result).toMatchObject({
      sourceSessionId: 'src-1',
      newSessionId: 'fork-1',
      messageCount: 2,
    })

    const forked = new SessionLog(sourceDirOf('fork-1'))
    expect(forked.load()).toBe(true)
    expect(forked.deriveMessages().map(m => m.content)).toEqual(['hello', 'hi'])

    const source = new SessionLog(sourceDirOf('src-1'))
    source.load()
    expect(source.deriveMessages()).toHaveLength(2)
    expect(loadSessionMeta('fork-1')?.title).toContain('fork')
  })

  it('fork 拒绝非法 ID 与已存在目标', () => {
    writeSession('src-2', [{ role: 'user', content: 'x' }])
    expect(() => forkSession('../evil')).toThrow()
    forkSession('src-2', { newSessionId: 'dup-1' })
    expect(() => forkSession('src-2', { newSessionId: 'dup-1' })).toThrow(/已存在/)
  })

  it('undo 截断历史但保留原事件', () => {
    writeSession('src-3', [
      { role: 'user', content: 'm1' },
      { role: 'assistant', content: 'm2' },
      { role: 'user', content: 'm3' },
    ])
    const dir = sourceDirOf('src-3')

    const result = undoSession('src-3', 1)
    expect(result).toEqual({ removed: 2, remaining: 1 })

    const log = new SessionLog(dir)
    log.load()
    expect(log.deriveMessages().map(m => m.content)).toEqual(['m1'])
    // 原事件仍在事实源中（3 条 append + 1 条 replace）
    expect(log.getEventCount()).toBeGreaterThanOrEqual(4)
  })

  it('undo 拒绝非法参数', () => {
    writeSession('src-4', [{ role: 'user', content: 'x' }])
    expect(() => undoSession('src-4', 5)).toThrow(/超过当前消息数/)
    expect(() => undoSession('../evil', 1)).toThrow()
    expect(() => undoSession('src-4', -1)).toThrow()
  })
})
