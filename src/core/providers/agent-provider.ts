// 子 Agent 模型选择 —— profile 可指定 model/provider/apiKey/baseUrl
//
// 原则：
//   - profile 未指定任何模型字段 → 复用父 Provider，避免重复连接
//   - 创建失败（未知 provider/缺 key）→ 回退父 Provider，不阻断任务

import { createProvider } from './index.js'
import type { LLMProvider } from './types.js'
import type { AgentProfile, AgentConfig } from '../Config.js'
import { logger } from '../logger.js'

const log = logger.child({ component: 'agent-provider' })

export function createAgentProvider(
  profile: AgentProfile | undefined,
  baseProvider: LLMProvider,
  config: AgentConfig,
): LLMProvider {
  if (!profile) return baseProvider
  if (!profile.model && !profile.provider && !profile.apiKey && !profile.baseUrl) {
    return baseProvider
  }

  try {
    return createProvider({
      model: profile.model ?? baseProvider.model,
      provider: profile.provider ?? config.provider,
      apiKey: profile.apiKey ?? config.apiKey,
      baseUrl: profile.baseUrl ?? config.baseUrl,
      customProviders: config.customProviders,
    })
  } catch (err) {
    log.warn('子 Agent 模型创建失败，回退父 Provider', {
      profile: profile.name,
      model: profile.model,
      error: String(err),
    })
    return baseProvider
  }
}
