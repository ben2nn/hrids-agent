# 开发现状与未实现项影响分析

> 日期：2026-12-01
> 代码基线：`hrids-agent` v1.0.0；唯一运行循环为 `AgentLoop`（Turn 状态机）
> **当前状态**：M0–M12 完成，进入完整验证阶段；下一轮开发清单见 §7。
> 关联文档：[runtime-migration-status.md](./runtime-migration-status.md)、[system-design.md](./system-design.md)、[known-issues.md](./known-issues.md)、[defect-triage.md](./defect-triage.md)、[foundation-status.md](./foundation-status.md)

## 0. 结论摘要

- **当前阶段**：M0–M11 第一阶段完成，运行机制已收敛为单一 AgentLoop；项目重心转入安全加固、生产交付验证与学习闭环深化。
- **已可交付**：CLI（chat/run/server）、Gateway + Web、3 个 IM 适配器、工具/权限/会话/记忆、单一 AgentLoop、session.jsonl 事实源、CLI/Gateway 会话租约、轨迹导出、经验评分、技能晋级。
- **尚未交付**：Cron 完整账本（pending_slot/context_from）、LLM 反思器/策略沉淀、Docker/24h 浸泡验证、Web HttpOnly Cookie。
- **最大风险**：
  1. “越学越聪明”目前是“记录 + 规则评估 + 技能晋级”，尚缺反思与策略沉淀；
  2. 生产交付验证不足（Docker 未实跑、24h 浸泡未跑、总体覆盖率 49.2%）；
  3. 请求级 steer 仍受在途 LLM 请求限制。

---

## 1. 当前开发情况

### 1.1 能力基线

| 领域 | 状态 | 说明 |
|------|------|------|
| CLI | ✅ 可用 | `init / chat / run / gateway / sessions / doctor / usage` |
| Gateway + Web | ✅ 可用 | Express 5 + WS；Web 为唯一前端，Tauri 已移除 |
| IM | ✅ 可用 | Telegram / 微信 / Webhook 保留 |
| 运行循环 | ✅ 默认 v2 | Turn/Step 状态机、RequestRuntime、ToolPipeline、Inbox、SessionLog、ContextAssembler、CompactionService |
| 工具与权限 | ✅ 可用 | ToolExecutor 三阶段、`parallelSafe` 分批、ask/craft/plan、审计、命令安全 |
| 会话 | ✅ 基本可用 | `session.jsonl` 事实源 + `messages.jsonl` 派生缓存；Gateway 单写者租约 |
| 记忆 | ✅ 基本可用 | L0–L3；向量写入一致性仍待补强 |
| 多 Agent | 🟡 部分可用 | AgentPool、深度/角色限制、文件租约；缺少完整 AgentRuntime 契约 |
| 学习闭环 | 🟡 部分可用 | 请求 usage、技能 usage/Curator；缺少评估/反思/策略沉淀 |
| 生产交付 | 🟡 条件可用 | 单机/本地可用；Docker 未实跑、24h 浸泡未跑、覆盖率未达阶段目标 |

### 1.2 运行机制重构进度

| 里程碑 | 内容 | 状态 |
|--------|------|------|
| M0 | 运行契约、Inbox、Turn 纯状态机、ToolStep | ✅ |
| M1 | RequestRuntime（流式聚合、finishReason、abort、错误归一） | ✅ |
| M2 | ToolPipeline（快照、去重、并行/串行、按调用顺序落盘） | ✅ |
| M3 | AgentLoop 接入 Turn 状态机；QueryEngine 变 facade；legacy/v2 双路径 | ✅ |
| M4 | Gateway/CLI 接入 Inbox；排队、steer（回合结束后执行） | ✅ |
| M5 | SessionLog 事实源、surface replace、旧格式迁移 | ✅ |
| M6 | ContextAssembler、prompt hash、CompactionService、失败冷却 | ✅ |
| M7 | RuntimeScope、SessionLease（Gateway）、子 Agent 深度/角色 | ✅ |
| M8 | Hooks、UsageStore、技能 usage、Curator、usage CLI | ✅（学习闭环仍不完整） |
| R9 | 删除旧 QueryEngine/双存储/旧事件类型 | 🟡 部分：legacy 循环与 `messages.jsonl` 增量双写已删除，旧事件类型兼容与派生缓存仍保留（见 U-07/U-10） |

### 1.3 质量与交付指标

| 指标 | 当前值 | 阶段目标 / 说明 |
|------|--------|----------------|
| `test:ci` | 643 用例 / 0 失败 / 2 跳过 | 通过 |
| E2E | 3 文件 / 7 用例通过 | Gateway 对话、权限、鉴权链路 |
| 浸泡（短跑） | 1/1 通过，RSS +12MB | 24h / 放大版未跑 |
| 行为回归 | 6/6 场景通过 | 文本、工具、多工具、错误、轮次、预算 |
| 语句覆盖率 | 49.2% | 阶段目标 55% |
| 分支覆盖率 | 71.98% | — |
| 函数覆盖率 | 61.2% | 目标 70% |
| `src/core` 语句 | 67.6% | 目标 75% |
| `src/gateway` 语句 | 25.1% | 目标 50% |
| `src/tools` 语句 | 44.0% | 目标 60% |
| `src/core/providers` | 57.2% | 目标 70% |
| lint | 0 error / 40 warning（均在 cli/ui，与本次修复无关） | 通过 |
| typecheck / build | 通过 | 含 Web 构建 |
| Docker | 未验证 | 当前环境无 Docker CLI |

### 1.4 代码审查修复（2026-12-01）

本轮对 M8 变更与运行机制关键路径做了独立审查，并修复以下问题：

| 问题 | 修复 |
|------|------|
| v2 不重建 AbortController，abort 后后续消息立即失败 | 每次 `runV2` 创建新 AbortController；补回归测试 |
| `agent` 工具 `allowed_tools` 绕过子 Agent 黑名单/深度限制 | 白名单只收窄，denyList 始终生效；补测试 |
| Provider 错误/预算中断时 usage 记为 `ok`、turn:end 记为 done | AgentLoop 从事件缓冲区识别失败并标记 err/budget；补测试 |
| 轮次上限自动续跑绕过 Inbox pump，排队消息可能丢失 | 改为同一 runMessage 生命周期内串行续跑 |
| SessionLease 空锁文件竞态、renew 盲写覆盖他人锁 | 空/损坏锁增加宽限期；renew 校验 token 并原子写；补测试 |
| 切换会话先 replaceMessages，污染旧会话事实源 | 先 switchStorage 再更新界面；server 同步切换 sessionId/workdir |
| 新建会话清理/写入旧会话存储 | 新建会话直接切到独立存储，旧会话保留 |
| 租约在引擎初始化后才获取，失败时已产生副作用 | 租约提前到 MCP/引擎初始化之前，失败时释放并清理 |
| 自动沉淀覆盖用户 skill 时误标 agent 创建；name 可目录逃逸 | 仅首次创建标记 agent；名称正则校验；补测试 |
| Curator 先标记 archived 后 rename，失败后永久跳过 | 先 rename，再在目标位置标记 |
| CLI 排队输入不显示用户消息 | 入队时立即显示用户消息 |

### 1.5 M9 安全修复（第一批，2026-12-01）

| 编号 | 问题 | 处理 |
|------|------|------|
| U-01 | Provider 错误响应可能泄露 prompt 片段 | 新增 `sanitizeProviderError` / `sanitizeErrorForLog`，日志与错误只保留状态码/code/type；补测试 |
| U-02 | SkillHub 使用 `execSync` 拼接命令，skill_id/slug 可注入 | 全部改为 `execFileSync` + 参数数组；slug 正则校验，临时路径安全化；补测试 |
| U-03 | Bash 只读判定可被重定向/后台/命令替换绕过 | `isCommandAllowed` 增加保守语法拒绝；补测试 |
| U-04 | Profile description/tags 可注入 coordinator 提示 | 外部字段边界标记包裹、去换行/标签；补测试 |
| U-05 | 配置 fallback 仍可明文 API Key | 支持 `apiKey: "${ENV_VAR}"` / `env:ENV_VAR`；补测试 |
| U-06 | 子 Agent 文件租约 key 不一致 | 文件工具改用 RuntimeScope.agentId；AgentPool/阻塞 Agent 结束按 task id/session id 释放；补测试 |

P0 安全项已全部关闭。

复审后追加加固（2026-12-01）：

| 问题 | 处理 |
|------|------|
| CLI run/server 强制自动批准 | 默认遵循配置权限，仅 `--auto-approve` 显式开启 |
| 文件工具路径边界失效、软链逃逸 | `resolveSafeToolPath` realpath + cwd 边界 + 敏感文件拒绝；Gateway 文件端点同步 |
| MCP 任意命令/全量 env/无超时/配置泄露 | `allowMcpTools` 显式开关、最小 env、调用超时、GET /mcp 脱敏 |
| sessionId 路径穿越 | 16 字节随机 ID + 统一校验 + Gateway 参数校验 |
| workdir_cleanup 前缀误删 | 路径段级包含判断 |
| Cron 无效表达式/无配额/跨会话 | 解析失败拒绝、100 条配额、sessionId 归属校验 |
| Word 预览 XSS | 改纯文本渲染，移除 `dangerouslySetInnerHTML` |
| Grep ReDoS / Glob 无上限 | 回溯模式拦截、结果上限 |
| Skill frontmatter / 软链引用 | YAML 转义、realpath 边界、1MB 限制 |
| SearXNG SSRF | 端点与重定向逐跳网络策略 |
| 其他 | WS 限流、Telegram/Webhook 去重、原子写唯一临时文件、覆盖率门禁收紧 |

### 1.6 独立审查修复（第二批，2026-12-01）

外部审查发现 1 个 P0 与 6 个 P1，已全部修复并补"修复前失败、修复后通过"回归测试：

| 级别 | 问题 | 修复 | 回归测试 |
|------|------|------|----------|
| P0 | `GET /api/config-file` 返回 config.yaml 原文（含全部密钥），与 M9"配置脱敏"声明冲突 | GET 深度脱敏（`redactConfigDeep`）；PUT 中 `***` 占位符用磁盘原值（含 `${ENV}` 引用）回填（`restoreRedacted`） | `config-file-redaction.test.ts`、`gateway-config-file.test.ts` |
| P0+ | 无鉴权 + CORS `*` 时任意网页可跨站写 API（CORS 头不能阻止请求执行） | 新增跨站写防护中间件：带跨域 Origin 的写请求 403；同源/配置的 `corsOrigin`/非浏览器客户端不受影响 | `gateway-config-file.test.ts` |
| P1 | `saveConfig` 以 `loadConfig()` 解析结果为基准落盘，`${ENV}` 密钥引用每次保存固化为明文（违反 U-05）；mcp.json/providers 目录合并项被复制进 config.yaml | 以原始 YAML 为合并基准、写回原始合并结果；缓存按 `loadConfig()` 完整语义重建 | `save-config-preservation.test.ts` |
| P1 | `saveConfig` 浅合并：`PUT /config` 只传部分 agent 分组会丢掉组内其他字段 | 深合并（数组/原始值整体替换） | `save-config-preservation.test.ts` |
| P1 | `ConversationStore.clear()` 只重写 session.jsonl，messages.jsonl 残留旧消息；下次加载经"缓存迁移"分支复活旧消息 | clear 同步重写 messages.jsonl 派生缓存 | `conversation-store-clear.test.ts` |
| P1 | 轮次上限 off-by-one：恰好在第 maxTurns 步自然完成的任务被误判 `turn_limit`，注入"请继续" | 仅循环因步数耗尽退出（非自然完成/中止/预算）才判 turn_limit | `turn-limit-regression.test.ts` |
| P1 | turn_limit 自动续跑无护栏，可形成持续消耗 LLM 的死循环 | `_runWithContinuation` 最多自动续跑 3 次；Inbox 有排队输入时让位 | `gateway-turn-limit-cap.test.ts` |
| P1 | 子 Agent 消耗全局 Goal 回合（`activeForSession(undefined)` 全局回退） | `subagent: true` 的引擎不参与 Goal 回合 | `turn-limit-regression.test.ts` |
| P1 | 阻塞式 `agent` 工具忽略 profile 模型（AgentPool 路径正常） | 阻塞路径同样走 `createAgentProvider(profile, …)` | 复用既有 profile 测试约定 |
| P1 | 辅助模型"创建失败回退主模型"不成立：主 provider + 跨平台模型名创建时成功、运行时才失败 | 按模型名前缀推断 provider，解析该平台自己的 key；跨平台不套用主 baseUrl | `auxiliary-provider.test.ts` |
| P1 | `agent_cancel` 对排队中任务无效（engine 未创建前 abort 无操作），取消后仍执行并产生文件副作用 | 排队任务取消时标记 `cancelledTaskIds`，`runTask` 获得槽位后跳过执行 | `agent-pool.test.ts` |

文档自相矛盾处同步修正：§1.2 R9 状态（与 U-07 一致）、§1.3 覆盖率数字、U-28/U-47 数值。

### 1.7 当前稳定边界

**可以稳定使用：**
- CLI 单会话/多会话、Gateway Web 对话、权限询问、工具执行与落盘、会话恢复、基础记忆、Cron 基本调度。
- 唯一运行循环（AgentLoop/Turn 状态机）的文本、工具、多工具、错误、轮次上限、预算、压缩主链路。
- 文件工具限制在当前工作目录内，敏感凭据文件（`.env`/`.ssh` 等）默认拒绝；软链逃逸被 realpath 拦截。
- 非交互 `run/server` 默认遵循配置权限；需要全自动时必须显式 `--auto-approve`。
- MCP 默认不加载；必须在 `toolPermissions.allowMcpTools: true` 后启用，且只传递最小环境变量。
- CLI 与 Gateway 均持有 SessionLease；CLI 初始化/切换/新建会话会获取并释放租约。
- `trajectory` 可导出会话轨迹，`learning` 可查看经验评分、反思与失败分类；agent 技能有 candidate/trial/active 晋级。
- 多 Agent：AgentRuntime 隔离（独立工具/权限/Inbox/Scope）、`output_schema`、父级通知与 steer/inject、profile 显式 role 与模型选择。
- Goal：目标 + 回合/预算上限，Gateway 与 CLI `run` 自动多轮驱动；fork/undo 支持会话实验与回退。

**条件可用，需明确告知用户：**
- steer 中断粒度是 LLM 请求；工具批次执行中仍等待完成。
- Gateway 写接口默认拒绝跨站 Origin（CSRF 防护）；前端与网关不同域部署时必须在 `gateway.corsOrigin` 配置具体来源。
- Goal 自动驱动不覆盖 chat 交互模式；目标完成判定由用户触发。
- Curator 是函数/API 能力，尚未定时自动执行。
- 渐进式工具披露默认关闭（`agent.progressiveTools`）。
- Web token 暂存 `sessionStorage`，尚未改为 HttpOnly Cookie；XSS 面已通过纯文本渲染消除已知入口。
- 学习闭环目前是“记录 + 规则评估 + 反思 + 技能晋级”，LLM 反思器/策略沉淀待补。

**暂不可对外宣称：**
- 完全自主决策、自我进化、越学越聪明。
- 生产级多租户安全与跨进程一致性。
- Docker/K8s 生产部署已验收。

---

## 2. 未实现项目清单

优先级定义：
- **P0**：下一版本阻塞项；安全、数据损坏或权限绕过。
- **P1**：下一里程碑；影响运行正确性、收敛目标或长期主线。
- **P2**：地基补强后推进；影响能力完整度。
- **P3**：技术债/体验优化/文档。

### 2.1 P0：安全与数据一致性

已全部修复（2026-12-01）：U-01 Provider 错误脱敏、U-02 SkillHub 命令执行、U-03 Bash 只读绕过、U-04 Profile 注入、U-05 配置层 API Key 环境变量引用、U-06 子 Agent 文件租约 key，详见 §1.5。当前无开放 P0 项。

### 2.2 P1：运行内核收敛与交互

| 编号 | 项目 | 现状 | 未实现部分 | 影响 | 建议 |
|------|------|------|------------|------|------|
| U-07 | R9 内核收敛 | legacy 循环与 `messages.jsonl` 增量双写已删除 | 旧事件兼容代码清理 | 兼容层仍有维护成本 | 下次 schema 变更前清理 |
| U-08 | 真正 turn 内 steer | 请求级中断 + Step 边界注入已实现 | 工具执行中不强制中断 | 工具批次需跑完才注入 | 可选“安全停点 + 保留工具结果”协议 |
| U-09 | CLI SessionLease | 已接入初始/切换/新建会话，进程退出释放 | 定时续约 | 长任务依赖 TTL | 后续按轮续约 |
| U-10 | 会话事实源单一化 | `messages.jsonl` 改为加载时派生缓存 | 旧缓存清理策略 | 基本消除双写漂移 | 观察后决定是否停止生成缓存 |
| U-11 | Hooks/Usage 覆盖 | AgentLoop/Gateway/CLI 会话生命周期已覆盖 | CLI 斜杠技能调用 | 统计仅差该入口 | 在 CLI 斜杠入口补记录 || U-12 | 压缩路径统一 | legacy 删除后只保留 CompactionService | — | 已统一 | — |

### 2.3 P1：学习闭环（长期主线）

| 编号 | 项目 | 现状 | 未实现部分 | 影响 | 建议 |
|------|------|------|------------|------|------|
| U-13 | 轨迹持久化/导出 | ✅ `trajectory` 命令 + `hrids-trajectory/v1` 评测格式 | — | 可回放/可评测 | — |
| U-14 | ExperienceRecorder | ✅ `experience.jsonl` + AgentLoop 写入 | 工具级摘要 | 已有结果/失败分类/成本 | 可继续细化 |
| U-15 | Evaluator | ✅ 规则评估（成功/部分/失败） | LLM 评估 | 基础质量信号可用 | 在规则分之上叠加 LLM |
| U-16 | Reflector / Consolidator | ✅ 规则反思 lesson + 技能 candidate→trial→active | 结构化 lesson → 记忆/策略 | 经验复利覆盖规则与技能 | LLM 反思、禁止改安全策略 |
| U-17 | Strategy/Playbook | 无 | 影子评测后晋级 | 无法沉淀可复用策略 | 后置，避免过早平台化 |
| U-18 | 辅助 LLM | ✅ `agent.auxiliaryModel` 用于摘要/记忆/技能沉淀 | 摘要质量评测 | 主模型成本可下降 | 观测效果后调默认 |

### 2.4 P2：多 Agent、调度与自主性

| 编号 | 项目 | 现状 | 未实现部分 | 影响 | 建议 |
|------|------|------|------------|------|------|
| U-19 | 完整 AgentRuntime | ✅ `AgentRuntime`：独立 ToolRegistry/Permission/Engine/Scope/Inbox/ephemeral session | 动态 ModelSelection | 子 Agent 隔离与可干预已成型 | 模型动态切换按需 |
| U-20 | 子 Agent 结果契约 | ✅ `output_schema`（JSON Schema 子集），失败保留原文 | 更多 schema 关键字 | 父 Agent 可可靠消费结果 | 按需扩展 |
| U-21 | 父级 Inbox 通知 | ✅ `registerAgentTaskNotifier` → Gateway Inbox notify | CLI 无 Inbox（no-op） | 后台并行编排效率提升 | 事件订阅可后置 |
| U-22 | Profile 显式角色 | ✅ frontmatter/yaml `role`，优先于 metadata.role | — | 角色显式声明 | — |
| U-23 | 工具访问租约 | 文件租约存在但不完整 | 统一读写租约、超时、释放 | 并行写冲突 | 与 U-06 合并处理 |
| U-24 | Goal 对象 | ✅ 回合/预算 + 上下文注入 + 自动多轮驱动（Gateway/CLI run） | chat 模式不自动续跑；完成判定由用户 | 自主性有目标边界并可持续推进 | Goal 完成判定工具化 |
| U-25 | Cron 账本 | 基础 crons.json + timezone + grace + 配额 | `next_run_at` 先推进、pending_slot、context_from、预采集 | 重启/重入仍可能重复 | 先补账本与幂等，再做预采集 |
| U-26 | 渐进式工具披露 | ✅ `agent.progressiveTools`：第一轮只读+规划，第二轮起全量 | 默认关闭，收益未量化 | 可降低首步 token/噪声 | 量化后调整默认 |
| U-27 | lineage / fork / undo | ✅ `fork` / `undo` CLI + replace surface | 分支树 UI | 实验/纠错成本低 | 按需加 UI |

### 2.5 P2：测试、交付与工程

| 编号 | 项目 | 现状 | 未实现部分 | 影响 | 建议 |
|------|------|------|------------|------|------|
| U-28 | 覆盖率达标 | 49.2%（与 §1.3 同步） | 全局 55%、core 75%、gateway 50% | 回归信心不足 | 优先 Gateway 鉴权/IM mock/Provider SSE |
| U-29 | Docker 验证 | 配置已修，未实跑 | `build/run/health/WS` 冒烟 | 容器交付未验收 | 在具备 Docker 环境执行 |
| U-30 | 24h/放大浸泡 | 短跑通过 | `SOAK_SESSIONS=5 SOAK_ROUNDS=50`、nightly 24h | 长稳/内存泄漏未知 | 接入 nightly |
| U-31 | Gateway/CLI 工具对齐 | ✅ 已注册 spawn/wait/cancel/list | — | 已对齐 | — |
| U-32 | 事件 schema 迁移 | ✅ v1→v2 读取兼容，追加即升级 | 后续 schema 沿用同模式 | 旧会话可继续使用 | 下次变更复用 migrate.ts |
| U-33 | 记忆向量一致性 | 写入 fire-and-forget | 重试队列、一致性校验命令 | JSONL 有、向量无的“幽灵记忆” | 增加后台重试与 audit 命令 |
| U-34 | CLI 全局 pending 清理 | AskUser/Decision 仍用全局变量 | abort/销毁时显式 reject | 中断后可能残留 resolve | 统一 pending 注册表 |
| U-35 | Curator 自动调度 | 函数/API 能力 | 启动/空闲时按配置执行 | 技能只增不减 | 默认低频 + dryRun 日志 |
| U-36 | usage 轮转 | 单文件 JSONL | 按月分片/汇总压缩 | 长期文件膨胀 | 在 `usage` 命令中加归档 |

### 2.6 P3：技术债与文档

| 编号 | 项目 | 现状 | 影响 | 建议 |
|------|------|------|------|------|
| U-37 | 巨型文件 | `server.ts`、`SessionManager.ts`、`TodoTool.ts`、`SkillHubTool.ts` | 维护/审查成本高 | 按路由/领域拆分 |
| U-38 | 文档漂移 | `system-design.md` 仍描述 Tauri、`src/modes/`；`known-issues.md` K-2 已过期 | 误导开发者 | 统一刷新架构文档与已知问题 |
| U-39 | 未知模型成本 | CostTracker 返回 0 不告警 | 成本统计失真 | 记录 warn 或默认价 |
| U-40 | 意图检测语言 | `isIntentDeclaration()` 仅中文模式 | 英文用户误判 | 改为行为检测 |
| U-41 | `prunedToolCallIds` | 只写不读 | 死代码 | 删除或消费 |
| U-42 | prompt hash 事件 | 仅指标，未上报 | 缓存命中不可观测 | 通过 request hooks 上报 |
| U-43 | legacy `main.ts` | 仍保留源码 | 入口认知负担 | R9 后删除 |
| U-44 | 覆盖率告警 | 34 个 warning | 噪声 | 分批清理 |
| U-45 | Web token HttpOnly 化 | 已从 localStorage 改为 sessionStorage | XSS 仍可读取内存中的 token | 服务端 Cookie 登录 + WS 同源校验 |
| U-46 | E2E 鉴权覆盖 | ✅ 已覆盖 /health、无 token、错误 token、正确 token、创建会话 | WS token 路径仍由集成测试覆盖 | 鉴权主链路已验收 | 可补 WS 越权用例 |
| U-47 | CLI/Web 覆盖率门禁 | CLI 命令层已有冒烟测试；门禁含 `src/cli/` 4% | CLI 交互/TUI 未覆盖；Web 未纳入 | CLI 归零风险已消除 | 逐步补 CLI 交互冒烟，提高棘轮 |

---

## 3. 影响分析

### 3.1 对架构的影响

| 未实现项 | 影响 | 严重度 |
|----------|------|--------|
| U-07/U-10 R9 未收敛 | 两套循环、两份消息存储、两套事件类型并存；任何行为修复都需双路径验证，长期会重新长成“四不像” | 高 |
| U-08 steer 非真中断 | Inbox 的 Turn/Step 语义未完全兑现；模型可能在用户纠偏后继续执行旧计划 | 中高 |
| U-09 CLI 无租约 | SessionLease 只保护 Gateway；“单写者”承诺在 CLI 场景不成立 | 中高 |
| U-19–U-23 多 Agent 不完整 | Agent 角色/深度有了，但隔离、结果契约、通知、访问租约未闭环，复杂编排仍脆弱 | 中高 |
| U-24/U-25 Goal/Cron 账本缺失 | 自主任务仍是“定时 prompt + 单轮循环”，缺少预算、重入、时区与恢复语义 | 中 |

### 3.2 对用户与产品的影响

| 未实现项 | 用户体验后果 | 业务后果 |
|----------|--------------|----------|
| U-08 | 忙碌时只能排队，不能即时打断/纠偏 | 长任务返工率上升 |
| U-09 | 同时开 CLI 与 Web 写同一会话可能互相覆盖 | 数据可信度下降 |
| U-13–U-17 | 系统会“记录”但不“变聪明” | 长期目标叙事无法兑现 |
| U-24/U-25 | 定时任务可能漏跑/重复，无法设置目标与预算 | 自动化场景不可靠 |
| U-31 | Gateway 用户缺少并行子 Agent 工具 | 两个入口体验不一致 |
| U-28–U-30 | 覆盖率与长稳未达标 | 生产客户信心不足 |

### 3.3 对安全的影响

| 风险 | 触发条件 | 后果 | 等级 |
|------|----------|------|------|
| Provider 错误泄露上下文（U-01） | Provider 返回错误体，日志/前端展示 | 提示词、用户数据泄露 | 高 |
| SkillHub 命令注入（U-02） | 恶意/被篡改的 skill 包元数据进入命令拼接 | 任意命令执行 | 高 |
| Bash 只读判定绕过（U-03） | 复合命令伪装只读 | 跳过权限确认执行写操作 | 高 |
| Profile 注入（U-04） | 加载不可信 profile | 系统提示被覆盖 | 高 |
| API Key 明文（U-05） | 配置文件/备份/日志泄漏 | 账号被盗刷 | 高 |
| 全局 pending 泄漏（U-34） | CLI 中断/异常 | 权限/问答悬挂 | 中 |
| 子 Agent 租约不释放（U-06） | 子 Agent 写文件后异常/取消 | 文件长期锁死 | 中 |

### 3.4 对长期目标（自主决策、越学越聪明）的影响

当前已具备“可观测的运行地基”：turn/step/request/tool 钩子、usage、技能使用计数、Curator。但距离目标仍有四个断点：

1. **只有用量，没有效果信号**：不知道一次任务成功/失败、质量高低、是否返工。
2. **没有评估与反思**：无法把“失败模式/有效策略”沉淀为 lesson。
3. **没有晋级机制**：技能只有使用计数与归档，没有“试用 → 评估 → 晋级/淘汰”。
4. **没有目标与预算对象**：自主性仍是“用户发一条、循环执行完”，不是持续目标驱动。

因此当前可以宣称“可观测、可回放的受控自主”，不能宣称“自主学习、越学越聪明”。建议把 U-13–U-18 作为下一阶段主线，而不是继续增加工具数量。

### 3.5 对维护与交付的影响

- **双路径成本**：legacy 与 v2 并存，任何 QueryEngine 改动都需 parity 验证。
- **双存储成本**：`session.jsonl` + `messages.jsonl` 双写，排障时需判断哪份是事实。
- **测试结构良好但覆盖不均**：Gateway/Provider/IM 覆盖低，恰恰是生产风险最高的入口层。
- **文档漂移**：架构文档仍描述已删除的 Tauri/`src/modes/`，新成员或新模型容易被误导。
- **交付门禁**：当前 CI 能保证“不更坏”，但 Docker 与长稳未验证，不能保证“可生产”。

---

## 4. 风险矩阵

| 风险 | 可能性 | 影响 | 等级 | 关联项 |
|------|--------|------|------|--------|
| 剩余安全项导致泄露/锁死风险 | 低 | 中 | — | P0 已关闭，持续回归 |
| 双存储/双循环长期漂移 | 低 | 中 | — | U-07/U-10/U-12 已收敛 |
| 多进程写同一会话 | 低 | 中 | — | U-09 已接入 CLI/Gateway 租约 |
| 学习闭环缺失导致目标无法兑现 | 中 | 中 | P1 | U-13–U-18：记录/评估已落地，反思/策略待补 |
| 多 Agent 编排不可靠 | 中 | 中 | P2 | U-19–U-23 |
| 定时任务漏跑/重入 | 中 | 中 | P2 | U-25 |
| 覆盖率不足导致回归漏网 | 中 | 中 | P2 | U-28 |
| 容器/长稳未验证 | 中 | 较大 | P2 | U-29/U-30 |
| 文档漂移误导开发 | 高 | 低中 | P3 | U-38 |

---

## 5. 建议推进顺序

### M9：收敛与安全（进行中，P0/P1）

1. ✅ 安全第一批：U-01–U-04 已修复并补回归测试。
2. ✅ 安全剩余项：U-05（配置层 API Key 环境变量引用）、U-06（子 Agent 文件租约 key 统一）已修复。
3. ✅ R9 收敛：删除 legacy 循环与 `messages.jsonl` 增量双写；旧事件兼容读取保留。
4. ✅ CLI SessionLease 与子 Agent 租约统一。
5. 🟡 hooks/usage 在 CLI 入口的边界仍待补。

**退出标准**：无 legacy 生产路径、无双写事实源、安全回归测试通过、CLI/Gateway 租约一致。→ 已达成。

### M10：交互与调度（进行中，P1）

1. ✅ 请求级 steer + Step 边界注入（U-08）。
2. ✅ Cron 无效表达式/配额/sessionId/grace/timezone（U-25 主体）。
3. ✅ Gateway/CLI 工具对齐（U-31）。
4. ✅ 事件 schema 迁移器 v1→v2（U-32）。

**退出标准**：忙碌会话可安全纠偏；定时任务重启不丢不重；两端能力一致。→ 主体达成；Cron 完整账本仍待补。

### M11：学习闭环（第一阶段完成，P1）

1. ✅ 轨迹导出与 `hrids-trajectory/v1` 评测格式（U-13）。
2. ✅ ExperienceRecorder + 规则 Evaluator（U-14/U-15）。
3. ✅ 规则反思 lesson + 技能 candidate→trial→active 晋级（U-16）。
4. ✅ 辅助 LLM（U-18）。

**退出标准**：一次任务可回放、可评估、可沉淀；技能有“候选/试用/晋级/归档”状态。→ 已达成（LLM 反思/策略沉淀为后续增强）。

### M12：多 Agent 与自主目标（完成，P2）

1. ✅ AgentRuntime 隔离 + `output_schema` + 独立 Inbox + 模型选择 + Profile 显式角色（U-19/U-20/U-22）。
2. ✅ 父级 Inbox 通知（U-21）。
3. ✅ Goal 对象：回合/预算 + 上下文注入 + 自动多轮驱动（U-24）。
4. ✅ 渐进式工具披露（U-26，默认关闭）。
5. ✅ lineage：fork / undo（U-27）。

**退出标准**：并行子 Agent 可可靠编排；目标可持续多轮推进且有预算上限。→ 已达成。

---

## 6. 验收口径

- 每个里程碑保持 `typecheck / lint / test:ci / parity / e2e / soak / build` 全绿。
- 新增能力必须先回答边界准入清单：是否服务运行机制、是否可回滚、是否有回归测试、是否扩大权限面、是否增加第二产品形态。
- 安全修复必须有“修复前失败、修复后通过”的回归测试。
- 任何“自主/学习”表述必须有可查询的轨迹、评估与沉淀证据，不以功能名称代替验收。

---

## 7. 下一轮开发清单（2026-12-01 冻结）

> 当前版本进入完整验证阶段；以下为下一轮开发范围，按优先级排序。
> 每项开工前先回答 §6 边界准入清单；完成后更新本文件与 `runtime-migration-status.md`。

### N-1 生产验证（P1，阻塞发布）

| 项 | 内容 | 验收 |
|----|------|------|
| Docker 实跑（U-29） | `docker build` → `run` → `/health` → WS 冒烟 → 销毁 | 容器内 `/health` 200、WS 可对话、数据卷持久化 |
| 放大/24h 浸泡（U-30） | `SOAK_SESSIONS=5 SOAK_ROUNDS=50`，再 nightly 24h | 0 失败、RSS 增长有界、无未捕获异常 |
| WS 鉴权 E2E | 带 token 的 WS 连接 + 越权关闭用例 | 未授权 WS 1008 关闭；授权可收 ready |

### N-2 学习闭环深化（P1，长期主线）

| 项 | 内容 | 验收 |
|----|------|------|
| LLM Reflector | 在规则反思之上，用辅助模型对失败轨迹生成结构化 lesson（写入记忆/技能候选） | lesson 可查询、可追溯到轨迹；不自动改权限/安全策略 |
| Goal 完成判定 | `goal_check` 工具或规则：模型可声明目标完成，自动结束 Goal 驱动 | 自动驱动在目标完成时停止，不再消耗回合 |
| 摘要质量评测 | 用 `hrids-trajectory/v1` 对压缩摘要做离线评测（关键信息保留率） | 评测脚本 + 基线报告 |
| 策略/Playbook（U-17） | 影子评测通过后晋级为可复用策略 | 影子评测不影响的线上行为；晋级有记录 |

### N-3 运维与健壮性（P2）

| 项 | 内容 | 验收 |
|----|------|------|
| Cron 完整账本（U-25） | `next_run_at` 先推进、pending_slot、context_from、预采集 | 重启不丢不重；时区正确；有幂等测试 |
| usage/experience 轮转 | 按月分片或汇总压缩；提供清理命令 | 文件大小有界；旧数据可查 |
| Web HttpOnly Cookie（U-45） | 登录改 Cookie + WS 同源校验；移除 sessionStorage token | XSS 无法读取凭据；前端登录流程通过 |
| 记忆向量一致性（U-33） | 向量写入重试队列 + `memory audit` 校验命令 | 无“幽灵记忆”；校验命令可修复 |
| CLI pending 清理（U-34） | AskUser/Decision 统一 pending 注册表，abort 时 reject | 中断后无悬挂 resolve |
| 工具租约统一（U-23） | 读写统一租约 + 超时释放 | 并发写冲突测试通过 |

### N-4 能力补全（P3，按需）

| 项 | 内容 | 验收 |
|----|------|------|
| ModelSelection 动态切换 | 子 Agent 运行中按负载/失败切换模型 | 切换有事件与审计 |
| 渐进披露收益量化（U-26） | 对比开启/关闭的 token 与质量 | 有数据报告，再决定默认值 |
| lineage UI（U-27） | 分支树展示与切换 | Web 可视化 fork 关系 |
| CLI 交互测试 | TUI 关键路径冒烟，提高 `src/cli/` 棘轮 | 棘轮 ≥ 10% |
| Cron context_from / 预采集 | 任务触发前预取上下文 | 触发时延迟降低且可配置 |

### 冻结说明

- 验证期间**只修缺陷**，不叠加新功能；缺陷按 §6 修复纪律处理并记入 `defect-triage.md`。
- 验证通过的版本打 tag；`N-*` 项在下一轮按 N-1 → N-2 → N-3 → N-4 顺序推进。
