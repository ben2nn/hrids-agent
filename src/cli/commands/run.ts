// run 子命令 —— 非交互模式：执行一条消息后退出
import { saveSessionMeta, extractSessionTitle } from '../../core/SessionStore.js'
import { disconnectAllMcp } from '../../tools/McpTool.js'
import { autoExtractMemories, autoDistillSkill } from '../../core/postRunHooks.js'
import type { QueryEngine } from '../../core/QueryEngine.js'
import type { LLMProvider } from '../../core/providers/index.js'
import { initCli, type BaseCliOpts } from './shared.js'
import { getGoalStore } from '../../runtime/goals/goal.js'

export interface RunCommandOpts extends BaseCliOpts {
  craft?: boolean
  autoApprove?: boolean
  maxChars?: string
  profile?: string
}

export interface PrintModeOpts {
  message: string
  maxChars?: number
  sessionId: string
  initialCwd: string
  model: string
  memoryCondense: boolean
  skillDistill: boolean
}

export async function runPrintMode(
  engine: QueryEngine,
  provider: LLMProvider,
  opts: PrintModeOpts,
): Promise<void> {
  const maxChars = opts.maxChars ?? Infinity
  let totalChars = 0
  let truncated = false

  for await (const ev of engine.run(opts.message)) {
    if (ev.type === 'text_delta') {
      if (truncated) continue
      const remaining = maxChars - totalChars
      if (ev.delta.length > remaining) {
        process.stdout.write(ev.delta.slice(0, remaining))
        process.stdout.write(
          `\n...[输出已截断，共超过 ${maxChars} 字符，使用 --max-chars 调整上限]`,
        )
        truncated = true
      } else {
        process.stdout.write(ev.delta)
        totalChars += ev.delta.length
      }
    } else if (ev.type === 'error') {
      process.stderr.write(`\n错误: ${ev.message}\n`)
    }
  }

  process.stdout.write('\n')
  const { title, lastUserMessage } = extractSessionTitle(engine.store.getMessages())
  saveSessionMeta(opts.sessionId, { model: opts.model, workDir: opts.initialCwd, messageCount: engine.store.getMessageCount(), title, lastUserMessage })
  void autoExtractMemories(engine, opts.sessionId, provider, opts.memoryCondense)
  void autoDistillSkill(engine, provider, opts.skillDistill)
  await disconnectAllMcp()
}

export async function runRunCommand(message: string, opts: RunCommandOpts): Promise<void> {
  // 非交互模式默认遵循配置权限；仅显式 --auto-approve 时全自动批准
  const ctx = await initCli({
    ...opts,
    permMode: opts.craft ? 'craft' : undefined,
    autoApprove: opts.autoApprove === true,
  })

  const parsedMaxChars = opts.maxChars ? parseInt(opts.maxChars, 10) : NaN
  const maxChars = Number.isFinite(parsedMaxChars) && parsedMaxChars > 0 ? parsedMaxChars : Infinity
  let totalChars = 0
  let truncated = false

  // Goal Round 自动驱动：目标未完成且回合/预算未耗尽时，自动续跑
  const goalStore = getGoalStore()
  const goalId = goalStore.activeForSession(ctx.sessionId)?.id ?? null
  let goalPrompt = message
  let goalRounds = 0

  for (;;) {
    await ctx.buildPromptForMessage(goalPrompt)
    for await (const ev of ctx.engine.run(goalPrompt)) {
      if (ev.type === 'text_delta') {
        if (truncated) continue
        const remaining = maxChars - totalChars
        if (ev.delta.length > remaining) {
          process.stdout.write(ev.delta.slice(0, remaining))
          process.stdout.write(`\n...[输出已截断，共超过 ${maxChars} 字符]`)
          truncated = true
        } else {
          process.stdout.write(ev.delta)
          totalChars += ev.delta.length
        }
      } else if (ev.type === 'error') {
        process.stderr.write(`\n错误: ${ev.message}\n`)
      }
    }

    if (!goalId) break
    const goal = goalStore.get(goalId)
    if (!goal || goal.status !== 'active') break
    if (goal.rounds >= goal.maxRounds) break
    if (goal.maxBudgetUsd > 0 && goal.costUsd >= goal.maxBudgetUsd) break
    if (++goalRounds >= goal.maxRounds) break
    process.stderr.write(`[goal] 第 ${goal.rounds + 1}/${goal.maxRounds} 回合\n`)
    goalPrompt = '[目标继续] 继续推进当前目标，直到完成或达到回合/预算上限。'
  }

  process.stdout.write('\n')
  const { title, lastUserMessage } = extractSessionTitle(ctx.engine.store.getMessages())
  saveSessionMeta(ctx.sessionId, {
    model: ctx.model, workDir: ctx.initialCwd,
    messageCount: ctx.engine.store.getMessageCount(), title, lastUserMessage,
  })
  await Promise.allSettled([
    autoExtractMemories(ctx.engine, ctx.sessionId, ctx.auxiliaryProvider ?? ctx.provider, ctx.config.agent?.memoryCondense ?? false),
    autoDistillSkill(ctx.engine, ctx.auxiliaryProvider ?? ctx.provider, ctx.config.agent?.autoDistillSkill ?? false),
  ])
  await disconnectAllMcp()
}
