// usage 子命令 —— 查看请求级用量与费用统计
import { getUsageStore } from '../../runtime/telemetry/usage-store.js'

export interface UsageCommandOpts {
  limit?: number
  json?: boolean
}

export async function runUsageCommand(opts: UsageCommandOpts = {}): Promise<void> {
  const store = getUsageStore()
  const all = store.list()
  const summary = store.summarize(all)
  const limit = opts.limit ?? 10
  const recent = all.slice(-limit)

  if (opts.json) {
    console.log(JSON.stringify({ summary, recent }, null, 2))
    return
  }

  if (all.length === 0) {
    console.log(`暂无用量记录（${store.path}）。`)
    return
  }

  console.log(`用量统计（共 ${summary.requests} 次请求）`)
  console.log(`  输入 tokens: ${summary.inputTokens.toLocaleString()}`)
  console.log(`  输出 tokens: ${summary.outputTokens.toLocaleString()}`)
  console.log(`  缓存读/写:   ${summary.cacheReadTokens.toLocaleString()} / ${summary.cacheWriteTokens.toLocaleString()}`)
  console.log(`  工具调用:   ${summary.toolCalls.toLocaleString()}`)
  console.log(`  费用:       $${summary.costUsd.toFixed(4)}`)

  const models = Object.entries(summary.byModel)
  if (models.length > 0) {
    console.log('\n按模型:')
    for (const [model, bucket] of models) {
      console.log(
        `  ${model}  ${bucket.requests} 次  ` +
        `${bucket.inputTokens.toLocaleString()} in / ${bucket.outputTokens.toLocaleString()} out  ` +
        `$${bucket.costUsd.toFixed(4)}`,
      )
    }
  }

  console.log(`\n最近 ${recent.length} 次请求:`)
  for (const r of recent) {
    const session = r.sessionId ? `  ${r.sessionId}` : ''
    console.log(
      `  ${r.ts.slice(0, 19).replace('T', ' ')}  ${r.model}  ${r.status}  ` +
      `${r.inputTokens} in / ${r.outputTokens} out  $${r.costUsd.toFixed(4)}${session}`,
    )
  }
}
