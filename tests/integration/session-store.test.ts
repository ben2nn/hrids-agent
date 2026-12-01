// 会话存储集成测试：KernelEvent schema、归档读取、损坏行容错
import { describe, it, expect, beforeEach } from 'vitest'
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { getTestConfigDir, resetTestHome, testPath } from '../helpers/tempHome.js'
import {
  loadSessionEvents,
  loadArchive,
  loadSessionMessages,
  saveSessionMeta,
  loadSessionMeta,
  archiveSession,
  listArchives,
} from '../../src/core/SessionStore.js'
import { eventLogToMessages } from '../../src/core/ConversationStore.js'

function writeSessionFile(name: string, lines: unknown[], withMarker = true): void {
  const dir = testPath('sessions', 's1')
  mkdirSync(dir, { recursive: true })
  const body = [
    ...(withMarker ? [{ $schema: 'hrids-events/v1' }] : []),
    ...lines,
  ].map(item => JSON.stringify(item)).join('\n') + '\n'
  writeFileSync(join(dir, name), body, 'utf-8')
}

describe('会话存储（真实临时目录）', () => {
  beforeEach(() => {
    resetTestHome()
  })

  it('loadSessionEvents 读取 KernelEvent 并跳过 schema marker', () => {
    writeSessionFile('events.jsonl', [
      { type: 'user_message', ts: 1, content: '你好' },
      { type: 'assistant_message', ts: 2, text: '回复' },
    ])
    const events = loadSessionEvents('s1')
    expect(events).not.toBeNull()
    expect(events).toHaveLength(2)
    expect(events![0]).toMatchObject({ type: 'user_message', content: '你好' })
  })

  it('loadSessionEvents 对损坏行容错', () => {
    const dir = testPath('sessions', 's1')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'events.jsonl'),
      `${JSON.stringify({ $schema: 'hrids-events/v1' })}\n{bad json}\n${JSON.stringify({ type: 'user_message', ts: 1, content: 'ok' })}\n`,
      'utf-8',
    )
    const events = loadSessionEvents('s1')
    expect(events).toHaveLength(1)
    expect(events![0]).toMatchObject({ content: 'ok' })
  })

  it('loadArchive 读取归档段并转换为消息', () => {
    writeSessionFile('events.1.archive.jsonl', [
      { type: 'user_message', ts: 1, content: '归档消息' },
      { type: 'assistant_message', ts: 2, text: '归档回复' },
    ])
    const events = loadArchive('s1', 'events.1.archive.jsonl')
    expect(events).toHaveLength(2)
    const messages = eventLogToMessages(events!)
    expect(messages.map(m => m.content)).toEqual(['归档消息', '归档回复'])
  })

  it('loadArchive 拒绝路径穿越', () => {
    expect(loadArchive('s1', '../evil.jsonl')).toBeNull()
    expect(loadArchive('s1', '..\\evil.jsonl')).toBeNull()
  })

  it('loadSessionMessages 读取 messages.jsonl', () => {
    const dir = testPath('sessions', 's2')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'messages.jsonl'),
      `${JSON.stringify({ $schema: 'hrids-messages/v1' })}\n${JSON.stringify({ role: 'user', content: 'hi' })}\n`,
      'utf-8',
    )
    const messages = loadSessionMessages('s2')
    expect(messages).toHaveLength(1)
    expect(messages![0].content).toBe('hi')
  })

  it('meta 读写保留字段', () => {
    saveSessionMeta('s3', { model: 'm', workDir: '/tmp/work', messageCount: 3, title: 't' })
    const meta = loadSessionMeta('s3')
    expect(meta).toMatchObject({ model: 'm', workDir: '/tmp/work', messageCount: 3, title: 't' })
  })

  it('archiveSession 原子写入归档与元数据', () => {
    writeSessionFile('events.jsonl', [
      { type: 'user_message', ts: 1, content: '要归档的消息' },
    ])
    const filename = archiveSession('s1', '摘要')
    expect(filename).toMatch(/^events\.\d{8}-\d{6}\.archive\.jsonl$/)

    const dir = testPath('sessions', 's1')
    expect(existsSync(join(dir, filename))).toBe(true)
    expect(existsSync(join(dir, filename + '.tmp'))).toBe(false)
    expect(existsSync(join(dir, 'archives.json.tmp'))).toBe(false)

    const archives = listArchives('s1')
    expect(archives).toHaveLength(1)
    expect(archives[0].summary).toBe('摘要')
    expect(archives[0].messageCount).toBe(1)
  })

  it('配置目录落在 HRIDS_CONFIG_DIR 下', () => {
    expect(getTestConfigDir()).toBe(process.env.HRIDS_CONFIG_DIR)
    expect(testPath('sessions')).toContain(process.env.HRIDS_CONFIG_DIR!)
  })
})

// 确保测试结束后清理残留目录（resetTestHome 已覆盖，此处仅防御性声明）
process.on('exit', () => {
  try {
    rmSync(testPath('sessions'), { recursive: true, force: true })
  } catch { /* ignore */ }
})
