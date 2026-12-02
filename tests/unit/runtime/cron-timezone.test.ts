import { describe, it, expect } from 'vitest'
import { computeNextRun, isValidTimezone, parseNextRunInTimezone } from '../../../src/tools/ScheduleCronTool.js'

describe('cron timezone', () => {
  it('按指定时区计算下次执行（Asia/Shanghai 09:00 = 01:00Z）', () => {
    const from = Date.UTC(2026, 11, 1, 0, 0, 0)
    const next = parseNextRunInTimezone('0 9 * * *', 'Asia/Shanghai', from)
    expect(next).toBe(Date.UTC(2026, 11, 1, 1, 0, 0))
  })

  it('跨日时区（America/New_York 09:00 = 14:00Z 夏令时）', () => {
    const from = Date.UTC(2026, 6, 1, 0, 0, 0)
    const next = parseNextRunInTimezone('0 9 * * *', 'America/New_York', from)
    // 2026-07-01 美东为 EDT (UTC-4)，09:00 → 13:00Z
    expect(next).toBe(Date.UTC(2026, 6, 1, 13, 0, 0))
  })

  it('非法时区返回 undefined', () => {
    expect(isValidTimezone('Not/AZone')).toBe(false)
    expect(parseNextRunInTimezone('0 9 * * *', 'Not/AZone', 0)).toBeUndefined()
  })

  it('computeNextRun 无时区时退回本地解析', () => {
    const next = computeNextRun('0 9 * * *')
    expect(typeof next).toBe('number')
  })
})
