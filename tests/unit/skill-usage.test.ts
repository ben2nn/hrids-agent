import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ensureSkillUsage,
  readSkillUsage,
  recordSkillUsage,
  setSkillPinned,
} from '../../src/skills/usage.js'
import { runSkillCurator } from '../../src/skills/curator.js'
import { SkillTool } from '../../src/tools/SkillTool.js'
import { getTestConfigDir } from '../helpers/tempHome.js'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hrids-skills-'))
  dirs.push(dir)
  return dir
}

function writeSkill(
  root: string,
  name: string,
  usage?: Partial<{
    createdBy: 'user' | 'agent'
    lastActivity: string
    pinned: boolean
    status: 'candidate' | 'trial' | 'active' | 'stale' | 'archived'
  }>,
): string {
  const skillDir = join(root, name)
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), `---\ndescription: ${name}\n---\n\n# ${name}\n`, 'utf-8')
  if (usage) {
    writeFileSync(join(skillDir, '.usage.json'), JSON.stringify({
      name,
      createdBy: usage.createdBy ?? 'user',
      useCount: 0,
      viewCount: 0,
      patchCount: 0,
      lastActivity: usage.lastActivity ?? '',
      status: usage.status ?? 'active',
      pinned: usage.pinned ?? false,
    }, null, 2), 'utf-8')
  }
  return skillDir
}

describe('skill usage', () => {
  it('无记录时默认 user 创建、计数为 0', () => {
    const root = makeRoot()
    const dir = writeSkill(root, 'demo')
    expect(readSkillUsage(dir)).toMatchObject({
      name: 'demo',
      createdBy: 'user',
      useCount: 0,
      status: 'active',
      pinned: false,
    })
  })

  it('首次初始化可标记 agent 创建', () => {
    const root = makeRoot()
    const dir = writeSkill(root, 'demo')
    const usage = ensureSkillUsage(dir, { name: 'demo', createdBy: 'agent' })
    expect(usage.createdBy).toBe('agent')
    expect(readSkillUsage(dir).createdBy).toBe('agent')
  })

  it('已有 user 记录不会被提升为 agent', () => {
    const root = makeRoot()
    const dir = writeSkill(root, 'demo', { createdBy: 'user' })
    expect(ensureSkillUsage(dir, { createdBy: 'agent' }).createdBy).toBe('user')
  })

  it('记录 use/view/patch 并更新 lastActivity', () => {
    const root = makeRoot()
    const dir = writeSkill(root, 'demo')
    const at = new Date('2026-12-01T10:00:00.000Z')

    recordSkillUsage(dir, 'use', at)
    recordSkillUsage(dir, 'use', at)
    recordSkillUsage(dir, 'view', at)
    const usage = recordSkillUsage(dir, 'patch', at)

    expect(usage).toMatchObject({
      useCount: 2,
      viewCount: 1,
      patchCount: 1,
      lastActivity: at.toISOString(),
      status: 'active',
    })
  })

  it('agent 技能 candidate → trial → active 晋级', () => {
    const root = makeRoot()
    const dir = writeSkill(root, 'learning')
    const at = new Date('2026-12-01T10:00:00.000Z')

    expect(ensureSkillUsage(dir, { name: 'learning', createdBy: 'agent' }).status).toBe('candidate')
    expect(recordSkillUsage(dir, 'use', at).status).toBe('trial')
    recordSkillUsage(dir, 'use', at)
    expect(recordSkillUsage(dir, 'use', at).status).toBe('active')
  })

  it('可置顶 skill', () => {
    const root = makeRoot()
    const dir = writeSkill(root, 'demo')
    expect(setSkillPinned(dir, true).pinned).toBe(true)
    expect(readSkillUsage(dir).pinned).toBe(true)
  })

  it('SkillTool 成功调用后累加 useCount', async () => {
    const skillDir = join(getTestConfigDir(), 'skills', 'tool-demo')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\ndescription: tool demo\n---\n\n按步骤执行。\n',
      'utf-8',
    )

    const result = await SkillTool.execute({ skill_name: 'tool-demo' })
    expect(result.type).toBe('success')
    expect(readSkillUsage(skillDir).useCount).toBe(1)

    await SkillTool.execute({ skill_name: 'tool-demo' })
    expect(readSkillUsage(skillDir).useCount).toBe(2)
  })
})

describe('SkillCurator', () => {
  const now = new Date('2026-12-01T00:00:00.000Z')
  const stale = new Date(now.getTime() - 100 * 24 * 60 * 60 * 1000).toISOString()
  const fresh = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000).toISOString()

  it('只归档长期未活跃且由 agent 创建的 skill', () => {
    const root = makeRoot()
    writeSkill(root, 'agent-stale', { createdBy: 'agent', lastActivity: stale })
    writeSkill(root, 'agent-fresh', { createdBy: 'agent', lastActivity: fresh })
    writeSkill(root, 'agent-pinned', { createdBy: 'agent', lastActivity: stale, pinned: true })
    writeSkill(root, 'user-stale', { createdBy: 'user', lastActivity: stale })

    const result = runSkillCurator(root, { now, staleDays: 45 })

    expect(result.scanned).toBe(4)
    expect(result.archived).toEqual(['agent-stale'])
    expect(result.skipped.sort()).toEqual(['agent-fresh', 'agent-pinned', 'user-stale'])
    expect(result.errors).toEqual([])

    expect(existsSync(join(root, 'agent-stale'))).toBe(false)
    expect(existsSync(join(root, '.archive', 'agent-stale', 'SKILL.md'))).toBe(true)
    const archivedUsage = JSON.parse(
      readFileSync(join(root, '.archive', 'agent-stale', '.usage.json'), 'utf-8'),
    )
    expect(archivedUsage.status).toBe('archived')

    // 用户 / 置顶 / 新鲜 skill 原地保留
    expect(existsSync(join(root, 'user-stale', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(root, 'agent-pinned', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(root, 'agent-fresh', 'SKILL.md'))).toBe(true)
  })

  it('candidate 按较短周期归档，trial 仍按 stale 周期', () => {
    const root = makeRoot()
    const twentyDaysAgo = new Date(now.getTime() - 20 * 24 * 60 * 60 * 1000).toISOString()
    writeSkill(root, 'agent-candidate', {
      createdBy: 'agent', lastActivity: twentyDaysAgo, status: 'candidate',
    })
    writeSkill(root, 'agent-trial', {
      createdBy: 'agent', lastActivity: twentyDaysAgo, status: 'trial',
    })

    const result = runSkillCurator(root, { now, staleDays: 45, candidateDays: 14 })
    expect(result.archived).toEqual(['agent-candidate'])
    expect(result.skipped).toContain('agent-trial')
  })

  it('dryRun 只返回候选，不移动目录', () => {
    const root = makeRoot()
    writeSkill(root, 'agent-stale', { createdBy: 'agent', lastActivity: stale })

    const result = runSkillCurator(root, { now, staleDays: 45, dryRun: true })
    expect(result.archived).toEqual(['agent-stale'])
    expect(existsSync(join(root, 'agent-stale', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(root, '.archive'))).toBe(false)
  })

  it('无 usage 文件时按 SKILL.md 修改时间判断，user 创建不归档', () => {
    const root = makeRoot()
    writeSkill(root, 'legacy-user')
    const result = runSkillCurator(root, { now, staleDays: 45 })
    expect(result.archived).toEqual([])
    expect(existsSync(join(root, 'legacy-user', 'SKILL.md'))).toBe(true)
  })

  it('已归档的 skill 不会重复归档', () => {
    const root = makeRoot()
    writeSkill(root, 'agent-stale', { createdBy: 'agent', lastActivity: stale })
    runSkillCurator(root, { now, staleDays: 45 })
    const second = runSkillCurator(root, { now, staleDays: 45 })
    expect(second.archived).toEqual([])
  })
})
