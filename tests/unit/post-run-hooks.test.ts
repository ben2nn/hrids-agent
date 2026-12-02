import { describe, it, expect } from 'vitest'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { autoDistillSkill } from '../../src/core/postRunHooks.js'
import { readSkillUsage } from '../../src/skills/usage.js'
import { getTestConfigDir } from '../helpers/tempHome.js'
import type { QueryEngine } from '../../src/core/QueryEngine.js'
import type { ChatMessage } from '../../src/core/ConversationStore.js'
import type { LLMProvider } from '../../src/core/providers/types.js'

function fakeEngine(): QueryEngine {
  const messages: ChatMessage[] = Array.from({ length: 5 }, (_, i) => ({
    role: 'assistant',
    content: null,
    tool_calls: [{ id: `tc-${i}`, name: 'echo', input: {} }],
  }))
  return { store: { getMessages: () => messages } } as unknown as QueryEngine
}

function providerReturning(payload: unknown): LLMProvider {
  return {
    name: 'fake',
    model: 'fake',
    modelType: 'llm',
    async *stream() {
      yield { type: 'text_delta', delta: JSON.stringify(payload) }
      yield { type: 'done' }
    },
  } as unknown as LLMProvider
}

describe('autoDistillSkill', () => {
  it('拒绝通过 ../ 逃逸 skills 目录的 name', async () => {
    const evilName = `../../evil-${Date.now()}`
    await autoDistillSkill(
      fakeEngine(),
      providerReturning({ name: evilName, description: 'd', prompt: 'p' }),
      true,
    )
    const escaped = resolve(getTestConfigDir(), 'skills', evilName)
    expect(existsSync(escaped)).toBe(false)
  })

  it('首次沉淀标记为 agent 创建', async () => {
    const name = `auto-demo-${Date.now()}`
    await autoDistillSkill(
      fakeEngine(),
      providerReturning({ name, description: 'd', prompt: 'p' }),
      true,
    )
    expect(readSkillUsage(join(getTestConfigDir(), 'skills', name)).createdBy).toBe('agent')
  })

  it('覆盖无 usage 记录的用户 skill 时保留 user 归属', async () => {
    const name = `user-demo-${Date.now()}`
    const skillDir = join(getTestConfigDir(), 'skills', name)
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), '---\ndescription: user\n---\n\n# user\n', 'utf-8')

    await autoDistillSkill(
      fakeEngine(),
      providerReturning({ name, description: 'd', prompt: 'p' }),
      true,
    )
    expect(readSkillUsage(skillDir).createdBy).toBe('user')
  })
})
