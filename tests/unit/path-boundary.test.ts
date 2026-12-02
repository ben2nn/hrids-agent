import { describe, it, expect, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isWithinRoot, resolveSafeToolPath } from '../../src/core/pathSafety.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

describe('resolveSafeToolPath', () => {
  it('允许工作目录内路径，拒绝目录外与 ../', () => {
    const root = tempDir('hrids-root-')
    const outside = tempDir('hrids-outside-')
    writeFileSync(join(root, 'ok.txt'), 'ok', 'utf-8')
    writeFileSync(join(outside, 'secret.txt'), 'secret', 'utf-8')

    const inside = resolveSafeToolPath('ok.txt', root)
    expect(inside.safe).toBe(true)
    expect(inside.safe && inside.path).toBe(join(root, 'ok.txt'))

    expect(resolveSafeToolPath('../secret.txt', root).safe).toBe(false)
    expect(resolveSafeToolPath(join(outside, 'secret.txt'), root).safe).toBe(false)
  })

  it('拒绝敏感凭据文件，但允许 .env.example', () => {
    const root = tempDir('hrids-root-')
    writeFileSync(join(root, '.env'), 'SECRET=1', 'utf-8')
    writeFileSync(join(root, '.env.example'), 'SECRET=', 'utf-8')
    mkdirSync(join(root, '.ssh'))
    writeFileSync(join(root, '.ssh', 'id_rsa'), 'key', 'utf-8')

    expect(resolveSafeToolPath('.env', root).safe).toBe(false)
    expect(resolveSafeToolPath('.ssh/id_rsa', root).safe).toBe(false)
    expect(resolveSafeToolPath('.env.example', root).safe).toBe(true)
  })

  it('软链指向工作目录外时拒绝', () => {
    const root = tempDir('hrids-root-')
    const outside = tempDir('hrids-outside-')
    writeFileSync(join(outside, 'secret.txt'), 'secret', 'utf-8')
    try {
      symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'), 'file')
    } catch {
      return // Windows 无权限创建软链时跳过
    }
    expect(resolveSafeToolPath('link.txt', root).safe).toBe(false)
  })

  it('isWithinRoot 使用路径段而非字符串前缀', () => {
    expect(isWithinRoot('/work', '/work/a')).toBe(true)
    expect(isWithinRoot('/work', '/work')).toBe(true)
    expect(isWithinRoot('/work', '/work-evil/a')).toBe(false)
  })
})
