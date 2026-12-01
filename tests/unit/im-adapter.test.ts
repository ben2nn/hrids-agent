// IM 适配器基础工具测试：文本切分、Markdown 降级、会话 key
import { describe, it, expect } from 'vitest'
import { splitText, markdownToPlainText, buildIMSessionKey } from '../../src/gateway/im/BasePlatformAdapter.js'

describe('splitText', () => {
  it('短文本原样返回', () => {
    expect(splitText('hello', 100)).toEqual(['hello'])
  })

  it('优先在换行处切分', () => {
    const text = 'a'.repeat(60) + '\n' + 'b'.repeat(60)
    const chunks = splitText(text, 100)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.join('')).toContain('a')
    expect(chunks.join('')).toContain('b')
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(100)
  })

  it('无换行时按长度硬切', () => {
    const chunks = splitText('x'.repeat(250), 100)
    expect(chunks).toHaveLength(3)
    expect(chunks.every(c => c.length <= 100)).toBe(true)
  })
})

describe('markdownToPlainText', () => {
  it('移除代码块与行内代码标记', () => {
    const text = '```ts\nconst a = 1\n```\n\n使用 `npm test` 运行'
    const plain = markdownToPlainText(text)
    expect(plain).not.toContain('```')
    expect(plain).not.toContain('`')
    expect(plain).toContain('const a = 1')
    expect(plain).toContain('npm test')
  })

  it('移除标题、粗体、链接语法', () => {
    const plain = markdownToPlainText('# 标题\n\n**粗体** 和 [链接](https://example.com)')
    expect(plain).toContain('标题')
    expect(plain).toContain('粗体')
    expect(plain).toContain('链接')
    expect(plain).not.toContain('**')
    expect(plain).not.toContain('https://example.com')
  })
})

describe('buildIMSessionKey', () => {
  it('私聊包含 userId 以区分用户', () => {
    const key = buildIMSessionKey({
      platform: 'telegram', chatType: 'dm', chatId: 'chat-1', userId: 'user-1',
    })
    expect(key).toBe('im:telegram:dm:chat-1:user-1')
  })

  it('群聊不包含 userId', () => {
    const key = buildIMSessionKey({
      platform: 'weixin', chatType: 'group', chatId: 'chat-2', userId: 'user-2',
    })
    expect(key).toBe('im:weixin:group:chat-2')
  })
})
