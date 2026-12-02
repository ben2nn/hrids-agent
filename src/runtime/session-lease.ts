// SessionLease —— 会话单写者租约（跨进程）
//
// 设计：
//   - 每个会话目录一个 `.session.lock`，内容 { token, pid, startedAt, heartbeat }
//   - 原子创建（open 'wx'）保证同一时刻只有一个进程持有
//   - 心跳过期（TTL）后允许接管
//   - 释放时校验 token，避免误删其他进程的租约

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs'
import { join } from 'path'
import { randomBytes } from 'crypto'
import { logger } from '../core/logger.js'

const log = logger.child({ component: 'session-lease' })

const LEASE_FILE = '.session.lock'
/** 锁文件已创建但内容尚未写完的宽限期（避免并发进程把空锁误判为过期） */
const INCOMPLETE_GRACE_MS = 5000

export interface SessionLeaseOptions {
  ttlMs?: number
  now?: () => number
}

interface LeasePayload {
  token: string
  pid: number
  startedAt: number
  heartbeat: number
}

export class SessionLease {
  private released = false
  private renewTimer: ReturnType<typeof setInterval> | null = null

  private constructor(
    private readonly path: string,
    private readonly payload: LeasePayload,
    private readonly ttlMs: number,
    private readonly now: () => number,
  ) {}

  static acquire(sessionDir: string, opts: SessionLeaseOptions = {}): SessionLease | null {
    const ttlMs = opts.ttlMs ?? 10 * 60 * 1000
    const now = opts.now ?? Date.now
    mkdirSync(sessionDir, { recursive: true })
    const path = join(sessionDir, LEASE_FILE)

    for (let attempt = 0; attempt < 2; attempt++) {
      const payload: LeasePayload = {
        token: randomBytes(12).toString('hex'),
        pid: process.pid,
        startedAt: now(),
        heartbeat: now(),
      }

      try {
        const fd = openSync(path, 'wx')
        try {
          writeFileSync(fd, JSON.stringify(payload), 'utf-8')
        } finally {
          closeSync(fd)
        }
        return new SessionLease(path, payload, ttlMs, now)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err

        const existing = readLease(path)
        if (!existing) {
          // 文件存在但内容不可读：可能是另一个进程刚 open('wx') 尚未写完。
          // 宽限期内视为被占用，避免两个进程同时接管。
          if (!isAbandoned(path, ttlMs, now())) return null
          try { unlinkSync(path) } catch { /* 已被其他进程清理 */ }
          continue
        }
        if (isStale(existing, path, ttlMs, now())) {
          // 复核内容仍是同一份过期租约再删除：缩小"判定过期到 unlink 之间
          // 被其他进程接管重建、旧判定误删新锁"的竞态窗口。
          // 文件系统无原子 CAS，无法完全消除该窗口，只能收敛。
          const current = readLease(path)
          if (!current) return null
          if (current.token !== existing.token || current.heartbeat !== existing.heartbeat) {
            return null // 锁已被其他进程重建，本轮放弃
          }
          try { unlinkSync(path) } catch { return null }
          continue
        }
        return null
      }
    }

    return null
  }

  /** 读取当前租约持有者（不修改） */
  static readHolder(sessionDir: string): LeasePayload | null {
    return readLease(join(sessionDir, LEASE_FILE))
  }

  renew(): boolean {
    if (this.released) return false
    // 先校验 token：若锁已被其他进程接管，绝不覆盖他人租约
    const current = readLease(this.path)
    if (current?.token !== this.payload.token) return false

    this.payload.heartbeat = this.now()
    const tmp = `${this.path}.${process.pid}.${Date.now()}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(this.payload), 'utf-8')
      renameSync(tmp, this.path)
      return true
    } catch {
      try { unlinkSync(tmp) } catch { /* 忽略 */ }
      // 续约失败不抛出；调用方可在下一次 renew 重试
      return false
    }
  }

  /**
   * 启动后台自动续约：周期性刷新 heartbeat，防止长会话被其他进程
   * 按 TTL 过期接管（形成双写者）。默认每 TTL/3 续约一次。
   * renew 失败时区分两种情况：锁 token 已变（被接管）→ 停止续约；
   * token 未变（Windows 上与读方 rename/读写瞬时冲突）→ 保留定时器下轮重试。
   */
  startAutoRenew(intervalMs?: number): void {
    this.stopAutoRenew()
    const interval = intervalMs ?? Math.max(1000, Math.floor(this.ttlMs / 3))
    this.renewTimer = setInterval(() => {
      if (this.renew()) return
      const current = readLease(this.path)
      if (current?.token !== this.payload.token) {
        this.stopAutoRenew()
        // 续约失败是"单写者保证已失效"的信号：持有方仍在写即构成双写，必须显式告警
        log.warn('会话租约已被其他进程接管，自动续约停止；继续写入存在双写风险', {
          pid: this.payload.pid,
          path: this.path,
        })
      }
    }, interval)
    this.renewTimer.unref()
  }

  stopAutoRenew(): void {
    if (this.renewTimer) {
      clearInterval(this.renewTimer)
      this.renewTimer = null
    }
  }

  release(): void {
    if (this.released) return
    this.released = true
    this.stopAutoRenew()
    try {
      const current = readLease(this.path)
      if (current?.token === this.payload.token) {
        unlinkSync(this.path)
      }
    } catch {
      // 已不存在或不可读，视为已释放
    }
  }

  get holder(): Readonly<LeasePayload> {
    return { ...this.payload }
  }
}

function readLease(path: string): LeasePayload | null {
  if (!existsSync(path)) return null
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<LeasePayload>
    if (typeof raw.token !== 'string' || typeof raw.pid !== 'number') return null
    return {
      token: raw.token,
      pid: raw.pid,
      startedAt: raw.startedAt ?? 0,
      heartbeat: raw.heartbeat ?? 0,
    }
  } catch {
    return null
  }
}

function isStale(lease: LeasePayload, path: string, ttlMs: number, now: number): boolean {
  if (lease.heartbeat > 0) return now - lease.heartbeat > ttlMs

  // heartbeat 缺失/损坏时退回文件 mtime
  try {
    const mtime = statSync(path).mtimeMs
    return now - mtime > ttlMs
  } catch {
    return true
  }
}

/** 锁文件存在但无法解析时，只有超过宽限期才允许接管 */
function isAbandoned(path: string, ttlMs: number, now: number): boolean {
  try {
    const mtime = statSync(path).mtimeMs
    return now - mtime > Math.min(ttlMs, INCOMPLETE_GRACE_MS)
  } catch {
    return true
  }
}
