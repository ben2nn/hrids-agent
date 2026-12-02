// Skill 用量统计 —— 每个 skill 目录下的 .usage.json
//
// 设计：
//   - 只记录行为事实（use/view/patch、最后活跃时间、创建者、置顶、状态）
//   - 读取失败或字段缺失时回退安全默认值，不影响 skill 使用
//   - 原子写入（tmp + rename），避免并发写坏文件

import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { basename, join } from 'path'
import { logger } from '../core/logger.js'

const log = logger.child({ component: 'skill-usage' })
const USAGE_FILE = '.usage.json'

export type SkillUsageAction = 'use' | 'view' | 'patch'
export type SkillCreatedBy = 'user' | 'agent'
export type SkillStatus = 'candidate' | 'trial' | 'active' | 'stale' | 'archived'

export interface SkillUsage {
  name: string
  createdBy: SkillCreatedBy
  useCount: number
  viewCount: number
  patchCount: number
  /** ISO 时间；从未使用时为空字符串 */
  lastActivity: string
  status: SkillStatus
  pinned: boolean
}

export interface SkillUsageInit {
  name?: string
  createdBy?: SkillCreatedBy
}

function usagePath(skillDir: string): string {
  return join(skillDir, USAGE_FILE)
}

export function readSkillUsage(skillDir: string): SkillUsage {
  const path = usagePath(skillDir)
  const fallback = defaultUsage(basename(skillDir))
  if (!existsSync(path)) return fallback
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<SkillUsage>
    return {
      name: typeof raw.name === 'string' && raw.name ? raw.name : fallback.name,
      createdBy: raw.createdBy === 'agent' ? 'agent' : 'user',
      useCount: nonNegative(raw.useCount),
      viewCount: nonNegative(raw.viewCount),
      patchCount: nonNegative(raw.patchCount),
      lastActivity: typeof raw.lastActivity === 'string' ? raw.lastActivity : '',
      status: isSkillStatus(raw.status) ? raw.status : 'active',
      pinned: raw.pinned === true,
    }
  } catch (err) {
    log.warn('读取 skill usage 失败，使用默认值', { skillDir, error: String(err) })
    return fallback
  }
}

/**
 * 确保 usage 文件存在。已存在时只补缺失字段，不覆盖 createdBy / 计数；
 * createdBy 仅在首次创建时由调用方指定。
 * 返回当前（合并后的）usage。
 */
export function ensureSkillUsage(skillDir: string, init: SkillUsageInit = {}): SkillUsage {
  const existed = existsSync(usagePath(skillDir))
  const current = readSkillUsage(skillDir)
  const createdBy = existed ? current.createdBy : (init.createdBy ?? current.createdBy)
  const next: SkillUsage = {
    ...current,
    name: init.name ?? current.name,
    createdBy,
    // 新产生的 agent 技能先进入 candidate；用户技能默认 active
    status: existed ? current.status : (createdBy === 'agent' ? 'candidate' : 'active'),
  }
  writeUsage(skillDir, next)
  return next
}

/** 记录一次 skill 使用/查看/修改；失败不抛出 */
export function recordSkillUsage(
  skillDir: string,
  action: SkillUsageAction,
  now: Date = new Date(),
): SkillUsage {
  const current = readSkillUsage(skillDir)
  const nextUseCount = current.useCount + (action === 'use' ? 1 : 0)
  let status = current.status
  if (action === 'use') {
    // candidate → trial（首次被使用）；trial 使用 3 次后晋级 active
    if (status === 'candidate') status = 'trial'
    else if (status === 'trial' && nextUseCount >= 3) status = 'active'
    else if (status === 'stale') status = 'active'
  }
  const next: SkillUsage = {
    ...current,
    useCount: nextUseCount,
    viewCount: current.viewCount + (action === 'view' ? 1 : 0),
    patchCount: current.patchCount + (action === 'patch' ? 1 : 0),
    lastActivity: now.toISOString(),
    status,
  }
  writeUsage(skillDir, next)
  return next
}

export function setSkillPinned(skillDir: string, pinned: boolean): SkillUsage {
  const next = { ...readSkillUsage(skillDir), pinned }
  writeUsage(skillDir, next)
  return next
}

export function setSkillStatus(skillDir: string, status: SkillStatus): SkillUsage {
  const next = { ...readSkillUsage(skillDir), status }
  writeUsage(skillDir, next)
  return next
}

function writeUsage(skillDir: string, usage: SkillUsage): void {
  try {
    const path = usagePath(skillDir)
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(usage, null, 2) + '\n', 'utf-8')
    renameSync(tmp, path)
  } catch (err) {
    log.warn('写入 skill usage 失败', { skillDir, error: String(err) })
  }
}

function defaultUsage(name: string): SkillUsage {
  return {
    name,
    createdBy: 'user',
    useCount: 0,
    viewCount: 0,
    patchCount: 0,
    lastActivity: '',
    status: 'active',
    pinned: false,
  }
}

function nonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function isSkillStatus(value: unknown): value is SkillStatus {
  return value === 'candidate'
    || value === 'trial'
    || value === 'active'
    || value === 'stale'
    || value === 'archived'
}
