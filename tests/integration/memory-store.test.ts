// MemoryStore 集成测试：JSONL 桶、SQLite 索引、知识图谱
import { describe, it, expect, afterEach } from 'vitest'
import { MemoryStore } from '../../src/memory/store.js'
import { resetTestHome } from '../helpers/tempHome.js'

describe('MemoryStore', () => {
  let store: MemoryStore | null = null

  afterEach(() => {
    try { store?.close() } catch { /* ignore */ }
    store = null
    resetTestHome()
  })

  it('写入、读取、更新、删除记忆', () => {
    store = new MemoryStore('test-agent')
    const mem = store.addMemory({
      content: '项目使用 TypeScript',
      type: 'fact',
      agent: 'test-agent',
      importance: 3,
    })

    expect(store.getMemory(mem.id)).toMatchObject({ content: '项目使用 TypeScript', type: 'fact' })
    expect(store.listMemories({ agent: 'test-agent' }).some(m => m.id === mem.id)).toBe(true)

    const updated = store.updateMemory(mem.id, { content: '项目使用 TypeScript 5.7', importance: 4 })
    expect(updated).not.toBeNull()
    expect(store.getMemory(mem.id)?.supersededBy).toBe(updated!.id)

    expect(store.deleteMemory(updated!.id)).toBe(true)
    expect(store.getMemory(updated!.id)).toBeNull()
  })

  it('生成核心摘要（wakeUp 可用）', async () => {
    store = new MemoryStore('test-agent')
    store.addMemory({ content: '重要事实：构建命令是 npm run build', type: 'fact', agent: 'test-agent', importance: 5 })
    store.addMemory({ content: '决策：使用 SQLite 存储', type: 'decision', agent: 'test-agent', importance: 4 })

    await store.ready()
    const story = store.getEssentialStory('test-agent')
    expect(story.length).toBeGreaterThan(0)
    const stats = await store.stats()
    expect(stats.totalMemories).toBeGreaterThanOrEqual(2)
  })

  it('知识图谱三元组查询与失效', () => {
    store = new MemoryStore('test-agent')
    store.addTriple('项目', '使用', 'TypeScript', { confidence: 0.9 })

    const found = store.queryEntity('项目')
    expect(found.length).toBeGreaterThan(0)
    // 三元组会做小写归一化
    expect(found[0]).toMatchObject({ subject: '项目', predicate: '使用', object: 'typescript' })

    store.invalidateTriple('项目', '使用', 'typescript')
    const active = store.queryEntity('项目')
    expect(active).toHaveLength(0)
  })

  it('维度变化时不崩溃（重建向量表）', async () => {
    store = new MemoryStore('test-agent')
    store.addMemory({ content: '维度测试记忆', type: 'fact', agent: 'test-agent', importance: 1 })
    await store.ready()
    // 再次写入不应抛错；具体向量维度取决于 embedding 后端
    expect(() => store!.addMemory({
      content: '第二条维度测试记忆',
      type: 'fact',
      agent: 'test-agent',
      importance: 1,
    })).not.toThrow()
  })
})
