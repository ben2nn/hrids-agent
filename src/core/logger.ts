// 结构化日志系统 —— 支持级别控制、JSON 格式、文件持久化
import { existsSync, mkdirSync, appendFileSync, statSync, renameSync, readdirSync, unlinkSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const LEVEL_RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 }

export interface LogEntry {
  ts: string
  level: LogLevel
  msg: string
  [key: string]: unknown
}

// 日志目录跟随配置目录，支持 HRIDS_CONFIG_DIR 覆盖（测试沙箱/容器部署）
function getLogDir(): string {
  const override = process.env.HRIDS_CONFIG_DIR?.trim()
  return join(override || join(homedir(), '.hrids'), 'logs')
}
function getLogFile(): string {
  return join(getLogDir(), 'agent.log')
}
function getModelLogFile(): string {
  return join(getLogDir(), 'model-calls.log')
}
// 单个日志文件上限 10MB，超出后轮转
const MAX_LOG_BYTES = 10 * 1024 * 1024

function ensureLogDir() {
  const dir = getLogDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

const MAX_BAK_FILES = 3

function rotateIfNeeded() {
  try {
    const logFile = getLogFile()
    const logDir = getLogDir()
    if (existsSync(logFile) && statSync(logFile).size > MAX_LOG_BYTES) {
      renameSync(logFile, logFile + '.' + Date.now() + '.bak')
      // 清理超过上限的旧 .bak 文件
      const bakFiles = readdirSync(logDir)
        .filter(f => f.endsWith('.bak'))
        .sort()
      while (bakFiles.length > MAX_BAK_FILES) {
        const oldest = bakFiles.shift()!
        try { unlinkSync(join(logDir, oldest)) } catch { /* 忽略 */ }
      }
    }
  } catch { /* 轮转失败不影响主流程 */ }
}

class Logger {
  private minLevel: LogLevel
  // server 模式下 stdout 是 JSON 通信通道，日志只写文件
  private get serverMode() { return !!process.env.AGENT_SERVER_MODE }

  constructor() {
    // 构造阶段只读取环境变量，避免在 logger 初始化时触发配置加载（可能产生 I/O/循环依赖）。
    // config.yaml 中的 logging.level 由 Config.loadConfig() 通过 setLevel() 应用。
    let level: LogLevel = 'info'
    const envLevel = process.env.LOG_LEVEL as LogLevel | undefined
    if (envLevel && LEVEL_RANK[envLevel] !== undefined) level = envLevel
    this.minLevel = level
  }

  /** 由配置系统在加载 config.yaml 后调用，应用 logging.level */
  setLevel(level: LogLevel): void {
    if (LEVEL_RANK[level] !== undefined) this.minLevel = level
  }

  private write(level: LogLevel, msg: string, meta?: Record<string, unknown>) {
    if (LEVEL_RANK[level] < LEVEL_RANK[this.minLevel]) return

    const entry: LogEntry = {
      ts: new Date().toISOString(),
      level,
      msg,
      ...meta,
    }

    const line = JSON.stringify(entry)

    // 控制台输出（非 server 模式）
    if (!this.serverMode) {
      const prefix = { debug: '\x1b[90m[DBG]\x1b[0m', info: '\x1b[36m[INF]\x1b[0m', warn: '\x1b[33m[WRN]\x1b[0m', error: '\x1b[31m[ERR]\x1b[0m' }[level]
      const metaStr = meta && Object.keys(meta).length > 0 ? ' ' + JSON.stringify(meta) : ''
      process.stderr.write(`${prefix} ${entry.ts.slice(11, 23)} ${msg}${metaStr}\n`)
    }

    // 文件持久化（始终写入）
    try {
      ensureLogDir()
      rotateIfNeeded()
      appendFileSync(getLogFile(), line + '\n', 'utf-8')
    } catch { /* 文件写入失败不影响主流程 */ }
  }

  debug(msg: string, meta?: Record<string, unknown>) { this.write('debug', msg, meta) }
  info(msg: string, meta?: Record<string, unknown>) { this.write('info', msg, meta) }
  warn(msg: string, meta?: Record<string, unknown>) { this.write('warn', msg, meta) }
  error(msg: string, meta?: Record<string, unknown>) { this.write('error', msg, meta) }

  // 创建带固定 meta 前缀的子 logger（如 logger.child({ component: 'gateway' })）
  child(defaultMeta: Record<string, unknown>): ChildLogger {
    return new ChildLogger(this, defaultMeta)
  }
}

class ChildLogger {
  constructor(private parent: Logger, private meta: Record<string, unknown>) {}
  debug(msg: string, extra?: Record<string, unknown>) { this.parent.debug(msg, { ...this.meta, ...extra }) }
  info(msg: string, extra?: Record<string, unknown>) { this.parent.info(msg, { ...this.meta, ...extra }) }
  warn(msg: string, extra?: Record<string, unknown>) { this.parent.warn(msg, { ...this.meta, ...extra }) }
  error(msg: string, extra?: Record<string, unknown>) { this.parent.error(msg, { ...this.meta, ...extra }) }
}

export type { ChildLogger }
export const logger = new Logger()

// ── 模型调用专用日志（独立文件，不受 logLevel 限制，始终写入） ──────────
const MODEL_MAX_BYTES = 20 * 1024 * 1024

function rotateModelLog() {
  try {
    const modelLogFile = getModelLogFile()
    const logDir = getLogDir()
    if (existsSync(modelLogFile) && statSync(modelLogFile).size > MODEL_MAX_BYTES) {
      renameSync(modelLogFile, modelLogFile + '.' + Date.now() + '.bak')
      const bakFiles = readdirSync(logDir)
        .filter(f => f.startsWith('model-calls.log.') && f.endsWith('.bak'))
        .sort()
      while (bakFiles.length > 2) {
        const oldest = bakFiles.shift()!
        try { unlinkSync(join(logDir, oldest)) } catch { /* 忽略 */ }
      }
    }
  } catch { /* 轮转失败不影响主流程 */ }
}

export const modelLog = {
  write(msg: string, meta?: Record<string, unknown>) {
    const entry = { ts: new Date().toISOString(), msg, ...meta }
    try {
      ensureLogDir()
      rotateModelLog()
      appendFileSync(getModelLogFile(), JSON.stringify(entry) + '\n', 'utf-8')
    } catch { /* 忽略 */ }
  },
}
