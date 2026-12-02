# 运行机制重构状态（M0–M12）

> 更新日期：2026-12-01
> 设计文档：`docs/runtime-first-redesign.md`（工作区根目录）
> 计划：`C:\Users\BEN\.claude\plans\dynamic-dancing-nest.md`
> 当前完成度、未实现项与影响分级见 [impact-analysis.md](./impact-analysis.md)。

## 已完成

### M0 运行契约与骨架

| 文件 | 内容 |
|------|------|
| `src/runtime/contracts.ts` | TurnPhase / TurnState / InboxItem / LlmRequest / LlmResult / ToolStep / ToolPipelineResult |
| `src/runtime/inbox/inbox.ts` | nextTurn / nextStep / notify / inject；claim / cancel / abort / hold |
| `src/runtime/loop/turn-machine.ts` | 纯 reducer：Turn 阶段迁移、非法迁移抛错 |
| `src/runtime/tools/tool-step.ts` | 从 ToolRegistry 捕获步骤级工具快照 |

### M1 RequestRuntime

- `src/runtime/llm/request-runtime.ts`
- 聚合 text / thinking / toolCall / usage
- 归一化 finishReason：stop / max_tokens / tool_use / error / aborted
- abort 返回部分结果，不抛未捕获异常
- QueryEngine `streamOneTurn` 已委托 RequestRuntime，行为保持不变

### M2 ToolPipeline

- `src/runtime/tools/pipeline.ts`
- 复用 `ToolExecutor` 三阶段与 `ToolScheduler.partitionToolCalls`
- 按 ToolStep 快照解析工具；快照外工具直接报错
- 同一 Turn 内 toolCall.id 去重
- 并行批次并发、串行批次顺序
- **onResult 按原始 tool_calls 顺序 flush**，保证落盘顺序与模型调用顺序一致
- QueryEngine 工具执行块已委托 ToolPipeline；保留工具事件 100ms 抽帧，执行期间 UI 仍可观察

### M3 AgentLoop / Turn 状态机接入

- `src/runtime/loop/agent-loop.ts`
- Turn 状态机驱动：starting → appending → stepStarting → requesting → batching → acting → ending → continuing → finishing
- QueryEngine 保留为 facade：
  - M3 阶段默认走 v2（AgentLoop），并保留 legacy 回滚
  - R9 已删除 legacy 分支，当前唯一运行循环为 AgentLoop
- 行为回归测试：`tests/integration/runtime-parity.test.ts`（R9 后改为 v2-only）
  - 纯文本、单工具、多工具并行、Provider 错误、轮次上限、预算超限
  - 断言 messages/事件/usage 关键行为
  - 可重复命令：`npm run test:parity`

### M4 Inbox 接入 Gateway/CLI

- `ManagedSession` 新增 `inbox: Inbox` 与 `pumpRunning`
- Gateway：
  - `message` / `resume` → Inbox `nextTurn`，忙碌时排队并广播 `queued`
  - `steer` → Inbox `next-step`，广播 `steer_queued`；当前回合结束后以 `[用户插话]` 作为下一轮执行
  - `queue` / `status` → 广播队列与会话状态
  - `abort` / `clear_history` / `destroySession` → 清空 Inbox
- CLI：执行中普通输入进入 `pendingInputsRef`，当前任务完成后依次执行；斜杠命令执行中暂不可用
- WS 协议类型同步更新：`src/gateway/types.ts`、`web/src/lib/types.ts`
- 新增集成测试：`tests/integration/gateway-inbox.test.ts`（排队、steer）

### M5 SessionLog / Projections

- 新增 `src/runtime/events/session-log.ts`
  - `session.jsonl` 追加式事实源，`seq` 连续
  - surface 操作：`append` / `replace`
  - `deriveMessages()` 折叠 surface 得到模型历史
  - 压缩使用 `replace` 遮蔽旧事件，原事件永久保留
  - 从旧 `messages.jsonl` 自动迁移
- `ConversationStore`：
  - 追加消息同时写 `session.jsonl`（事实源）与 `messages.jsonl`（派生缓存）
  - `loadFromDisk/switchStorage` 优先加载 `session.jsonl`；缺失时从旧缓存迁移
  - `replaceMessages(messages, {type:'compaction'|'session_reset'})`
- `SessionStore.loadSessionMessages` 优先从 `session.jsonl` 派生，缓存仅作 fallback
- `QueryEngine.compactHistory/Partial` 使用 compaction replace
- 新增测试：`tests/unit/runtime/session-log.test.ts`、`tests/integration/conversation-session-log.test.ts`

### M6 ContextAssembler / CompactionService

- 新增 `src/runtime/context/assembler.ts`
  - `buildSystemPrompt()`：system prompt 字节稳定，记录 hash/rebuild 次数
  - `buildRuntimeContext({todo})`：渲染实时任务状态
  - `attachRuntimeContext()`：只附着到本次请求的消息副本，不修改持久历史
- `QueryEngine` 移除 `buildLiveTodoContext` 注入 system prompt 的逻辑；实时 todo 改为请求级 user 上下文
- 新增 `src/runtime/compaction/service.ts`
  - 分级决策（0.5 / 0.7 / 0.9 + 绝对上限）
  - 只升级不降级
  - 失败冷却（默认 60s），冷却期内不重试
- `AgentLoop` 使用 CompactionService 决策压缩
- `QueryEngine.getPromptStats()` 暴露 prompt hash / rebuild / runtime context hash
- 新增测试：`tests/unit/runtime/context-assembler.test.ts`、`compaction-service.test.ts`

### M7 Scope / SessionLease / 子 Agent

- 新增 `src/runtime/scope.ts`
  - App/Session/Agent 作用域；`runWithRuntimeScope` / `getAgentScope`
  - 保留现有 cwd/sessionContext 的 ALS，增量接入 Agent 级作用域
- 新增 `src/runtime/session-lease.ts`
  - 会话目录 `.session.lock`，原子创建、心跳续约、TTL 过期接管、token 校验释放
  - Gateway `createSession` 获取租约；`_runMessageInContext` 续约；`destroySession` 释放
- 子 Agent：
  - `AgentTask` 增加 `role`（leaf/orchestrator）与 `depth`
  - `AgentPool.submit` 依据当前 RuntimeScope 计算深度，`maxSpawnDepth` 后强制 leaf
  - `allowRecursiveAgent` 控制是否允许 orchestrator
  - 阻塞式 `agent` 工具同样接入深度/角色与 runtime scope
- 配置：`multiAgent.maxSpawnDepth`（默认 2）
- 新增测试：`tests/unit/runtime/{scope,session-lease}.test.ts`、`tests/integration/agent-pool-scope.test.ts`

### M8 Hooks / Telemetry / 学习闭环

- 新增 `src/runtime/hooks/registry.ts`
  - 类型化钩子：`session:start/end`、`turn:start/end`、`step:start/end`、`request:start/end`、`tool:start/end`
  - fail-open：钩子异常只记日志，不阻断主流程；支持 sync/async handler
  - 全局单例 + `resetGlobalHooks()`，供 telemetry/学习模块订阅
- 新增 `src/runtime/telemetry/usage-store.ts`
  - `~/.hrids/usage/usage.jsonl` 追加式记录：session / request / model / tokens / 缓存 / 费用 / 轮次 / 工具调用 / 耗时 / 状态
  - `list(limit)` 与 `summarize()`（总量 + 按模型分组），损坏行跳过
  - AgentLoop 在每次请求结束时写入；legacy 路径不写入
- 新增 `src/skills/usage.ts`
  - 每个 skill 目录 `.usage.json`：`useCount/viewCount/patchCount`、`lastActivity`、`createdBy`、`pinned`、`status`
  - `SkillTool` 成功调用记为 use；`skill_save` 覆盖已有 skill 记为 patch，首次创建标记 `createdBy=agent`
  - `autoDistillSkill` 沉淀后标记 agent 创建，但覆盖用户 skill 时保留 `createdBy=user`
- 新增 `src/skills/curator.ts`
  - 仅归档长期未活跃（默认 45 天）且 `createdBy=agent` 的 skill
  - 用户创建、置顶、已归档的 skill 永不自动处理
  - 归档 = 移动到 `<skillsDir>/.archive/`，不删除文件；支持 `dryRun`
- 可查询：
  - 新增 CLI `hrids-agent usage [-n N] [--json]`
  - `skill_list` 输出每个文件系统 skill 的使用次数、agent 创建、置顶标记
- Gateway `createSession` / `destroySession` 触发 `session:start/end`
- 新增测试：`tests/unit/runtime/{hooks-registry,usage-store}.test.ts`、`tests/unit/skill-usage.test.ts`、`tests/integration/runtime-telemetry.test.ts`

### 2026-12-01 代码审查修复

| 问题 | 修复 |
|------|------|
| v2 不重建 AbortController，abort 后后续消息立即失败 | 每次 `runV2` 创建新 AbortController；补回归测试 |
| `agent` 工具 `allowed_tools` 绕过子 Agent 黑名单/深度限制 | 白名单只收窄，denyList 始终生效；抽取 `filterSubAgentTools` 并补测试 |
| Provider 错误/预算中断时 usage 记为 `ok`、turn:end 记为 done | AgentLoop 从 EventBridge 缓冲区识别 error/interrupted/budget_exceeded；补测试 |
| 轮次上限自动续跑绕过 Inbox pump，排队消息可能丢失 | 改为 `_runWithContinuation` 在同一个 runMessage 生命周期内串行续跑 |
| SessionLease 空锁文件竞态、renew 盲写覆盖他人锁 | 空/损坏锁增加宽限期；renew 校验 token 并原子写 |
| CLI/Server 切换会话先 replaceMessages，污染旧会话事实源 | 先 switchStorage 再更新界面；server 同步切换 sessionId/workdir |
| 新建会话仍清理/写入旧会话存储 | 新建会话直接切到独立存储，不再 `clearHistory` 旧会话 |
| SessionManager 在引擎/存储初始化后才获取租约 | 租约提前到 MCP/引擎初始化之前；失败时释放并清理资源 |
| 自动沉淀覆盖用户 skill 时误标 agent 创建 | 仅首次创建标记 agent；补测试 |
| 自动沉淀 name 可 `../` 逃逸 skills 目录 | 增加名称正则校验；补测试 |
| 自动沉淀固定 `.tmp` 并发覆盖 | 使用 pid+时间+随机数唯一临时文件 |
| Curator 先标记 archived 后 rename，失败后永久跳过 | 先 rename，再在目标位置标记 |
| CLI 排队输入不显示用户消息 | 入队时立即显示用户消息 |

### M9 安全修复（第一批）

| 问题 | 修复 |
|------|------|
| Provider 错误响应可能泄露 prompt 片段 | 新增 `sanitizeProviderError` / `sanitizeErrorForLog`；日志与错误只保留状态码/code/type |
| SkillHub `execSync` 命令拼接与目录逃逸 | 改 `execFileSync` + 参数数组；slug 正则校验；临时路径安全化 |
| Bash 只读判定可被重定向/后台/命令替换绕过 | `isCommandAllowed` 拒绝 `> < ` & $()` 等语法，只读判定保持保守 |
| Profile description/tags 注入 coordinator 提示 | 外部字段用 `<external-profile>` 包裹，去换行/标签 |
| 配置 fallback 仍可明文 API Key | 支持 `apiKey: "${ENV_VAR}"` / `env:ENV_VAR`；缺失时解析为空 |
| 子 Agent 文件租约 key 不一致 | 文件工具改用 RuntimeScope.agentId；AgentPool/阻塞 Agent 结束时按 task id/session id 释放 |

新增测试：`llm-error-sanitize`、`shell-readonly`、`profile-prompt-injection`、`skillhub-safety`、`config-secret-ref`，并补充 `scope` 租约归属测试。

### M9 安全加固（第二批，复审后）

| 问题 | 修复 |
|------|------|
| CLI run/server 强制 `autoApprove: true` | 默认遵循配置权限；仅显式 `--auto-approve` 全自动；`run` 不再强制 craft |
| 文件工具可读/写工作目录外文件、软链逃逸 | 统一 `resolveSafeToolPath`：realpath + 工作目录边界 + 敏感凭据文件拒绝；Glob/Grep 同样受限 |
| Gateway 文件预览/保存只做字符串前缀判断 | 全部改用 `resolveSafeToolPath`；敏感文件与软链逃逸拒绝 |
| MCP 任意命令、全量环境变量、无超时、GET /mcp 泄露 | `allowMcpTools` 显式开关；最小环境变量；connect/list/call 超时；GET 配置脱敏 |
| sessionId 未校验导致路径穿越 | 生成 16 字节随机 ID；`isValidSessionId` 统一入口；Gateway `:id` 参数与 resume 校验 |
| `workdir_cleanup` 前缀误删兄弟目录 | 改 `isWithinRoot` 路径段判断，禁止删除 work 根目录 |
| Cron 无效表达式仍保存、无配额、跨会话注入 | 解析失败拒绝；100 条配额；Gateway 校验 sessionId 归属 |
| Web Word 预览 `dangerouslySetInnerHTML` | 改为纯文本渲染，移除 HTML 清洗路径 |
| Web token 长期 localStorage | 改为 sessionStorage（HttpOnly Cookie 仍待后续） |
| Grep ReDoS/无上限、Glob 无上限 | 回溯模式拦截、结果钳制 500；Glob limit 默认 200/最大 500 |
| Skill frontmatter / `#[[file:]]` 软链逃逸 | YAML 安全转义；realpath 边界 + 1MB 限制 |
| SearXNG SSRF 与重定向 | 端点走 NetworkPolicy；重定向逐跳校验 |
| FileEdit git commit 带入无关暂存变更、git 无超时 | `git commit --only -- <path>` + 5s 超时 |
| WS 升级无限流、会话 ID 可猜 | WS 升级限流 + 会话 ID 校验；ID 随机位提升 |
| Telegram/Webhook 去重键与重放 | chatId+message_id；Webhook 支持 message_id 幂等 |
| 原子写固定 `.tmp` | 唯一临时文件名 |
| 覆盖率门禁跳过无数据目录、Gateway 阈值过低 | 无数据即失败；Gateway 15%、新增 runtime 60%/skills 40% |

新增测试：`path-boundary`、`security-hardening`，并补充 gateway、Glob/Grep、pathSafety 回归。

### M9 内核收敛（R9）

- 删除 `RUNTIME_LOOP=legacy` 回滚分支与 `runLegacy` 旧循环；`QueryEngine.run()` 只保留 AgentLoop（Turn 状态机）单一实现。
- `messages.jsonl` 不再增量双写：`session.jsonl` 是唯一事实源，缓存仅在加载/显式全量重写时派生。
- `RUNTIME_LOOP` 相关文档、parity 对比测试改为 v2 行为回归。
- CLI 接入 `SessionLease`：初始会话、切换会话、新建会话均获取/释放租约；进程退出自动释放。

### M10 交互与调度

- Step 边界 steer：AgentLoop 在每个 Step 开始时轮询 Inbox `next-step`，插话在当前 LLM 请求结束后立即注入，不再等整个 run 结束。
- 请求级 steer：每个 LLM 请求独立 AbortController；`QueryEngine.requestSteer()` 只中断在途请求，保留已收到内容，插话随后注入，同一 run 内继续。
- Gateway 注册 `agent_spawn/agent_wait/agent_cancel/agent_list`，与 CLI 工具能力对齐。
- Cron 增加无效表达式拒绝、100 条配额、sessionId 归属校验；进程短暂离线错过任务时 5 分钟 grace 内补跑一次。
- Cron 时区：`timezone`（IANA）字段，按墙钟时间计算下次执行；非法时区拒绝；Gateway 同步校验。
- CLI 初始化/切换会话时触发 `session:start/end` 钩子，usage/经验记录可获得 CLI 会话标识。

### M10.5 事件 schema 迁移（v1 → v2）

- `session.jsonl` schema 标记升级为 `hrids-session/v2`。
- 新增 `src/runtime/events/migrate.ts`：旧事件类型（user/assistant/tool/system）映射为 v2 `*_message/tool_result`，补齐 `message`、`seq`、`surfaceOp`；compaction/session_reset 保留 replace。
- `SessionLog.load()` 逐行迁移：v1 会话可正常加载、派生消息并继续追加 v2 事件；未知/损坏行跳过。
- 新事件写入 `schemaVersion: 2`；旧文件不重写，追加即升级。

### M11 学习闭环（第一阶段）

- 新增 `src/learning/experience.ts`
  - `ExperienceRecord`：结果、轮次、工具错误、tokens、费用、失败分类、规则评分
  - `evaluateExperience`：成功/部分/失败规则评分；`classifyFailure` 分类
  - `ExperienceStore`：`~/.hrids/learning/experience.jsonl`，支持 list/summarize
- AgentLoop 在每次请求结束时写入 experience；工具错误数来自 ToolPipeline 结果。
- 新增 CLI `hrids-agent learning [-n N] [--json]` 查看评分、失败分类与反思。
- 新增 `src/runtime/events/trajectory.ts` 与 CLI `hrids-agent trajectory [--session ID] [--json]`，从 session.jsonl 导出事件与派生消息。

### M11.5 辅助 LLM / 反思 / 评测格式

- 辅助模型：`agent.auxiliaryModel`（可选，IANA 无关）
  - `createAuxiliaryProvider` 显式配置才启用，创建失败回退主模型
  - 用于压缩摘要、记忆提炼、技能沉淀；CLI/Gateway 均接入
- 规则反思：`src/learning/reflector.ts`
  - 从 ExperienceRecord 提炼 reliability / efficiency / cost / planning lesson
  - 仅输出建议，不自动修改权限或安全策略
  - `learning` 命令展示 lesson 与证据计数
- 评测格式：`hrids-trajectory/v1`
  - `toEvaluationRecord()` 输出稳定 schema（消息 + 事件），供评测/回归使用
- 技能学习：`candidate → trial → active` 晋级（首次使用进入 trial，使用 3 次晋级）；Curator 对未使用的 candidate 使用 14 天较短归档周期。
- LLM Reflector/策略沉淀仍未实现（当前为规则反思）。

### M12 多 Agent 与自主目标

- 新增 `src/runtime/agents/agent-runtime.ts`
  - 每个子 Agent 独立 ToolRegistry / PermissionManager / QueryEngine / RuntimeScope / ephemeral session
  - AgentPool.runTask 改为委托 AgentRuntime；取消只影响本单元
- 新增 `src/runtime/agents/output-schema.ts`
  - JSON Schema 子集校验（object/array/string/number/integer/boolean/null、required、properties、items、enum、范围/长度/pattern）
  - `agent` / `agent_spawn` 支持 `output_schema`；校验失败保留原文并标记 `schemaValid=false`
  - `agent_wait` 输出校验结论
- 父级 Inbox 通知
  - `registerAgentTaskNotifier`：后台子 Agent 完成/失败时通知父会话
  - Gateway 将通知写入父会话 Inbox `notify` 队列并广播 `agent_notification`
  - pump 现在消费 `notify` 队列；`queue_status` 增加 notify 计数
- Goal 对象
  - 新增 `src/runtime/goals/goal.ts`：目标 + 最大回合 + 预算 + 累计费用 + 状态
  - 每次 run 消耗一个回合；轮次/预算耗尽时拒绝新回合
  - Goal 作为请求级上下文注入（`renderGoalContext`），不写 system prompt
  - 请求结束累计费用（AgentLoop `recordGoalRound`）
  - 新增 CLI `goals [list|create|complete|abandon]`
- 工具注册：Gateway 已与 CLI 对齐（M10 完成）；Web 类型补充 `agent_notification` 与 notify 队列字段
- 渐进式工具披露、lineage/fork/undo 见 M12.5

### M12.5 目标驱动 / 渐进披露 / lineage / Agent 能力补齐

- Goal Round 自动驱动
  - Gateway `_runWithContinuation`：run 结束后若 active Goal 仍有回合/预算且 Inbox 无排队输入，自动注入 `[目标继续]` 串行续跑
  - CLI `run`：同样按 Goal 自动续跑，stderr 打印回合进度
  - 护栏：maxRounds、maxBudgetUsd、本地回合计数、Inbox 优先级
- 渐进式工具披露（实验性）
  - `agent.progressiveTools: true` 开启；第一轮只暴露只读 + 规划类工具（todo/plan/skill/ask_user/decision），第二轮起开放全部
  - plan 模式与关闭状态不受影响
- lineage：fork 与 undo
  - `forkSession`：从源会话事实源派生新会话（源只读不动）；CLI `fork <id> [--new <id>]`
  - `undoSession`：replace surface 截断历史，原事件永久保留可回放；CLI `undo <id> --keep <n>`
- Agent 能力补齐
  - Profile 显式角色：frontmatter/yaml `role` 字段，优先于 metadata.role
  - 子 Agent 模型选择：profile 的 model/provider/apiKey/baseUrl；创建失败回退父 Provider
  - AgentRuntime 独立 Inbox：父 Agent 可 `steerTask/injectTask`；steer 中断在途请求，Step 边界注入
- 测试：`agent-capabilities`、`progressive-tools`、`runtime/lineage`、goal 相关扩展

## 测试

- 新增/更新：`tests/unit/runtime/{experience,trajectory,reflector,session-migrate,cron-timezone,output-schema,goal-store,lineage}.test.ts`、`tests/unit/{steer-poller,request-steer,cli-commands,goal-integration,agent-capabilities,progressive-tools}.test.ts`、`tests/integration/agent-pool-schema-notify.test.ts`
- 全量：`test:ci` 613 个用例 / 0 失败（2 跳过）
- E2E：3 个用例文件 / 7 个用例通过（对话、权限、鉴权）
- 浸泡：1 个用例通过
- 行为回归：6/6 场景通过
- lint：0 error
- 覆盖率：48.54% statements / 71.15% branches / 60.73% functions
- 覆盖率门禁 `src/cli/` 4%（棘轮）

## 已知限制 / 下一步

> 下一轮开发范围已冻结为 N-1~N-4 清单（生产验证 / 学习闭环深化 / 运维健壮性 / 能力补全），
> 详见 [impact-analysis.md §7](./impact-analysis.md#7-下一轮开发清单2026-12-01-冻结)。
> 发布前完整验证命令见 [testing-guide.md §6](./testing-guide.md#6-版本发布前完整验证清单)。

| 项 | 状态 |
|----|------|
| steer 已支持请求级中断与 Step 边界注入 | 中断粒度是 LLM 请求；工具执行中仍等待完成 |
| 压缩 replace 使用全量快照，不是增量 surface 区间 | 后续可细化为精确 startSeq/endSeq |
| lineage：fork/undo 已实现（CLI 命令） | 会话级 UI（分支树）待按需实现 |
| 渐进式工具披露已实现（`agent.progressiveTools`，默认关闭） | 收益需按 token/质量量化后再调默认 |
| Goal Round 自动驱动已实现（Gateway/CLI run） | chat 交互模式不自动续跑；Goal 完成判定仍由用户触发 |
| 实时 todo 已移出 system prompt，但 prompt hash 仅记录指标，尚未上报事件 | 后续通过 `request:start/end` 钩子上报 |
| 租约 TTL 10 分钟、仅在请求开始时续约，无定时续约 | 长任务可考虑定时器或每轮续约 |
| 子 Agent 角色已支持 profile 显式 `role` 字段 | main 角色仅父会话使用 |
| 子 Agent 已有独立 Inbox（steer/inject）与模型选择 | ModelSelection 仅限 profile 静态指定，动态切换待后续 |
| 子 Agent 输出契约已支持（JSON Schema 子集） | 可扩展更多 schema 关键字 |
| 后台子 Agent 完成通知已接入 Gateway Inbox | CLI 无 Inbox，通知为空实现 |
| Goal 回合/预算控制 + 自动驱动（Gateway/CLI run） | chat 交互模式不自动续跑；目标完成判定仍由用户触发 |
| Curator 目前是函数 + CLI/API 能力，尚未定时自动执行 | 后续可在启动或空闲时按配置触发，默认 dryRun/低频 |
| usage.jsonl / experience.jsonl 无轮转/归档 | 长期使用可增加按月分片或汇总压缩 |
| 技能 usage 只统计 `skill` 工具调用与沉淀动作，未统计 CLI 斜杠直接调用 | 后续在 CLI 斜杠入口补记录 |
| 事件 schema 迁移器已实现 v1→v2（读取兼容，追加即升级） | 后续 schema 变更沿用同一模式 |
| Cron 时区已支持；pending_slot/context_from/预采集账本未实现 | 先补账本与幂等，再扩预采集 |
| 辅助 LLM 已接入（压缩/记忆/技能沉淀），失败回退主模型 | 后续可加入摘要质量评测 |
| LLM 反思器/策略沉淀未接入 | 当前只有规则反思与技能晋级 |
| AgentLoop 行为仍委托 QueryEngine 私有实现 | 后续继续把压缩/上下文等职责搬入 runtime |

## 约束

- 不引入 DI 框架、插件宿主、34 相位文件。
- 默认且唯一运行循环为 AgentLoop（Turn 状态机）。
- 每个里程碑保持 `npm run test:parity` 全绿。
- 新增核心能力必须过《项目边界与防漂移治理方案》的 5 问准入清单。
