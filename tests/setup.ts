// 测试全局初始化 —— 在测试文件导入业务模块之前执行
//
// 关键作用：把配置目录指向每个测试进程独立的临时目录，
// 避免测试读写真实 ~/.hrids，同时让各测试文件之间相互隔离。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const testConfigDir = mkdtempSync(join(tmpdir(), 'hrids-test-'))
process.env.HRIDS_CONFIG_DIR = testConfigDir
// 默认压低日志噪音；需要排查时用 LOG_LEVEL=debug 运行
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'error'

process.on('exit', () => {
  try {
    rmSync(testConfigDir, { recursive: true, force: true })
  } catch {
    // 清理失败不影响测试结果
  }
})
