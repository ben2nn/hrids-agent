// Token 用量和成本追踪

import { inferProviderByModel } from './providers/registry.js'
import { logger } from './logger.js'

const log = logger.child({ component: 'cost-tracker' })

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

// 各模型每百万 token 的价格（USD）
const MODEL_PRICING: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {  // Anthropic
  'claude-opus-4-5':            { input: 15,    output: 75,    cacheRead: 1.5,   cacheWrite: 18.75 },
  'claude-sonnet-4-5':          { input: 3,     output: 15,    cacheRead: 0.3,   cacheWrite: 3.75  },
  'claude-haiku-4-5':           { input: 0.8,   output: 4,     cacheRead: 0.08,  cacheWrite: 1     },
  'claude-opus-4':              { input: 15,    output: 75,    cacheRead: 1.5,   cacheWrite: 18.75 },
  'claude-sonnet-4':            { input: 3,     output: 15,    cacheRead: 0.3,   cacheWrite: 3.75  },
  'claude-3-5-sonnet-20241022': { input: 3,     output: 15,    cacheRead: 0.3,   cacheWrite: 3.75  },
  'claude-3-haiku-20240307':    { input: 0.25,  output: 1.25,  cacheRead: 0.03,  cacheWrite: 0.3   },
  // OpenAI
  'gpt-4o':                     { input: 2.5,   output: 10,    cacheRead: 1.25,  cacheWrite: 0     },
  'gpt-4o-mini':                { input: 0.15,  output: 0.6,   cacheRead: 0.075, cacheWrite: 0     },
  'gpt-4-turbo':                { input: 10,    output: 30,    cacheRead: 0,     cacheWrite: 0     },
  'o1':                         { input: 15,    output: 60,    cacheRead: 7.5,   cacheWrite: 0     },
  'o1-mini':                    { input: 1.1,   output: 4.4,   cacheRead: 0.55,  cacheWrite: 0     },
  'o3-mini':                    { input: 1.1,   output: 4.4,   cacheRead: 0.55,  cacheWrite: 0     },
  // DeepSeek
  'deepseek-chat':              { input: 0.07,  output: 1.1,   cacheRead: 0.014, cacheWrite: 0     },
  'deepseek-reasoner':          { input: 0.55,  output: 2.19,  cacheRead: 0.14,  cacheWrite: 0     },
  // Groq（免费层，计费为 0）
  'llama-3.3-70b-versatile':    { input: 0.059, output: 0.079, cacheRead: 0,     cacheWrite: 0     },
  'llama-3.1-8b-instant':       { input: 0.005, output: 0.008, cacheRead: 0,     cacheWrite: 0     },
  // Ollama 本地模型（免费）
  'ollama':                     { input: 0,     output: 0,     cacheRead: 0,     cacheWrite: 0     },
  // 通义千问（阿里云）
  'qwen3.5-35b-a3b':            { input: 0.07,  output: 0.28,  cacheRead: 0,     cacheWrite: 0     },
  'qwen3.6-flash-2026-04-16':   { input: 0.07,  output: 0.28,  cacheRead: 0,     cacheWrite: 0     },
  'qwen3.5-plus-2026-04-20':    { input: 0.4,   output: 1.2,   cacheRead: 0,     cacheWrite: 0     },
  'qwen-vl-plus-latest':        { input: 0.4,   output: 1.2,   cacheRead: 0,     cacheWrite: 0     },
  'qwen-vl-max':                { input: 2,     output: 6,     cacheRead: 0,     cacheWrite: 0     },
  'qwen-omni-turbo':            { input: 0.4,   output: 1.2,   cacheRead: 0,     cacheWrite: 0     },
  'qwen-omni-mini':             { input: 0.07,  output: 0.28,  cacheRead: 0,     cacheWrite: 0     },
}

// ── Provider 注册表兜底定价 ─────────────────────────────────────

/**
 * 从 provider 注册表（builtin/*.yaml 的 modelProfiles）查询模型定价。
 * 供内置价目表未收录的模型兜底，避免费用/预算控制静默失效。
 * 精确匹配优先，其次最长前缀匹配（处理带日期后缀的模型名）。
 * 结果缓存；查不到同样缓存，避免每次请求重复扫描。
 */
const registryPricingCache = new Map<string, { input: number; output: number } | null>()

function lookupRegistryPricing(model: string): { input: number; output: number } | null {
  if (registryPricingCache.has(model)) {
    return registryPricingCache.get(model) ?? null
  }
  let result: { input: number; output: number } | null = null
  try {
    const def = inferProviderByModel(model)
    const profiles = def?.modelProfiles
    if (profiles) {
      // 精确匹配 → 最长前缀匹配
      const exact = profiles[model]
      if (exact) {
        result = { input: exact.inputPrice ?? 0, output: exact.outputPrice ?? 0 }
      } else {
        let bestLen = -1
        for (const [name, profile] of Object.entries(profiles)) {
          if (model.startsWith(name) && name.length > bestLen) {
            bestLen = name.length
            result = { input: profile.inputPrice ?? 0, output: profile.outputPrice ?? 0 }
          }
        }
      }
    }
  } catch {
    // 注册表不可用时按无定价处理
    result = null
  }
  registryPricingCache.set(model, result)
  return result
}

export class CostTracker {
  private usage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  }
  private model: string
  /** 已告警过"无定价数据"的模型（每模型只告警一次，避免刷屏） */
  private static warnedModels = new Set<string>()

  constructor(model: string) {
    this.model = model
  }

  /** 更新当前模型（用于 FallbackProvider 切换模型后同步定价） */
  setModel(model: string) {
    this.model = model
  }

  add(delta: Partial<TokenUsage>) {
    this.usage.inputTokens += delta.inputTokens ?? 0
    this.usage.outputTokens += delta.outputTokens ?? 0
    this.usage.cacheReadTokens += delta.cacheReadTokens ?? 0
    this.usage.cacheWriteTokens += delta.cacheWriteTokens ?? 0
  }

  getUsage(): TokenUsage {
    return { ...this.usage }
  }

  getCostUsd(): number {
    const pricing = this.resolvePricing()
    if (!pricing) return 0
    const M = 1_000_000
    return (
      (this.usage.inputTokens * pricing.input) / M +
      (this.usage.outputTokens * pricing.output) / M +
      (this.usage.cacheReadTokens * pricing.cacheRead) / M +
      (this.usage.cacheWriteTokens * pricing.cacheWrite) / M
    )
  }

  /** 解析当前模型的定价；未知模型先查 provider 注册表兜底，仍无则告警一次并按 0 计 */
  private resolvePricing(): { input: number; output: number; cacheRead: number; cacheWrite: number } | null {
    const pricing = MODEL_PRICING[this.model]
      ?? (Object.entries(MODEL_PRICING)
        .filter(([k]) => this.model.startsWith(k))
        .sort((a, b) => b[0].length - a[0].length)[0]?.[1])
    if (pricing) return pricing

    const fallback = lookupRegistryPricing(this.model)
    if (fallback) {
      // 注册表无缓存读/写价格，按 0 计（保守：不低估支出）
      return { ...fallback, cacheRead: 0, cacheWrite: 0 }
    }

    if (!CostTracker.warnedModels.has(this.model)) {
      CostTracker.warnedModels.add(this.model)
      log.warn('模型无定价数据，费用按 0 计，maxBudgetUsd/费用上限将不生效', { model: this.model })
    }
    return null
  }

  getSummary(): string {
    const cost = this.getCostUsd()
    const { inputTokens, outputTokens } = this.usage
    return `输入 ${inputTokens.toLocaleString()} tokens，输出 ${outputTokens.toLocaleString()} tokens，费用 $${cost.toFixed(4)}`
  }

  reset() {
    this.usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  }
}
