// 测试用临时配置目录工具
//
// tests/setup.ts 已把 HRIDS_CONFIG_DIR 指向每个测试进程独立的临时目录。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function getTestConfigDir(): string {
  const dir = process.env.HRIDS_CONFIG_DIR
  if (!dir) {
    throw new Error('HRIDS_CONFIG_DIR 未设置：请确认 vitest setupFiles 已加载 tests/setup.ts')
  }
  return dir
}

/** 清空临时配置目录内容（保留目录本身） */
export function resetTestHome(): void {
  const dir = getTestConfigDir()
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
    return
  }
  for (const entry of readdirSync(dir)) {
    rmSync(join(dir, entry), { recursive: true, force: true })
  }
}

export function testPath(...segments: string[]): string {
  return join(getTestConfigDir(), ...segments)
}

export function writeTestFile(relativePath: string, content: string): string {
  const file = testPath(relativePath)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content, 'utf-8')
  return file
}

/** 读取 JSONL，自动跳过 schema marker、空行和损坏行 */
export function readJsonl<T = unknown>(file: string): T[] {
  if (!existsSync(file)) return []
  const lines = readFileSync(file, 'utf-8').split('\n')
  const out: T[] = []
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    try {
      const parsed = JSON.parse(line) as Record<string, unknown> & T
      if (parsed && typeof parsed === 'object' && '$schema' in parsed) continue
      out.push(parsed)
    } catch {
      // 损坏行跳过 —— 与生产加载逻辑保持一致
    }
  }
  return out
}
