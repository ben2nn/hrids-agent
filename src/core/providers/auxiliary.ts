// 辅助 LLM —— 压缩摘要 / 记忆提炼 / 技能沉淀等后台任务专用模型
//
// 设计：
//   - 显式配置 `agent.auxiliaryModel` 才启用；未配置返回 null，沿用主模型
//   - 辅助模型可能来自不同平台：按模型名前缀推断 provider，并解析该平台自己的 key
//     （不能用"主 provider + 跨平台模型名"——创建不报错、运行时才失败，此时无法回退主模型）
//   - 创建失败（缺 key/未知 provider）回退主模型，不阻断主流程

import { createProvider, inferProviderByModel, normalizeProvider } from './index.js'
import { getApiKey } from '../Config.js'
import type { LLMProvider } from './types.js'
import type { ResolvedConfig } from '../Config.js'
import { logger } from '../logger.js'

const log = logger.child({ component: 'auxiliary-llm' })

export function createAuxiliaryProvider(config: ResolvedConfig): LLMProvider | null {
  const model = config.agent?.auxiliaryModel
  if (!model) return null
  try {
    // 1. 推断辅助模型所属平台：模型名前缀 → 内置/自定义 provider；推不出则沿用主 provider
    const inferred = inferProviderByModel(model, config.customProviders)
    const providerId = inferred?.id ?? config.provider
    if (!providerId) {
      throw new Error(`无法确定辅助模型 "${model}" 的提供商（模型名无前缀且未设置 provider 字段）`)
    }
    // 2. 解析该平台的 API Key：同平台沿用主 key；跨平台从 llm/vision/speech/embedding fallbacks 查找
    const sameProvider = normalizeProvider(providerId) === normalizeProvider(config.provider ?? '')
    const apiKey = sameProvider ? config.apiKey : getApiKey(providerId)
    // 3. 跨平台时不带主 baseUrl（避免"他家模型 + 我家端点"）；留空让 provider 定义使用默认端点
    return createProvider({
      model,
      provider: providerId,
      apiKey,
      baseUrl: sameProvider ? config.baseUrl : undefined,
      customProviders: config.customProviders,
    })
  } catch (err) {
    log.warn('辅助模型创建失败，回退主模型', { model, error: String(err) })
    return null
  }
}
