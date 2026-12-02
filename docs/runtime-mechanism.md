# hrids-agent 运行机制文档

> **文档性质**：描述系统"现在如何运行"——启动流程、Agent 循环、事件流、工具执行、四种模式、Gateway 会话机制等的实际实现
> **生成日期**：2026-12-02
> **依据**：仅扫描源代码（`src/`），不参考 docs/ 目录中的既有文档
> **配套阅读**：[system-design.md](system-design.md)（静态结构与设计决策）

---

## 1. 进程启动流程

### 1.1 入口分发

`bin/hrids-agent.mjs`（npm bin）校验 Node ≥ 18 后加载 `dist/cli/index.js`，即源码 [src/cli/index.ts](../src/cli/index.ts)：

1. `setupSystemProxy()` —— 检测 OS 系统代理（Windows 注册表 / macOS networksetup / Linux gsettings），注入 `HTTP_PROXY/HTTPS_PROXY` 并设置 undici 全局 dispatcher
2. Commander 注册子命令：`init / chat / run <msg> / gateway / sessions / doctor / usage / trajectory / learning / goals / fork / undo`，以及主命令默认行为（`-p` 单次、`--server`、`--gateway`、缺省交互）
3. 主命令 action：`loadConfig()` → 未初始化提示 → `migrateOldMemoryStore()` → API Key 缺失告警（Ollama 豁免）→ 按选项分发到对应模式

异常策略：全局 `uncaughtException` 处理器默认 `exit(1)`；Gateway 模式在启动后改为"记录日志继续运行"（`runGatewayMode` 中 `prependListener` 插队注册）。

### 1.2 引擎装配（initCli）

所有 CLI 模式（chat/run/server）共用 [cli/commands/shared.ts](../src/cli/commands/shared.ts) 的 `initCli()`，顺序固定：

```
loadConfig → 提示未初始化 → migrateOldMemoryStore → pruneOldSessions(setImmediate 后台)
→ prepareSession：sessionId = resume ?? generateSessionId()
   initialCwd = --cwd ?? agent.cwd ?? process.cwd() → setGlobalCwd
→ setupProvider：CLI 覆盖(-m/--provider/--api-key)走精确创建；否则走 llm.fallbacks 故障转移链
→ PermissionManager(permMode)；--auto-approve 时回调恒 true
→ loadMcpTools（仅 mcpServers 非空 且 allowMcpTools=true）
→ tools = ALL_TOOLS + Agent 工具×5 + MCP 工具
→ initProfileLoader（全局+项目 specialists）→ TeamManager.init
→ 系统提示词：getCoordinatorSystemPrompt(无消息=静态层+工具速查+profile速查)
              → buildSystemContext 注入 Git/AGENT.md/记忆唤醒/环境信息
→ new QueryEngine({...边界参数, auxiliaryProvider, progressiveTools})
→ SessionLease.acquire(sessions/<id>)（单写者租约；被占用直接抛错）
→ initSessionStorage：engine.store.switchStorage(sessionDir)（从磁盘加载事实源）
→ emit hook 'session:start'
→ 返回 { config, provider, engine, sessionId, buildPromptForMessage, initSession, auxiliaryProvider }
```

两个闭包在运行期持续使用：

- **`buildPromptForMessage(msg)`**：每条消息发送前调用 —— `classifyTask(msg)` 分类 → chat 类则 `engine.setChatMode(true)` → 重新生成含扩展块的提示词 → `buildSystemContext` 注入动态层 → `engine.setSystemPrompt()`
- **`initSession(sid)`**：会话切换 —— 新租约 → switchStorage → 释放旧租约 → `engine.setSessionId` → hook `session:end/start`

---

## 2. Agent 循环（核心运行机制）

### 2.1 总时序

一次 `engine.run(userMessage)` 在 [QueryEngine.run](../src/core/QueryEngine.ts) 中先做并发保护与 Goal 预扣，然后构造 [AgentLoop](../src/runtime/loop/agent-loop.ts) 并迭代其 `RuntimeEvent` 流。完整时序：

```
用户消息
  │
  ▼
[QueryEngine.run]
  ├─ running 保护：上一任务未结束 → yield error 返回
  ├─ 新 AbortController（上次 abort 不污染本次）
  ├─ GoalStore.beginRound：轮次/预算超限 → 拒绝新回合（子智能体跳过）
  ▼
[AgentLoop.run]
  ├─ costs.reset、stormBreaker.reset、toolExecutor.resetCounter
  ├─ 新 EventBridge(store, runtimeBuffer, requestId)
  ├─ onBeforeSend 钩子（→ buildPromptForMessage 动态提示词）
  ├─ preprocessUserMessage：解析 @文件/@URL/@PDF 引用 → 图片压缩(sharp ≤1568px JPEG q85)
  │    有图时 store.setLatestPreprocessed（供压缩决策豁免）
  ├─ store.appendMessage(user, trigger, cronDescription)  ←─ session.jsonl 事实源
  ├─ events.userMessage / events.requestStarted
  ├─ hooks.emit('turn:start') → warmTodoSnapshot（从磁盘预热已有任务）
  │
  ├─ while (step < maxTurns)  ─────────────────────── craft 且非子智能体 → ∞
  │   ├─ stepStart
  │   ├─ pollSteer()：Step 边界插话 → appendMessage(user) 注入
  │   ├─ 预算检查：≥maxBudgetUsd → budget_exceeded 退出；≥80% → budget_warn
  │   ├─ 分级 auto-compact 决策（见 §5）
  │   ├─ request：streamOneTurn（见 §3）→ fullText/thinking/toolCalls/hitMaxOutputTokens
  │   ├─ hooks.emit('request:end')（增量 tokens/费用）
  │   ├─ 写 assistant 消息（清洗心跳标记后落盘，一次 appendMessage）
  │   ├─ events.assistantMessage
  │   ├─ 有 toolCalls → ToolPipeline 执行（见 §4）→ toolErrorCount 累计
  │   └─ 无 toolCalls → resolveHeartbeat（见 §6）
  │        ├─ continue → 继续下一 Step
  │        └─ break（DONE / 任务全完成 / 自然结束）
  │
  ├─ 退出判定：非自然完成且步数耗尽 → turn_limit + 注入"继续"提示消息
  │            abort 信号 → aborted + 注入中止提示消息
  ▼
[finally 收尾]（无论成败）
  ├─ finishTurn(状态机 outcome)
  ├─ recordGoalRound（费用/结果累计回 Goal）
  ├─ events.requestEnded(status, turns, toolCalls, duration, tokens, cost)
  ├─ UsageStore.record（usage.jsonl）
  ├─ evaluateExperience + ExperienceStore.record（规则评分）
  ├─ hooks.emit('turn:end')
  ├─ onAfterSend（→ 保存 meta + 后台记忆提炼/技能沉淀）
  └─ events.done → drain 剩余 RuntimeEvent
```

### 2.2 Turn 状态机

[turn-machine.ts](../src/runtime/loop/turn-machine.ts) 是纯 reducer，`transition(state, action)` 校验迁移合法性：

```
created → starting → appending → stepStarting → requesting ─┬─→ batching → acting
                                     ▲                      └─→ ending → continuing ─┐
                                     └────────────────────────────────────────────────┘
ending → finishing → finished；旁路：aborting / steering
```

`stepStart` 使 `step++`；`finish` 写入 outcome（done/failed/aborted/blocked）；非法迁移抛 `InvalidTurnTransitionError`。

---

## 3. LLM 请求机制（streamOneTurn）

[QueryEngine.streamOneTurn](../src/core/QueryEngine.ts) 封装单次 LLM 请求：

1. **工具列表决定**：chatMode → 无工具；否则 `registry.getToolsForLLM(isPlanMode)` → 可选渐进式披露（第 1 步只读+规划类）
2. **prompt 稳定化**：`contextAssembler.buildSystemPrompt(sections)`（记录 hash，重建仅发生在 setSystemPrompt/压缩）
3. **消息投影**：`projectForLLM` 透传 → `pruneOldToolResults`（旧结果 >500 字符替换占位，保护最近 40 条）→ `applyToolResultBudget`（单条 4000 截断 + 总量 30000 预算）→ `pruneOldImageBlocks`（保护最近 4 张）→ 被剪 id `markToolCallPruned`
4. **请求级动态上下文**：实时 todo 快照 + active Goal 渲染为文本，附着到**副本**的最后一条 user 消息（不写 system prompt、不持久化）
5. **独立 AbortController**：请求级中断（steer）与 run 级中断（abort）解耦；run abort 级联到请求
6. **流式消费**：`RequestRuntime.stream()` 逐 chunk yield —— `streamOneTurn` 把 `thinking_delta`/`text_delta`/`usage` 写入 EventBridge 缓冲（不 yield）；AgentLoop 的 stream 循环以 100ms tick 竞争消费 generator，**流式期间周期排空缓冲**，delta 以此粒度准实时到达 UI（generator 只在收尾 yield 一次 `__llm_result__`）。`usage` 进 CostTracker 并更新 `lastKnownInputTokens`（供压缩决策用真实值）；预算超限即时终止
7. **错误处理**：异常包装 `LlmError` 后写入 error/interrupted 事件；非 abort 失败时注入恢复消息 `[系统提示] 上次执行因错误中断…请从中断处继续`，使下一轮可继续

[RequestRuntime](../src/runtime/llm/request-runtime.ts) 职责单一：聚合 text/thinking/toolCall/usage、归一化 finishReason（aborted/max_tokens/tool_use/stop/error）、abort 返回部分结果不抛异常；**重试不在此层**（由 FallbackProvider 负责）。

**FallbackProvider.stream**（[FallbackProvider.ts](../src/core/providers/FallbackProvider.ts)）逐模型尝试：每模型最多 3 次重试（指数退避 1s→16s ±25%，尊重 Retry-After）；`retryable=false` 直接换下一个模型；收到首个内容 chunk 时固定游标；全部失败抛最后一个 LlmError。

---

## 4. 工具执行机制

### 4.1 批调度（ToolPipeline）

[ToolPipeline.execute](../src/runtime/tools/pipeline.ts)：

- 同一 Turn 内 `toolCall.id` 去重（重复 → 合成错误结果"重复的工具调用，已忽略"）
- 校验工具在 `ToolStep` 快照内（快照外 → "不在本步骤的工具快照中"）
- [partitionToolCalls](../src/core/ToolScheduler.ts)：连续 `parallelSafe` 的调用合并为并行批，其余各自串行批
- 并行批内 `Promise.race` 收集完成结果，但 `onResult` 回调按**原始调用顺序**前缀连续 flush —— 并行可乱序完成，落盘顺序与 tool_calls 声明顺序严格一致（满足 OpenAI/Anthropic 对消息顺序的要求）
- abort 时剩余调用全部合成 `status='abort'` 结果

### 4.2 单工具三阶段（ToolExecutor）

[ToolExecutor](../src/core/ToolExecutor.ts)：

**阶段 1 validate**：registry 查找 → 发 toolIntent/toolStart 事件 → 硬拦截（`tool.checkPermission`）→ PermissionManager 决策（见下）→ Zod 校验（`todos` 字段为单个对象时自动包装数组修复）→ StormBreaker 检查。

**权限决策路径**：plan 模式跳过 UI 询问回调（防悬挂），写操作由 PermissionManager 直接拒绝并回 `plan_blocked`；其余模式非只读工具先发 `permission_request` 事件并 `await onPermissionRequest(req)`（TUI 弹窗 / 终端 y-N-always / Gateway WS 广播），批准后 `approveSession`（内容级或工具级 key）；拒绝时根据拒绝追踪状态生成递进式拒绝理由。

**阶段 2 execute**：三个 Promise 竞争 —— 工具执行 / 超时（入参 timeout+5s，或默认 1h/子 agent 5min）/ abort 信号；`onLog` 队列每 30ms 轮询发 `toolProgress` 事件（bash 输出流式可见）。

**阶段 3 postProcess**：写操作成功 → StormBreaker 清窗 + `effect_file_touched` 副作用事件（按工具名推断 create/edit/delete）+ todo 工具刷新引擎内任务快照；输出截断至 4000 字符；发 toolEnd + toolResult 审计事件。

### 4.3 StormBreaker

滑动窗口 10 条调用指纹（工具名+排序后参数 JSON 哈希）；窗口内同指纹 ≥3 次 → 拦截并返回提示"停止重试，换一种方式解决"；`stormExempt` 工具（file_read/glob 等轻量只读）豁免；任何写操作成功即清空窗口。

---

## 5. 上下文压缩机制（auto-compact）

[CompactionService](../src/runtime/compaction/service.ts) 在每个 Step 开始时决策：

| 级别 | 触发（tokens > 阈值×ratio） | 保留策略 |
|------|---------------------------|---------|
| normal | ×0.5 | 保留最近 50% 消息（partial compact） |
| aggressive | ×0.7 | 保留最近 30% |
| emergency | ×0.9 或 **3× 绝对上限**（有图也强制） | 全量压缩（keepRecent=0） |

规则：只升级不降级（`lastCompactLevel` 记忆）；有图片时跳过低级触发（保留多模态上下文），绝对上限除外；**失败冷却 60s**（`recordFailure`），冷却期内不再尝试；成功则清零冷却并重置 `lastKnownInputTokens`。

Token 数优先用上次 API 返回的真实 inputTokens，无则本地启发式估算（CJK 4:1，ASCII 4:1）。

执行：`generateCompactSummary()`（结构化交接摘要，增量更新上次摘要；辅助模型优先）→ `onBeforeCompact` 钩子（CLI：先 saveToDisk 再 archiveSession 归档；**归档失败不阻断压缩**——否则归档持续失败会永久阻塞上下文回收——但会发出 error 事件并在日志告警，因为压缩遮蔽后该段历史无法从归档还原）→ `compactHistory[Partial]`：`store.replaceMessages([摘要 user 消息, 占位 assistant], { type:'compaction' })` → SessionLog 写 replace 事件遮蔽旧历史 → `events.compactDone`。压缩边界若落在 tool 消息上会向前回退到对应 assistant(tool_calls)，避免孤立 tool 消息。

---

## 6. 心跳协议与自愈机制

无工具调用的轮次由 `resolveHeartbeat` 裁决（[QueryEngine.ts](../src/core/QueryEngine.ts)），判定顺序：

```
1. 输出被截断（finishReason=max_tokens）且恢复次数 < 3
     → 注入 "[系统内部] 输出已被截断。请直接从中断处继续…" → continue
2. 文本含 [HEARTBEAT:DONE] → break（正常完成）
3. todo 快照非空且全部 completed → break（任务系统确认完成）
4. 文本含 [HEARTBEAT:CONTINUE] 且未达 maxTurns → continue
5. 意图声明检测（isIntentDeclaration）且恢复次数 < 4：
     短文本（<200字符）命中"我来/让我/我需要/首先/并行…扫描"等模式
     → 注入 "[系统内部] 你刚才只说了「…」但没有调用任何工具。必须立即调用工具…"
     → continue（最多提醒 4 次）
6. 其余 → break（自然结束：问答/问候/最终交付）
```

assistant 消息落盘前会剥离 `[HEARTBEAT:DONE]`/`[HEARTBEAT:CONTINUE]` 标记。

其他自愈注入：LLM 请求失败注入"从中断处继续"；turn_limit 注入"任务因达到最大轮次限制而中断…发送继续可恢复"；用户 abort 注入"任务被用户中止"。

**Steer（运行中插话）机制**：Gateway `steer` 消息 → `inbox.steer(item)`（触发 steerHandler → `engine.requestSteer()` 仅中断当前 LLM 请求）→ AgentLoop 在两个时机消费：Step 开始时（`pollSteer`）或无工具调用请求刚结束立即注入；注入即 appendMessage(user)，随后循环继续。

---

## 7. 事件持久化流

一次典型请求产生的三路数据：

```
                  ┌──────────────────────────────────────────┐
用户/助手/工具消息 ──► session.jsonl（SessionLog，事实源）        │
                  │   user_message / assistant_message /      │
                  │   tool_result … append 事件（seq 连续）     │
                  └──────────────────────────────────────────┘
                  ┌──────────────────────────────────────────┐
生命周期里程碑 ────► events.jsonl（KernelEvent，审计）           │
（EventBridge）    │   session_opened / request_started /      │
                  │   user_message / model_turn_started /     │
                  │   tool_intent → tool_confirm →            │
                  │   tool_dispatched → tool_progress →       │
                  │   tool_result / effect_file_touched /     │
                  │   policy_budget_* / session_compacted /   │
                  │   hook_fired / error / request_ended      │
                  └──────────────────────────────────────────┘
                  ┌──────────────────────────────────────────┐
高频流式 delta ───► runtimeBuffer（RuntimeEvent）→ yield 给模式层 │
                  │   text_delta / thinking_delta / usage /    │
                  │   tool_start / tool_end / permission_*     │
                  └──────────────────────────────────────────┘
```

- 每次工具结果在 `onResult` 回调中**即时** `appendMessage`（落盘顺序 = 调用顺序）
- RuntimeEvent 缓冲由 AgentLoop 以 100ms tick 竞争循环 drain 并 yield（工具执行期间 UI 不阻塞）
- 加载会话：`loadStorages()` 优先 session.jsonl → `deriveMessages()` 折叠 surface（append 收集、replace 替换）→ 用结果重写 messages.jsonl 缓存；旧格式自动迁移

---

## 8. 四种运行模式

### 8.1 交互模式（chat，默认）

[chat.ts](../src/cli/commands/chat.ts) `runInteractiveMode`：

- 注册斜杠命令（CommandRegistry + WorkdirCommands + Skills）
- 引擎回调装配：`onBeforeCompact`（归档）、`onBeforeSend`（动态提示词）、`onAfterSend`（保存 meta + 后台 `autoExtractMemories`/`autoDistillSkill`）
- stderr 拦截器（patchStderr）：重定向到回调供 TUI 显示，过滤 ANSI，App 未挂载前先缓冲
- 进入 alternate screen（`\x1b[?1049h`）→ Ink 渲染 `KeystrokeProvider > ScrollProvider > AppStateProvider > App`
- 退出清理：恢复 stderr、退出 alternate screen、销毁 StdinReader、断开全部 MCP

App 组件树（[cli/ui/](../src/cli/ui/)）按领域组织：messages（流式 Markdown/工具卡片/Diff）、permissions（各类权限请求卡）、dialogs（模型选择/历史搜索/模糊选择）、tasks（后台任务面板）、sessions/agents 管理界面。模型切换（`onModelChange`）同步 `FallbackProvider.selectModel` 更新游标。

### 8.2 单次模式（run / -p）

[run.ts](../src/cli/commands/run.ts)：`initCli` → 可选 `--max-chars` 截断 → 迭代 `engine.run(message)` 将 `text_delta` 直写 stdout。**Goal 自动续跑**：存在 active 目标时外层 `for(;;)` 循环，每轮结束检查 `rounds < maxRounds && (maxBudgetUsd==0 || costUsd < maxBudgetUsd)`，未达限则注入 `[目标继续]` 提示词继续下一回合。收尾：保存 meta → 后台记忆提炼/技能沉淀 → 断开 MCP。

### 8.3 Server 模式（--server，NDJSON over stdin）

[server.ts](../src/cli/commands/server.ts)：readline 逐行读 stdin；每行 JSON 解析：

- `{type:'user_reply'|'decision_reply'}` → 解析挂起的 ask_user/decision 工具（Promise resolve）
- `{type:'abort'}` → engine.abort
- `{type:'set_cwd'}` → setGlobalCwd（ALS 上下文，不 process.chdir）
- 其余 → `message` 文本入队

执行用 **Promise 链严格串行**（`taskChain = taskChain.then(...)`），天然免锁。斜杠命令在 server 上下文中支持 `/new`、切换会话（`initSession` 同步切换租约+存储+引擎 ID）、`/compact` 等；skill 命令返回 `inject` 结果直接驱动一轮引擎执行。输出为逐行 JSON 事件（text_delta/done/error…），首行 `{type:'ready'}`。

### 8.4 Gateway 模式（--gateway）

[cli/commands/gateway.ts](../src/cli/commands/gateway.ts) → [createGateway](../src/gateway/server.ts)：注册全局异常兜底（进程不退出）→ 启动 Express + WS → 注册 cron 触发回调（见 §10）→ `restoreScheduledJobs` → SIGINT/SIGTERM 优雅停机（15s 超时）。

---

## 9. Gateway 会话运行机制

### 9.1 会话生命周期

```
POST /sessions {model?, provider?, apiKey?, cwd?, resume?, permissionMode?, title?}
  → 上限校验(默认20) → clearFileCache → sessionId = resume ?? 新ID
  → cwd = req.cwd ?? resumeMeta.workDir ?? ~/.hrids/work/<时间戳>-<id>/
  → provider（请求覆盖 ? 精确创建 : config fallback 链）
  → PermissionManager(permMode, ask 回调=WS 广播权限询问)
  → ManagedSession{ inbox, replayBuffer, lease=SessionLease.acquire(...) }
  → 挂 idleTimer（默认 30 分钟无活动销毁）

WS /sessions/:id/stream
  → subscribe（连接加入 subscribers；先发 replayBuffer 快照恢复 UI 状态）

DELETE /sessions/:id → abort + 释放租约 + destroySession（TeamManager 会话级实例清理 + MCP 连接池清理）
```

### 9.2 WS 消息协议

客户端 → 服务端（`handleClientMessage`）：

| type | 行为 |
|------|------|
| `message` | 入 Inbox next-turn 队列（带 attachments） |
| `resume` | 注入"继续执行未完成任务"系统消息 |
| `steer` | inbox.steer（下一 Step + 中断在途请求）+ 广播 steer_queued |
| `abort` | engine.abort + inbox.abort + 广播 queue_cleared |
| `user_reply` / `decision_reply` / `todo_reset_reply` | resolve 对应挂起工具（按 sessionId 路由） |
| `permission_reply` | resolve 挂起权限；permanent/session 授权使用**服务端记录的** toolName/ruleContent 落规则 |
| `set_cwd` | 路径校验（空字节/存在性/realpath/拒绝主目录与危险路径）→ 更新会话 cwd |
| `set_permission_mode` | ask/craft/plan 切换并广播 |
| `clear_history` | busy 则先 abort → inbox.abort → engine.clearHistory（事实源重置） |
| `queue` / `status` | 回报四队列深度/会话状态 |

服务端 → 客户端广播：`text_delta`、`thinking_delta`、`tool_start/end`、`permission_request`、`usage`、`session_status`、`agent_notification`、`cwd_changed`、`history_cleared`、`done`、`error` 等；连接建立先发 replayBuffer。

### 9.3 消息泵

`enqueueMessage` → `pumpSession`：

- status=busy → 排入 Inbox，不启动新 run
- 空闲 → `pumpSession` 取队首 → `_runMessageInContext`：
  `runWithCwd(session.cwd, runWithSession(sessionId, async () => { buildPromptForMessage → engine.run → 逐事件 broadcast + 写 replayBuffer }))`
- status 置 busy → done 事件后置 ready → Inbox 若有排队继续 pump
- 运行中 steer 经 `engine.setSteerPoller` 在 Step 边界注入（与 CLI 同机制）

子智能体完成通知经 `registerAgentTaskNotifier` 投递到父会话 inbox（notify 类）并广播 `agent_notification`；父会话空闲则立即 pump。

---

## 10. 定时任务触发机制

- **创建**：LLM 调用 `schedule_cron action=create`（工具内部自动去重），写 `crons.json`（互斥锁 + 原子写）
- **调度**：`restoreScheduledJobs` 启动恢复所有 enabled 任务；内部计时器到点触发 `setCronTriggerCallback(job)`
- **路由**（Gateway）：优先 `job.sessionId` → 会话不在内存则 `createSession({resume})` 恢复 → `runMessage(sessionId, job.task, undefined, cronJob)`（task 作为用户消息，`trigger:'cron'`，DisplayMessage 标记 isCron）
- **降级**：无归属时回退"知了"会话（zhile-session.json）；无法确定目标则跳过并告警
- CLI 模式同样恢复任务，触发时经 engine 直接执行

---

## 11. 多智能体运行机制

### 11.1 阻塞式（agent 工具）

LLM 调用 `agent {description, prompt, profile?, allowed_tools?, isolated?}` → 权限确认（ask 模式）→ resolveProfile（系统提示/模型/工具收窄）→ 注入父会话记忆摘要 → 创建 `AgentRuntime` → 同步 `run()` 直到完成 → 返回文本结果给父 LLM。

### 11.2 非阻塞式（agent_spawn/wait/cancel/list）

`agent_spawn` → AgentPool.submit（Semaphore 占槽，默认 5 并发）→ 立即返回 taskId → AgentRuntime 在后台独立运行（独立引擎/inbox/注册表，sessionId=`ephemeral-*`，权限恒 craft）→ 完成回调：outputSchema 校验（如有）→ 通知父会话 inbox（notify）→ 父 LLM 随时 `agent_wait(taskId)` 取结果（可超时）。

### 11.3 运行细节

- **工具过滤**：白名单（allowed_tools/profile.allowedTools）只做收窄；黑名单 `SUB_AGENT_DENY_LIST`（交互/嵌套 agent/team/消息/调度类）恒生效；深度 ≥ maxSpawnDepth(2) 后仅 leaf 角色
- **纠偏**：父调用 `runtime.steer(content)` → inbox.steer → steerHandler 中断子引擎在途请求 → Step 边界注入；`inject` 仅入队不打断
- **取消**：`abort()` → inbox.abort + engine.abort，只影响本单元
- **cwd 隔离**：`runWithCwd(cwd, ...)` ALS 包裹；isolated 任务创建独立工作目录
- **团队**：`team_create` 建 Team（共享 MessageBus），`send_message`/`receive_message`（点对点/'*'广播，waitForMessage 带超时）

---

## 12. 会话管理与恢复

- **列表**：`listSessions` 读各会话 meta.json；`hrids-agent sessions` / Gateway `GET /sessions/history`（内存活跃 + 磁盘 stopped 合并）
- **恢复**：resume 时 `switchStorage` → `loadStorages()`（session.jsonl → deriveMessages；旧 messages.jsonl 自动迁移导入）→ 继续追加
- **fork**：`hrids-agent fork <sessionId> [--new <id>]` —— 复制事实源到新会话目录，原会话不动
- **undo**：`--keep <n>` 把 surface 回退到前 n 条消息（replace 事件遮蔽，历史可回放）
- **归档**：每次压缩前 `archiveSession` 将被遮蔽前的事件与摘要写入 `archives/`
- **清理**：`pruneOldSessions`（默认保留最近 50 个 / 90 天，setImmediate 后台执行）
- **并发保护**：CLI initCli 与 Gateway createSession 均先 `SessionLease.acquire`；租约 TTL 10 分钟心跳过期后可接管，release 校验 token 防误删

---

## 13. 后台闭环机制

每轮请求收尾（onAfterSend / run 尾部）触发三件后台事务（均不阻塞主流程）：

1. **会话元数据保存**：`saveSessionMeta`（标题=首条用户消息前 60 字、lastUserMessage、消息数、模型、工作目录）
2. **记忆提炼**（[postRunHooks.autoExtractMemories](../src/core/postRunHooks.ts)）：per-session 并发锁 → `runMemoryPipeline`（正则提取 → 可选 LLM 压缩 → 向量去重 0.85 → 写入）→ `effect_memory_written` 事件；`condense` 开关决定是否花费 LLM 调用
3. **技能沉淀**（`autoDistillSkill`，需显式开启）：工具调用 ≥5 次 → LLM 判断可复用性 → 生成 SKILL.md（name 白名单、原子写入、仅首次标 agent 创建）

遥测写入：UsageStore（usage.jsonl 请求级）与 ExperienceStore（规则评分：ok+0 错误=1.0 success；有错误恢复=partial；失败分类 provider_error/tool_error/turn_limit/budget/abort），供 `usage`/`learning` 命令查询。

Hook 体系贯穿全程（fail-open）：`turn:start/end`、`step:start/end`、`request:start/end`、`tool:start/end`、`session:start/end`。

---

## 14. 交互工具的跨端应答机制

`ask_user` / `decision` / `todo_reset` 属于"挂起-恢复"工具：

1. 工具 `execute` 创建带超时的 Promise 并把 resolve 注册到全局表（`resolveAskUser` / `resolveDecision`，按 sessionId 路由）
2. 模式层同时收到对应 `permission_request`/UI 事件：
   - TUI：渲染选项卡，用户按键 → resolve
   - Server：向 stdout 发事件，宿主程序回写 `{type:'user_reply', answer}` → resolve
   - Gateway：WS 广播，前端弹卡回写 `user_reply` → resolve
   - CLI 终端（print 等无 UI 场景）：stdin 直接读取
3. 超时（如 todo_reset 5 分钟）按拒绝处理；answer 回传给 LLM 继续执行

---

## 15. 运行边界与降级行为速查

| 场景 | 现行行为 |
|------|---------|
| 并发 run | 同引擎拒绝第二个 run（error 事件） |
| 预算耗尽 | 当轮终止 + budget_exceeded 事件 + ExitStatus=budget_exceeded |
| 轮次耗尽 | 注入"继续可恢复"提示；恰好最后一步自然完成不误判 |
| LLM 全链失败 | 错误事件 + 恢复注入消息；ExitStatus=error |
| 压缩失败 | 冷却 60s 后重试；期间上下文继续增长 |
| 工具风暴 | StormBreaker 拦截并提示换方法 |
| 会话被占用 | SessionLease.acquire 失败直接抛错（CLI） |
| Gateway 异常 | 进程级兜底，服务不退出 |
| MCP 连接失效 | unhealthy 标记 → 下次使用自动重连；30 分钟空闲回收 |
| 记忆/技能后台任务失败 | 静默吞掉（记日志），不影响主流程 |
