import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionLease } from '../../../src/runtime/session-lease.js'

let dir: string | null = null
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

function tempDir(): string {
  dir = mkdtempSync(join(tmpdir(), 'hrids-lease-'))
  return dir
}

describe('SessionLease', () => {
  it('同一会话只允许一个持有者；释放后可重新获取', () => {
    const sessionDir = tempDir()
    const first = SessionLease.acquire(sessionDir)
    expect(first).not.toBeNull()

    const second = SessionLease.acquire(sessionDir)
    expect(second).toBeNull()

    first!.release()
    const third = SessionLease.acquire(sessionDir)
    expect(third).not.toBeNull()
    third!.release()
  })

  it('心跳过期后允许接管', () => {
    const sessionDir = tempDir()
    const path = join(sessionDir, '.session.lock')
    writeFileSync(path, JSON.stringify({
      token: 'stale-token',
      pid: 999999,
      startedAt: 1,
      heartbeat: 1,
    }), 'utf-8')

    const lease = SessionLease.acquire(sessionDir, { ttlMs: 1000, now: () => 10_000 })
    expect(lease).not.toBeNull()
    expect(SessionLease.readHolder(sessionDir)?.token).not.toBe('stale-token')
    lease!.release()
  })

  it('renew 更新 heartbeat', () => {
    const sessionDir = tempDir()
    let now = 1000
    const lease = SessionLease.acquire(sessionDir, { now: () => now })
    expect(lease).not.toBeNull()

    now = 2000
    expect(lease!.renew()).toBe(true)
    const holder = SessionLease.readHolder(sessionDir)
    expect(holder?.heartbeat).toBe(2000)

    lease!.release()
    expect(existsSync(join(sessionDir, '.session.lock'))).toBe(false)
  })

  it('空锁文件在宽限期内不会被接管', () => {
    const sessionDir = tempDir()
    const path = join(sessionDir, '.session.lock')
    writeFileSync(path, '', 'utf-8')

    const lease = SessionLease.acquire(sessionDir, { now: () => Date.now() })
    expect(lease).toBeNull()
  })

  it('超过宽限期的空锁文件允许接管', () => {
    const sessionDir = tempDir()
    const path = join(sessionDir, '.session.lock')
    writeFileSync(path, '', 'utf-8')
    const old = new Date(Date.now() - 60_000)
    utimesSync(path, old, old)

    const lease = SessionLease.acquire(sessionDir, { now: () => Date.now() })
    expect(lease).not.toBeNull()
    lease!.release()
  })

  it('renew 不覆盖其他 token 的租约', () => {
    const sessionDir = tempDir()
    const lease = SessionLease.acquire(sessionDir)
    expect(lease).not.toBeNull()

    const path = join(sessionDir, '.session.lock')
    const foreign = { token: 'foreign', pid: 1, startedAt: 1, heartbeat: 1 }
    writeFileSync(path, JSON.stringify(foreign), 'utf-8')

    expect(lease!.renew()).toBe(false)
    expect(SessionLease.readHolder(sessionDir)?.token).toBe('foreign')
  })

  it('释放时校验 token，不误删其他持有者', () => {
    const sessionDir = tempDir()
    const lease = SessionLease.acquire(sessionDir)
    expect(lease).not.toBeNull()

    // 模拟另一个进程接管（token 不同）
    const path = join(sessionDir, '.session.lock')
    const foreign = { token: 'foreign', pid: 1, startedAt: 1, heartbeat: 1 }
    writeFileSync(path, JSON.stringify(foreign), 'utf-8')

    lease!.release()
    const holder = SessionLease.readHolder(sessionDir)
    expect(holder?.token).toBe('foreign')
    expect(readFileSync(path, 'utf-8')).toContain('foreign')
  })

  it('startAutoRenew 周期性刷新 heartbeat；release 自动停止续约', async () => {
    const sessionDir = tempDir()
    let now = 1000
    const lease = SessionLease.acquire(sessionDir, { now: () => now, ttlMs: 3000 })
    expect(lease).not.toBeNull()

    lease!.startAutoRenew(20)
    // 先推进注入时钟（续约触发时求值），再 await 让事件循环真实执行定时器回调
    now = 5000
    await new Promise(resolve => setTimeout(resolve, 100))

    const renewed = SessionLease.readHolder(sessionDir)
    expect(renewed?.heartbeat).toBeGreaterThan(1000)

    // release 后锁删除且续约停止（无定时器泄漏）
    lease!.release()
    expect(existsSync(join(sessionDir, '.session.lock'))).toBe(false)
  })

  it('续约失败（锁被接管）时自动停止，不覆盖他人租约', async () => {
    const sessionDir = tempDir()
    const lease = SessionLease.acquire(sessionDir, { ttlMs: 3000 })
    expect(lease).not.toBeNull()

    const path = join(sessionDir, '.session.lock')
    const foreign = { token: 'foreign', pid: 2, startedAt: 1, heartbeat: 1 }
    writeFileSync(path, JSON.stringify(foreign), 'utf-8')

    lease!.startAutoRenew(20)
    // 让续约定时器真实运转若干周期（token 不匹配 → renew false → 停止）
    await new Promise(resolve => setTimeout(resolve, 120))

    expect(SessionLease.readHolder(sessionDir)?.token).toBe('foreign')
    lease!.release()
    // 他人租约仍在
    expect(SessionLease.readHolder(sessionDir)?.token).toBe('foreign')
  })
})
