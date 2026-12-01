import { describe, it, expect } from 'vitest'
import { Inbox } from '../../../src/runtime/inbox/inbox.js'
import type { InboxItem } from '../../../src/runtime/contracts.js'

function item(id: string, kind: InboxItem['kind'] = 'user', content = id): InboxItem {
  return { id, kind, content, createdAt: 1 }
}

describe('Inbox', () => {
  it('初始为 held；submit 释放调度并进入 next-turn', () => {
    const inbox = new Inbox()
    expect(inbox.isHeld).toBe(true)
    inbox.submit(item('u1'))
    expect(inbox.isHeld).toBe(false)
    expect(inbox.peek('next-turn')).toBe(1)
    expect(inbox.claim('next-turn')).toEqual([item('u1')])
    expect(inbox.peek('next-turn')).toBe(0)
  })

  it('steer 进入 next-step 并触发通知', () => {
    const inbox = new Inbox()
    let steered = 0
    inbox.setSteerHandler(() => { steered++ })
    inbox.steer(item('s1', 'steer'))
    expect(steered).toBe(1)
    expect(inbox.claim('next-step')).toEqual([item('s1', 'steer')])
  })

  it('notify 不打断当前回合；inject 不唤醒调度', () => {
    const inbox = new Inbox()
    inbox.hold()
    inbox.inject(item('i1', 'inject'))
    expect(inbox.isHeld).toBe(true)
    expect(inbox.peek('inject')).toBe(1)

    inbox.notify(item('n1', 'notify'))
    expect(inbox.isHeld).toBe(false)
    expect(inbox.claim('notify')).toEqual([item('n1', 'notify')])
  })

  it('cancel 只移除指定未消费项', () => {
    const inbox = new Inbox()
    inbox.submit(item('a'))
    inbox.submit(item('b'))
    expect(inbox.cancel('a')).toBe(true)
    expect(inbox.cancel('missing')).toBe(false)
    expect(inbox.claim('next-turn')).toEqual([item('b')])
  })

  it('abort 默认清空队列并 hold', () => {
    const inbox = new Inbox()
    inbox.submit(item('a'))
    inbox.steer(item('b', 'steer'))
    const dropped = inbox.abort('user')
    expect(dropped).toHaveLength(2)
    expect(inbox.isHeld).toBe(true)
    expect(inbox.peek('next-turn')).toBe(0)
    expect(inbox.peek('next-step')).toBe(0)
  })

  it('abort keepInbox 保留队列', () => {
    const inbox = new Inbox()
    inbox.submit(item('a'))
    inbox.abort('user', true)
    expect(inbox.peek('next-turn')).toBe(1)
    expect(inbox.isHeld).toBe(true)
  })
})
