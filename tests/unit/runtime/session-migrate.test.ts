import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrateSessionEvent } from '../../../src/runtime/events/migrate.js'
import { SessionLog } from '../../../src/runtime/events/session-log.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('migrateSessionEvent', () => {
  it('旧事件类型映射为 v2 类型并补齐 message', () => {
    const event = migrateSessionEvent(
      { type: 'user', seq: 3, ts: 100, content: 'hello', role: 'user' },
      1,
    )
    expect(event).toMatchObject({
      type: 'user_message',
      seq: 3,
      ts: 100,
      schemaVersion: 2,
      message: { role: 'user', content: 'hello' },
    })
  })

  it('tool 事件映射为 tool_result 并保留工具字段', () => {
    const event = migrateSessionEvent(
      { type: 'tool', content: 'ok', tool_call_id: 'tc1', name: 'echo', is_error: false },
      5,
    )
    expect(event).toMatchObject({
      type: 'tool_result',
      seq: 5,
      message: { role: 'tool', content: 'ok', tool_call_id: 'tc1', name: 'echo' },
    })
  })

  it('缺少 seq 时使用 fallbackSeq', () => {
    const event = migrateSessionEvent({ type: 'assistant', content: 'hi' }, 9)
    expect(event?.seq).toBe(9)
  })

  it('compaction 的 replace surface 保留', () => {
    const event = migrateSessionEvent({
      type: 'compaction',
      seq: 7,
      ts: 10,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 5 },
      messages: [{ role: 'user', content: '[摘要]' }],
      summary: 'summary',
    }, 1)
    expect(event).toMatchObject({
      type: 'compaction',
      seq: 7,
      summary: 'summary',
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 5 },
    })
  })

  it('未知类型与损坏记录返回 null', () => {
    expect(migrateSessionEvent({ type: 'unknown' }, 1)).toBeNull()
    expect(migrateSessionEvent({ type: 'user' }, 1)).toBeNull()
    expect(migrateSessionEvent(null, 1)).toBeNull()
  })
})

describe('SessionLog v1 compatibility', () => {
  it('加载 v1 session.jsonl 后按 v2 派生消息并继续追加', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hrids-migrate-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'session.jsonl'), [
      JSON.stringify({ $schema: 'hrids-session/v1' }),
      JSON.stringify({ type: 'user', seq: 1, ts: 1, content: 'old-user', role: 'user' }),
      JSON.stringify({ type: 'assistant', seq: 2, ts: 2, content: 'old-assistant', role: 'assistant' }),
    ].join('\n') + '\n', 'utf-8')

    const log = new SessionLog(dir)
    expect(log.load()).toBe(true)
    expect(log.deriveMessages().map(m => m.content)).toEqual(['old-user', 'old-assistant'])

    log.appendMessage({ role: 'user', content: 'new-user', timestamp: 3 })
    const content = readFileSync(join(dir, 'session.jsonl'), 'utf-8')
    expect(content).toContain('hrids-session/v1')
    expect(content).toContain('"schemaVersion":2')
    expect(log.deriveMessages().map(m => m.content)).toEqual(['old-user', 'old-assistant', 'new-user'])
  })
})
