// StormBreaker：重复调用阈值、豁免、写后清空
import { describe, it, expect } from 'vitest'
import { StormBreaker } from '../../src/core/StormBreaker.js'

describe('StormBreaker', () => {
  it('相同工具 + 相同参数达到阈值后拦截', () => {
    const breaker = new StormBreaker({ windowSize: 10, repeatThreshold: 3 })
    expect(breaker.check('bash', { command: 'ls' }, 1)).toBeNull()
    expect(breaker.check('bash', { command: 'ls' }, 2)).toBeNull()
    expect(breaker.check('bash', { command: 'ls' }, 3)).toBeNull()
    const blocked = breaker.check('bash', { command: 'ls' }, 4)
    expect(blocked).toContain('Storm Breaker')
  })

  it('参数对象键顺序不影响指纹', () => {
    const breaker = new StormBreaker({ repeatThreshold: 1 })
    breaker.check('tool', { a: 1, b: 2 }, 1)
    expect(breaker.check('tool', { b: 2, a: 1 }, 2)).toContain('Storm Breaker')
  })

  it('不同参数不触发', () => {
    const breaker = new StormBreaker({ repeatThreshold: 2 })
    expect(breaker.check('bash', { command: 'ls' }, 1)).toBeNull()
    expect(breaker.check('bash', { command: 'pwd' }, 2)).toBeNull()
    expect(breaker.check('bash', { command: 'whoami' }, 3)).toBeNull()
  })

  it('stormExempt 工具豁免', () => {
    const breaker = new StormBreaker({ repeatThreshold: 1 })
    expect(breaker.check('file_read', { path: 'a' }, 1, true)).toBeNull()
  })

  it('写操作成功后清空窗口', () => {
    const breaker = new StormBreaker({ repeatThreshold: 2 })
    breaker.check('bash', { command: 'ls' }, 1)
    breaker.check('bash', { command: 'ls' }, 2)
    breaker.clearOnMutation()
    expect(breaker.check('bash', { command: 'ls' }, 3)).toBeNull()
  })

  it('滑动窗口过期后不再拦截', () => {
    const breaker = new StormBreaker({ windowSize: 2, repeatThreshold: 2 })
    breaker.check('tool', { x: 1 }, 1)
    breaker.check('tool', { x: 1 }, 2)
    // 大量其他调用把旧记录挤出窗口
    for (let i = 0; i < 10; i++) breaker.check('other', { i }, 10 + i)
    expect(breaker.check('tool', { x: 1 }, 100)).toBeNull()
  })
})
