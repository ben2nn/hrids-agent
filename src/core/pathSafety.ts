// 路径安全检查工具函数
// 防止路径穿越、Shell 展开注入、危险删除等攻击

import { existsSync, realpathSync } from 'fs'
import { homedir } from 'os'
import { basename, dirname, isAbsolute, relative, resolve } from 'path'

export type PathSafetyResult =
  | { safe: true }
  | { safe: false; reason: string }

export type SafeToolPathResult =
  | { safe: true; path: string }
  | { safe: false; reason: string }

/** 敏感目录/文件名：即使位于工作目录内也不允许文件工具访问 */
const SENSITIVE_DIRS = new Set(['.git', '.ssh', '.aws', '.gnupg', '.kube', '.docker'])
const SENSITIVE_FILES = new Set([
  '.env', '.npmrc', '.netrc', '.git-credentials',
  'id_rsa', 'id_ed25519', 'credentials', 'credentials.json',
])
const SAFE_ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template'])

/**
 * 将工具输入路径解析为真实绝对路径，并校验其位于 cwd 内、不是敏感凭据文件。
 * 使用 realpath 防止通过软链逃逸工作目录。
 */
export function resolveSafeToolPath(
  inputPath: string,
  cwd: string,
  opts: { write?: boolean } = {},
): SafeToolPathResult {
  if (inputPath.includes('$') || inputPath.includes('%')) {
    return {
      safe: false,
      reason: '路径中包含 Shell 变量展开语法（$ 或 %），存在安全风险，请使用绝对路径或相对路径',
    }
  }

  if (inputPath.startsWith('~') && inputPath !== '~' && !inputPath.startsWith('~/') && !inputPath.startsWith('~\\')) {
    return {
      safe: false,
      reason: '路径中包含不支持的 tilde 变体（~user、~+、~- 等），请使用绝对路径',
    }
  }

  const expandedPath = inputPath.startsWith('~/') || inputPath.startsWith('~\\')
    ? homedir() + inputPath.slice(1)
    : inputPath === '~'
      ? homedir()
      : inputPath

  const absPath = isAbsolute(expandedPath) ? resolve(expandedPath) : resolve(cwd, expandedPath)
  const realCwd = realpathForNonexistent(cwd)
  const realTarget = realpathForNonexistent(absPath)

  if (opts.write) {
    const home = homedir()
    if (dirname(realTarget) === home) {
      return {
        safe: false,
        reason: `不允许直接写入用户主目录根层级 (${home})，请使用相对路径或写入子目录`,
      }
    }
  }

  if (!isWithinRoot(realCwd, realTarget)) {
    return {
      safe: false,
      reason: `路径超出允许的工作目录 (${realCwd})：${realTarget}`,
    }
  }

  if (isSensitivePath(realTarget)) {
    return {
      safe: false,
      reason: `不允许访问敏感凭据文件：${realTarget}`,
    }
  }

  return { safe: true, path: realTarget }
}

/** 判断 target 是否位于 root 内（包含 root 本身） */
export function isWithinRoot(root: string, target: string): boolean {
  const rel = relative(realpathForNonexistent(root), realpathForNonexistent(target))
  if (rel === '') return true
  const first = rel.split(/[\\/]/)[0]
  return first !== '..' && !isAbsolute(rel)
}

function realpathForNonexistent(path: string): string {
  let current = resolve(path)
  const suffix: string[] = []
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    suffix.unshift(basename(current))
    current = parent
  }
  try {
    current = realpathSync(current)
  } catch {
    // 保留原路径
  }
  return resolve(current, ...suffix)
}

function isSensitivePath(absPath: string): boolean {
  const segments = absPath.replace(/\\/g, '/').split('/').filter(Boolean)
  if (segments.some(s => SENSITIVE_DIRS.has(s))) return true
  const file = basename(absPath).toLowerCase()
  if (SAFE_ENV_TEMPLATES.has(file)) return false
  if (SENSITIVE_FILES.has(file)) return true
  if (file.startsWith('.env.')) return true
  return false
}

/**
 * 对写/编辑操作的目标路径做安全检查。
 * 兼容旧调用方：只返回 safe/reason；需要真实路径请用 resolveSafeToolPath。
 */
export function checkWritePath(inputPath: string, cwd: string): PathSafetyResult {
  const result = resolveSafeToolPath(inputPath, cwd, { write: true })
  return result.safe ? { safe: true } : { safe: false, reason: result.reason }
}

/**
 * 检查 rm/Remove-Item 等删除命令的目标路径是否危险。
 * 危险路径：根目录、home 目录、根目录直接子目录、Windows 盘符根目录等。
 */
export function isDangerousRemovalPath(targetPath: string): boolean {
  // 通配符 * 或以 /* 结尾
  const normalized = targetPath.replace(/\\/g, '/')
  if (normalized === '*' || normalized.endsWith('/*') || normalized.endsWith('\\*')) {
    return true
  }

  // 根目录
  if (normalized === '/') return true

  // Windows 盘符根目录（C:\ 或 C:/）
  if (/^[A-Za-z]:[/\\]?$/.test(targetPath)) return true

  // 用户主目录
  const home = homedir().replace(/\\/g, '/')
  const normalizedHome = home.endsWith('/') ? home.slice(0, -1) : home
  if (normalized === normalizedHome || normalized === normalizedHome + '/') return true

  // 根目录的直接子目录（/usr、/etc、/tmp 等）
  const parent = normalized.replace(/\/$/, '').split('/').slice(0, -1).join('/')
  if (parent === '') return true  // 直接子目录，parent 为空字符串

  // Windows 盘符直接子目录（C:/Windows、C:/Users 等）
  if (/^[A-Za-z]:\/[^/]+$/.test(normalized)) return true

  return false
}
