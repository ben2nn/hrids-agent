// Skill Curator —— 归档长期未活跃的 agent 创建技能
//
// 原则：
//   - 只处理 createdBy === 'agent' 的 skill
//   - 用户创建的 skill、置顶的 skill 永不自动归档
//   - 归档 = 移动到 <skillsDir>/.archive/，不删除文件
//   - 任何异常只记录，不影响主流程

import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'fs'
import { join } from 'path'
import { logger } from '../core/logger.js'
import { readSkillUsage, setSkillStatus } from './usage.js'

const log = logger.child({ component: 'skill-curator' })

export interface CuratorOptions {
  /** 判定 stale 的天数，默认 45 天 */
  staleDays?: number
  /** 未被使用的 candidate 技能归档天数，默认 14 天 */
  candidateDays?: number
  now?: Date
  /** 只统计不执行归档 */
  dryRun?: boolean
}

export interface CuratorResult {
  scanned: number
  archived: string[]
  skipped: string[]
  errors: string[]
}

const ARCHIVE_DIR = '.archive'
const DAY_MS = 24 * 60 * 60 * 1000

export function runSkillCurator(skillsDir: string, options: CuratorOptions = {}): CuratorResult {
  const result: CuratorResult = { scanned: 0, archived: [], skipped: [], errors: [] }
  if (!existsSync(skillsDir)) return result

  const staleDays = options.staleDays ?? 45
  const candidateDays = options.candidateDays ?? 14
  const now = options.now ?? new Date()
  const staleCutoff = now.getTime() - staleDays * DAY_MS
  const candidateCutoff = now.getTime() - candidateDays * DAY_MS

  let entries: string[]
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.name.startsWith('.'))
      .map(e => e.name)
  } catch (err) {
    result.errors.push(`读取 skills 目录失败: ${String(err)}`)
    return result
  }

  for (const name of entries) {
    const skillDir = join(skillsDir, name)
    const skillMd = join(skillDir, 'SKILL.md')
    if (!existsSync(skillMd)) continue

    result.scanned += 1
    const usage = readSkillUsage(skillDir)

    if (usage.createdBy !== 'agent') {
      result.skipped.push(name)
      continue
    }
    if (usage.pinned) {
      result.skipped.push(name)
      continue
    }
    if (usage.status === 'archived') {
      result.skipped.push(name)
      continue
    }

    const lastActive = resolveLastActivity(skillDir, usage.lastActivity)
    const cutoff = usage.status === 'candidate' ? candidateCutoff : staleCutoff
    if (lastActive === null || lastActive > cutoff) {
      result.skipped.push(name)
      continue
    }

    if (options.dryRun) {
      result.archived.push(name)
      continue
    }

    try {
      const archiveRoot = join(skillsDir, ARCHIVE_DIR)
      mkdirSync(archiveRoot, { recursive: true })
      const target = uniqueArchivePath(archiveRoot, name)
      // 先移动，再在目标位置标记归档；移动失败时保持原状态，避免“已归档但文件仍在”
      renameSync(skillDir, target)
      setSkillStatus(target, 'archived')
      result.archived.push(name)
      log.info('已归档 stale skill', { name, target, lastActive: new Date(lastActive).toISOString() })
    } catch (err) {
      result.errors.push(`${name}: ${String(err)}`)
      log.warn('归档 skill 失败', { name, error: String(err) })
    }
  }

  return result
}

function resolveLastActivity(skillDir: string, lastActivity: string): number | null {
  if (lastActivity) {
    const parsed = Date.parse(lastActivity)
    if (Number.isFinite(parsed)) return parsed
  }
  // 缺少 usage 记录时退回 SKILL.md 修改时间
  try {
    return statSync(join(skillDir, 'SKILL.md')).mtimeMs
  } catch {
    return null
  }
}

function uniqueArchivePath(archiveRoot: string, name: string): string {
  const base = join(archiveRoot, name)
  if (!existsSync(base)) return base
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let candidate = `${base}-${stamp}`
  let i = 1
  while (existsSync(candidate)) {
    candidate = `${base}-${stamp}-${i++}`
  }
  return candidate
}
