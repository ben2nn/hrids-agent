import { describe, it, expect } from 'vitest'
import { LlmError, sanitizeErrorForLog, sanitizeProviderError } from '../../src/core/LlmError.js'

describe('provider error sanitization', () => {
  it('只保留状态码与 code/type，不泄露原始 message', () => {
    const body = JSON.stringify({
      error: {
        code: 'invalid_request_error',
        type: 'invalid_request',
        message: 'prompt: 这是不应进入日志的用户上下文 secret-token',
      },
    })
    const safe = sanitizeProviderError(400, body)
    expect(safe).toBe('HTTP 400 (invalid_request_error / invalid_request)')
    expect(safe).not.toContain('secret-token')
    expect(safe).not.toContain('用户上下文')
  })

  it('非 JSON 响应不返回原文', () => {
    const safe = sanitizeProviderError(500, 'upstream error: secret prompt text')
    expect(safe).toBe('HTTP 500')
    expect(safe).not.toContain('secret')
  })

  it('可从未知文本中提取 code 字段', () => {
    expect(sanitizeProviderError(429, '{"code":"rate_limit_exceeded"}'))
      .toBe('HTTP 429 (rate_limit_exceeded)')
  })

  it('日志摘要不包含 Error.message', () => {
    expect(sanitizeErrorForLog(new Error('secret prompt text'))).toBe('Error')
    expect(sanitizeErrorForLog(new LlmError('auth_error', 'secret prompt text', false)))
      .toBe('auth_error')
  })
})
