// Gateway 明文密码安全策略集成测试
//
// 验证：
//   1. 默认策略拒绝明文密码登录，并返回迁移指引（而非无声失败）
//   2. scrypt 哈希密码正常登录
//   3. allowPlaintextPasswords: true 时明文可登录，且验证成功后密码
//      自动升级为 scrypt 哈希并持久化到 config.yaml
//   4. 升级后同密码再次登录成功（走哈希路径）

import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { startGateway, type GatewayHandle } from '../helpers/gatewayHarness.js'
import { hashPassword } from '../../src/gateway/server.js'
import { getTestConfigDir } from '../helpers/tempHome.js'
import { saveConfig } from '../../src/core/Config.js'

function login(gw: GatewayHandle, username: string, password: string): Promise<Response> {
  return gw.fetch('/api/login', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  })
}

describe('Gateway 明文密码策略', () => {
  it('默认拒绝明文密码登录并给出迁移指引', async () => {
    const gw = await startGateway({ users: [{ username: 'alice', password: 'plain-secret' }] })
    try {
      const res = await login(gw, 'alice', 'plain-secret')
      expect(res.status).toBe(401)
      const body = await res.json() as { error: string }
      expect(body.error).toContain('明文密码')
      expect(body.error).toContain('allowPlaintextPasswords')
    } finally {
      await gw.stop()
    }
  })

  it('scrypt 哈希密码正常登录', async () => {
    const gw = await startGateway({ users: [{ username: 'bob', password: hashPassword('bob-secret') }] })
    try {
      const res = await login(gw, 'bob', 'bob-secret')
      expect(res.status).toBe(200)
      const body = await res.json() as { token: string; mode: string }
      expect(body.token).toBeTruthy()
      expect(body.mode).toBe('jwt')
    } finally {
      await gw.stop()
    }
  })

  it('allowPlaintextPasswords: true 时明文可登录，且密码自动升级为哈希写回 config.yaml', async () => {
    const gw = await startGateway({
      users: [{ username: 'carol', password: 'carol-plain' }],
      allowPlaintextPasswords: true,
    })
    try {
      const res = await login(gw, 'carol', 'carol-plain')
      expect(res.status).toBe(200)

      // 内存与持久化中的密码均已升级
      const configFile = join(getTestConfigDir(), 'config.yaml')
      expect(existsSync(configFile)).toBe(true)
      const yaml = readFileSync(configFile, 'utf-8')
      expect(yaml).toContain('scrypt:')
      expect(yaml).not.toContain('carol-plain')

      // 升级后同密码再次登录成功（哈希路径）
      const res2 = await login(gw, 'carol', 'carol-plain')
      expect(res2.status).toBe(200)
    } finally {
      await gw.stop()
    }
  })

  it('saveConfig 深合并不破坏 config.yaml 中的其他配置', async () => {
    saveConfig({ agent: { maxTurns: 42 } })
    const gw = await startGateway({
      users: [{ username: 'dave', password: 'dave-plain' }],
      allowPlaintextPasswords: true,
    })
    try {
      await login(gw, 'dave', 'dave-plain')
      const yaml = readFileSync(join(getTestConfigDir(), 'config.yaml'), 'utf-8')
      expect(yaml).toContain('maxTurns: 42')
      expect(yaml).toContain('scrypt:')
    } finally {
      await gw.stop()
    }
  })
})
