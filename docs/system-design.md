# hrids-agent 系统设计文档

> **文档性质**：基于源代码（`src/`，约 4.5 万行 TypeScript，216 个文件）逆向整理的系统设计与架构说明
> **生成日期**：2026-12-02
> **依据**：仅扫描源代码，不参考 docs/ 目录中的既有文档
> **适用读者**：架构师、后端/前端开发者、运维与安全评审人员

---

## 1. 项目定位

hrids-agent 是一个原创的通用自主智能体 CLI 工具（"用户负责决策，agent 负责独立完成所有执行工作"），核心特征：

- **事件溯源架构**：会话数据以追加式 JSONL 事件日志为事实源，消息视图是派生缓存
- **流式 Agent 循环**：显式 Turn/Step 状态机驱动，流式调用 LLM，工具批执行
- **多模型容错**：YAML 驱动的 Provider 注册表 + 平台内重试 + 跨平台故障转移
- **四种运行形态**：交互 TUI / 单次执行 / stdin NDJSON 服务 / HTTP+WebSocket Gateway（含 Web UI 与 IM 接入）
- **可插拔能力**：45 个内置工具 + MCP 外部工具 + Skills 技能系统 + 多智能体协调

### 1.1 技术栈

| 层面 | 选型 |
|------|------|
| 运行时 | Node.js ≥ 18，纯 ESM（`"type": "module"`） |
| 语言 | TypeScript 5.7+（strict，ES2022 target，bundler resolution） |
| CLI 框架 | Commander 13（懒加载子命令） |
| 终端 UI | Ink 5（React 18 for Terminal），alternate screen 模式 |
| Web 服务 | Express 5 + ws 8（WebSocket） |
| 存储 | better-sqlite3（记忆向量索引/知识图谱）+ sqlite-vec；JSONL 文件（会话/事件/记忆/用量） |
| 数据校验 | Zod 3.24（所有工具入参 schema） |
| 媒体处理 | sharp（图片压缩）、mammoth（docx）、xlsx |
| HTTP 客户端 | undici 8（含系统代理自动注入） |
| 鉴权 | jsonwebtoken（Gateway JWT）+ scrypt（密码哈希） |
| 测试 | Vitest 2 + fast-check（属性测试），unit/integration/e2e/soak 四套配置 |
| 部署 | Docker 多阶段构建（node:20-alpine），GitHub Actions CI |

### 1.2 相关仓库组件

| 组件 | 说明 |
|------|------|
| `hrids-agent/`（本仓库主体） | CLI + 引擎 + Gateway + Web 前端（`web/` 子包） |
| `web/` | Gateway 嵌入式 Web UI：React 18 + Vite 6 + Tailwind 3 + Zustand 5，页面含 Chat / Model / Skills / Automation / Connect / Settings |
| `hrids-agent-ui/`（仓库外层） | Tauri 2 桌面客户端（React 19），复用 Gateway HTTP/WS 接口 |

---

## 2. 总体架构

系统按"入口 → 模式 → 引擎 → 运行时 → 基础设施"分层，`src/runtime/` 是运行机制的核心目录（M0–M12 重构产物），`src/core/` 保留引擎主组件与共享基础设施。

```
┌─────────────────────────────────────────────────────────────────┐
│ 入口层   cli/index.ts (Commander+懒加载)   main.ts (旧版单文件)   │
│          bin/hrids-agent.mjs (npm bin → dist/cli/index.js)       │
├─────────────────────────────────────────────────────────────────┤
│ 引导层   bootstrap/setupProvider (Provider工厂)                  │
│          bootstrap/setupSession (会话ID/工作目录/延迟存储)         │
│          cli/commands/shared.ts (initCli 统一装配)               │
├─────────────────────────────────────────────────────────────────┤
│ 模式层   chat.ts (Ink TUI)   run.ts (-p)   server.ts (NDJSON)    │
│          gateway.ts → gateway/server.ts (Express+WS+IM)          │
├─────────────────────────────────────────────────────────────────┤
│ 引擎层   core/QueryEngine ──► runtime/loop/AgentLoop (Turn状态机) │
│          ├── runtime/llm/RequestRuntime (LLM请求生命周期)         │
│          ├── runtime/tools/ToolPipeline (工具批调度)              │
│          ├── core/ToolExecutor (单工具三阶段)                     │
│          ├── core/ToolRegistry / core/ToolScheduler              │
│          ├── core/ConversationStore (双存储) + EventBridge        │
│          ├── runtime/context/ContextAssembler (prompt稳定化)      │
│          └── runtime/compaction/CompactionService (分级压缩)      │
├─────────────────────────────────────────────────────────────────┤
│ 能力层   tools/ (37个内置工具)  core/coordinator/ (多智能体)       │
│          memory/ (记忆)  skills/ (技能)  tools/McpTool (MCP)      │
│          gateway/im/ (IM平台)  learning/ (经验)                   │
├─────────────────────────────────────────────────────────────────┤
│ 运行时   runtime/hooks (生命周期钩子)  runtime/inbox (输入队列)    │
│ 基础设施 runtime/goals (持续目标)  runtime/session-lease (租约)    │
│          runtime/telemetry (用量)  providers/ (LLM传输+故障转移)   │
│          PermissionManager / StormBreaker / CommandSafety        │
│          SessionStore / logger / audit / cwd(AsyncLocalStorage)  │
└─────────────────────────────────────────────────────────────────┘
```

### 2.1 源码布局

| 目录 | 职责 |
|------|------|
| [src/cli/](../src/cli/) | 入口、子命令、Ink TUI 组件树（app/input/messages/permissions/sessions/agents/dialogs/design-system/terminal/tasks/status/tools） |
| [src/bootstrap/](../src/bootstrap/) | Provider 工厂与会话初始化（供 main.ts 与 cli/shared 复用） |
| [src/core/](../src/core/) | QueryEngine、ConversationStore、EventBridge、投影、权限、工具注册/执行/调度、StormBreaker、Config、ContextBuilder、coordinator/、providers/ |
| [src/runtime/](../src/runtime/) | 运行机制层：loop（AgentLoop+状态机）、llm、tools、context、compaction、events（SessionLog）、hooks、inbox、goals、agents（AgentRuntime）、telemetry、session-lease、contracts、scope |
| [src/tools/](../src/tools/) | 全部内置工具定义（文件/Shell/Web/任务/计划/技能/工作目录/定时/Agent 工具） |
| [src/memory/](../src/memory/) | 记忆存储、向量检索、提炼管道、Memory 工具 |
| [src/skills/](../src/skills/) | Skill 注册表、内置技能、curator、用量统计 |
| [src/gateway/](../src/gateway/) | HTTP/WS 服务器、SessionManager、IM 平台管理器与适配器（telegram/weixin/webhook） |
| [src/learning/](../src/learning/) | 经验记录与规则评分 |

---

## 3. 引擎层设计

### 3.1 QueryEngine — 引擎门面

[QueryEngine.ts](../src/core/QueryEngine.ts) 是对外的引擎门面（构造参数见 `QueryEngineConfig`），自身不再包含循环逻辑，职责为：

- **组合运行时组件**：`ToolExecutor`（单工具生命周期）、`RequestRuntime`（LLM 请求）、`ToolPipeline`（批调度）、`ContextAssembler`（prompt 稳定化）
- **`run()` 入口**：并发保护（同一引擎串行执行）、Goal 回合预扣（`GoalStore.beginRound`）、把自身能力通过 `AgentLoopHost` 回调接口委托给 `AgentLoop`
- **心跳裁决**（`resolveHeartbeat`）：无工具调用轮次的继续/停止判定，含输出截断恢复（3 次）与意图声明检测恢复（4 次）
- **压缩执行**（`compactHistory` / `compactHistoryPartial`）：替换消息历史并写 `session_compacted` 事件
- **摘要生成**（`generateCompactSummary`）：结构化交接摘要（目标/进展/关键决策/下一步…），优先使用辅助模型；**失败或返回空内容时抛错**，由 AgentLoop 走压缩失败路径（冷却后重试），不以占位摘要顶替历史导致 LLM 上下文丢失
- **媒体预处理**（`preprocessUserMessage`）：解析消息中的 `@文件` 引用为 image/document 内容块
- **渐进式工具披露**（`progressiveTools` 可选）：第 1 步仅暴露只读 + 规划/交互类工具（`PROGRESSIVE_STEP1_TOOLS`）

### 3.2 AgentLoop — Turn 状态机驱动的编排器

[agent-loop.ts](../src/runtime/loop/agent-loop.ts) 实现显式循环，行为通过 `AgentLoopHost` 回调（保证可回滚、可对比）。一次 `run()` 的骨架：

```
run(userMessage)
 ├─ costs.reset / stormBreaker.reset / 新建 EventBridge(requestId)
 ├─ onBeforeSend 钩子 → 媒体预处理 → 写入 user 消息(session.jsonl)
 ├─ hooks.emit('turn:start') → warmTodoSnapshot
 ├─ while (step < maxTurns)：            ← craft 模式且非子智能体时 maxTurns=∞
 │   ├─ stepStart：消费 steer 插话(Inbox) → 预算检查 → 分级 auto-compact 决策
 │   ├─ request：streamOneTurn() 流式调用 LLM（delta 即时 yield 给 UI）
 │   ├─ 写入 assistant 消息（text/thinking/tool_calls 一次落盘）
 │   ├─ act：有工具调用 → ToolPipeline 执行（结果按原始顺序即时落盘）
 │   └─ 无工具调用 → resolveHeartbeat：DONE/任务全完成/自然结束 → break
 ├─ 收尾判定：turn_limit（仅步数耗尽且非自然完成）、user_abort
 └─ finally：request_ended 事件 + UsageStore.record + ExperienceStore.record
    + hooks.emit('turn:end') + onAfterSend + done 事件
```

退出状态（`ExitStatus`）：`completed | error | aborted | turn_limit | budget_exceeded | permission_denied`，映射为经验评估的 `TurnOutcome`（done/failed/aborted/blocked）。

Turn 状态机（[turn-machine.ts](../src/runtime/loop/turn-machine.ts)）是纯 reducer：`created → starting → appending → stepStarting → requesting → batching → acting → ending → continuing → … → finishing → finished`，旁路 `aborting / steering`；非法迁移抛 `InvalidTurnTransitionError`。

### 3.3 事件模型

系统有三类事件，职责严格分离：

| 类别 | 载体 | 用途 |
|------|------|------|
| `SessionEvent` | session.jsonl（[session-log.ts](../src/runtime/events/session-log.ts)） | **事实源**：消息追加 + surface replace（压缩/重置遮蔽，不删历史），`deriveMessages()` 折叠得到 LLM 消息历史 |
| `KernelEvent` | events.jsonl（[KernelEvent.ts](../src/core/KernelEvent.ts)） | **审计旁路日志**：26 种类型，命名空间 `request_*` / `tool_*` / `policy_*` / `effect_*` / `recovery_*` / `capability_*` / `hook_fired` / `error` |
| `RuntimeEvent` | 内存缓冲（[RuntimeEvent.ts](../src/core/RuntimeEvent.ts)） | **UI 流**：text_delta / thinking_delta / tool_start / tool_end / permission_request / usage / compact_* / budget_exceeded / turn_limit / interrupted / fallback_status / done … |

[EventBridge.ts](../src/core/EventBridge.ts) 是统一发射层：自动注入 requestId/ts，处理"写 store（审计）"、"推 Runtime（UI）"、"双写"三种路径。

### 3.4 投影与上下文预算

[projections.ts](../src/core/projections.ts) 从 `ChatMessage[]` 派生两类视图：

- **`projectForDisplay`**：user 气泡 + assistant 气泡（thinking/toolCards 关联 tool 结果）
- **`projectForLLM`**：直接透传（ChatMessage 即 API 格式），随后叠加四层预算优化：

| 机制 | 参数 | 说明 |
|------|------|------|
| 单条 tool_result 截断 | 4000 字符 | head(90%)+tail(1KB) 策略，保住末尾错误信息 |
| 旧结果 prune | 阈值 500 字符，保护最近 40 条 | 替换为占位符，同步 `markToolCallPruned` |
| 总量预算 | 30000 字符 | 从最旧开始截，保护最近 40 条 |
| 旧图片 prune | 保护最近 4 张 | 替换为文本占位 |

Token 估算采用 CJK 4 字符/1 token、ASCII 4 字符/1 token 的启发式（`estimateEventTokens`）。

---

## 4. 存储设计

### 4.1 会话存储（三文件）

```
~/.hrids/sessions/<sessionId>/
├── session.jsonl    # 事实源（hrids-session/v2）：SessionEvent 追加日志
│                    #   事件类型：user_message / assistant_message / tool_result /
│                    #   system_message / compaction / session_reset
│                    #   surfaceOp: 'append' | { op:'replace', startSeq, endSeq }
├── messages.jsonl   # 派生缓存（hrids-messages/v1）：ChatMessage[]，由事实源折叠重写
├── events.jsonl     # 审计日志（hrids-events/v1）：KernelEvent 追加
├── meta.json        # SessionMeta：标题/模型/工作目录/消息数（sessions 列表用）
├── archives/        # 压缩归档段（events.*.archive.jsonl + summary）
├── uploads/         # 会话上传附件（Gateway @引用）
└── .session.lock    # 单写者租约（token/pid/heartbeat）
```

关键设计：

- **压缩不删除**：`compaction` 事件携带 `surfaceOp: replace(0..lastSeq)` 遮蔽旧事件，重放日志即可完整还原历史，支持 `undo`（回退消息数）与 `fork`（派生新会话）
- **迁移兼容**：加载时优先 session.jsonl；无则从旧 messages.jsonl 导入生成 append 事件；"事实源为空但缓存有数据"的极端情况以缓存迁移入事实源
- **增量持久化**：append 追加 + savedCount 游标；全量重写走 `.tmp` + rename 原子替换
- **schema marker**：每个 JSONL 首行写 `{"$schema": ...}`，损坏行跳过不阻塞

### 4.2 全局文件布局（`~/.hrids/`，可被 `HRIDS_CONFIG_DIR` 覆盖）

```
~/.hrids/
├── config.yaml            # 主配置（见 §7）
├── mcp.json               # MCP 服务器配置（兼容 Claude Desktop 格式）
├── permission-rules.json  # 持久化权限规则
├── sessions/              # 会话数据（见上）
├── agents/<name>/memory/  # 记忆：facts/preferences/decisions.jsonl + index.db
├── agents/main/*.md       # 主智能体提示词（IDENTITY/SOUL/BOOTSTRAP/TOOLS/USER/AGENTS/MEMORY/HEARTBEAT）
├── specialists/ roles/    # Agent Profile 目录（YAML / Markdown frontmatter）
├── skills/                # 用户/Agent 沉淀技能（SKILL.md + usage.json）
├── crons.json             # 定时任务
├── goals.json             # 持续目标
├── usage/usage.jsonl      # 请求级用量遥测
├── im-platforms.json      # IM 平台配置
├── im-sessions.json       # IM 会话 key → agent sessionId 映射
├── zhile-session.json     # "知了"默认会话指针（cron 降级路由）
├── .jwt-secret            # Gateway JWT 密钥（登录模式自动持久化）
├── work/                  # 默认/会话工作目录（<时间戳>-<sessionId>/）
└── logs/                  # agent.log / model-calls.log / audit.log（轮转 + 50MB 上限）
```

---

## 5. Provider 层设计

### 5.1 YAML 注册表

[registry.ts](../src/core/providers/registry.ts) 从 [builtin/](../src/core/providers/builtin/) 加载 13 个平台 YAML（aliyun / anthropic / deepseek / google / groq / kimi / minimax / nvidia / ollama / openrouter / xiaomi / zhipu + aliases）。每个 `ProviderDef` 声明：

- `transport: 'openai_chat' | 'anthropic_messages'`（决定传输实现类）
- `apiKeyEnvVars` / `defaultBaseUrl` / `baseUrlEnvVar`（密钥与端点解析）
- `modelPrefixes`（按模型名自动推断平台）
- `nativeWebSearch` + `webSearchMode`（工具型 / 参数型 / 自定义）
- `modelProfiles`：逐模型的上下文窗口、多模态能力、工具调用支持、价格、分类（text/vision/tts/stt/embedding/…）

用户可在 `config.yaml customProviders` 定义自定义平台，或放 `~/.hrids/providers/` 覆盖内置。

### 5.2 传输实现

两个传输类实现统一 `LLMProvider` 接口（`stream()` 返回 `StreamChunk` 流：text_delta / thinking_delta / tool_call / usage / stop_reason / done）：

- **[OpenAIProvider](../src/core/providers/OpenAIProvider.ts)**：OpenAI Chat Completions 兼容（DeepSeek/Groq/Ollama/阿里云/智谱等）；system 数组合并为单条；thinking 映射 `reasoning_content`
- **[AnthropicProvider](../src/core/providers/AnthropicProvider.ts)**：Anthropic Messages；tool 消息折叠进 user 的 `tool_result` 块；thinking 块带 signature 回传；**静态 system prompt 前缀逐元素打 cache_control**（`STATIC_SECTION_COUNT = 8`，配合 §6 的分层提示词实现 prompt 缓存）

### 5.3 故障转移

[FallbackProvider](../src/core/providers/FallbackProvider.ts)：

- 模型列表由 `llm.fallbacks` 分组配置展开（同平台内按 models 顺序 → 跨平台切换）
- 每个模型最多重试 3 次（仅 `LlmError.retryable`），指数退避 1s→16s ±25% 抖动，尊重 `Retry-After`
- 收到首个内容 chunk 时记录"当前位置"游标（进程内存级），下次请求直接从该模型开始
- 空响应视为可重试错误；已产出内容后的异常直接上抛（避免重复计费输出）
- 状态回调 `onStatus`（rate_limited / retrying / switching）供 UI 展示

[LlmError](../src/core/LlmError.ts) 统一错误分类：rate_limited / server_error / network_error / timeout / auth_error / invalid_request / model_error / content_policy / unknown，并标注 retryable 与 retryAfterMs。

### 5.4 辅助模型

`agent.auxiliaryModel` 可为后台任务（压缩摘要 / 记忆提炼 / 技能沉淀）单独配置低成本模型（[auxiliary.ts](../src/core/providers/auxiliary.ts)），未配置沿用主 provider。

---

## 6. 提示词系统设计

[coordinatorPrompt.ts](../src/core/coordinator/coordinatorPrompt.ts) 采用四层结构，与 Anthropic prompt 缓存边界对齐：

| 层 | 内容 | 缓存策略 |
|----|------|---------|
| 静态层（8 个 section） | IDENTITY（身份+注入警告）、SOUL（执行原则/谨慎操作/文件路径/工作目录）、BOOTSTRAP（任务计划规则）、TOOLS（工具路由/反幻觉）、USER（决策上报/输出规范/指代解析）、AGENTS（多智能体规范）、MEMORY（记忆管理）、HEARTBEAT（心跳协议） | 优先从 `~/.hrids/agents/main/*.md` 加载，缺失回退代码默认值；内容固定可缓存 |
| 工具速查层 | 按实际工具列表动态生成分组速查（信息获取/文件操作/执行命令/任务管理/人机交互/协作/技能管理/SkillHub + MCP 按 server 分组） | 依赖运行时工具列表，不缓存 |
| 扩展层（EXT_*） | 按任务类型注入：task/script/crawl/code/agent/file/memory/skillhub | 关键词分类（`classifyTask`）后追加到数组末尾，不缓存 |
| 动态层 | Git 状态、AGENT.md 记忆文件、长期记忆唤醒、环境信息（OS/时间/cwd/venv/安全边界）、上传附件清单 | 由 [ContextBuilder](../src/core/ContextBuilder.ts) 注入（带 LRU 缓存：git 5s / 记忆文件 30s） |

**chat 模式**：`classifyTask` 命中问候/闲聊正则时，引擎切 `setChatMode(true)` —— 不传工具、剔除 TOOLS section、追加"直接回复"指令，纯对话零工具开销。

**Profile 速查**：可用 Agent Profile（自动可选的）以 `<external-profile>` 边界标记包裹注入，防注入清洗。

---

## 7. 配置系统设计

[Config.ts](../src/core/Config.ts) 读取 `~/.hrids/config.yaml`（旧 `~/.hrids-agent` 自动迁移；JSON 降级兼容）。配置树：

```
AgentConfig
├── llm / vision / speech / tts / stt / embedding   # ModelTypeConfig
│     ├── model            # 单模型
│     └── fallbacks[]      # 多平台链：{ provider, models[], apiKey?, baseUrl? }
│                          # apiKey 支持 "${ENV_VAR}" / "env:VAR" 引用
├── vectorStore            # sqlite（默认）| pgvector | seekdb
├── agent                  # 行为：model / permissionMode / maxTokens(8096) /
│                          #   maxTurns(50) / maxBudgetUsd / auxiliaryModel / cwd /
│                          #   memoryCondense / autoDistillSkill /
│                          #   autoCompactThreshold(100000) / progressiveTools /
│                          #   autoPruneSessions(50个/90天)
├── gateway                # port(3282) / host / token / users[](scrypt)
├── logging / ui           # 级别、主题
├── skillHub / webSearch   # 技能市场、搜索引擎（searxng|mojeek）
├── mcpServers[]           # MCP 服务器（stdio 命令）
├── customProviders[]      # 自定义平台
├── multiAgent             # globalMaxConcurrent(10) / defaultMaxTurns(30) /
│                          #   defaultTimeoutMs(300s) / profiles[] / profileDirs /
│                          #   autoSelectProfiles / allowRecursiveAgent(false) /
│                          #   maxSpawnDepth(2)
├── toolPermissions        # defaultDenyList / profileOverrides / allowMcpTools(false)
├── commandSafety          # enabled / blockLevel(high) / extraPatterns[]
└── networkPolicy          # enabled / allowedDomains / blockedDomains / defaultAction
```

解析产出扁平化的 `ResolvedConfig`（硬编码兜底默认值齐全），密钥引用在加载时即解析为环境变量值。

---

## 8. 工具系统设计

### 8.1 ToolDef 契约

[Tool.ts](../src/core/Tool.ts) 定义工具接口，[buildTool](../src/core/Tool.ts) 工厂填默认值：

```ts
interface ToolDef<TInput> {
  name; description; inputSchema: ZodSchema
  readonly: boolean            // 静态只读标记
  isDestructive?; stormExempt?; planSafe?   // 破坏性 / 风暴豁免 / plan模式可用
  readOnlyCheck?(input): boolean            // 动态只读判定（优先于 readonly）
  capabilities?: { requiresNetwork; requiresShell; isInteractive; parallelSafe; maxExecutionTimeMs }
  execute(input, ctx?): Promise<ToolResult>
  checkPermission?(input): Promise<PermissionResult>   // 工具级硬拦截
  describe?(input): string                 // 人可读操作描述
  getFilePath?(input); getRuleContent?(input)          // 路径级权限 & 规则内容匹配
}
```

### 8.2 注册与调度链路

```
ToolRegistry.registerAll(tools)     # 注册 + autoFlatten（深层 schema 预扁平化为点号路径，
 │                                   #   dispatch 时 nestArguments 还原，降低小模型调用门槛）
 ├─ getToolsForLLM(planMode)        # plan 模式给非只读工具的描述追加"不可用"标注
 │
ToolPipeline（runtime/tools/pipeline.ts，一个 Step 内批执行）
 ├─ toolCall.id 去重（同一 Turn 内重复调用直接合成错误结果）
 ├─ ToolStep 快照校验（快照外工具报错）
 ├─ partitionToolCalls：连续 parallelSafe 工具合并并行批，其余串行批
 └─ 并行批 Promise.race 完成，但 onResult 按"原始调用顺序"前缀连续 flush（保证落盘顺序）
 │
ToolExecutor.execute（单工具三阶段）
 ├─ validate：registry 查找 → toolIntent/toolStart 事件 → 硬拦截(checkPermission)
 │            → PermissionManager 决策（§9）→ Zod 校验（todos 单对象自动包装数组修复）
 │            → StormBreaker 检查
 ├─ execute：tool.execute 竞争 { 输入超时, abort 信号 }；onLog 队列 30ms 轮询 → toolProgress 事件
 └─ postProcess：写操作成功 → stormBreaker.clearOnMutation + file_touched 副作用事件
                 + todo 快照刷新；结果截断 4000 字符 → tool_result 块 + toolEnd/toolResult 事件
```

超时规则：工具入参 `timeout` > 0 时取 `timeout + 5s` 余量；否则引擎默认（主智能体 1 小时，子智能体 5 分钟）。bash 工具自身默认进程超时 120s，由入参可调至 60 分钟。

### 8.3 内置工具清单（`ALL_TOOLS`，45 个）

| 分组 | 工具 |
|------|------|
| 信息获取 | `glob` `grep` `file_read` `web_search` `web_fetch` |
| 文件操作 | `file_write` `file_edit` |
| 执行命令 | `bash`（shell:false 架构：quote-aware 分词 + 白名单 + 危险命令黑名单，Windows 兼容由 shell/exec.ts 统一处理） |
| 任务管理 | `todo_write/update/append/reset/read`（依赖图 + 优先级 + 验收标准 confirmations） |
| 计划管理 | `plan_create/update/list/read`（文件持久化） |
| 人机交互 | `ask_user`（选项式提问，server/gateway 经 WS 回复）、`decision`（不可逆操作上报） |
| 协作 | `agent`（阻塞派生）、`agent_spawn/wait/cancel/list`（非阻塞并行）、`schedule_cron`、team 系列工具 |
| 技能管理 | `skill` `skill_list` `skill_save` + SkillHub 五件套（config/search/install/recommend/setup） |
| 工作目录 | `workdir_init/deliver/cleanup/list` |
| 记忆 | `memory_add / memory_update / memory_search / memory_recall / memory_fact / memory_status`（MEMORY_TOOLS，6 个） |
| 团队 | `team_create / team_delete / team_status / team_wait / team_spawn / send_message / receive_message`（TEAM_TOOLS，7 个） |

外部扩展：MCP 工具（`mcp__server__tool` 命名，stdio 传输，会话级连接池 + 30min 空闲回收 + 环境变量白名单，需 `toolPermissions.allowMcpTools: true` 显式开启）。

---

## 9. 权限与安全体系

四道防线 + 多个专项机制：

```
① 工具级硬拦截     tool.checkPermission（如 bash 危险命令黑名单、删除保护路径）
② PermissionManager 策略决策（§9.1）
③ 命令安全分析     CommandSafety：规则表 + 风险等级(low/medium/high/critical)，
                    ≥ blockLevel(high) 拒绝；定位是"辅助检查层"而非安全边界
④ 权限询问 UI/协议 规则未决（ask 模式未批准的写操作）时弹窗/WS 广播等待用户裁决；
                    PermissionManager.checkRules 先行裁决，UI 回调不得绕过规则层
```

辅助机制：

- **[StormBreaker](../src/core/StormBreaker.ts)**：滑动窗口（10 次）内同工具+同参数哈希 ≥3 次 → 拦截并要求换思路；写操作成功清空窗口（放行 read→edit→verify 序列）；轻量只读工具可 `stormExempt`
- **拒绝追踪**：连续拒绝 ≥3 或总数 ≥20 时，拒绝理由附加"停止尝试此类操作"的强提示
- **[FileLeaseManager](../src/core/FileLeaseManager.ts)**：并行子智能体写同一文件的进程内软锁（TTL 10 分钟，协作式）
- **[网络策略](../src/core/Config.ts)**：web_fetch/web_search 域名白/黑名单（黑名单默认含云 metadata 与 localhost）
- **[ExternalContentIsolator](../src/core/ExternalContentIsolator.ts)**：外部内容零宽字符清洗、LLM 特殊 token 清洗、注入模式检测告警
- **路径安全**（pathSafety.ts）：危险删除路径检测；Gateway `set_cwd` 拒绝主目录与系统目录
- **审计**（audit.ts）：所有写操作/权限决策/bash 执行写入 `logs/audit.log`（50MB 上限）

### 9.1 PermissionManager 决策流

[PermissionManager.ts](../src/core/PermissionManager.ts) 三种模式：

| 模式 | 语义 |
|------|------|
| `ask` | 写操作逐次询问（UI 弹窗/终端 y/N/always） |
| `craft` | 自主执行，写操作直接放行（子智能体固定 craft） |
| `plan` | 绝对只读安全阀：非 planSafe 写操作一律拒绝（alwaysAllow 也无效），且跳过询问回调防引擎卡死 |

规则优先级（写操作）：`alwaysDeny` → `deniedPaths` → `allowedPaths` 白名单（仅对带 filePath 的工具）→ `alwaysAllow`（非 alwaysAsk 覆盖且非 plan）→ `alwaysAsk` 强制询问 → 模式默认。规则语法支持 `bash(git *)` 通配内容匹配（防 ReDoS 截断 5000 字符）。会话内批准分工具级（`bash`）与内容级（`bash::git add`）两个 key；每次写操作前重读磁盘规则以感知其他会话的变更；永久规则写入用进程内写锁 + 原子替换。

---

## 10. 记忆系统设计

四层检索架构（[memory/](../src/memory/)）：

```
L0 唤醒（wakeUp）      每条消息前注入核心摘要（getEssentialStory）→ system 动态 section
L1 按需（recall）      memory_list 按重要性列出
L2 搜索（search）      memory_search：向量相似度（sqlite-vec / pgvector / seekdb）
                       ↳ 无 embedding 配置时降级 TF-IDF（无需 API）
L3 知识图谱（triples） subject-predicate-object 三元组，validFrom/validTo 时效，queryEntity 查询
```

存储按智能体隔离：`~/.hrids/agents/<agent>/memory/` 下 JSONL 桶文件（facts/preferences/decisions，milestone/problem 归入 facts）+ `index.db`（SQLite WAL，仅存向量与三元组，不存记忆正文）。记忆条目含 type/importance(1-5)/supersededBy（矛盾替换链）。

**提炼管道**（[pipeline.ts](../src/memory/pipeline.ts)，会话结束后由 postRunHooks 后台触发）：

```
① 正则提取（extractor：决策/偏好/里程碑/问题模式，confidence 评分）
   → 过滤 confidence < 0.4
② LLM 批量压缩（可选，condense=true 且 ≥80 字符的条目，一次调用按编号输出）
③ 向量去重（相似度 > 0.85 跳过）
④ 写入全局 store（跨会话共享；sessionId 仅作来源标记）
```

Gateway 多会话模式使用会话级 `MemoryStack`（`getMemoryStackForSession`）防止跨用户泄漏；CLI 模式全局共享。

---

## 11. 多智能体协调设计

### 11.1 组件关系

```
TeamManager（每会话一个实例 / CLI 全局单例）
 ├── teams: Map<name, Team { pool, agentIds }>
 ├── bus: MessageBus（点对点 send/drain/waitForMessage + '*' 广播，实例级隔离）
 └── submitToTeam → AgentPool.submit

AgentPool（并发池，默认 5 槽位，Semaphore 无忙等待）
 ├── AgentTask { id, prompt, status, runtime, role, depth, outputSchema, notifyParent }
 ├── 派生时：resolveProfile → filterToolsForAgent（白名单收窄 + SUB_AGENT_DENY_LIST 黑名单：
 │    交互类/嵌套 agent 类/team 类/调度类一律禁止）
 └── 运行单元：AgentRuntime（runtime/agents/agent-runtime.ts）
      ├── 独立 ToolRegistry / PermissionManager(craft, 恒允许) / QueryEngine(subagent=true)
      ├── 独立 sessionId（ephemeral-*），不污染父会话
      ├── 独立 Inbox（父可 steer/inject，Step 边界消费；steer 同时中断在途请求）
      └── runWithRuntimeScope（agentId/role/depth）+ runWithCwd + runWithSession 嵌套 ALS
```

### 11.2 关键机制

- **Profile 体系**（[ProfileLoader](../src/core/coordinator/ProfileLoader.ts)）：优先级 项目 `.hrids/specialists/` > 全局 `~/.hrids/specialists/`（及 roles/）> config 内联 profiles；支持 YAML 与 Markdown frontmatter 两种格式，字段含 model/provider/allowedTools/maxTurns/maxBudgetUsd/isolated/autoSelectable/role(main|leaf|orchestrator)
- **深度限制**：`maxSpawnDepth` 默认 2，达到上限后仅允许 leaf 角色；`allowRecursiveAgent` 默认 false
- **输出契约**：AgentTask 可声明 `outputSchema`（JSON Schema 子集），完成后校验（[output-schema.ts](../src/runtime/agents/output-schema.ts)），结果随 `agent_notification` 报告 schemaValid
- **后台通知**：AgentPool 完成回调 → `registerAgentTaskNotifier` → 父会话 `inbox.notify("[子智能体完成…需要结果时调用 agent_wait]")`（不打断当前回合）
- **记忆继承**：子智能体 prompt 前注入父会话（或全局）记忆唤醒摘要
- **风险控制**：`agent` 阻塞工具在 ask 模式下派生前先经父权限确认；isolated profile 可获得独立工作目录

---

## 12. Skills 系统

- **Skill 定义**：目录 + `SKILL.md`（frontmatter：description / when-to-use / allowed-tools），来源三种：`bundled`（代码内置，如 [bundled/index.ts](../src/skills/bundled/index.ts)）、`user`（`~/.hrids/skills/`）、`agent`（自动沉淀）
- **执行链路**：`/skill <name>` 斜杠命令或 `skill` 工具 → 注册表解析 → prompt 注入 + allowedTools 收窄 → 以 inject 方式驱动引擎执行
- **自动沉淀**（`agent.autoDistillSkill`，实验性）：会话结束且工具调用 ≥5 次时，LLM 判断工作流是否可复用，输出 JSON 生成 SKILL.md（name 白名单校验防目录逃逸，原子写入）
- **SkillHub**：技能市场接入（默认 skillhub.cn），搜索/安装/推荐/升级工具集，安装后进入本地注册表
- **用量统计**（usage.ts）：skill 使用计数与 createdBy 归属

---

## 13. Gateway 设计

### 13.1 组件

[server.ts](../src/gateway/server.ts)（Express 应用工厂）+ [SessionManager.ts](../src/gateway/SessionManager.ts)（会话编排）+ [im/](../src/gateway/im/)（IM 接入）。

- **鉴权三模式**：无鉴权 / 静态 Token（时序安全比较）/ 登录模式（users 列表 → scrypt 校验 → JWT 7 天，密钥持久化 `.jwt-secret`）；`/api/login` 独立限流 5 次/分/IP。**密码存储策略**：默认仅接受 scrypt 哈希格式（`gateway.allowPlaintextPasswords: true` 可临时放行明文），任何明文密码验证成功后立即自动升级为哈希并写回 config.yaml，消除"配置文件泄漏等同明文泄漏"的窗口
- **安全中间件链**：CORS（默认 `*` 带告警）→ 跨站写防护（非 GET 且带 Origin 头时校验同源/白名单）→ 全局限流（默认 60 次/分/IP）→ 会话 ID 参数校验（防路径穿越）→ API 鉴权（静态资源放行；token 支持 query 参数兜底）
- **REST API 面**（50+ 端点）：会话 CRUD 与历史、消息/历史分段、todos、文件树/读/写/预览、git 单文件、上传（图片转 base64）、crons CRUD、MCP 配置与启停、skills 管理与市场、IM 平台配置/启停/微信扫码登录、日志、用量汇总、config 文件读写（敏感键 `***` 脱敏 + 提交还原）
- **静态托管**：`dist/web` 或 `web/dist`，SPA fallback

### 13.2 SessionManager

每个 `ManagedSession` 持有独立 engine/provider/permissions/Inbox/租约/replayBuffer：

- **消息泵**（`enqueueMessage` → `pumpSession`）：busy 时消息入 Inbox 排队，空闲时按序消费；`runMessage` 全程 `runWithCwd(runWithSession(...))` ALS 包裹
- **权限对话**：ask 模式写操作 → WS 广播 `permission_request`（含 ruleContent）→ 客户端 `permission_reply`（granted/permanent/session）→ 服务端以**自己记录的 toolName/ruleContent** 落规则（禁止客户端扩大授权）
- **单写者租约**：createSession 时 `SessionLease.acquire`（跨进程防并发写同一会话）
- **子智能体通知**：构造时注册 agent task notifier → 父会话 inbox.notify + `agent_notification` 广播
- **优雅停机**：`gracefulShutdown` 中止运行中任务、释放租约、关闭 WS

### 13.3 IM 平台接入

[PlatformManager](../src/gateway/im/PlatformManager.ts) 统一骨架，平台差异由适配器能力声明驱动：

| 平台 | 适配器 | 特性 |
|------|--------|------|
| Telegram | telegram.ts | Bot API 长轮询，支持消息编辑 → 流式推送 |
| 微信 | weixin.ts | 扫码登录（二维码轮询）、消息收发，不支持编辑 → 整段发送 |
| Webhook | webhook.ts | 通用 HTTP 回调接入 |

- **流式缓冲**：`supportsMessageEdit` 平台先发占位消息，每 1.5s 编辑追加（防平台限流）
- **消息合并窗口**：图片到达后暂存 4s，等待文字合并处理
- **会话映射**：IM key → agent sessionId 持久化（im-sessions.json）；处理中加锁，后续消息只保留最新一条排队
- **cron 回传**：SessionManager 的 cron 触发可经 IM 推送

---

## 14. 运行时基础设施

| 模块 | 设计 |
|------|------|
| [HookRegistry](../src/runtime/hooks/registry.ts) | 10 个生命周期钩子（session:start/end、turn:start/end、step:start/end、request:start/end、tool:start/end）；**fail-open**（handler 异常只记日志）；telemetry/学习模块订阅 |
| [Inbox](../src/runtime/inbox/inbox.ts) | 四队列输入模型：`submit`（下一回合）/ `steer`（下一 Step + 中断在途请求）/ `notify`（不打断，continuing 时开新回合）/ `inject`（仅入上下文不唤醒）；hold/release 支持会话恢复先注入再统一开始 |
| [GoalStore](../src/runtime/goals/goal.ts) | 持续目标（goals.json）：每次 run 预扣 1 回合（maxRounds 默认 10），run 后累计费用；会话专属目标优先、全局目标兜底；子智能体不消耗回合 |
| [SessionLease](../src/runtime/session-lease.ts) | 跨进程单写者：`.session.lock` 原子创建（open 'wx'）+ token 校验释放/续约 + TTL 10min 心跳过期接管 + 5s 空锁宽限 |
| [UsageStore](../src/runtime/telemetry/usage-store.ts) | 请求级用量 JSONL 追加（tokens/费用/轮次/工具数/状态），`hrids-agent usage` 汇总 |
| [ExperienceStore](../src/learning/experience.ts) | 经验记录：规则评分（先于 LLM 评估，离线可复现）→ score/verdict(success|partial|failed)/failureCategory（provider_error/tool_error/turn_limit/budget/abort） |
| [ContextAssembler](../src/runtime/context/assembler.ts) | system prompt 一次会话内字节稳定（hash + rebuild 计数，唯一重建点是压缩）；实时 todo/goal 快照作为请求级上下文附着到最后一条 user 消息副本（不污染持久历史） |
| cwd / session / scope | 三层 AsyncLocalStorage 上下文传播：`runWithCwd`（会话工作目录，免 process.chdir）、`runWithSession`（会话 ID）、`runWithRuntimeScope`（agentId/role/depth） |
| [CostTracker](../src/core/CostTracker.ts) | 内置模型价目表（前缀最长匹配），四项计费（input/output/cacheRead/cacheWrite） |
| logger / audit / proxySetup | 结构化日志（10MB 轮转 ×3）、审计日志（50MB）、系统代理自动注入（Windows 注册表/macOS networksetup/Linux gsettings → undici 全局 dispatcher） |

---

## 15. 定时任务设计

[ScheduleCronTool](../src/tools/ScheduleCronTool.ts)：`crons.json` 持久化 + 自实现 5 字段 cron 解析（固定/步进/范围/列表）+ `once`/`startDate`/`endDate`/`sessionId` 归属/IANA 时区。内存互斥锁串行化读改写，原子写入。`restoreScheduledJobs` 启动恢复。

触发路由（Gateway 模式）：`setCronTriggerCallback` → 优先 `job.sessionId`，降级"知了"会话 → 会话不在内存则 `createSession({ resume })` 恢复 → task 文本作为用户消息进入 Agent 循环（`trigger: 'cron'`，UI 显示定时标记）。

---

## 16. 前端设计

### 16.1 Web UI（web/ 子包）

React 18 + Vite 6 + Tailwind 3 + Zustand 5 + react-virtual（长列表虚拟化）+ i18n。8 个 store（session/message/todo/automation/connection/fileTree/theme/i18n）经 [lib/gateway.ts](../web/src/lib/gateway.ts)（REST 封装）与 [lib/wsClient.ts](../web/src/lib/wsClient.ts)（WebSocket 重连）与 Gateway 通信。构建产物由 Gateway 静态托管。

### 16.2 Tauri 桌面端（仓库外层 hrids-agent-ui/）

Tauri 2 + React 19 + Tailwind 4，连接同一 Gateway HTTP/WS 接口（plugin-shell/opener）。

---

## 17. 关键设计决策

| # | 决策 | 理由 |
|---|------|------|
| 1 | **事实源 = 追加式 session.jsonl，messages.jsonl 降级为缓存** | 压缩/回退不丢历史（surface replace 遮蔽）；fork/undo 天然支持；崩溃恢复以日志重放 |
| 2 | **审计事件与 UI 事件分离（KernelEvent vs RuntimeEvent），EventBridge 统一发射** | 审计需要稳定完整字段与持久化；UI 需要高频 delta 与低延迟；避免一套事件服务两种互相冲突的需求 |
| 3 | **AgentLoop 通过 Host 回调接口复用 legacy 实现** | 运行机制重构（M3）可回滚、可与旧行为对比（runtime-parity 测试） |
| 4 | **Turn 状态机为纯 reducer，无 I/O** | 迁移合法性静态可验证；每步迁移可测试 |
| 5 | **system prompt 请求间字节稳定，动态内容走请求级 user 附件** | 最大化 provider prompt 缓存命中（Anthropic cache_control 按 section 元素打点）；todo/goal 实时状态不污染持久历史 |
| 6 | **工具结果四层预算（截断/prune/总量/图片）** | 长会话上下文可控；错误信息在 tail 保留；被 prune 的 tool_call 记录在案 |
| 7 | **分级 auto-compact（0.5/0.7/0.9 三级 + 3× 绝对上限 + 失败冷却 60s）** | 有图片时降级压缩（多模态内容尽量保留）；压缩失败不雪崩 |
| 8 | **PermissionManager plan 模式为绝对只读** | plan 是安全阀：alwaysAllow/会话批准均不可穿透；跳过询问回调防止 Promise 悬挂卡死引擎 |
| 9 | **bash 采用 shell:false + quote-aware 分词 + 白名单** | 不启动真实 shell 解析命令；危险模式双平台黑名单；降低注入面 |
| 10 | **子智能体独立引擎 + 独立 Inbox + ALS 三层作用域** | 上下文隔离（探索任务不撑爆父会话）；父可 steer 纠偏；cwd/session/agent 身份随调用链传播无全局可变状态 |
| 11 | **Gateway 权限回执以服务端记录的 ruleContent 为准** | 防客户端回执扩大授权范围 |
| 12 | **MCP 需显式开启 + 环境变量白名单** | MCP 服务器可执行任意命令，属信任边界；防止 API Key 等敏感配置泄漏给子进程 |
| 13 | **会话单写者租约（进程级）+ 文件租约（子智能体级）** | 两级并发写保护：跨进程（.session.lock）与进程内（并行子智能体同文件） |
| 14 | **记忆写入全局共享、按 agent 隔离存储** | 任意会话积累的知识全局可见；Gateway 用会话级 stack 防跨用户泄漏 |
| 15 | **经验评分规则先行** | 离线可复现，不依赖 LLM 判断的稳定性 |

---

## 18. 工程化

- **测试**：Vitest 2 四套配置（unit / integration / e2e / soak）+ v8 覆盖率阈值检查（scripts/check-coverage.mjs）+ fast-check 属性测试 + runtime-parity 对照测试
- **Lint**：ESLint 9 flat config + typescript-eslint
- **CI**：GitHub Actions：lint → build → test + coverage（JUnit 输出 test-results.xml）
- **发布**：`files` 仅 bin/dist/config/README；`bin/hrids-agent.mjs` 做 Node 版本守卫（≥18）与构建产物探测
- **Docker**：多阶段构建；非 root 用户；`HRIDS_CONFIG_DIR=/app/data` 统一数据卷；`/health` 真实探活；EXPOSE 3282
