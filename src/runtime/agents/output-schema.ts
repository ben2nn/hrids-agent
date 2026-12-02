// 子 Agent 输出契约 —— JSON Schema 子集校验
//
// 设计：
//   - 不引入 ajv；只支持 agent 结果契约常用的关键字
//   - 校验失败保留原始文本，并标记 schema_valid=false
//   - 不因校验失败丢弃结果，父 Agent 可自行决定重试或降级

export interface SchemaValidation {
  valid: boolean
  errors: string[]
  /** 通过校验/解析后的结构化值；解析失败时为 undefined */
  value?: unknown
}

const MAX_DEPTH = 12

export function validateOutputSchema(schema: unknown, raw: string): SchemaValidation {
  if (!schema || typeof schema !== 'object') {
    return { valid: true, errors: [], value: raw }
  }

  const parsed = tryParseJson(raw)
  if (parsed === undefined) {
    const errors = ['输出不是有效 JSON']
    return { valid: false, errors }
  }

  const errors: string[] = []
  validateNode(schema as Record<string, unknown>, parsed, '$', errors, 0)
  return { valid: errors.length === 0, errors, value: parsed }
}

/** 从模型输出中提取 JSON（容忍 ```json 包裹与前后说明文字） */
export function tryParseJson(raw: string): unknown {
  const trimmed = raw.trim()
  const candidates = [trimmed]
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced?.[1]) candidates.push(fenced[1].trim())
  const braceIndex = trimmed.indexOf('{')
  const bracketIndex = trimmed.indexOf('[')
  const firstBrace = braceIndex < 0
    ? bracketIndex
    : bracketIndex < 0 ? braceIndex : Math.min(braceIndex, bracketIndex)
  const lastBrace = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'))
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1))
  }
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate)
    } catch {
      // 尝试下一个候选
    }
  }
  return undefined
}

function validateNode(
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
  errors: string[],
  depth: number,
): void {
  if (depth > MAX_DEPTH) {
    errors.push(`${path}: schema 嵌套过深`)
    return
  }

  const type = schema.type
  if (typeof type === 'string' && !matchesType(type, value)) {
    errors.push(`${path}: 期望 ${type}，实际 ${describeType(value)}`)
    return
  }

  if (Array.isArray(schema.enum)) {
    const allowed = schema.enum
    if (!allowed.some(item => jsonEqual(item, value))) {
      errors.push(`${path}: 不在枚举范围内`)
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: 长度小于 ${schema.minLength}`)
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: 长度大于 ${schema.maxLength}`)
    }
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern).test(value)) errors.push(`${path}: 不匹配 pattern`)
      } catch {
        errors.push(`${path}: pattern 无效`)
      }
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: 小于 minimum ${schema.minimum}`)
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: 大于 maximum ${schema.maximum}`)
    }
  }

  if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    value.forEach((item, index) => {
      validateNode(schema.items as Record<string, unknown>, item, `${path}[${index}]`, errors, depth + 1)
    })
  }

  if (isPlainObject(value) && isPlainObject(schema.properties)) {
    const properties = schema.properties as Record<string, unknown>
    const required = Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === 'string') : []
    for (const key of required) {
      if (!(key in value)) errors.push(`${path}.${key}: 缺少必填字段`)
    }
    for (const [key, childSchema] of Object.entries(properties)) {
      if (!(key in value) || typeof childSchema !== 'object' || childSchema === null) continue
      validateNode(childSchema as Record<string, unknown>, (value as Record<string, unknown>)[key], `${path}.${key}`, errors, depth + 1)
    }
  }
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'object': return isPlainObject(value)
    case 'array': return Array.isArray(value)
    case 'string': return typeof value === 'string'
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'boolean': return typeof value === 'boolean'
    case 'null': return value === null
    default: return true
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function describeType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function jsonEqual(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}
