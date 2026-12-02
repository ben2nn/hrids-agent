import { describe, it, expect } from 'vitest'
import { tryParseJson, validateOutputSchema } from '../../../src/runtime/agents/output-schema.js'

describe('output schema', () => {
  it('有效对象通过校验', () => {
    const schema = {
      type: 'object',
      required: ['summary', 'files'],
      properties: {
        summary: { type: 'string', minLength: 1 },
        files: { type: 'array', items: { type: 'string' } },
      },
    }
    const result = validateOutputSchema(schema, JSON.stringify({ summary: 'ok', files: ['a.ts'] }))
    expect(result.valid).toBe(true)
    expect(result.value).toMatchObject({ summary: 'ok' })
  })

  it('缺字段/类型错误时给出路径', () => {
    const schema = {
      type: 'object',
      required: ['summary'],
      properties: { summary: { type: 'string' } },
    }
    expect(validateOutputSchema(schema, '{"files":[]}').errors[0]).toContain('summary')
    expect(validateOutputSchema(schema, '{"summary":123}').errors[0]).toContain('期望 string')
  })

  it('容忍 ```json 包裹与前后说明', () => {
    const raw = '结果如下：\n```json\n{"ok":true}\n```\n完成'
    expect(tryParseJson(raw)).toEqual({ ok: true })
  })

  it('非 JSON 输出校验失败但保留错误', () => {
    const result = validateOutputSchema({ type: 'object' }, 'plain text')
    expect(result.valid).toBe(false)
    expect(result.errors[0]).toContain('不是有效 JSON')
  })

  it('枚举与数值范围', () => {
    expect(validateOutputSchema({ enum: ['a', 'b'] }, '"c"').valid).toBe(false)
    expect(validateOutputSchema({ type: 'number', minimum: 1, maximum: 5 }, '9').valid).toBe(false)
    expect(validateOutputSchema({ type: 'integer' }, '1.5').valid).toBe(false)
  })
})
