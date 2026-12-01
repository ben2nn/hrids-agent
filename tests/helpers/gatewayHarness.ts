// Gateway 集成测试夹层：随机端口 + HTTP/WS 客户端
import WebSocket from 'ws'
import { createGateway, type GatewayConfig } from '../../src/gateway/server.js'

export interface GatewayHandle {
  baseUrl: string
  wsUrl: string
  port: number
  fetch(path: string, init?: RequestInit, token?: string): Promise<Response>
  connect(sessionId: string, token?: string): Promise<WsHandle>
  stop(): Promise<void>
}

export interface WsHandle {
  ws: WebSocket
  messages: Array<Record<string, unknown>>
  waitFor(predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>
  send(msg: Record<string, unknown>): void
  close(): Promise<void>
}

export async function startGateway(config: GatewayConfig = {}): Promise<GatewayHandle> {
  const gateway = createGateway({
    host: '127.0.0.1',
    port: 0,
    ...config,
  })
  await gateway.start()
  const port = gateway.getPort()
  const baseUrl = `http://127.0.0.1:${port}`

  return {
    baseUrl,
    wsUrl: `ws://127.0.0.1:${port}`,
    port,
    async fetch(path, init = {}, token) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(init.headers as Record<string, string> | undefined),
      }
      if (token) headers.Authorization = `Bearer ${token}`
      return fetch(`${baseUrl}${path}`, { ...init, headers })
    },
    connect(sessionId, token) {
      return connectWs(`${baseUrl}/sessions/${sessionId}/stream`, token)
    },
    async stop() {
      await gateway.stop(1000)
    },
  }
}

export function connectWs(url: string, token?: string): Promise<WsHandle> {
  const fullUrl = token ? `${url}?token=${encodeURIComponent(token)}` : url
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(fullUrl)
    const messages: Array<Record<string, unknown>> = []
    const waiters: Array<{
      predicate: (msg: Record<string, unknown>) => boolean
      resolve: (msg: Record<string, unknown>) => void
      reject: (err: Error) => void
      timer: ReturnType<typeof setTimeout>
    }> = []

    ws.on('message', (data) => {
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(data.toString()) as Record<string, unknown>
      } catch {
        return
      }
      messages.push(msg)
      for (let i = waiters.length - 1; i >= 0; i--) {
        const waiter = waiters[i]
        if (waiter.predicate(msg)) {
          clearTimeout(waiter.timer)
          waiters.splice(i, 1)
          waiter.resolve(msg)
        }
      }
    })

    ws.on('error', reject)
    ws.on('open', () => {
      resolve({
        ws,
        messages,
        waitFor(predicate, timeoutMs = 5000) {
          const existing = messages.find(predicate)
          if (existing) return Promise.resolve(existing)
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const index = waiters.findIndex(w => w.timer === timer)
              if (index >= 0) waiters.splice(index, 1)
              rej(new Error(`等待 WebSocket 消息超时（${timeoutMs}ms）`))
            }, timeoutMs)
            waiters.push({ predicate, resolve: res, reject: rej, timer })
          })
        },
        send(msg) {
          ws.send(JSON.stringify(msg))
        },
        close() {
          return new Promise<void>(res => {
            if (ws.readyState === WebSocket.CLOSED) return res()
            ws.once('close', () => res())
            ws.close()
          })
        },
      })
    })
  })
}
