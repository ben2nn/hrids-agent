// 回归 BUG-18：Profile 合并优先级应为 项目级 > 全局 > 内联
import { describe, it, expect, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProfileLoader, listProfiles } from '../../src/core/coordinator/ProfileLoader.js'
import { testPath } from '../helpers/tempHome.js'

function writeProfile(file: string, name: string, description: string): void {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(
    file,
    `---\nname: ${name}\ndescription: ${description}\n---\n\n你是 ${description} 角色\n`,
    'utf-8',
  )
}

describe('ProfileLoader 优先级', () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'hrids-project-'))

  afterAll(() => {
    rmSync(projectRoot, { recursive: true, force: true })
  })

  it('项目级 profile 覆盖同名全局 profile', () => {
    writeProfile(testPath('specialists', 'priority-test.md'), 'priority-test', 'global')
    writeProfile(
      join(projectRoot, '.hrids', 'specialists', 'priority-test.md'),
      'priority-test',
      'project',
    )

    initProfileLoader([], projectRoot)
    const profile = listProfiles().find(p => p.name === 'priority-test')

    expect(profile).toBeDefined()
    expect(profile!.description).toBe('project')
    expect(profile!.systemPrompt).toContain('project')
  })
})
