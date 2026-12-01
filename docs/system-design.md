# hrids-agent 系统设计文档

> **文档性质**：基于当前代码库（`hrids-agent/`，约 3.2 万行 TypeScript）逆向整理的系统设计与架构分析
> **生成日期**：2026-12-01
> **适用读者**：架构师、后端/前端开发者、运维与安全评审人员
> **代码基线**：`package.json` v1.0.0；CLI 版本号 `0.2.0`（见 §21.2 风险 R-6）

---

## 目录

1. [系统概述](#1-系统概述)
2. [总体架构](#2-总体架构)
3. [代码组织与模块职责](#3-代码组织与模块职责)
4. [核心运行时：QueryEngine](#4-核心运行时queryengine)
5. [事件溯源与持久化](#5-事件溯源与持久化)
6. [工具系统](#6-工具系统)
7. [Provider 抽象与故障转移](#7-provider-抽象与故障转移)
8. [上下文与提示词工程](#8-上下文与提示词工程)
9. [会话、工作目录与隔离](#9-会话工作目录与隔离)
10. [多智能体协调](#10-多智能体协调)
11. [长期记忆系统](#11-长期记忆系统)
12. [Skills、定时任务与媒体处理](#12-skills定时任务与媒体处理)
13. [Gateway 服务](#13-gateway-服务)
14. [前端设计](#14-前端设计)
15. [配置与数据目录](#15-配置与数据目录)
16. [安全设计](#16-安全设计)
17. [可观测性与运维](#17-可观测性与运维)
18. [典型端到端流程](#18-典型端到端流程)
19. [扩展指南](#19-扩展指南)
20. [构建、测试与发布](#20-构建测试与发布)
21. [架构评估与演进建议](#21-架构评估与演进建议)
22. [附录](#22-附录)

---

## 1. 系统概述

### 1.1 定位

hrids-agent 是一个**通用自主工作者（autonomous worker）CLI**：用户负责决策，智能体负责执行。它把"LLM 流式对话 + 工具调用循环 + 事件溯源 + 长期记忆 + 多智能体 + 定时任务 + 多渠道接入"整合为一个可本地运行、也可作为服务部署的智能体运行时。

与纯聊天型 CLI 的差异：

| 维度 | 普通 LLM CLI | hrids-agent |
|------|-------------|-------------|
| 交互目标 | 一问一答 | 端到端完成任务（读代码、改文件、跑测试、交付） |
| 状态 | 会话历史 | 双存储事件溯源 + 会话归档 + 恢复 |
| 执行面 | 少量工具 | 50 个左右内置/动态工具 + MCP 热插拔 |
| 接入面 | 终端 | 终端 TUI / 单次执行 / NDJSON / HTTP+WS / IM / 桌面端 |
| 治理 | 无 | 三级权限模式 + 命令安全 + 网络策略 + 审计 |

### 1.2 运行形态

```
┌──────────────┐   ┌──────────────┐   ┌──────────────┐   ┌──────────────┐
│ 交互 TUI      │   │ Print 模式    │   │ Server 模式   │   │ Gateway 模式  │
│ Ink + React  │   │ -p 单次执行   │   │ stdin NDJSON │   │ HTTP + WS    │
└──────┬───────┘   └──────┬───────┘   └──────┬───────┘   └──────┬───────┘
       └──────────────────┴──────────────────┴──────────────────┘
                                   │
                          ┌────────▼────────┐
                          │   QueryEngine   │
                          └────────┬────────┘
                                   │
        ┌──────────────┬───────────┼───────────┬──────────────┐
        ▼              ▼           ▼           ▼              ▼
   Provider 层      工具系统     记忆系统    持久化层      协调/调度
```

Web UI 与 Tauri 桌面端不直接持有引擎，而是作为 Gateway 的客户端通过 HTTP + WebSocket 接入。

### 1.3 技术栈

| 分类 | 选型 | 关键约束 |
|------|------|---------|
| 语言/运行时 | TypeScript 5.7、Node.js ≥ 18、纯 ESM | `"type": "module"`，import 必须带 `.js` 后缀 |
| CLI | Commander 13 | 子命令懒加载（`await import()`） |
| 终端 UI | Ink 5 + React 18 | 组件按领域拆分 |
| 服务端 | Express 5 + ws 8 | Gateway 同时提供 REST 与 WS |
| LLM SDK | `@anthropic-ai/sdk`；OpenAI 兼容接口走 `undici` | 两种传输：`anthropic_messages` / `openai_chat` |
| MCP | `@modelcontextprotocol/sdk` | Stdio 传输，连接池按会话隔离 |
| 存储 | JSONL（消息/事件）、better-sqlite3 + sqlite-vec、SQLite 三元组 | 原子写：`.tmp` + rename |
| 校验 | Zod 3 | 工具输入运行时校验 + JSON Schema 转换 |
| 媒体 | sharp、mammoth、xlsx | 图片压缩、Word/Excel 预览 |
| 鉴权 | jsonwebtoken 9 + scrypt | JWT 或静态 Token |
| 测试 | Vitest 2 + fast-check | 28 个测试文件 |

### 1.4 质量属性目标（从实现反推）

- **可恢复性**：进程崩溃后消息不丢（工具结果即时落盘），上下文压缩前归档完整历史。
- **可替换性**：LLM 提供商、工具、IM 平台、Skill、前端均可插件化替换。
- **安全默认值**：默认监听 `127.0.0.1`、默认权限模式 `ask`、计划模式绝对只读、写操作审计。
- **降级可用**：向量检索不可用时回落 TF-IDF；Provider 全部失败时明确抛出；记忆/技能后台钩子失败静默。
- **可观测性**：结构化日志、审计日志、事件日志、Token/成本统计。

---

## 2. 总体架构

### 2.1 分层视图

```
┌───────────────────────────────────────────────────────────────────────────┐
│ L1 接入层（Interface）                                                     │
│  cli/index.ts · main.ts · cli/commands/* · gateway/server.ts · web/ ·      │
│  hrids-agent-ui/（Tauri）                                                  │
├───────────────────────────────────────────────────────────────────────────┤
│ L2 编排层（Orchestration）                                                 │
│  QueryEngine · SessionManager · PlatformManager · AgentPool · TeamManager │
│  PlanManager · postRunHooks                                               │
├───────────────────────────────────────────────────────────────────────────┤
│ L3 能力层（Capability）                                                    │
│  ToolRegistry / ToolExecutor · Provider 注册表 / FallbackProvider ·        │
│  MemoryStack · SkillRegistry · ScheduleCronTool · MediaProcessor          │
├───────────────────────────────────────────────────────────────────────────┤
│ L4 基础设施层（Infrastructure）                                            │
│  ConversationStore · SessionStore · EventBridge · projections · Config ·  │
│  PermissionManager · audit · logger · cwd/sessionContext · pathSafety     │
└───────────────────────────────────────────────────────────────────────────┘
```

依赖方向自上而下。L2 不直接依赖 L1；L3/L4 不感知具体接入形态。唯一需要留意的横切依赖是 `QueryEngine` 直接持有 `PermissionManager`、`ToolRegistry`、`ConversationStore`，属于"引擎即组合根"的设计。

### 2.2 部署视图

```
                         ┌─────────────────────────────┐
                         │ 浏览器 / Tauri / IM 客户端    │
                         └──────────────┬──────────────┘
                                        │ HTTP REST + WebSocket
                         ┌──────────────▼──────────────┐
                         │ Gateway (Express + ws)       │
                         │  - JWT / Token / 无鉴权       │
                         │  - 静态托管 web/dist          │
                         │  - IM 适配器（Telegram/微信/  │
                         │    Webhook）                  │
                         └──────────────┬──────────────┘
                                        │ 进程内调用
                         ┌──────────────▼──────────────┐
                         │ SessionManager               │
                         │  每会话一个 QueryEngine       │
                         │  每会话独立 cwd / 记忆 / MCP  │
                         └──────────────┬──────────────┘
                                        │
        ┌───────────────────────────────┼───────────────────────────────┐
        ▼                               ▼                               ▼
  ~/.hrids/sessions/<id>/        ~/.hrids/agents/<agent>/        LLM Providers
  messages.jsonl / events.jsonl  memory/*.jsonl + index.db        (HTTP/SSE)
  tasks/todos.json / uploads/    skills/ / crons.json
```

### 2.3 架构原则（实现中可观察到的约定）

1. **单一引擎、多种外壳**：所有交互形态最终都落到 `QueryEngine.run()`，外壳只负责输入归一化与事件渲染。
2. **事件优先**：引擎内部不直接操作 UI，而是通过 `EventBridge` 同时写审计事件与推送运行时事件。
3. **会话即隔离单元**：`AsyncLocalStorage` 承载 `cwd` 与 `sessionId`，工具层无需显式传参即可获得正确上下文。
4. **持久化先于通知**：工具结果、用户消息、助手消息先落盘再广播，保证崩溃可恢复。
5. **可降级**：外部依赖（向量、记忆、技能、MCP、视觉模型）失败不阻断主循环。

---

## 3. 代码组织与模块职责

### 3.1 目录结构

```
hrids-agent/
├── bin/hrids-agent.mjs          # npm bin，检查 Node 版本后加载 dist/cli/index.js
├── src/
│   ├── main.ts                  # 旧版单文件入口（bin 实际使用）
│   ├── cli/
│   │   ├── index.ts             # 新 CLI 入口（Commander + 懒加载）
│   │   ├── commands/            # init / chat / run / gateway / server / sessions / doctor
│   │   └── ui/                  # Ink TUI：app / input / messages / permissions / sessions /
│   │                            #   agents / dialogs / tasks / status / tools / terminal /
│   │                            #   design-system
│   ├── core/
│   │   ├── QueryEngine.ts       # 流式 Agent 主循环
│   │   ├── ConversationStore.ts # 双存储 + JSONL 存储实现 + 旧事件类型
│   │   ├── KernelEvent.ts       # 持久化事件类型（events.jsonl 实际 schema）
│   │   ├── EventBridge.ts       # 事件发射与双写
│   │   ├── projections.ts       # 展示/LLM 投影、裁剪、token 估算
│   │   ├── Tool*.ts             # ToolDef / Registry / Executor / Scheduler
│   │   ├── PermissionManager.ts # 权限策略与持久化规则
│   │   ├── Config.ts            # config.yaml 读写与类型
│   │   ├── ContextBuilder.ts    # 动态系统上下文
│   │   ├── SessionStore.ts      # 会话元数据/列表/归档/清理
│   │   ├── MediaProcessor.ts    # @-引用媒体处理
│   │   ├── coordinator/         # 多智能体：AgentPool / MessageBus / TeamManager /
│   │   │                        #   ProfileLoader / PromptLoader / coordinatorPrompt
│   │   └── providers/           # 注册表、YAML 定义、OpenAI/Anthropic 传输、Fallback
│   ├── gateway/
│   │   ├── server.ts            # Express + ws 服务
│   │   ├── SessionManager.ts    # 会话生命周期与广播
│   │   └── im/                  # BasePlatformAdapter / PlatformManager / platforms
│   ├── memory/                  # store / layers / embedding / vectorStore / extractor / pipeline
│   ├── skills/                  # registry / types / bundled
│   ├── tools/                   # 文件、Shell、Web、任务、计划、技能、团队、记忆、工作目录
│   └── bootstrap/               # setupProvider / setupSession
├── web/                         # React 18 + Vite 6 + Tailwind 3 + Zustand 5（Gateway 内置 UI）
├── hrids-agent-ui/              # React 19 + Tauri 2 桌面端（独立工程）
├── tests/unit/                  # 28 个 Vitest 测试文件
├── config.example.yaml          # 配置样例
├── Dockerfile / docker-compose.yml
└── docs/
```

### 3.2 模块职责表

| 模块 | 核心文件 | 职责 | 对外契约 |
|------|---------|------|---------|
| CLI 入口 | `cli/index.ts`、`main.ts` | 参数解析、模式分派、启动校验 | Commander 命令 |
| 聊天命令 | `cli/commands/chat.ts` | 装配 Provider/Permission/Registry/Engine，驱动 Ink TUI | `runChatCommand` |
| 引擎 | `core/QueryEngine.ts` | 单次请求的完整 Agent 循环 | `run(): AsyncGenerator<RuntimeEvent>` |
| 存储 | `core/ConversationStore.ts` | 消息/事件双存储、磁盘同步、清空与替换 | `appendMessage` / `appendEvents` / `getMessages` |
| 事件 | `core/EventBridge.ts` | 运行时事件 vs 审计事件分流 | `events.xxx()` |
| 投影 | `core/projections.ts` | 展示视图、工具结果裁剪、token 估算 | `projectForDisplay` / `projectForLLM` |
| 工具 | `core/Tool.ts`、`ToolRegistry.ts`、`ToolExecutor.ts` | 工具契约、注册、三阶段执行 | `ToolDef` |
| 权限 | `core/PermissionManager.ts` | 模式 + 规则 + 路径 + 会话批准 + 拒绝追踪 | `check(req)` |
| Provider | `core/providers/*` | 注册表、传输、故障转移 | `LLMProvider.stream()` |
| 上下文 | `core/ContextBuilder.ts`、`coordinator/coordinatorPrompt.ts` | System Prompt 分层拼装 | `buildSystemContext()` |
| 会话 | `gateway/SessionManager.ts` | 多会话、广播、权限询问、空闲回收 | REST/WS 处理 |
| Gateway | `gateway/server.ts` | HTTP 路由、WS 升级、鉴权、静态资源 | `createGateway()` |
| IM | `gateway/im/*` | 平台适配、消息合并、流式编辑 | `PlatformManager` |
| 记忆 | `memory/*` | 分层回忆、向量检索、知识图谱、提炼管线 | `MemoryStack` |
| 技能 | `skills/registry.ts`、`tools/Skill*.ts` | SKILL.md 加载与市场安装 | `SkillRegistry` |
| 调度 | `tools/ScheduleCronTool.ts` | Cron 持久化、恢复、触发 | `schedule_cron` 工具 |
| 协调 | `core/coordinator/*` | 子智能体池、团队、消息总线 | `AgentPool` / `TeamManager` |

### 3.3 全局工程约定

- **ESM 路径**：所有相对导入带 `.js` 后缀（TS 编译后保持）。
- **原子写入**：配置、权限规则、cron、技能、元数据均采用 `writeFileSync(tmp)` + `renameSync`。
- **JSONL schema marker**：首行 `{"$schema":"hrids-messages/v1"}` / `{"$schema":"hrids-events/v1"}`，加载时跳过。
- **容错解析**：损坏的 JSONL 行跳过并写 stderr，不阻断会话加载。
- **全局单例 + 会话级注册表**：记忆、MCP 连接、TeamManager 都有"CLI 全局 / Gateway 按 sessionId"两套获取方式。

---

## 4. 核心运行时：QueryEngine

### 4.1 请求生命周期

`QueryEngine.run(userMessage)` 是一个异步生成器，按 `RuntimeEvent` 流式产出事件。一次请求的完整阶段：

```
run() 开始
 ├─ 并发保护：running=true；若已在跑则 yield error 并返回
 ├─ 重置：CostTracker、StormBreaker、ToolExecutor 计数、AbortController
 ├─ 创建 EventBridge(requestId) 与 runtimeBuffer
 ├─ onBeforeSend 钩子（失败不阻断）
 ├─ 媒体预处理：@-引用 → ContentBlock[]（文本 + base64 图片/PDF）
 ├─ 写入用户消息到 messages.jsonl + user_message 事件
 ├─ 预热 todo 快照（loadTodos）
 ├─ 计算 maxTurns（主智能体 + craft = ∞；子智能体始终有限）
 ├─ while (turns < maxTurns):
 │    ├─ abort 检查
 │    ├─ 预算检查（warn / exceeded）
 │    ├─ 分级 auto-compact 检查（0.5 / 0.7 / 0.9 阈值）
 │    ├─ streamOneTurn()：投影消息 → LLM 流式 → 收集 text/thinking/tool_calls/usage
 │    ├─ 立即并发启动本轮流式期间收到的所有 tool_call
 │    ├─ 工具结果即时 appendMessage(role='tool')
 │    ├─ 写 assistant 消息（清掉心跳标记）
 │    ├─ 无工具调用 → resolveHeartbeat() 决定 break / continue
 │    └─ 有工具调用 → 等待全部 inFlight 完成，进入下一轮
 ├─ 收尾：turn_limit / aborted 处理（注入系统提示，便于"继续"恢复）
 └─ finally：request_ended 事件、onAfterSend、done 事件、running=false
```

**退出状态**：`completed` / `error` / `aborted` / `turn_limit` / `budget_exceeded`。

### 4.2 单轮流式处理

`streamOneTurn()` 的关键步骤：

1. **工具清单**：chat 模式下为空；plan 模式调用 `registry.getToolsForLLM(true)`，只读工具原样、非只读工具在描述后追加"当前不可用"。
2. **消息投影**（LLM 视图）：
   - `projectForLLM()`：`ChatMessage` 本身即 LLM 格式，直接透传；
   - `pruneOldToolResults()`：最近 40 条之外、长度 > 500 的旧工具结果替换为占位符；
   - `applyToolResultBudget()`：单条截断到 4000 字符（头 90% + 尾 512），总量超过 30000 字符时从最旧开始清除（保护最近 40 条）；
   - `pruneOldImageBlocks()`：最近 4 条之外的图片替换为文本占位。
3. **流式消费**：`thinking_delta` / `text_delta` / `tool_call` / `usage` / `stop_reason(max_tokens)`；每类事件同步写入 `modelLog` 并推入 `EventBridge`。
4. **预算**：`usage` 累加后若超过 `maxBudgetUsd`，发 `budget_exceeded` 并结束本轮。
5. **异常**：LLM 失败时写入 `error` + `interrupted`，并向历史注入"请从中断处继续"的系统消息（可恢复）。

### 4.3 工具执行模型

实现上采用"**流式边收边执行**"：

- LLM 每吐出一个 `tool_call` 就记录；
- 当前轮 LLM 流结束后，对所有 `tool_call` 立即启动 `ToolExecutor.execute()`（`void` 异步任务，不等待）；
- 工具结果产生后**立刻** `appendMessage({role:'tool'})` 落盘，避免崩溃丢数据；
- 主循环通过 `eventQueue` + `inFlight` Map 等待所有任务结束；
- 工具日志每 100ms 轮询一次并作为 `tool_progress` 事件推送（不影响工具执行）。

> **重要现状**：`src/core/ToolScheduler.ts` 中实现了按 `capabilities.parallelSafe` 分区的 `partitionToolCalls()`，但全仓库无任何调用点。实际行为是**所有工具并发启动**，非 parallelSafe 工具（如文件写入、Shell）不保证串行。详见 §21.2 风险 R-3。

### 4.4 心跳协议与终止条件

一轮结束时若无工具调用，`resolveHeartbeat()` 依次判断：

| 条件 | 动作 | 说明 |
|------|------|------|
| 输出被 `max_tokens` 截断且未超恢复次数 | continue | 注入"从中断处继续"提示，最多 `MAX_OUTPUT_TOKENS_RECOVERY_LIMIT` 次 |
| 文本包含 `HEARTBEAT_DONE` | break | LLM 主动声明完成 |
| todo 快照存在且全部 completed | break | 任务系统确认完成 |
| 文本包含 `HEARTBEAT_CONTINUE` 且未达轮次上限 | continue | 心跳续跑 |
| 命中中文"意图声明"模式且未超限 | continue | 防止"我来看看…"后停止；最多 `MAX_INTENT_RECOVERY_LIMIT` 次 |
| 其他 | break | 自然结束 |

`isIntentDeclaration()` 使用硬编码中文正则（"我来/让我/我需要/接下来/首先/先…然后/并行…"）判断；对英文输出不生效，属于面向中文场景的启发式。

### 4.5 上下文压缩（Auto-compact）

三级阈值，按 `autoCompactThreshold`（默认 100,000）的比例触发：

| 级别 | 阈值比例 | 保留最近消息 | 行为 |
|------|---------|-------------|------|
| normal | 0.5 | 50% | 摘要替换旧消息，保留最近一半 |
| aggressive | 0.7 | 30% | 摘要替换旧消息，保留最近三成 |
| emergency | 0.9 | 0% | 全量替换为一条摘要 |
| 绝对上限 | ×`ABSOLUTE_MAX_MULTIPLIER` | — | 即使有图片也强制触发 |

- 只升级不降级：`lastCompactLevel` 记录已触发最高级别，避免同一级别反复压缩。
- `lastKnownInputTokens` 优先使用 API 返回的真实 input tokens，否则用启发式估算（CJK 每字 1 token，ASCII 每 4 字符 1 token）。
- 摘要由 LLM 生成，结构化模板覆盖：目标 / 约束偏好 / 进展（完成、进行中、受阻）/ 关键决策 / 相关文件 / 下一步 / 关键上下文。
- 压缩前触发 `onBeforeCompact`：Gateway 注册为"先 `saveToDisk()`，再 `archiveSession()`"，保证完整历史不丢失。
- 压缩后重新加载 todo 快照，避免任务状态丢失。

### 4.6 并发、中断与钩子

- `running` 布尔量防止同一引擎并发执行；Gateway 侧另有会话级 `status === 'busy'` 检查。
- `abort()` 同时置 `AbortController` 并清 `running`；工具执行通过 `abort` 事件竞速返回"任务已被中止"。
- 引擎暴露钩子：`onBeforeSend`、`onAfterSend`、`onBeforeCompact`、`onPermissionRequest`。
- 请求级 `CostTracker.reset()`，请求结束用差值计算本次 token 与费用。

### 4.7 预算与成本

- `maxBudgetUsd` 来自 `config.agent.maxBudgetUsd`；达到 `BUDGET_WARN_RATIO` 时发 `budget_warn`，达到上限发 `budget_exceeded`。
- 工具调用序号与预算独立；工具超时默认 `DEFAULT_TOOL_TIMEOUT_MS`，子智能体使用更短的 `SUB_AGENT_TOOL_TIMEOUT_MS`；若工具入参自带 `timeout`，使用 `timeout + TOOL_TIMEOUT_MARGIN_MS`。

---

## 5. 事件溯源与持久化

### 5.1 双存储模型

```
messages.jsonl (ChatMessage[]) ──┬─► projectForDisplay() ─► DisplayMessage[]（UI）
                                 └─► projectForLLM()     ─► ChatMessage[]（LLM 直接透传）

events.jsonl (KernelEvent[]) ─────► 审计 / 可观测性 / 归档摘要
```

| 文件 | schema | 内容 | 用途 |
|------|--------|------|------|
| `messages.jsonl` | `hrids-messages/v1` | `user` / `assistant` / `tool` / `system` 消息，含 thinking、tool_calls、tool_call_id、requestId | LLM 上下文与 UI 展示的唯一事实源 |
| `events.jsonl` | `hrids-events/v1` | 请求、模型轮次、工具全生命周期、策略、副作用、压缩、错误等 | 审计、调试、成本分析 |

写入策略：
- 追加写入（`appendFileSync`），首次写入前写 schema marker；
- 全量替换（压缩、切换会话）走临时文件 + rename；
- 内存中保留全量数组，磁盘只做增量追加（`savedMsgCount` / `savedEvtCount`）；
- 损坏行跳过并告警。

### 5.2 事件分类与 EventBridge

`KernelEvent`（`src/core/KernelEvent.ts`）共约 28 种，分为：

| 类别 | 事件 |
|------|------|
| 生命周期 | `session_opened`、`request_started`、`request_ended` |
| 消息 | `user_message`、`assistant_message` |
| 模型 | `model_turn_started`、`model_turn_ended`、`model_escalated` |
| 工具 | `tool_intent`、`tool_confirm`、`tool_dispatched`、`tool_progress`、`tool_result` |
| 副作用 | `effect_file_touched`、`effect_memory_written` |
| 策略 | `policy_budget_warn`、`policy_budget_blocked`、`policy_storm_blocked`、`policy_plan_blocked`、`policy_turn_limit` |
| 上下文 | `session_compacted`、`recovery_max_output` |
| 能力 | `capability_registered`、`capability_removed` |
| 钩子/错误 | `hook_fired`、`error` |

`EventBridge` 有三类方法：

1. **只写审计**（`userMessage`、`toolIntent`、`toolConfirm`、`toolResult` 等）→ `store.appendEvents()`；
2. **只推运行时**（`textDelta`、`thinkingDelta`、`toolStart`、`toolEnd`、`permissionRequest`、`usage`、`compactStart`、`done`、`interrupted`、`fallbackStatus`）→ `runtimeBuffer.push()`；
3. **双写**（`error`、`budgetExceeded`、`turnLimit`、`compactDone`、`toolProgress`）。

运行时事件在 `run()` 中通过 `drainRuntimeBuffer()` 批量取出并 `yield`。

### 5.3 投影层

`projectForDisplay()` 的合并规则：

- `user` → 用户气泡（可带 images、cron 标记）；
- `assistant` → 文本气泡 + `toolCards[]`（通过 `tool_calls[].id` 关联后续 `role='tool'` 消息，标记 success/error/unknown）；
- `tool` → 不单独生成展示消息；
- `system` → 系统消息。

`projectForLLM()` 在新架构下是恒等透传，真正的上下文工程发生在三个裁剪函数中（见 §4.2）。

### 5.4 会话归档与恢复

- **恢复**：`SessionManager.createSession({resume})` 复用原 sessionId，`ConversationStore.switchStorage(sessionDir)` 加载两个 JSONL。
- **归档**：压缩前 `SessionStore.archiveSession(sessionId, summary)` 生成 `events.<timestamp>.archive.jsonl` 与元数据，Gateway 通过 `/sessions/:id/history-segments` 暴露给前端回看。
- **清理**：启动时可选 `pruneOldSessions()`（按保留数量与天数）。
- **迁移**：`migrateEventsToMessages()` 支持旧版仅事件日志的会话升级。

### 5.5 已知不一致（技术债）

1. `ConversationStore.ts` 内仍保留一套旧的 `ConversationEvent` 类型与同名工厂（`createToolIntentEvent`、`createToolConfirmEvent` 等），与 `KernelEvent.ts` 中的工厂**同名但字段不同**。
2. `SessionStore.loadSessionEvents()` 返回 `ConversationEvent[]`，但实际文件写入的是 `KernelEvent`，类型契约与落盘数据不一致。
3. 旧工厂目前基本无调用方，属于历史残留；建议统一到 `KernelEvent` 并删除旧类型。

---

## 6. 工具系统

### 6.1 ToolDef 契约

```ts
interface ToolDef<TInput extends ZodTypeAny> {
  name: string
  description: string
  inputSchema: TInput
  readonly: boolean
  isDestructive?: boolean      // 破坏性操作，用于更严格的提示与审计分级
  stormExempt?: boolean        // 豁免风暴检测（轻量只读工具）
  planSafe?: boolean           // plan 模式允许（todo_* / plan_*）
  readOnlyCheck?(input): boolean // 动态只读判定，优先于 readonly
  capabilities?: {
    requiresNetwork?; requiresShell?; isInteractive?;
    parallelSafe?; maxExecutionTimeMs?
  }
  execute(input, ctx?): Promise<ToolResult>
  checkPermission?(input): Promise<PermissionResult>  // 工具级硬拦截
  describe?(input): string                            // 人类可读描述
  getFilePath?(input): string | undefined             // 路径级权限
  getRuleContent?(input): string | undefined          // 内容级规则匹配
}
```

`buildTool()` 为可选字段填充安全默认值（`readonly: false` 等），减少样板代码。

### 6.2 ToolRegistry

- `register` / `registerAll` / `unregister` / `get` / `getAll` / `has` / `size`；
- `setPlanMode()`：`dispatch()` 时对非只读且非 planSafe 的调用直接返回错误；
- `setToolInterceptor()`：执行前短路（返回结果即跳过真实执行）；
- `setAuditListener()`：调用审计；
- `setResultAugmenter()`：结果后处理；
- **Schema 自动扁平化**：注册时分析 Zod → JSON Schema，对深层嵌套结构生成点号路径扁平版本，`dispatch()` 时再用 `nestArguments()` 还原。用于降低部分模型对嵌套工具参数的失败率。
- `getToolsForLLM(isPlanMode)`：plan 模式下给不可用工具追加提示，而不是移除（让模型知道"存在但当前禁用"）。

### 6.3 ToolExecutor 三阶段

```
execute(tc)
 ├─ validate()
 │   ├─ registry.get → 不存在则 error
 │   ├─ tool.checkPermission() → 硬拦截（audit）
 │   ├─ PermissionManager.check() / onPermissionRequest 回调
 │   │   ├─ 允许 → tool_confirm(allow/session_allow)
 │   │   └─ 拒绝 → planBlocked / permissionDenied / 拒绝阈值提示
 │   ├─ Zod 校验（含 todos 单对象→数组的自动修复）
 │   └─ StormBreaker.check()
 ├─ 执行
 │   ├─ Promise.race(tool.execute, timeout, abort)
 │   ├─ 每 100ms 轮询日志队列 → tool_progress
 │   └─ 计算 duration
 └─ postProcess()
     ├─ 写操作成功 → stormBreaker.clearOnMutation()
     ├─ 推断文件副作用 → effect_file_touched
     ├─ todo_* → 刷新 todo 快照
     └─ 结果 head+tail 截断到 4000 字符 → tool_result block
```

### 6.4 权限模型

**三种模式**：

| 模式 | 读操作 | 写操作 | 典型用途 |
|------|--------|--------|---------|
| `ask` | 放行 | 弹窗询问（可会话/永久批准） | 默认，人工监督 |
| `craft` | 放行 | 直接放行 | 自主执行 |
| `plan` | 放行 | 一律拒绝（`planSafe` 工具除外） | 只读规划 |

**决策优先级**（`PermissionManager._check`）：

```
1. 只读操作                         → 允许
2. alwaysDeny 匹配                  → 拒绝
3. deniedPaths 匹配                 → 拒绝
4. allowedPaths 非空且不匹配        → 询问（白名单模式）
5. alwaysAllow 且非 alwaysAsk       → 允许（plan 模式除外）
6. alwaysAsk                        → 询问（plan 模式直接拒绝）
7. 按模式：craft 允许 / plan 仅 planSafe / ask 查会话批准或询问
```

**规则语法**：

- `bash`：匹配该工具所有调用；
- `bash(git *)`：通配符匹配命令内容（`*` → `.*`，末尾" `.*`"可选，支持 ReDoS 截断）；
- 路径规则：绝对路径前缀或文件名精确匹配（`.env` 不匹配 `.envrc`）。

**拒绝追踪**：连续拒绝 ≥ 3 或累计 ≥ 20 时，在拒绝原因中附加"请停止尝试此类操作"的强提示。

**持久化**：`~/.hrids/permission-rules.json`，写入用进程内 Promise 锁 + 原子 rename；写操作前重新读盘，保证多会话可见最新规则。

### 6.5 调度现状

`ToolScheduler.partitionToolCalls()` 设计为：连续 `parallelSafe` 工具合并为并行批次，非安全工具各自串行。但**未被引擎调用**。当前引擎对所有工具一视同仁地并发执行，因此：

- 多个 `file_edit` 对同一文件可能并发，依赖工具的原子写/文件锁（`FileLeaseManager` 存在，但并非所有工具使用）；
- Shell 命令可能并发，输出顺序与副作用不可控；
- `capabilities.parallelSafe` 目前只作为文档性声明。

### 6.6 安全护栏

| 护栏 | 实现 | 作用 |
|------|------|------|
| StormBreaker | 最近 10 次调用窗口，相同工具+参数 ≥ 3 次拦截；写操作成功清空窗口 | 防止死循环重复调用 |
| CommandSafety | `core/CommandSafety.ts`，按 low/medium/high/critical 分级正则 | Shell 危险命令阻断（可配 `blockLevel`） |
| NetworkPolicy | `core/NetworkPolicy.ts` | web_fetch / web_search 域名白/黑名单 |
| PathSafety | `core/pathSafety.ts` + 工具内校验 | 防目录穿越、空字节、越界写 |
| FileLease | `core/FileLeaseManager.ts` | 文件编辑租约（降低并发写冲突） |
| ExternalContentIsolator | 随机边界包裹 + 注入模式检测 + 零宽字符/特殊 token 清洗 | 降低外部内容提示注入风险 |
| Audit | `core/audit.ts`，50MB 轮转 | 写操作、权限决策、命令执行可追溯 |

### 6.7 工具清单（运行时约 50 个）

| 类别 | 工具 |
|------|------|
| 文件 | `file_read`、`file_write`、`file_edit`、`glob`、`grep` |
| Shell | `bash`（Windows 下为 PowerShell 语义） |
| Web | `web_fetch`、`web_search` |
| 交互 | `ask_user`、`request_decision` |
| 任务 | `todo_write`、`todo_update`、`todo_append`、`todo_reset`、`todo_read` |
| 计划 | `plan_create`、`plan_update`、`plan_list`、`plan_read` |
| 工作目录 | `workdir_init`、`workdir_deliver`、`workdir_cleanup`、`workdir_list` |
| 技能 | `skill`、`skill_list`、`skill_save`、`skillhub_*`（config/search/install/recommend/setup） |
| 调度 | `schedule_cron` |
| 团队 | `team_create`、`team_delete`、`agent_spawn`、`team_status`、`team_wait`、`send_message`、`receive_message` |
| 记忆 | `memory_add`、`memory_search`、`memory_recall`、`memory_fact`、`memory_update`、`memory_status` |
| 子智能体 | `agent`、`agent_spawn`、`agent_wait`、`agent_cancel`、`agent_list`（仅 CLI 入口注册全部 5 个；Gateway 只注册 `agent`） |
| MCP | `mcp__<server>__<tool>` 动态注册 |

---

## 7. Provider 抽象与故障转移

### 7.1 统一接口

```ts
interface LLMProvider {
  readonly name: string
  readonly model: string
  readonly modelType: ModelType
  stream(messages, tools, systemPrompt: string[], maxTokens, signal?): AsyncGenerator<StreamChunk>
}
```

`StreamChunk` 类型：`thinking_delta`、`text_delta`、`tool_call`、`usage`、`stop_reason`、`done`。

### 7.2 YAML 注册表

`src/core/providers/builtin/` 下有 12 个 Provider 定义 + `_aliases.yaml`：

```
aliyun / anthropic / deepseek / google / groq / kimi / minimax /
nvidia / ollama / openrouter / xiaomi / zhipu
```

每个 YAML 声明：`id`、`name`、`defaultBaseUrl`、`transport`（`openai_chat` | `anthropic_messages`）、`nativeWebSearch`、模型清单与能力（上下文长度、价格、模态等）。`ProviderProfileLoader` 加载模型元数据，`registry.ts` 提供别名归一、模型前缀推断、自定义 Provider 解析。

### 7.3 两种传输

| 传输 | 实现 | 适用 |
|------|------|------|
| `openai_chat` | `OpenAIProvider`（`undici` + SSE 解析） | OpenAI 兼容生态：DeepSeek、Qwen、Groq、Ollama、OpenRouter、自定义 |
| `anthropic_messages` | `AnthropicProvider`（官方 SDK） | Anthropic 官方、部分兼容网关 |

`OpenAIProvider` 负责把内部 `ChatMessage` / `ContentBlock` 转成 OpenAI 格式，并把工具调用增量聚合成完整 `tool_call`；`AnthropicProvider` 负责 thinking signature、cache usage 等字段。

### 7.4 FallbackProvider 状态机

```
cursor = 上次成功模型索引
loop 直到所有 provider 都失败:
  provider = all[cursor]
  retry 1..3:
    - 流式调用；收到首个 text/tool_call/thinking 后标记 hasContent 并记住 cursor
    - 空响应 → 视为可重试错误
    - 可重试错误 → 指数退避（1s→2s→4s，上限 16s，±25% 抖动；支持 Retry-After）
    - 不可重试错误 → 跳出重试
  若仍失败:
    failed.add(cursor)
    切换到下一个未失败 provider，发 switching 状态事件
全部失败 → 抛 LlmError
```

平台分组：配置层按 `llm.fallbacks: [{provider, models[]}]` 构造 `ProviderGroup`，实现上展平为一维数组，组内顺序天然构成"同平台优先"；`selectModel()` 支持 `/model` 命令手动切换。

### 7.5 模型类型路由

- `llm`：主对话；
- `vision`：检测到图片/PDF 时，Gateway 会**临时切换**到视觉 Provider，用精简 system prompt、无工具、无历史做一次独立调用（60s 超时），回答写回主存储后恢复原 Provider；
- `tts` / `stt`：配置结构已存在（`speech` / `stt` 字段），代码侧主要是配置与工厂预留；
- `embedding`：记忆检索使用，未配置时降级 TF-IDF。

### 7.6 成本模型

`CostTracker` 内置价格表（每百万 token，USD），按模型名精确匹配，失败时按最长前缀匹配（处理日期后缀）。未知模型返回 0 且不告警。请求级重置，事件中记录本次差值。

---

## 8. 上下文与提示词工程

### 8.1 分层 System Prompt

```
┌ 静态层（8 个 section）────────────────────────────────────┐
│ INTRO / EXECUTION / ACTIONS / TOOLS / TODO / DECISION /   │
│ FILE_PATH / WORKDIR                                       │
├ 工具速查层 ───────────────────────────────────────────────┤
│ 根据实际注册工具动态生成，MCP 工具自动分组                 │
├ 扩展层（按任务类型注入）───────────────────────────────────┤
│ EXT_TASK / EXT_AGENT / EXT_MEMORY ...                     │
├ 动态层（每轮注入，不缓存）─────────────────────────────────┤
│ AGENT.md 记忆、长期记忆摘要、Git 状态、环境信息、安全边界、 │
│ 上传文件列表、实时 todo 状态                               │
└───────────────────────────────────────────────────────────┘
```

### 8.2 PromptLoader

`coordinatorPrompt.ts` 中的静态 section 可被用户覆盖。映射关系：

| 用户文件（`~/.hrids/agents/main/`） | 覆盖的 section |
|-------------------------------------|----------------|
| `IDENTITY.md` | INTRO |
| `SOUL.md` | EXECUTION + ACTIONS + FILE_PATH |
| `BOOTSTRAP.md` | TODO + EXT_TASK |
| `TOOLS.md` | TOOLS |
| `USER.md` | DECISION + OUTPUT + COREFERENCE |
| `AGENTS.md` | EXT_AGENT（始终加载） |
| `MEMORY.md` | EXT_MEMORY（始终加载） |
| `HEARTBEAT.md` | 预留 |

文件不存在时回退到代码默认值，因此"零配置可运行、可深度定制"。

### 8.3 ContextBuilder

`buildSystemContext(basePrompt, cwd, sessionId)` 追加：

1. **项目记忆**：`{cwd}/AGENT.md` → `{cwd}/.hrids/AGENT.md` → `~/.hrids/AGENT.md`（30s LRU 缓存）；
2. **长期记忆**：`MemoryStack.wakeUp()` 摘要（会话级或全局）；
3. **环境信息**：OS、时间、家目录、用户名、当前 cwd；Windows 额外注入命令使用指南（cmd.exe/PowerShell 调用方式）；
4. **Python venv 检测**：已激活 / 已存在未激活 / 不存在；
5. **安全边界**：工作目录约束、禁止系统目录与关机命令、长任务超时建议；
6. **Git 状态**：分支、工作区变更、最近 5 次提交（5s 缓存，按 cwd 分桶）；
7. **上传附件列表**：提示可用 `@文件名` 引用。

### 8.4 实时 todo 注入

引擎每轮把 `activeTodoSnapshot` 渲染为 system prompt 追加段：进度、进行中任务、背景、依赖、验收标准，并给出**明确的完成调用指令**（含 `confirmations` 数组）。这是"任务系统驱动执行"的核心机制：LLM 不需要记住进度，状态由系统每轮注入。

### 8.5 任务分类

`classifyTask(message)` 用于选择扩展提示块（如是否注入多智能体/记忆说明），降低无关 token 占用。具体分类词表在 `coordinatorPrompt.ts` 中。

### 8.6 Token 预算策略

- 系统提示分层缓存：静态层与工具层可复用，动态层每轮重建；
- 历史裁剪优先保护最近消息与图片；
- 压缩三级阈值，避免一次性丢弃全部上下文；
- 摘要模板强制保留文件路径、命令、错误信息等"不显式保留就会丢失"的细节。

---

## 9. 会话、工作目录与隔离

### 9.1 会话生命周期（Gateway）

```
POST /sessions
  → SessionManager.createSession()
      ├─ 校验 maxSessions（默认 20）
      ├─ 解析 model / provider / apiKey / permissionMode / cwd / resume
      ├─ createProvider 或 createProviderFromConfig（fallback 链）
      ├─ new PermissionManager(mode, onAsk=WS 广播+等待回复)
      ├─ loadMcpTools（按 sessionId 连接池）
      ├─ tools = ALL_TOOLS + agent + mcpTools
      ├─ buildSystemContext(getCoordinatorSystemPrompt(...), cwd, sessionId)
      ├─ new ToolRegistry().registerAll(tools)
      ├─ new QueryEngine({...}, store)
      ├─ 注册 onBeforeCompact（归档）、todos/ask/decision/reset 回调
      └─ 启动空闲计时器（默认 30 分钟）
  → 返回 { session_id, ws_url }

WS /sessions/:id/stream
  → ready → subscribe（回放最近 200 条事件）
  → message / abort / permission_reply / set_cwd / set_permission_mode / ...
  → SessionManager.handleClientMessage()
  → runMessage() → runWithCwd → runWithSession → _runMessageInContext()
  → engine.run() 事件 → broadcast → 前端

DELETE /sessions/:id
  → abort、拒绝待处理权限、断开 MCP、清理 TeamManager/记忆实例、移除订阅
```

### 9.2 AsyncLocalStorage 上下文

```ts
// core/cwd.ts
runWithCwd(cwd, fn)      // 会话工作目录隔离
getGlobalCwd()           // 工具层读取

// core/sessionContext.ts
runWithSession(sessionId, fn)
getCurrentSessionId()    // 工具层读取（CLI 返回 undefined）
```

这解决了"同一进程内多个会话并发，工具必须知道自己在哪个目录/会话"的问题，避免把 cwd 作为参数穿透整个调用链。CLI 单会话模式使用模块级 fallback cwd。

### 9.3 目录布局

```
~/.hrids/
├── config.yaml                 # 主配置
├── mcp.json                    # MCP 服务器（兼容 Claude Desktop）
├── permission-rules.json       # 权限规则
├── crons.json                  # 定时任务
├── im-platforms.json           # IM 平台配置
├── im-sessions.json            # IM 会话 → agent session 映射
├── .jwt-secret                 # JWT 密钥（登录模式自动生成）
├── AGENT.md                    # 用户级全局记忆
├── work/                       # 默认工作目录；会话级 work/<时间戳>-<id>/
├── sessions/<sessionId>/
│   ├── messages.jsonl
│   ├── events.jsonl
│   ├── events.<ts>.archive.jsonl
│   ├── meta.json
│   ├── tasks/todos.json
│   └── uploads/
├── agents/<agent>/memory/
│   ├── facts.jsonl / preferences.jsonl / decisions.jsonl
│   └── index.db                # sqlite-vec + triples
├── skills/<name>/SKILL.md
└── logs/
    ├── audit.log
    └── agent.log
```

旧目录 `~/.hrids-agent` 会在模块加载时自动迁移到 `~/.hrids`。

### 9.4 多会话并发

- 每会话独立 `QueryEngine`、`PermissionManager`、MCP 连接、TeamManager、记忆实例；
- cwd 与 sessionId 通过 ALS 隔离；
- 记忆回调、todo 回调、ask/decision 回调均按 `sessionId` 注册/注销，避免串流；
- 全局单例（技能注册表、embedding provider、audit 写入）为只读或线程安全设计；
- 风险：`setTodosUpdatedCallback` 等使用按 sessionId 的注册表，需保证 `destroySession` 全部清理（代码已覆盖）。

---

## 10. 多智能体协调

### 10.1 角色与关系

```
主智能体（QueryEngine）
   │  agent / agent_spawn
   ▼
TeamManager（每会话一个）
   │
   ├─ AgentPool ── 子智能体 QueryEngine 实例（共享 Provider，独立 cwd/sessionContext）
   │     └─ Semaphore（默认最大并发 5，获取超时 5 分钟）
   └─ MessageBus ── 智能体间消息投递
```

### 10.2 AgentPool

- 任务状态机：`pending → running → completed | failed`；
- 使用 Promise 通知器替代轮询（`taskResolvers`）；
- 子智能体工具过滤：
  - 剔除交互类（`ask_user`、`request_decision`）；
  - 剔除嵌套智能体类（`agent*`）；
  - 剔除团队类（`team_*`、`send_message`、`receive_message`）；
  - 剔除调度类（`schedule_cron`）；
  - 支持配置 `toolPermissions.defaultDenyList` 与显式 `allowedTools`。
- 子智能体限制：`subagent=true` → 有限轮次、更短工具超时、不继承"craft 无限轮次"。

### 10.3 TeamManager / MessageBus

- `TeamManager.initForSession(sessionId, provider, tools, permissions)` 在 Gateway 创建会话时初始化；
- `MessageBus` 提供定向/广播消息，供 `send_message` / `receive_message` 工具使用；
- Agent Profile 从 `config.multiAgent.profiles`、`~/.hrids/agents/`、`~/.hrids/specialists/` 加载，可为不同角色指定模型与提示词。

### 10.4 设计取舍

- **子智能体共享 Provider 实例**：节省连接与配置解析，但 Fallback 位置也共享，一个子智能体失败可能影响后续调用起点。
- **阻塞式 `agent` 工具**：便于主循环等待结果；并行场景使用 `agent_spawn` + `agent_wait`。
- **Gateway 仅注册 `agent`**：`agent_spawn/wait/cancel/list` 只在 CLI `main.ts` 注册，Gateway 侧多智能体能力不对称（见风险 R-9）。

---

## 11. 长期记忆系统

### 11.1 分层模型

| 层 | 名称 | 内容 | 注入方式 |
|----|------|------|---------|
| L0 | Identity | 固定身份与行为约束 | PromptLoader（IDENTITY.md） |
| L1 | Summary | 核心摘要（按重要性排序） | `MemoryStack.wakeUp()` → ContextBuilder |
| L2 | On-demand | 按类型/代理检索 | `memory_recall` 工具 |
| L3 | Search | 向量/文本语义检索 | `memory_search` 工具 |

### 11.2 存储

- 按代理隔离：`~/.hrids/agents/<agent>/memory/`；
- 数据：三个 JSONL 桶（`facts` / `preferences` / `decisions`），`milestone`/`problem` 归入 `facts`；
- 索引：`index.db`
  - `memories(rowid, id)`：向量后端 rowid 映射（内容仍以 JSONL 为准）；
  - `triples`：知识图谱（subject / predicate / object / valid_from / valid_to / confidence / source_mem）；
  - `vec_config`：向量维度等；
- WAL 模式 + 外键。

### 11.3 向量与 Embedding

- `embedding.ts` 支持 OpenAI 兼容 / 阿里云 / Ollama / TF-IDF 兜底；
- `vectorStore.ts` 支持 `sqlite`（sqlite-vec）、`pgvector`、`seekdb`；
- 维度首次确定后持久化到 `vec_config`，避免混用；
- 检索不可用/未配置时降级 TF-IDF，保证功能可用。

### 11.4 知识图谱

`addFact` / `invalidateFact` / `queryEntity` 支持带时间有效期的三元组（"as of" 查询），用于事实演化（例如某项目在某个时间段使用某技术栈）。

### 11.5 写入管线与提炼

- `extractor.ts`：从对话中抽取候选记忆（事实、偏好、决策、里程碑、问题）；
- `pipeline.ts`：去重、合并、分层写入，可选 LLM 压缩（`agent.memoryCondense`，默认关闭以省费用）；
- `postRunHooks.autoExtractMemories()`：会话结束后后台静默执行，per-session 并发锁；
- `autoDistillSkill()`：工具调用 ≥ 5 次时让 LLM 判断是否值得沉淀为 Skill（`agent.autoDistillSkill`，默认关闭）。

### 11.6 会话隔离

- CLI：全局 `getMemoryStack()`；
- Gateway：`getMemoryStackForSession(sessionId)`，`destroySession` 时释放 SQLite 连接。

---

## 12. Skills、定时任务与媒体处理

### 12.1 Skills

- 两种来源：内置（`skills/bundled`，代码注册）与文件系统（`~/.hrids/skills/<name>/SKILL.md`，可扩展项目级目录）；
- Frontmatter：`description`、`when-to-use`、`argument-hint`、`allowed-tools`、`user-invocable`；
- 正文支持：
  - `#[[file:relative_path]]` 文件内联（带目录穿越防护）；
  - `{{args}}` 占位符替换，否则末尾追加"用户补充说明"；
- 工具：`skill`（执行）、`skill_list`、`skill_save`；
- SkillHub：搜索、安装、推荐、配置、列表；安装/卸载/升级已从默认工具集移除以控制工具列表规模，可通过代码或命令行调用；
- 自动沉淀：见 §11.5。

### 12.2 定时任务

- 存储 `~/.hrids/crons.json`，原子写入，读-改-写用内存互斥锁串行化；
- 字段：表达式、描述、任务 prompt、启用、一次性、生效起止日期、归属 `sessionId`；
- 自研 5 字段 cron 解析（固定值/步进/范围/列表/具体日期）；
- 进程启动时 `restoreScheduledJobs()` 恢复；
- 触发路径：
  - CLI：注入消息给当前引擎；
  - Gateway：按 `sessionId` 路由到 `SessionManager.runMessage(..., cronJob)`，事件标记 `trigger: 'cron'`，并可回推 IM（`PlatformManager.sendCronToIM`）。
- 与任务系统的协作：cron 注入的消息带 `[定时任务触发]` 前缀，提示词要求确认类回复直接文字输出。

### 12.3 媒体处理

- 语法：`@path`、`@https://...`；
- 图片：sharp 压缩到最长边 ≤ 1568、JPEG 质量 85；超过 5MB 强制压缩；LRU 50 条缓存；URL 15s 超时；
- PDF：不压缩，作为 document/image block 直接交给支持 PDF 的模型；
- 失败：不阻断消息，追加 `[媒体加载失败]` 文本；
- 视觉路由：Gateway 检测到视觉附件时临时切换视觉 Provider，做一次无工具、无历史的精简调用（60s 超时），回答写回主存储。

---

## 13. Gateway 服务

### 13.1 组件

```
createGateway(config)
 ├─ Express 5 应用（json 50MB、CORS、鉴权中间件）
 ├─ HTTP Server
 ├─ WebSocketServer（noServer 模式，/sessions/:id/stream 升级）
 ├─ SessionManager（会话表、广播、权限、空闲回收）
 └─ PlatformManager（IM 适配器）
```

### 13.2 REST API 分组

| 分组 | 端点 |
|------|------|
| 认证/健康 | `POST /api/login`、`GET /health` |
| 会话 | `GET/POST /sessions`、`GET /sessions/history`、`GET/DELETE /sessions/:id` |
| 消息 | `GET /sessions/:id/messages`、`GET /sessions/:id/history-segments[/:file/messages]` |
| 任务 | `GET /todos`、`GET /sessions/:id/todos` |
| 文件 | `GET /sessions/:id/files`、`GET/PUT /sessions/:id/file-content`、`GET /sessions/:id/file-preview`、`GET /sessions/:id/git-file`、`POST /sessions/:id/upload`、`GET /sessions/:id/image` |
| 配置 | `GET/PUT /config`、`GET /config/models`、`GET/PUT /config/zhile-session`、`GET/PUT /api/config-file` |
| 定时 | `GET/POST /crons`、`PUT /crons/:id/toggle`、`DELETE /crons/:id` |
| MCP | `GET/PUT /mcp`、`POST/DELETE /mcp/:name`、`GET /mcp/config-path` |
| Skills | `GET /skills`、`PUT /skills/:name/toggle`、`GET /skills/market/search`、`POST /skills/market/install`、`DELETE /skills/market/uninstall/:slug` |
| IM | `GET /im/platforms`、`GET/PUT /im/platforms/config`、`POST/DELETE /im/platforms/:platform`、`POST .../restart`、`GET /im/status`、`POST /im/platforms/weixin/login`、`GET .../login/status` |
| 运维 | `GET /api/logs`、`GET /api/usage` |
| 静态 | `web/dist` 托管 + SPA fallback |

### 13.3 WebSocket 协议

**连接**：`ws://host/sessions/:id/stream`，token 可通过 `Sec-WebSocket-Protocol` 或 `?token=` 传递；建连后先发 `ready`，再订阅并回放最近 200 条运行时事件。

**客户端 → 服务端**：

| type | 载荷 | 语义 |
|------|------|------|
| `message` | `content`, `attachments[]` | 发送用户消息（可为 `[{type:'text'}, {type:'image'}]`） |
| `resume` | `content?` | 中断后续跑，默认注入"请继续…" |
| `abort` | — | 中止当前任务 |
| `permission_reply` | `key`, `granted`, `session?`, `permanent?`, `ruleContent?` | 权限答复；会话级/永久规则持久化 |
| `user_reply` | `answer` | 回答 `ask_user` |
| `decision_reply` | `answer` | 回答 `request_decision` |
| `todo_reset_reply` | `answer` | 回答 todo 重置确认 |
| `set_cwd` | `cwd` | 切换会话工作目录（校验存在且为目录） |
| `set_permission_mode` | `mode` | 运行时切换 ask/craft/plan |
| `clear_history` | — | 清空会话历史 |

**服务端 → 客户端**（RuntimeEvent 超集）：

`ready`、`request_start`、`text_delta`、`thinking_delta`、`tool_start`、`tool_log`、`tool_end`、`permission_request`、`permission_denied`、`usage`、`todos_updated`、`ask_user`、`decision_request`、`todo_reset_request`、`compact_start`、`compact_done`、`model_switched`、`cron_trigger`、`turn_limit`、`budget_exceeded`、`continuation_needed`、`interrupted`、`error`、`done`。

**回放机制**：`replayBuffer` 只保留最近 200 条，新一轮开始时清空；用于刷新页面/断线重连后补齐当前轮次输出，而非完整历史（历史通过 REST 获取）。

### 13.4 SessionManager

| 能力 | 实现 |
|------|------|
| 会话表 | `Map<sessionId, ManagedSession>`，含 `info/engine/provider/permissions/subscribers/idleTimer/pendingPermissions/replayBuffer/internalListeners` |
| 并发 | `status='busy'` 拒绝新消息；QueryEngine 内部另有 `running` 保护 |
| 权限询问 | 广播 `permission_request` → 5 分钟超时默认拒绝 → `permission_reply` resolve |
| 空闲回收 | 默认 30 分钟无活动销毁；每个请求完成/收到消息时重置 |
| 广播 | 所有订阅 WS + `internalListeners`（供 cron/回调等内部调用者使用） |
| 内部续跑 | 达到轮次上限后以 `systemContinuation=true` 自动续跑（不广播 request_start） |
| 优雅关闭 | 等待进行中任务（默认 10s），停止 IM，终止 WS，`server.close()`，5s 兜底强制结束 |
| 清理 | 断开 MCP、注销 todos/ask/decision/reset 回调、销毁 TeamManager、释放记忆实例 |

### 13.5 IM 接入

**设计模式：能力声明驱动**。`BasePlatformAdapter` 声明：

- `supportsMessageEdit`：true → 先发占位消息，持续编辑追加（Telegram）；false → 等待完整输出一次性发送（微信、Webhook 同步模式）；
- `supportsKeepTyping`：true → agent 运行期间持续续发 typing。

`PlatformManager` 统一处理：

1. 消息合并窗口：图片到达后 4s 内若有文字则合并处理；
2. 处理锁：同一 IM 会话串行，处理中新消息只保留最新一条排队；
3. 流式缓冲：每 1.5s 编辑一次，规避平台限流；
4. 会话映射：`im:{platform}:{chatType}:{chatId}[:{userId}]` → agent sessionId，持久化到 `im-sessions.json`；
5. cron 推送：`setCronIMCallback` 将定时任务提醒推回 IM。

已实现平台：Telegram（长轮询 + 编辑流式）、微信（含扫码登录流程）、通用 Webhook。

### 13.6 Gateway 安全

| 控制 | 实现 |
|------|------|
| 认证模式 | 配置 `users` → JWT 登录；配置 `token` → 静态 Bearer；都未配置 → 无鉴权 |
| 密码 | scrypt（`scrypt:salt:hash`），兼容明文迁移；`timingSafeEqual` 比较 |
| JWT 密钥 | 优先配置 > `~/.hrids/.jwt-secret` > 生成并持久化（重启不失效） |
| 限流 | 内存令牌桶，按 IP，默认 60s 窗口 |
| 消息大小 | WS 单条 1MB，HTTP JSON 50MB |
| 错误脱敏 | `safeClientError()` 去除路径；`sanitizeHtml()` 清洗 Word 预览 HTML |
| 路径 | `set_cwd` 校验空字节、存在性、目录类型；文件 API 做路径边界检查 |
| 默认监听 | `127.0.0.1:3282` |

---

## 14. 前端设计

### 14.1 Web（Gateway 内置）

- 技术栈：React 18 + Vite 6 + Tailwind 3 + Zustand 5 + react-markdown + syntax-highlighter；
- 目录：
  - `components/chat`：消息列表、AgentTurn、工具卡片、输入栏；
  - `components/layout`：导航、右栏、状态栏；
  - `components/modals`：权限、AskUser、Decision、新建会话、微信连接；
  - `components/pages`：Chat / Settings / Model / Connect / Skills / Automation / Zhile；
  - `components/panel`：文件树、文件内容、Todo 产物；
  - `store/`：connection / message / session / todo / automation / fileTree / theme / i18n；
- 通信：
  - `lib/gateway.ts`：`apiFetch` 统一拼接 baseURL、注入 Bearer、120s 超时；
  - `lib/wsClient.ts`：指数退避重连 1s→2s→4s→8s→16s，断线消息入队，重连后自动发送；`403/401` 触发重新登录回调；
- 状态流：WS 事件 → `messageStore` 增量更新 → 组件渲染；历史通过 REST 拉取；工具卡片与 Todo 面板通过事件与轮询同步。

### 14.2 Tauri 桌面端（独立工程）

`hrids-agent-ui/` 是另一个轻量客户端：React 19 + Tauri 2 + Zustand，包含 Chat、Settings、Sidebar、工具调用面板。`tauri.conf.json` 允许 `127.0.0.1` 的远程 IPC 访问，定位为本地 Gateway 的桌面壳。它与 `web/` **功能重叠但代码独立**，需明确长期归属（见风险 R-8）。

### 14.3 关键交互

| 交互 | 链路 |
|------|------|
| 流式输出 | `text_delta` 增量追加，`tool_start/tool_end` 生成工具卡片 |
| 权限确认 | `permission_request` → 弹窗 → `permission_reply`（会话/永久） |
| 智能体提问 | `ask_user` / `decision_request` → 弹窗 → `user_reply` / `decision_reply` |
| Todo | `todos_updated` 全量推送 + `GET /sessions/:id/todos` |
| 文件浏览 | 文件树 REST + 文件内容/预览/编辑接口 |
| 断线恢复 | WS 重连 + 回放缓冲区 + REST 历史 |

---

## 15. 配置与数据目录

### 15.1 配置优先级

```
CLI 参数 > 会话创建参数（model/provider/apiKey/baseUrl/cwd/permissionMode）
        > ~/.hrids/config.yaml > 代码默认值
```

### 15.2 `config.yaml` 结构

| 字段 | 作用 |
|------|------|
| `llm.fallbacks[]` | 主模型多平台故障转移链（provider / apiKey / models） |
| `vision` / `tts` / `stt` | 视觉、语音合成、语音识别模型配置 |
| `embedding` | 向量模型与维度 |
| `vectorStore` | `sqlite` / `pgvector` / `seekdb` |
| `agent` | 模型、权限模式、maxTokens、maxTurns、maxBudgetUsd、cwd、memoryCondense、autoDistillSkill、autoCompactThreshold、会话清理策略 |
| `commandSafety` | 危险命令分级与自定义正则 |
| `networkPolicy` | web 工具域名白/黑名单 |
| `gateway` | 端口、host、token、users |
| `logging` | 级别、主题 |
| `skillHub` | 市场地址与下载模板 |
| `customProviders[]` | 任意 OpenAI/Anthropic 兼容端点 |
| `mcpServers` | MCP 服务器（或独立 `mcp.json`） |
| `multiAgent.profiles` | 角色模板 |
| `toolPermissions.defaultDenyList` | 子智能体工具黑名单 |

配置读写：YAML 优先、JSON 降级；写入原子化；`/config` 与 `/api/config-file` 支持 UI 修改。

### 15.3 配置目录迁移

模块加载时若存在 `~/.hrids-agent` 且不存在 `~/.hrids`，自动 rename 迁移；失败则继续使用旧目录并输出提示。

---

## 16. 安全设计

### 16.1 威胁模型（简化）

| 威胁 | 入口 | 现有控制 |
|------|------|---------|
| 未授权远程访问 | Gateway HTTP/WS | 默认 127.0.0.1；JWT/Token；限流 |
| 恶意工具调用 | LLM 输出 | 三级权限、硬拦截、Zod 校验、命令安全、网络策略 |
| 路径穿越 | 文件工具 / API | 路径规范化、前缀校验、空字节拦截、Skill include 防穿越 |
| 提示注入 | Web/MCP/文件内容 | 外部内容隔离器、随机边界、注入警告 |
| 敏感信息泄漏 | 错误响应 / 日志 | 错误脱敏；日志不记录 API Key（但仍需检查配置样例） |
| 并发写损坏 | 多会话 / 多工具 | 原子写、内存锁、文件租约 |
| 供应链 | SkillHub 安装 | 来源 URL 模板、安装后文件落盘；建议增加签名/哈希校验 |

### 16.2 控制措施矩阵

| 层 | 措施 |
|----|------|
| 网络 | host 默认本地、CORS 可配、TLS 由反向代理承担（应用本身不终止 TLS） |
| 认证 | JWT（scrypt 密码、持久密钥）/ 静态 Token / 无鉴权（显式配置才启用） |
| 授权 | ask/craft/plan + alwaysAllow/Deny/Ask + 路径白黑名单 + planSafe |
| 执行 | CommandSafety + NetworkPolicy + 超时 + abort + StormBreaker |
| 数据 | 原子写、schema marker、损坏行跳过、压缩前归档 |
| 审计 | `audit.log` 50MB 轮转 + `events.jsonl` 全生命周期 |
| 提示 | 系统提示中的安全边界、外部内容注入警告、反幻觉规则 |

### 16.3 安全相关实现注意点

- JWT 密钥文件权限未显式收紧（建议 `0600`）；
- WS Token 允许 query 参数，可能进入代理/访问日志（建议仅用 `Sec-WebSocket-Protocol`）；
- `config.example.yaml` 中包含真实形态的 `apiKey` 示例值，应替换为占位符并轮换已暴露密钥（见风险 R-5）；
- `safeClientError()` 只处理路径，未处理其他潜在敏感串；
- SkillHub 安装缺乏内容审计/签名。

---

## 17. 可观测性与运维

### 17.1 日志

- `logger.ts`：按组件 `child({component})` 的结构化日志，级别来自配置；
- `modelLog`：记录 LLM 流式 chunk、assistant 落盘、turn 摘要，便于排查模型行为；
- 日志文件：`~/.hrids/logs/agent.log`（`/api/logs` 读取尾部 5MB，支持 level 过滤）；
- 审计文件：`~/.hrids/logs/audit.log`（50MB 轮转保留 `.old`）。

### 17.2 指标与用量

- `GET /api/usage` 从日志聚合按日期的 input/output tokens、费用、调用次数；
- 引擎事件 `request_ended` 包含 turns、toolCalls、duration、tokens、cost；
- `CostTracker` 提供请求级与累计成本。

### 17.3 健康检查与关闭

- `GET /health` 返回进程状态、uptime、会话数等；
- Gateway 优雅关闭：停止 IM → 等待任务（10s）→ 终止 WS → 关闭 HTTP（5s 兜底）；
- 空闲会话自动回收（30 分钟），最大会话数 20（可配）。

### 17.4 运维注意

- Docker 镜像默认入口 `dist/cli/index.js`，端口 `3282`；compose 已映射 `3282:3282` 并通过 `HRIDS_CONFIG_DIR=/app/data` 持久化配置、会话、记忆与日志。
- compose 挂载 `hrids-data:/app/data` 并设置 `HRIDS_DATA_DIR`，但当前 `getConfigDir()` 固定为 `~/.hrids`，该卷实际未被使用；容器内配置目录在 `$HOME/.hrids`。

---

## 18. 典型端到端流程

### 18.1 CLI 一次对话

```
用户输入
 → Ink PromptInput 捕获
 → runChatCommand 的 onSubmit
 → engine.run(text)
   → 媒体预处理 → 写 user 消息/事件
   → systemPrompt（静态 + 工具 + 扩展 + ContextBuilder 动态）
   → Provider.stream（Fallback 链）
   → 流式事件 → Ink 组件增量渲染
   → tool_call → ToolExecutor（权限 → 执行 → 落盘）
   → 工具结果回传 → 下一轮
 → 无工具调用 + 心跳判定 → done
 → 后台：autoExtractMemories / autoDistillSkill
```

### 18.2 Gateway + Web 一次对话

```
Web 输入
 → WsClient.send({type:'message'})
 → Server ws.on('message') → SessionManager.handleClientMessage
 → runMessage → runWithCwd/runWithSession → _runMessageInContext
 → 视觉检测/媒体提取 → engine.run()
 → engine 事件 → EventBridge.runtimeBuffer → drain → yield
 → SessionManager 转换为 ClientMessage → broadcast 到所有订阅 WS
 → messageStore 更新 → UI 渲染
 → done → status='ready'，重置空闲计时
```

### 18.3 IM 一次对话

```
Telegram/微信 Webhook/轮询
 → Adapter.handleInbound
 → PlatformManager.processMessage
   → 会话映射/创建 agent session
   → 流式缓冲（可编辑平台）
   → SessionManager.runMessageWithCallback
 → 文本/工具事件累积
   → 每 1.5s 编辑消息（或完成后一次性发送）
 → done → typing 停止
```

### 18.4 定时任务触发

```
node-cron tick
 → ScheduleCronTool 恢复的 Job 回调
 → 取 sessionId（归属会话）
 → SessionManager.sendCronReminder / runMessage(cronJob)
 → engine.run('[定时任务触发] ...')
 → 事件标记 trigger='cron'，前端显示 cron 标记
 → 结果可经 PlatformManager.sendCronToIM 回推 IM
```

---

## 19. 扩展指南

### 19.1 新增工具

1. 在 `src/tools/` 新建文件，使用 `buildTool({...})` 定义 `name/description/inputSchema/execute`；
2. 按需声明 `readonly`、`isDestructive`、`planSafe`、`stormExempt`、`capabilities`；
3. 如需细粒度权限，实现 `getRuleContent` / `getFilePath` / `checkPermission`；
4. 在 `src/tools/index.ts` 的 `ALL_TOOLS` 注册（或按类别加入 batch registrar）；
5. 若工具需要会话上下文，使用 `getCurrentSessionId()` / `getGlobalCwd()`；
6. 为工具补充单元测试（`tests/unit/`）。

### 19.2 新增 Provider

- 简单方式：在 `config.yaml` 的 `customProviders` 中声明 `name/baseUrl/transport/apiKeyEnvVar/modelPrefixes/models`；
- 内置方式：在 `src/core/providers/builtin/` 添加 YAML（id、transport、baseUrl、模型清单），并在 `_aliases.yaml` 加别名。

### 19.3 新增 Skill

- 目录：`~/.hrids/skills/<name>/SKILL.md`；
- Frontmatter + Markdown 步骤；可用 `#[[file:...]]` 内联脚本模板、`{{args}}` 接收参数；
- 可选 `allowed-tools` 限制工具集。

### 19.4 新增 IM 平台

1. 继承 `BasePlatformAdapter`；
2. 实现 `connect` / `disconnect` / `sendText`（内部调用 `formatOutbound`）；
3. 按需覆盖 `capabilities`（是否支持编辑、持续 typing）、`editMessage`、`keepTyping`；
4. 在 `PlatformManager.startPlatform()` 注册；
5. 无需修改 `PlatformManager` 的消息处理骨架。

### 19.5 新增事件 / 前端页面

- 事件：在 `KernelEvent.ts` 增加类型 + 工厂 → 在 `EventBridge` 增加方法 → 需要 UI 时同时在 `RuntimeEvent.ts` 增加运行时类型 → 在 `SessionManager.toClientMessage` 与前端 `types.ts` 增加映射。
- 页面：在 `web/src/components/pages/` 新建，接入 `store/` 与 `lib/gateway.ts`。

### 19.6 新增 REST 接口

- 在 `gateway/server.ts` 的鉴权中间件之后注册路由；
- 使用 `getConfigDir()` 定位数据、原子写；
- 错误统一经 `safeClientError()` 返回。

---

## 20. 构建、测试与发布

### 20.1 常用命令

```bash
npm run dev              # tsx 启动新 CLI（src/cli/index.ts）
npm run dev:craft        # craft 模式
npm run gateway          # 构建 web 后启动 Gateway
npm run build            # 构建 web + tsc（输出 dist/）
npm run build:core       # 仅 tsc
npm start                # node dist/cli/index.js
npm test                 # vitest --run
npm run test:coverage    # 覆盖率
npm run lint             # eslint
```

### 20.2 测试

- 28 个单元测试文件，覆盖 Config、ConversationStore、QueryEngine、Provider Fallback、PermissionManager、projections、工具（Bash/File/Glob/Grep/Todo/ScheduleCron）、路径安全、retry、schema/flatten 等；
- 使用 `fast-check` 做属性测试；
- CI：lint → web install/lint → build → test + coverage 上传。

### 20.3 发布

- npm 发布入口 `bin/hrids-agent.mjs` → `dist/cli/index.js`；
- Docker 多阶段构建（Node 20 alpine），非 root 用户，生产依赖 only；
- GitHub Actions：`ci.yml`、`docker-publish.yml`、`npm-release.yml`、`labeler.yml`、`stale.yml`。

---

## 21. 架构评估与演进建议

### 21.1 优势

1. **引擎收敛**：所有交互形态复用同一 `QueryEngine`，行为一致，测试集中。
2. **双存储务实**：`messages.jsonl` 直接作为 LLM 视图，避免"事件回放重建上下文"的复杂投影；`events.jsonl` 承担审计，职责清晰。
3. **权限防御纵深**：工具硬拦截 → 策略引擎 → 会话批准 → 持久化规则 → 路径/内容规则 → plan 模式兜底，层次完整。
4. **故障转移完整**：同平台多模型重试 + 跨平台切换 + 空响应处理 + 手动选模，生产可用度高。
5. **会话隔离到位**：`AsyncLocalStorage` + 每会话资源实例，Gateway 多用户并发的基础扎实。
6. **降级设计成熟**：记忆、向量、技能、MCP、视觉均可失败而不阻断主流程。
7. **工程规范**：原子写、schema marker、损坏行容错、审计轮转、优雅关闭。

### 21.2 风险与技术债

> **2026-12-01 更新（地基工程）**：R-1（ESM require）、R-2（事件 schema）、R-3（ToolScheduler）、R-4（落盘顺序）、R-5（示例密钥）、R-7（Docker）、R-12（压缩边界）等已修复并补充回归测试；R-6/R-8/R-9 仍待处理。最新状态见 [defect-triage.md](./defect-triage.md) 与 [known-issues.md](./known-issues.md)。

| 编号 | 严重度 | 位置 | 问题 | 影响 | 建议 |
|------|--------|------|------|------|------|
| R-1 | 高 | `ToolExecutor.ts:293`、`SessionManager.ts:936/942`、`server.ts:1698/1737` | ESM 项目中使用裸 `require()` | `ToolExecutor` 中 todo 快照刷新被 try/catch 静默吞掉；`set_cwd` 与 `/api/logs`、`/api/usage` 会抛 `ReferenceError`（前者导致 WS 处理器异常，后者返回 500） | 改为顶部静态 `import`，或统一使用 `createRequire(import.meta.url)` |
| R-2 | 高 | `ConversationStore.ts` vs `KernelEvent.ts` | 两套同名事件类型与工厂并存，字段不一致；`SessionStore.loadSessionEvents()` 返回类型与落盘 schema 不符 | 维护者易误用旧工厂；事件消费方按错误类型解析 | 删除旧 `ConversationEvent` 与重复工厂，统一 `KernelEvent` |
| R-3 | 中高 | `core/ToolScheduler.ts` | `partitionToolCalls()` 无调用方，引擎无条件并发执行所有工具 | `parallelSafe` 契约失效；并发写文件/Shell 可能产生竞态 | 在 `QueryEngine` 中接入分区器：并行批次 `Promise.all`，串行批次顺序 await |
| R-4 | 中 | `QueryEngine.run()` 工具结果写入时序 | 工具结果在异步回调中即时 `appendMessage(role='tool')`，而 assistant 消息在流结束后写入 | 极快工具可能导致 `tool` 消息先于 `assistant(tool_calls)` 落盘，下一次投影时消息顺序不符合 LLM API 要求 | 在写入工具结果前确保 assistant 消息已落盘，或写入时统一排序/归并 |
| R-5 | 高（安全） | `config.example.yaml` | 示例文件包含真实形态的 `apiKey` | 密钥泄漏、被滥用计费 | 替换为占位符；轮换已暴露密钥；从 git 历史清理 |
| R-6 | 中 | `package.json` / `cli/index.ts` / `README.md` / `bin` | 版本号已统一为 1.0.0；bin/start/Docker 入口已统一为 `dist/cli/index.js`，`src/main.ts` 保留为 legacy | 发布产物行为已对齐 | 可删除未使用的 legacy 入口 |
| R-7 | 中 | `Dockerfile` / `docker-compose.yml` | `EXPOSE 3000`、映射 3000，但 Gateway 默认 3282；`HRIDS_DATA_DIR` 与 `/app/data` 卷未被 `getConfigDir()` 使用 | 容器启动后端口不通；数据未持久化到声明卷 | 统一端口为 3282 或配置 gateway.port=3000；让 `getConfigDir()` 支持 `HRIDS_CONFIG_DIR` 环境变量 |
| R-8 | 中 | `web/` 与 `hrids-agent-ui/` | 两套前端功能重叠、技术栈不同（React 18 vs 19、Tailwind 3 vs 4） | 维护成本翻倍、体验不一致 | 明确主客户端；或将 Tauri 壳复用 `web/` 构建产物 |
| R-9 | 低中 | `SessionManager.createSession()` | Gateway 只注册 `agent`，CLI 注册 `agent/agent_spawn/agent_wait/agent_cancel/agent_list` | Gateway 用户无法使用非阻塞并行子智能体 | 统一工具注册清单，按模式裁剪而非按入口裁剪 |
| R-10 | 低 | `CostTracker` | 未知模型费用返回 0 且不告警 | 新模型成本统计失真 | 未知模型时记录 warn 或按可配置默认价 |
| R-11 | 低 | `isIntentDeclaration()` | 硬编码中文意图正则 | 英文用户可能被反复"继续"提示或漏判 | 改为语言无关的行为检测（如"无工具调用且无交付物"），或按语言配置 |
| R-12 | 低 | `QueryEngine.compactHistoryPartial()` | 按消息条数切分，可能在 `assistant(tool_calls)` 与 `tool` 结果之间切断 | 压缩后可能出现孤立 tool 消息，触发 API 错误 | 按"对话轮次/工具调用组"边界切分 |
| R-13 | 低 | `CLAUDE.md` | 仍描述 `src/modes/` 目录（实际不存在），模式由 `cli/commands` 实现 | 新成员被误导 | 更新文档 |
| R-14 | 低 | 全局单例 | 记忆栈、MCP 池、embedding provider 为进程级单例 | 多会话并发下的资源/配置串扰风险 | 保持按 sessionId 注册表，补测试覆盖销毁路径 |
| R-15 | 低 | 配置密钥 | `config.yaml` 明文存储 `apiKey` | 文件泄漏即密钥泄漏 | 支持环境变量/系统钥匙串引用（`apiKeyEnvVar` 已有基础） |

### 21.3 演进路线建议

**第一阶段（稳定性，1-2 周）**

1. 修复 ESM `require()`（R-1），补 `set_cwd` / logs 接口回归测试。
2. 接入 ToolScheduler 或明确删除（R-3），为文件写/Shell 增加串行约束。
3. 处理工具消息顺序竞态（R-4）：assistant 消息先落盘，再启动工具执行，或按 `tool_call_id` 归并。
4. 清理事件双类型（R-2），统一 `KernelEvent`。
5. 清理 `config.example.yaml` 密钥并轮换（R-5）。

**第二阶段（交付一致性，2-4 周）**

6. 统一入口与版本号（R-6），确定 `main.ts` 与 `cli/index.ts` 的去留。
7. 修复 Docker 端口与配置目录（R-7），增加容器健康检查真实探活。
8. 统一 Gateway/CLI 工具注册（R-9）。
9. 明确前端主客户端（R-8），Tauri 复用 web 产物。

**第三阶段（架构深化，1-2 月）**

10. 将 `server.ts`、`SessionManager.ts`、`SkillHubTool.ts`、`TodoTool.ts` 按路由/领域拆分，降低单文件复杂度。
11. 为事件增加版本迁移器（`hrids-events/v1 → v2`），避免 schema 演进破坏历史会话。
12. SkillHub 安装增加哈希/签名校验与来源白名单。
13. 增加端到端测试（Gateway + WS + 权限流程 + 压缩流程）。
14. 成本与用量从"日志聚合"升级为结构化指标（可选 Prometheus 端点）。

---

## 22. 附录

### 附录 A：术语表

| 术语 | 含义 |
|------|------|
| ChatMessage | 与 LLM API 对齐的消息结构（主存储单元） |
| KernelEvent | 持久化审计事件（`events.jsonl`） |
| RuntimeEvent | 面向 UI/客户端的瞬时事件（不落盘或与 Kernel 双写） |
| 投影（Projection） | 从 `ChatMessage[]` 派生展示视图或 LLM 视图 |
| Plan 模式 | 只读规划模式，写工具被拒绝 |
| Craft 模式 | 自主执行模式，写工具直接放行 |
| Storm Breaker | 重复工具调用风暴拦截器 |
| Auto-compact | 基于 token 阈值的上下文摘要压缩 |
| Workdir | 会话级工作目录（`~/.hrids/work/...`） |
| TeamManager | 每会话的多智能体协调器 |

### 附录 B：关键文件索引

| 关注点 | 文件 |
|--------|------|
| Agent 主循环 | `src/core/QueryEngine.ts` |
| 存储/投影 | `src/core/ConversationStore.ts`、`src/core/projections.ts` |
| 事件 | `src/core/KernelEvent.ts`、`src/core/EventBridge.ts`、`src/core/RuntimeEvent.ts` |
| 工具契约 | `src/core/Tool.ts`、`src/core/ToolRegistry.ts`、`src/core/ToolExecutor.ts` |
| 权限 | `src/core/PermissionManager.ts` |
| Provider | `src/core/providers/*` |
| 提示词 | `src/core/coordinator/coordinatorPrompt.ts`、`src/core/ContextBuilder.ts` |
| 会话 | `src/gateway/SessionManager.ts`、`src/core/SessionStore.ts` |
| Gateway | `src/gateway/server.ts` |
| IM | `src/gateway/im/*` |
| 记忆 | `src/memory/*` |
| 技能 | `src/skills/*`、`src/tools/Skill*.ts` |
| 调度 | `src/tools/ScheduleCronTool.ts` |
| 多智能体 | `src/core/coordinator/*` |
| 前端 | `web/src/*`、`hrids-agent-ui/src/*` |

### 附录 C：事件类型清单（KernelEvent）

`session_opened`、`request_started`、`request_ended`、`user_message`、`assistant_message`、`model_turn_started`、`model_turn_ended`、`tool_intent`、`tool_confirm`、`tool_dispatched`、`tool_progress`、`tool_result`、`effect_file_touched`、`effect_memory_written`、`policy_budget_warn`、`policy_budget_blocked`、`policy_storm_blocked`、`policy_plan_blocked`、`policy_turn_limit`、`session_compacted`、`recovery_max_output`、`capability_registered`、`capability_removed`、`hook_fired`、`model_escalated`、`error`。

### 附录 D：运行时模式与入口对照

| 模式 | 入口 | 说明 |
|------|------|------|
| 交互 TUI | `src/cli/commands/chat.ts`（`main.ts` 复用） | 默认 |
| 单次执行 | `src/cli/commands/run.ts` | `-p` / `run` |
| Server | `src/cli/commands/server.ts` | stdin NDJSON |
| Gateway | `src/cli/commands/gateway.ts` | Express + WS |
| 旧版单入口（legacy） | `src/main.ts` | 保留源码，不再被 bin/start/Docker 引用 |

---

*本文档基于代码静态阅读整理，描述的是"当前实现"而非"目标架构"。带"建议/推断"的段落属于演进意见，不代表现有代码行为。*
