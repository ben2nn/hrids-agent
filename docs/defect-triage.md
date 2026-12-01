# 缺陷复验与修复台账

> 更新日期：2026-12-01
> 范围：`docs/event-sourcing-defects.md` 的 P0/P1 条目、`docs/架构缺陷修复报告.md`、`docs/system-design.md` §21.2 的新发现项。
> 原则：**先复验、后修复**；每条"仍存在"必须有回归测试或明确排期。

## 状态说明

| 状态 | 含义 |
|------|------|
| ✅ 已修复 | 本轮已修改代码并提供回归测试 |
| 🟢 已存在但可接受 | 当前设计下不是缺陷，或已有其他机制兜底 |
| 🟡 仍存在（P1） | 已确认，但不阻塞地基验收，进入排期 |
| 🔵 待复验 | 本轮未完成代码级复验，不能直接照单修复 |
| ⚪ 误判 | 复验后确认原报告不成立 |

## 一、本轮已修复（含回归测试）

| 编号 | 问题 | 修复 | 回归测试 |
|------|------|------|---------|
| R-1 / BUG-（ESM） | ESM 中使用裸 `require()`：`ToolExecutor`、`SessionManager.set_cwd`、`/api/logs`、`/api/usage` | 改为静态 import；`set_cwd` 与日志接口恢复正常 | `tests/integration/gateway.test.ts`（set_cwd）、`tests/unit` 全量 |
| R-1b / 开发态 | `createRequire` + 相对 `.js` 路径在 tsx/vitest 下解析失败（`src/memory/*`、`SkillHubTool`、`logger`） | 改为静态 import `Config`；开发态与编译产物行为一致 | `tests/integration/memory-store.test.ts` |
| R-2 / RISK-4 | 双事件 schema：`ConversationEvent` 与 `KernelEvent` 并存，`loadSessionEvents/loadArchive` 类型不符 | 统一返回 `KernelEvent[]`；新增 `eventLogToMessages` 同时兼容新旧归档；JSONL 解析逐行容错 | `tests/unit/event-log-to-messages.test.ts`、`tests/integration/session-store.test.ts` |
| R-3 / BUG-（调度） | `ToolScheduler.partitionToolCalls` 无调用方，`parallelSafe` 契约失效 | 引擎按 `parallelSafe` 分批：并行批次并发、非安全工具串行 | `tests/unit/tool-scheduler.test.ts` |
| R-4 | 工具结果可能先于 `assistant(tool_calls)` 落盘 | 流结束后先写 assistant，再启动工具批次 | `tests/unit/query-engine-ordering.test.ts` |
| R-12 | 部分压缩按条数切分，可能产生孤立 tool 消息 | 压缩边界向前回退到 assistant | `tests/unit/compaction-boundary.test.ts` |
| R-5 | `config.example.yaml` 含真实形态 API Key | 全部替换为 `<YOUR_API_KEY>` / `<CHANGE_ME>` | 人工检查（本文件不记录密钥） |
| R-6（部分） | 版本号不一致：package 1.0.0 / CLI 0.2.0 / main 0.1.0 | CLI 与 main 统一为 1.0.0；README 徽章同步 | `npm run typecheck` |
| R-7 | Docker 端口 3000 vs Gateway 3282；`HRIDS_DATA_DIR` 未生效；静态目录不匹配 | `HRIDS_CONFIG_DIR` 支持；compose 端口/卷/健康检查修正；静态目录兼容 `dist/web` 与 `web/dist` | `npm run test:integration`（gateway 启动） |
| BUG-2 | prune 函数未被调用 | `streamOneTurn` 已串联 `pruneOldToolResults` + `applyToolResultBudget` + `pruneOldImageBlocks` | `tests/unit/projections.test.ts` |
| BUG-4 | 缺失 tool_result 时工具卡片默认 success | 投影层无结果时标记 `unknown` | `tests/unit/projections.test.ts` |
| BUG-5 | 图片预处理状态判断反转 | 当前顺序为"先预处理 → 再判断 hasImageBlocks" | 代码复验（`QueryEngine.run`） |
| BUG-6 | CostTracker 跨请求累积 | `run()` 每次请求开头 `costs.reset()` | `tests/unit/functional-bugs-verify.test.ts` |
| BUG-7 / BUG-8 | `clearHistory/setHistory` 未重置摘要与任务快照 | 两个方法均重置 `previousSummary` / `activeTodoSnapshot` | 代码复验（`QueryEngine`） |
| BUG-9 | 心跳标记污染前端展示 | 写入 assistant 前剥离 `HEARTBEAT_*` | 代码复验（`QueryEngine`） |
| BUG-14 | `ToolRegistry.dispatch()` 未调用 `checkPermission` | 执行前强制硬拦截 | `tests/unit/tool-registry-dispatch.test.ts` |
| BUG-18 | Profile 合并顺序与注释相反（全局覆盖项目） | 目录倒序应用，项目级最终胜出 | `tests/unit/profile-loader.test.ts` |
| BUG-24（server） | `server.ts` 使用 `execSync` 存在命令注入面 | 已使用 `execFileSync` | 代码复验（`server.ts:890`） |
| RISK-1（部分） | 压缩归档非原子写，崩溃可能损坏归档 | 归档文件与 `archives.json` 改为 tmp + rename | `tests/integration/session-store.test.ts` |
| 新增 | `/health` 在静态 Token 模式下错误报告 `authMode=none` | 修正鉴权模式判定 | `tests/integration/gateway.test.ts` |
| 新增 | JSONL 单行损坏导致整个文件加载为空 | 逐行解析，坏行跳过 | `tests/integration/session-store.test.ts` |
| 新增 | 中文决策/偏好记忆无法提取（正则使用 ASCII `\b`） | 中文模式去掉 `\b`，英文保留 | `tests/unit/extractor.test.ts` |
| 新增 | 工具开始前已 abort 时不会中止，仍执行到完成 | 预检查 `signal.aborted` | `tests/unit/tool-executor.test.ts` |

## 二、已确认仍存在（P1，不阻塞地基验收）

| 编号 | 问题 | 现状 | 影响 | 建议 |
|------|------|------|------|------|
| BUG-3 | `prunedToolCallIds` 只写不读 | `markToolCallPruned` 被调用，但无消费者 | 死代码，易误导 | 删除该状态，或在展示层用于区分"已裁剪" |
| BUG-12 | Provider 错误响应未完全脱敏 | `OpenAIProvider` 截断 200 字符但仍可能含提示词 | 日志/前端可能泄露上下文 | 统一错误脱敏函数，只保留状态码与错误类型 |
| BUG-15 | 子智能体文件租约释放 key 不一致 | 获取用 `agentName`，释放在 `AgentTool` 用 `task_id` | 写完不释放租约，后续同文件操作被阻塞 | 统一用 agentName + path 释放，或让 task 记录 lease key |
| BUG-16 | AskUser/Decision 全局 pending 仍有泄漏面 | Gateway 已按 sessionId 隔离；CLI 仍用全局变量 | 中断/异常时可能残留 resolve | 在 abort/会话销毁时显式 reject 全局 pending |
| BUG-21 | 记忆向量写入 fire-and-forget | 失败只写审计 | "幽灵记忆"（JSONL 有、向量无） | 增加重试队列与一致性校验 |
| BUG-22 | 向量维度切换无迁移 | 已确认当前实现会在维度变化时 DROP + 重建向量表（`store.ts` `_embedAndInsertVec`） | 已修复 | 建议补"切换 embedding 后检索"专项测试 |
| BUG-24（SkillHub） | `SkillHubTool` 仍使用 `execSync` 构造命令 | 版本检查/安装脚本路径 | 命令注入面（输入来源受限） | 改 `execFileSync`，参数数组化 |
| RISK-10 | Bash 只读命令判定可能被复合命令绕过 | 已有 CommandSafety，但只读白名单逻辑需专项测试 | 误判只读 → 绕过权限确认 | 增加复合命令/管道/子 shell 用例 |
| RISK-13 | Profile 的 description 直接进入系统提示 | 未见沙箱标记 | 恶意 profile 可注入指令 | 外部文本统一用边界标记包裹 |
| R-8 | `web/` 与 `hrids-agent-ui/` 两套前端 | 技术栈不同、功能重叠 | 维护成本与体验不一致 | 明确主客户端，Tauri 复用 web 产物 |
| R-9 | Gateway 只注册 `agent`，CLI 注册 5 个子智能体工具 | 入口不同导致能力不对称 | Gateway 无法使用 spawn/wait/cancel/list | 统一工具注册清单 |
| R-6（剩余） | `bin`/`start`/Docker 入口已统一为 `dist/cli/index.js`；`src/main.ts` 保留为 legacy | 入口行为已对齐 | 后续可删除未使用的 legacy 入口 |

## 三、待复验（不能直接按报告修复）

`docs/event-sourcing-defects.md` 其余条目（约 200 条 `BUG-/RISK-`）尚未逐条代码复验。典型待复验项：

- BUG-10 AbortSignal 透传：当前 OpenAI/Anthropic 均把 `signal` 传给底层请求，**初步判断已修复**，需补中止集成测试。
- BUG-11 Fallback 已 yield 后出错：代码在 `hasContent` 时直接抛出，**初步判断符合预期**，需补流式断言。
- BUG-13 LlmError 子串分类误判：需用真实 Provider 错误样本验证。
- RISK-14 MessageBus 投递竞态：现有单测覆盖基础语义，需补高并发属性测试。
- RISK-5/6/7/8：恢复提示噪音、StormBreaker 清空策略、图片压缩、工具超时分级，需结合行为测试确认。

## 四、复验方法

1. 对每条缺陷定位到当前代码（文件:行）。
2. 写最小复现测试：修复前失败、修复后通过。
3. 在 PR 中记录 red → green 证据。
4. 更新本台账状态与测试引用。
