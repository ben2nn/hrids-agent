# 已知问题与后续排期

> 更新日期：2026-12-01
> 本文件只记录**已知且暂未修复**的问题；已修复项见 `docs/defect-triage.md`。
> 当前整体完成度、未实现项与影响分级见 [impact-analysis.md](./impact-analysis.md)。
> 2026-12-01 已修复：K-4（子 Agent 文件租约 key）、K-5（Provider 错误脱敏）、K-9（SkillHub 命令执行）、K-10（Bash 只读绕过）、K-11（Profile 注入），详见 [runtime-migration-status.md](./runtime-migration-status.md)。

## 高优先级（建议下一阶段处理）

| 编号 | 问题 | 影响 | 建议 |
|------|------|------|------|
| K-1 | ~~双入口并存~~ | 已统一为 `dist/cli/index.js`（bin、start、Docker）；`src/main.ts` 保留为 legacy 源码，不再被入口引用 | — |
| K-2 | ~~`web/` 与 `hrids-agent-ui/` 两套前端~~ | 已收敛：Tauri/`hrids-agent-ui` 已移除，`web/` 为唯一前端 | — |
| K-3 | Gateway 只注册 `agent`，CLI 注册 5 个子智能体工具 | Gateway 无法使用 `agent_spawn/agent_wait/agent_cancel/agent_list` | 统一工具注册清单，按模式裁剪而非按入口裁剪 |
| ~~K-4~~ | ~~子智能体文件租约释放 key 不一致~~ | 已修复：文件工具使用 RuntimeScope.agentId，任务结束按 task id 释放 | — |

## 中优先级

| 编号 | 问题 | 影响 | 建议 |
|------|------|------|------|
| K-6 | `prunedToolCallIds` 只写不读 | 死代码 | 删除或在展示层使用 |
| K-7 | 记忆向量写入 fire-and-forget | JSONL 与向量索引可能不一致 | 增加重试队列与一致性校验命令 |
| ~~K-9~~ | ~~SkillHub 使用 `execSync` 拼接命令~~ | 已修复：`execFileSync` + slug 校验 | — |
| ~~K-10~~ | ~~Bash 只读命令判定可能被复合命令绕过~~ | 已修复：重定向/后台/命令替换不视为只读 | — |
| ~~K-11~~ | ~~Profile description 直接进入系统提示~~ | 已修复：外部字段边界标记包裹 | — |
| K-12 | 压缩归档失败时仍继续压缩 | 极端情况下历史归档不完整 | 归档失败时暂停压缩并上报 |

## 低优先级 / 技术债

| 编号 | 问题 | 建议 |
|------|------|------|
| K-13 | `CLAUDE.md` 仍引用不存在的 `src/modes/` | 更新文档，指向 `cli/commands/` |
| K-14 | 巨型文件：`server.ts`(~2k 行)、`SessionManager.ts`、`TodoTool.ts`、`SkillHubTool.ts` | 按路由/领域拆分 |
| K-15 | `CostTracker` 未知模型成本返回 0 且不告警 | 记录 warn 或可配置默认价 |
| K-16 | `isIntentDeclaration()` 仅匹配中文意图模式 | 改为语言无关的行为检测 |
| K-17 | Docker 健康检查依赖镜像内 `wget` | 若基础镜像变更，改用 Node 脚本探活 |
| K-18 | 覆盖率仍偏低（Gateway/IM/Memory 较低） | 按 `docs/testing-guide.md` 的棘轮逐步提升 |

## 安全提醒

- `config.example.yaml` 中的示例密钥已替换为占位符；**此前曾出现在仓库/日志中的真实密钥必须轮换**。
- 生产部署建议：
  - Gateway 保持 `127.0.0.1` 或置于反向代理/TLS 之后；
  - 配置 `gateway.users` 或 `gateway.token`，不要裸奔；
  - WS token 优先用 `Sec-WebSocket-Protocol`，避免进入访问日志。
