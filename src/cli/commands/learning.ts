// learning 子命令 —— 查看经验记录与规则评估摘要
import { getExperienceStore } from '../../learning/experience.js'
import { reflectExperiences } from '../../learning/reflector.js'

export interface LearningCommandOpts {
  limit?: number
  json?: boolean
}

export async function runLearningCommand(opts: LearningCommandOpts = {}): Promise<void> {
  const store = getExperienceStore()
  const all = store.list()
  const summary = store.summarize(all)
  const recent = all.slice(-(opts.limit ?? 10))
  const lessons = reflectExperiences(all)

  if (opts.json) {
    console.log(JSON.stringify({ summary, lessons, recent }, null, 2))
    return
  }

  if (all.length === 0) {
    console.log(`暂无经验记录（${store.path}）。`)
    return
  }

  console.log(`学习记录（共 ${summary.total} 次）`)
  console.log(`  成功: ${summary.success}  部分: ${summary.partial}  失败: ${summary.failed}`)
  console.log(`  平均分: ${summary.avgScore.toFixed(3)}  工具错误率: ${(summary.toolErrorRate * 100).toFixed(1)}%`)
  const categories = Object.entries(summary.byCategory).sort((a, b) => b[1] - a[1])
  console.log(`  失败分类: ${categories.map(([k, v]) => `${k}=${v}`).join(', ')}`)

  if (lessons.length > 0) {
    console.log(`\n反思（${lessons.length} 条）:`)
    for (const lesson of lessons) {
      const tag = lesson.severity === 'high' ? '!!' : lesson.severity === 'warn' ? '!' : '-'
      console.log(`  [${tag}] ${lesson.message}（${lesson.evidence.count}/${lesson.evidence.total}）`)
      console.log(`      建议: ${lesson.suggestion}`)
    }
  }

  console.log(`\n最近 ${recent.length} 次:`)
  for (const r of recent) {
    const category = r.failureCategory === 'none' ? '' : ` [${r.failureCategory}]`
    console.log(
      `  ${r.ts.slice(0, 19).replace('T', ' ')}  ${r.model}  ${r.status}  ` +
      `score=${r.score.toFixed(2)}  turns=${r.turns}  tools=${r.toolCalls}/${r.toolErrors}${category}`,
    )
  }
}
