# 运行机制重构状态（M0–M2）

> 更新日期：2026-12-01
> 设计文档：`docs/runtime-first-redesign.md`（工作区根目录）
> 计划：`C:\Users\BEN\.claude\plans\dynamic-dancing-nest.md`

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

## 测试

- 新增：`tests/unit/runtime/{inbox,turn-machine,request-runtime,tool-pipeline}.test.ts`
- 全量：49 个测试文件 / 458 通过 / 2 跳过
- E2E：连续 3 次通过
- 浸泡：通过
- lint：0 error
- 覆盖率：40.26% statements / 68.26% branches / 51.24% functions

## 已知限制 / 下一步

| 项 | 状态 |
|----|------|
| Turn 状态机尚未接入 QueryEngine | M3：AgentLoop 编排 Turn/Step，`RUNTIME_LOOP=legacy|v2` 双路径 |
| Inbox 尚未接入 Gateway/CLI | M4：message/resume/abort/steer/queue/status |
| 会话事实源仍是 messages.jsonl | M5：session.jsonl + projections + surface replace |
| Prompt/Compaction 仍在 QueryEngine | M6：ContextAssembler + CompactionService |
| Scope/租约/子 Agent 未重构 | M7 |
| Hooks/Telemetry/学习闭环未接入 | M8 |

## 约束

- 不引入 DI 框架、插件宿主、34 相位文件。
- 每个里程碑可独立回滚；默认 legacy 路径，直到 parity 测试通过。
- 新增核心能力必须过《项目边界与防漂移治理方案》的 5 问准入清单。
