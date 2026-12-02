import { readdirSync, readFileSync, statSync, lstatSync, existsSync } from 'fs'
import { join, relative } from 'path'
import { z } from 'zod'
import { buildTool } from '../core/Tool.js'
import { getGlobalCwd } from '../core/cwd.js'
import { resolveSafeToolPath } from '../core/pathSafety.js'

const inputSchema = z.object({
  pattern: z.string().describe('正则表达式搜索模式'),
  path: z.string().optional().describe('搜索路径，默认为当前工作目录'),
  include: z.string().optional().describe('文件扩展名过滤，如 .ts 或 .py（含点号）'),
  caseSensitive: z.boolean().optional().describe('是否区分大小写，默认 false'),
  maxResults: z.number().optional().describe('最大返回结果数，默认 100'),
})

// 需要跳过的目录
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', '.nuxt',
  'coverage', '.cache', '__pycache__', '.venv', 'venv',
])

// 纯 Node.js 实现的递归文件搜索，跨平台兼容
function searchFiles(
  dir: string,
  regex: RegExp,
  includeExt: string | undefined,
  results: string[],
  maxResults: number,
  rootDir: string,
): void {
  if (results.length >= maxResults) return

  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }

  for (const entry of entries) {
    if (results.length >= maxResults) break
    const fullPath = join(dir, entry)

    let stat
    try {
      // 不跟随软链，避免逃逸工作目录
      stat = lstatSync(fullPath)
    } catch {
      continue
    }
    if (stat.isSymbolicLink()) continue

    if (stat.isDirectory()) {
      if (!SKIP_DIRS.has(entry)) {
        searchFiles(fullPath, regex, includeExt, results, maxResults, rootDir)
      }
      continue
    }

    // 扩展名过滤
    if (includeExt && !entry.endsWith(includeExt)) continue

    // 跳过二进制文件（简单判断：文件名含常见二进制扩展名）
    const binaryExts = ['.png', '.jpg', '.jpeg', '.gif', '.ico', '.woff', '.woff2',
      '.ttf', '.eot', '.pdf', '.zip', '.tar', '.gz', '.exe', '.dll', '.so', '.dylib']
    if (binaryExts.some(ext => entry.endsWith(ext))) continue

    // 跳过大文件（>10MB），防止 OOM
    if (stat.size > 10 * 1024 * 1024) continue

    let content: string
    try {
      content = readFileSync(fullPath, 'utf-8')
    } catch {
      continue
    }

    const lines = content.split('\n')
    for (let i = 0; i < lines.length; i++) {
      if (results.length >= maxResults) break
      // 截断超长行防止 ReDoS（正则在超长字符串上可能指数级回溯）
      const line = lines[i].length > 10000 ? lines[i].slice(0, 10000) : lines[i]
      if (regex.test(line)) {
        const relPath = relative(rootDir, fullPath)
        results.push(`${relPath}:${i + 1}: ${lines[i].trimEnd()}`)
      }
    }
  }
}

/** 保守拦截常见灾难性回溯模式（嵌套量词/相邻量词） */
function looksLikeReDoS(pattern: string): boolean {
  if (/\([^)]*[+*][^)]*\)[+*{?]/.test(pattern)) return true
  if (/(\.\*|\.\+)[+*{]/.test(pattern)) return true
  if (/[+*]\s*[+*]/.test(pattern)) return true
  return false
}

export const GrepTool = buildTool({
  name: 'grep',
  description: `在文件中搜索文本模式，返回匹配行及行号。
适用场景：在代码库中查找函数定义、配置项、错误信息等文本内容
不适用场景：查找文件路径 → 用 glob | 读取整个文件 → 用 file_read

使用建议：
- 用 include 参数限定文件类型（如 .ts）减少噪音
- 搜索结果告诉你文件和行号，用 file_read(path, startLine, endLine) 精读上下文
- 不确定搜索词时，先用宽泛关键词，再根据结果缩小范围
- ⚠️ 禁止凭记忆声称"没有这个函数"——必须先 grep 验证`,
  inputSchema,
  readonly: true,
  stormExempt: true,  // 只读操作，豁免风暴检测
  capabilities: { parallelSafe: true },

  describe(input) {
    return `搜索内容: ${input.pattern}`
  },

  async execute(input) {
    const cwd = getGlobalCwd()
    const rootSafety = resolveSafeToolPath(input.path ?? '.', cwd)
    if (!rootSafety.safe) {
      return { type: 'error', message: rootSafety.reason }
    }
    const searchRoot = rootSafety.path

    if (!existsSync(searchRoot)) {
      return { type: 'error', message: `路径不存在: ${searchRoot}` }
    }

    if (input.pattern.length > 500 || looksLikeReDoS(input.pattern)) {
      return { type: 'error', message: '正则表达式过于复杂或存在回溯风险，请简化后重试' }
    }

    let regex: RegExp
    try {
      regex = new RegExp(input.pattern, input.caseSensitive ? '' : 'i')
    } catch {
      return { type: 'error', message: `无效的正则表达式: ${input.pattern}` }
    }

    const maxResults = Math.min(Math.max(input.maxResults ?? 100, 1), 500)
    const results: string[] = []

    const stat = statSync(searchRoot)
    if (stat.isFile()) {
      // 单文件搜索
      try {
        const content = readFileSync(searchRoot, 'utf-8')
        const lines = content.split('\n')
        for (let i = 0; i < lines.length && results.length < maxResults; i++) {
          const line = lines[i].length > 10000 ? lines[i].slice(0, 10000) : lines[i]
          if (regex.test(line)) {
            results.push(`${searchRoot}:${i + 1}: ${lines[i].trimEnd()}`)
          }
        }
      } catch (err) {
        return { type: 'error', message: `读取文件失败: ${String(err)}` }
      }
    } else {
      searchFiles(searchRoot, regex, input.include, results, maxResults, searchRoot)
    }

    if (results.length === 0) return { type: 'success', output: '未找到匹配内容' }

    const output = results.join('\n')
    const suffix = results.length >= maxResults ? `\n\n[已达到最大结果数 ${maxResults}，可能有更多匹配]` : ''
    return { type: 'success', output: output + suffix }
  },
})
