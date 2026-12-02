// CLI 入口 —— Commander 定义 + 懒加载子命令
import { setupSystemProxy } from '../core/proxySetup.js'
setupSystemProxy()

import { Command } from 'commander'
import { loadConfig, getConfigDir, hasMainAgentConfig } from '../core/Config.js'
import { listProfiles } from '../core/coordinator/ProfileLoader.js'
import { migrateOldMemoryStore } from '../memory/index.js'
import { logger } from '../core/logger.js'

function validateStartupConfig(config: import('../core/Config.js').AgentConfig, cliApiKey?: string) {
  const isOllama = config.provider === 'ollama'
    || config.baseUrl?.includes('localhost')
    || config.baseUrl?.includes('127.0.0.1')
  if (!isOllama) {
    const hasAnyKey = !!(cliApiKey || config.apiKey || config.llm?.fallbacks?.some(g => g.apiKey))
    if (!hasAnyKey) {
      logger.warn('未检测到任何 API Key，请在 config.yaml 的 llm.fallbacks 中为各提供商配置 apiKey')
    }
  }
}

async function main() {
  const program = new Command()

  program
    .name('hrids-agent')
    .description('原创智能体 CLI，支持 Anthropic / OpenAI / DeepSeek / Groq / Ollama')
    .version('1.0.0')

  // ── init 子命令 ──────────────────────────────────────────────
  program
    .command('init')
    .description('初始化配置文件（~/.hrids/config.yaml）')
    .option('--force', '强制覆盖已有配置文件')
    .action(async (opts) => {
      const { runInitCommand } = await import('./commands/init.js')
      await runInitCommand({ force: opts.force })
    })

  // ── chat 子命令 ──────────────────────────────────────────────
  program
    .command('chat')
    .description('交互模式（默认）')
    .option('-m, --model <model>', '模型名称')
    .option('--provider <provider>', '显式指定提供商')
    .option('--api-key <key>', 'API Key')
    .option('--base-url <url>', '自定义 API 端点')
    .option('--craft', '自主执行模式')
    .option('--plan', '计划模式')
    .option('--resume <sessionId>', '恢复之前的会话')
    .option('--new-session', '强制创建新会话')
    .option('--cwd <dir>', '设置工作目录')
    .option('--profile <name>', '指定默认 agent profile')
    .action(async (opts) => {
      const { runChatCommand } = await import('./commands/chat.js')
      await runChatCommand(opts)
    })

  // ── run 子命令 ───────────────────────────────────────────────
  program
    .command('run <message>')
    .description('非交互模式：执行一条消息后退出')
    .option('-m, --model <model>', '模型名称')
    .option('--provider <provider>', '显式指定提供商')
    .option('--api-key <key>', 'API Key')
    .option('--base-url <url>', '自定义 API 端点')
    .option('--craft', '自主执行模式')
    .option('--auto-approve', '非交互模式下自动批准所有工具调用（危险）')
    .option('--cwd <dir>', '设置工作目录')
    .option('--max-chars <n>', '输出字符上限')
    .action(async (message, opts) => {
      const { runRunCommand } = await import('./commands/run.js')
      await runRunCommand(message, opts)
    })

  // ── gateway 子命令 ──────────────────────────────────────────
  program
    .command('gateway')
    .description('Gateway 模式：启动 HTTP + WebSocket 服务')
    .option('--port <port>', '监听端口')
    .option('--host <host>', '监听地址')
    .option('--token <token>', '鉴权 Token')
    .action(async (opts) => {
      const { runGatewayCommand } = await import('./commands/gateway.js')
      await runGatewayCommand(opts)
    })

  // ── sessions 子命令 ─────────────────────────────────────────
  program
    .command('sessions')
    .description('列出最近的历史会话')
    .option('-n, --limit <n>', '显示数量', '10')
    .action(async (opts) => {
      const { runSessionsCommand } = await import('./commands/sessions.js')
      const parsed = parseInt(opts.limit, 10)
      await runSessionsCommand({ limit: Number.isFinite(parsed) && parsed > 0 ? parsed : 10 })
    })

  // ── doctor 子命令 ───────────────────────────────────────────
  program
    .command('doctor')
    .description('健康检查')
    .action(async () => {
      const { runDoctorCommand } = await import('./commands/doctor.js')
      await runDoctorCommand()
    })

  // ── usage 子命令 ────────────────────────────────────────────
  program
    .command('usage')
    .description('查看请求用量、费用与最近请求')
    .option('-n, --limit <n>', '显示最近 n 条记录', '10')
    .option('--json', '以 JSON 输出')
    .action(async (opts) => {
      const { runUsageCommand } = await import('./commands/usage.js')
      const parsed = parseInt(opts.limit, 10)
      await runUsageCommand({
        limit: Number.isFinite(parsed) && parsed > 0 ? parsed : 10,
        json: opts.json === true,
      })
    })

  // ── trajectory 子命令 ──────────────────────────────────────
  program
    .command('trajectory')
    .description('导出会话轨迹（默认最近会话）')
    .option('--session <id>', '指定会话 ID')
    .option('-n, --limit <n>', '显示最近 n 个事件', '20')
    .option('--json', '以 JSON 输出')
    .action(async (opts) => {
      const { runTrajectoryCommand } = await import('./commands/trajectory.js')
      const parsed = parseInt(opts.limit, 10)
      await runTrajectoryCommand({
        sessionId: opts.session,
        limit: Number.isFinite(parsed) && parsed > 0 ? parsed : 20,
        json: opts.json === true,
      })
    })

  // ── learning 子命令 ────────────────────────────────────────
  program
    .command('learning')
    .description('查看经验记录、评分与失败分类')
    .option('-n, --limit <n>', '显示最近 n 条记录', '10')
    .option('--json', '以 JSON 输出')
    .action(async (opts) => {
      const { runLearningCommand } = await import('./commands/learning.js')
      const parsed = parseInt(opts.limit, 10)
      await runLearningCommand({
        limit: Number.isFinite(parsed) && parsed > 0 ? parsed : 10,
        json: opts.json === true,
      })
    })

  // ── goals 子命令 ────────────────────────────────────────────
  program
    .command('goals [action]')
    .description('管理持续目标：list（默认）| create | complete | abandon')
    .option('--id <id>', '目标 ID（complete/abandon 使用）')
    .option('--description <text>', '目标描述（create 使用）')
    .option('--session <id>', '绑定会话 ID（缺省为全局目标）')
    .option('--max-rounds <n>', '最大回合数（默认 10）')
    .option('--max-budget <usd>', '最大累计费用（USD，0 表示不限）')
    .action(async (action, opts) => {
      const { runGoalsCommand } = await import('./commands/goals.js')
      const parsedRounds = parseInt(opts.maxRounds ?? '', 10)
      const parsedBudget = parseFloat(opts.maxBudget ?? '')
      await runGoalsCommand({
        action: ['list', 'create', 'complete', 'abandon'].includes(action) ? action : 'list',
        id: opts.id,
        description: opts.description,
        session: opts.session,
        maxRounds: Number.isFinite(parsedRounds) ? parsedRounds : undefined,
        maxBudgetUsd: Number.isFinite(parsedBudget) ? parsedBudget : undefined,
      })
    })

  // ── fork / undo 子命令 ──────────────────────────────────────
  program
    .command('fork <sessionId>')
    .description('从既有会话派生新会话（原会话不动）')
    .option('--new <id>', '指定新会话 ID（缺省自动生成）')
    .action(async (sessionId, opts) => {
      const { runForkCommand } = await import('./commands/lineage.js')
      await runForkCommand(sessionId, { newSessionId: opts.new })
    })

  program
    .command('undo <sessionId>')
    .description('把会话历史回退到前 N 条消息（原事件保留，可回放）')
    .requiredOption('--keep <n>', '保留的消息条数')
    .action(async (sessionId, opts) => {
      const { runUndoCommand, assertSessionId } = await import('./commands/lineage.js')
      assertSessionId(sessionId)
      const keep = parseInt(opts.keep, 10)
      if (!Number.isFinite(keep) || keep < 0) {
        console.error('--keep 必须是非负整数')
        process.exitCode = 1
        return
      }
      await runUndoCommand(sessionId, keep)
    })

  // ── 主命令（无子命令时的默认行为）─────────────────────────────
  program
    .option('-m, --model <model>', '模型名称')
    .option('--provider <provider>', '显式指定提供商')
    .option('--api-key <key>', 'API Key')
    .option('--base-url <url>', '自定义 API 端点')
    .option('--craft', '自主执行模式')
    .option('--plan', '计划模式')
    .option('--auto-approve', '非交互模式下自动批准所有工具调用（危险）')
    .option('--resume <sessionId>', '恢复之前的会话')
    .option('--list-sessions', '列出最近的会话')
    .option('--new-session', '强制创建新会话')
    .option('-p, --print <message>', '非交互模式：执行一条消息后退出')
    .option('--server', 'Server 模式：持续从 stdin 读取消息（NDJSON）')
    .option('--gateway', 'Gateway 模式：启动 HTTP + WebSocket 服务')
    .option('--gateway-port <port>', 'Gateway 监听端口')
    .option('--gateway-host <host>', 'Gateway 监听地址')
    .option('--gateway-token <token>', 'Gateway 鉴权 Token')
    .option('--embedding-provider <provider>', 'Embedding 提供商')
    .option('--embedding-model <model>', 'Embedding 模型名称')
    .option('--embedding-base-url <url>', 'Embedding API 端点')
    .option('--cwd <dir>', '设置工作目录')
    .option('--max-chars <n>', '非交互模式输出字符上限')
    .option('--profile <name>', '指定默认 agent profile')
    .option('--list-profiles', '列出所有可用的 agent profiles')
    .action(async (opts) => {
      const config = loadConfig()
      logger.info(`配置目录: ${getConfigDir()}`)

      if (!hasMainAgentConfig()) {
        logger.warn('主智能体提示词未初始化，请运行: hrids-agent init')
      }

      migrateOldMemoryStore()
      validateStartupConfig(config, opts.apiKey)

      // Gateway 模式
      if (opts.gateway) {
        const { runGatewayCommand } = await import('./commands/gateway.js')
        await runGatewayCommand({
          port: opts.gatewayPort ?? String(config.gateway?.port ?? 3282),
          host: opts.gatewayHost ?? config.gateway?.host ?? '127.0.0.1',
          token: opts.gatewayToken ?? config.gateway?.token,
          users: config.gateway?.users,
          allowPlaintextPasswords: config.gateway?.allowPlaintextPasswords,
        })
        return
      }

      // 列出 profiles
      if (opts.listProfiles) {
        const profiles = listProfiles(config.multiAgent?.profiles)
        if (profiles.length === 0) {
          console.log('没有可用的 agent profiles。')
        } else {
          console.log('可用的 agent profiles:')
          profiles.forEach(p => {
            console.log(`  ${p.name} — ${p.description}` + (p.model ? ` (模型: ${p.model})` : ''))
          })
        }
        return
      }

      // 列出会话
      if (opts.listSessions) {
        const { runSessionsCommand } = await import('./commands/sessions.js')
        await runSessionsCommand({ limit: 10 })
        return
      }

      // 非交互模式
      if (opts.print) {
        const { runRunCommand } = await import('./commands/run.js')
        await runRunCommand(opts.print, opts)
        return
      }

      // Server 模式
      if (opts.server) {
        const { runServerCommand } = await import('./commands/server.js')
        await runServerCommand(opts)
        return
      }

      // 默认：交互模式
      const { runChatCommand } = await import('./commands/chat.js')
      await runChatCommand(opts)
    })

  await program.parseAsync()
}

main().catch(err => {
  logger.error('启动失败', { error: String(err) })
  console.error('启动失败:', err)
  process.exit(1)
})

process.on('uncaughtException', (err) => {
  logger.error('未捕获异常', { error: err.message, stack: err.stack })
  const isGateway = process.argv.includes('--gateway') || process.argv.includes('gateway')
  if (!isGateway) process.exit(1)
})
process.on('unhandledRejection', (reason) => {
  logger.error('未处理的 Promise 拒绝', { reason: String(reason) })
})
