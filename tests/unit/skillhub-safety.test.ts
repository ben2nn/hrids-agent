import { describe, it, expect } from 'vitest'
import { SkillHubInstallTool, SkillHubUninstallTool } from '../../src/tools/SkillHubTool.js'

describe('SkillHub path/command safety', () => {
  it('安装时拒绝目录逃逸的 skill_id', async () => {
    const result = await SkillHubInstallTool.execute({
      skill_id: '../../evil',
      scope: 'user',
      force: false,
    })
    expect(result.type).toBe('error')
    expect('message' in result ? result.message : '').toContain('非法字符')
  })

  it('卸载时拒绝目录逃逸的 skill_id', async () => {
    const result = await SkillHubUninstallTool.execute({
      skill_id: '../../evil',
      scope: 'user',
    })
    expect(result.type).toBe('error')
    expect('message' in result ? result.message : '').toContain('非法字符')
  })
})
