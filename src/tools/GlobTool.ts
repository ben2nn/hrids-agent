import { glob } from 'glob'
import { relative } from 'path'
import { z } from 'zod'
import { buildTool } from '../core/Tool.js'
import { getGlobalCwd } from '../core/cwd.js'
import { isWithinRoot, resolveSafeToolPath } from '../core/pathSafety.js'

const inputSchema = z.object({
  pattern: z.string().describe('glob 匹配模式，如 src/**/*.ts'),
  cwd: z.string().optional().describe('搜索根目录，默认为当前工作目录'),
  limit: z.number().int().min(1).max(500).optional().describe('最大返回数量，默认 200'),
})

export const GlobTool = buildTool({
  name: 'glob',
  description: `用 glob 模式搜索文件路径，返回匹配的文件列表。

适用场景：查找特定类型/名称的文件（如 *.py、src/**/*.ts、**/config.json）
优势：比 bash find/ls 更快、更安全、跨平台兼容，是查找文件的首选工具

不适用场景：读取文件内容 → 用 file_read | 搜索文件内容 → 用 grep
             问候/闲聊 → 不需要任何工具

使用建议：
- 不确定文件位置时，先用宽泛模式（如 **/*.ts）缩小范围
- 结果过多时，用更具体的模式或 path 参数限定目录
- 找到文件后，用 file_read 查看内容`,
  inputSchema,
  readonly: true,
  stormExempt: true,  // 只读操作，豁免风暴检测
  capabilities: { parallelSafe: true },

  describe(input) {
    return `搜索文件: ${input.pattern}`
  },

  async execute(input) {
    try {
      const cwd = getGlobalCwd()
      const rootSafety = resolveSafeToolPath(input.cwd ?? '.', cwd)
      if (!rootSafety.safe) {
        return { type: 'error', message: rootSafety.reason }
      }
      const rootDir = rootSafety.path
      const limit = input.limit ?? 200
      const files = await glob(input.pattern, {
        cwd: rootDir,
        nodir: true,
        absolute: true,  // 先用绝对路径做安全检查
        follow: false,
      })

      // 路径边界 + 敏感路径过滤：软链指向工作区外也会被拒绝
      const safeFiles = files
        .filter(f => isWithinRoot(rootDir, f))
        .filter(f => resolveSafeToolPath(f, rootDir).safe)
        .slice(0, limit)
        .map(f => relative(rootDir, f).replace(/\\/g, '/'))  // 转回相对路径，统一用 /

      if (safeFiles.length === 0) {
        return { type: 'success', output: '未找到匹配的文件' }
      }

      const suffix = files.length > limit ? `\n…（已截断，最多显示 ${limit} 条）` : ''
      return { type: 'success', output: safeFiles.sort().join('\n') + suffix }
    } catch (err) {
      return { type: 'error', message: `搜索失败: ${String(err)}` }
    }
  },
})
