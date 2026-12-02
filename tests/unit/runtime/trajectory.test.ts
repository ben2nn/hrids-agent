import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionLog } from '../../../src/runtime/events/session-log.js'
import { loadTrajectoryFromDir, toEvaluationRecord } from '../../../src/runtime/events/trajectory.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('trajectory export', () => {
  it('从 session.jsonl 导出事件与派生消息', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hrids-traj-'))
    dirs.push(dir)
    const log = new SessionLog(dir)
    log.appendMessage({ role: 'user', content: 'hello', timestamp: 1 })
    log.appendMessage({ role: 'assistant', content: 'hi', timestamp: 2 })

    const trajectory = loadTrajectoryFromDir(dir, 's1')
    expect(trajectory).not.toBeNull()
    expect(trajectory!.sessionId).toBe('s1')
    expect(trajectory!.eventCount).toBe(2)
    expect(trajectory!.messages.map(m => m.content)).toEqual(['hello', 'hi'])
    expect(trajectory!.events.map(e => e.type)).toEqual(['user_message', 'assistant_message'])
    expect(toEvaluationRecord(trajectory!)).toMatchObject({
      schema: 'hrids-trajectory/v1',
      sessionId: 's1',
      messageCount: 2,
    })
  })

  it('缺少 session.jsonl 时返回 null', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hrids-traj-'))
    dirs.push(dir)
    expect(loadTrajectoryFromDir(dir)).toBeNull()
  })
})
