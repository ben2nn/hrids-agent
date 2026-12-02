// 集成回归：turn_limit 自动续跑护栏（审查 P1 修复）
//
// 旧实现：_runWithContinuation 的 hitTurnLimit 分支无次数/Inbox 护栏，
// 只要每轮都撞上限就会无限自动续跑，持续消耗 LLM。
// 修复后：最多自动续跑 3 次（初始 1 次 + 续跑 3 次 = 4 个 run），然后停止。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { writeFileSync } from 'node:fs'
import { startGateway, type GatewayHandle, type WsHandle } from '../helpers/gatewayHarness.js'
import { getTestConfigDir, resetTestHome } from '../helpers/tempHome.js'

/** 伪造 OpenAI 兼容 SSE provider：每轮都返回一个 glob 工具调用（只读，ask 模式免询问） */
function startToolCallProvider(delayMs = 30): Promise<{ server: Server; baseUrl: string }> {
  let calls = 0
  const server = createServer((req, res) => {
    req.resume()
    calls++
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    const send = (obj: unknown) => {
      try { res.write(`data: ${JSON.stringify(obj)}\n\n`) } catch { /* ignore */ }
    }
    setTimeout(() => {
      send({ choices: [{ delta: { tool_calls: [{ index: 0, id: `tc-${calls}`, function: { name: 'glob', arguments: '{"pattern":"*.ts"}' } }] } }] })
      send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })
      try { res.write('data: [DONE]\n\n'); res.end() } catch { /* ignore */ }
    }, delayMs)
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1` })
    })
  })
}

describe('turn_limit 自动续跑护栏', () => {
  let gateway: GatewayHandle
  let fake: { server: Server; baseUrl: string }

  beforeAll(async () => {
    resetTestHome()
    // maxTurns=1：每次 run 走 1 步（工具调用未完）即判 turn_limit
    writeFileSync(`${getTestConfigDir()}/config.yaml`, [
      'agent:',
      '  maxTurns: 1',
    ].join('\n'), 'utf-8')
    fake = await startToolCallProvider()
    gateway = await startGateway()
  })

  afterAll(async () => {
    await gateway.stop()
    await new Promise<void>(resolve => fake.server.close(() => resolve()))
    resetTestHome()
  })

  it('持续撞上限的任务最多自动续跑 3 次后停止', async () => {
    const res = await gateway.fetch('/sessions', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', model: 'fake', baseUrl: fake.baseUrl, permissionMode: 'ask' }),
    })
    expect(res.status).toBe(200)
    const sessionId = (await res.json() as { id: string }).id
    const ws: WsHandle = await gateway.connect(sessionId)
    try {
      await ws.waitFor(m => m.type === 'ready')
      ws.send({ type: 'message', content: '开始一个永远做不完的任务' })

      // 护栏生效：初始 1 次 + 自动续跑 3 次 = 4 个 run，各产生一个 done
      const seen = await ws.waitFor(m =>
        ws.messages.filter(x => x.type === 'done').length >= 4, 20000)
      void seen

      // 安定期：护栏应已停止续跑，不再有新的 run
      await new Promise(resolve => setTimeout(resolve, 1500))
      const doneCount = ws.messages.filter(m => m.type === 'done').length
      expect(doneCount).toBe(4)

      // 注入的自动续跑用户消息恰好 3 条
      const historyRes = await gateway.fetch(`/sessions/${sessionId}/messages`)
      const history = await historyRes.json() as Array<{ type: string; content?: string }>
      const continuations = history
        .filter(m => m.type === 'user' && String(m.content).includes('请继续执行之前未完成的任务'))
      expect(continuations).toHaveLength(3)
    } finally {
      await ws.close()
      await gateway.fetch(`/sessions/${sessionId}`, { method: 'DELETE' })
    }
  }, 40000)
})
