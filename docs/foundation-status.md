# 地基工程状态报告

> 日期：2026-12-01
> 对应计划：地基工程（大规模测试与稳定性修订）
> 说明：本文件记录地基阶段的指标快照；后续 M0–M8 进展与最新指标见 [runtime-migration-status.md](./runtime-migration-status.md)，未实现项影响分析见 [impact-analysis.md](./impact-analysis.md)。

## 1. 本轮完成

### 1.1 测试体系

- 新增四层测试配置：`vitest.unit.config.ts` / `vitest.integration.config.ts` / `vitest.e2e.config.ts` / `vitest.soak.config.ts`
- 新增测试夹层：
  - `tests/setup.ts`：每个测试进程独立 `HRIDS_CONFIG_DIR`
  - `tests/helpers/scriptedProvider.ts`：脚本化 LLM
  - `tests/helpers/gatewayHarness.ts`：随机端口 Gateway + HTTP/WS 客户端
  - `tests/helpers/tempHome.ts`、`eventRecorder.ts`
- 新增集成/E2E/浸泡测试：
  - Gateway 健康检查、鉴权、会话生命周期、WS 控制消息
  - Gateway + 假 OpenAI SSE 服务的完整对话
  - 工具调用 + 权限询问 + 文件落盘
  - AgentPool 并发、上限、中止
  - MemoryStore CRUD/摘要/知识图谱
  - 会话存储 schema/损坏行/归档原子写
- 重写/修正过时测试：`projections.test.ts`、`functional-bugs-verify.test.ts`、`SessionStore.test.ts`、`CommandRegistry.test.ts`

### 1.2 稳定性修复

| 编号 | 修复 |
|------|------|
| R-1 | 移除 ESM 裸 `require()`（ToolExecutor、SessionManager、server） |
| R-1b | 移除开发态不可用的 `createRequire` 相对路径（memory/vectorStore/embedding/SkillHub/logger） |
| R-2 | 统一事件 schema 类型；新增新旧归档兼容转换 |
| R-3 | 引擎接入 `ToolScheduler`，按 `parallelSafe` 并行/串行分批 |
| R-4 | assistant(tool_calls) 先于 tool 结果落盘 |
| R-5 | 示例配置密钥替换为占位符 |
| R-7 | Docker 端口/数据目录/静态资源/健康检查修正 |
| R-12 | 压缩边界按消息组回退 |
| BUG-14 | `ToolRegistry.dispatch()` 执行前硬拦截 |
| BUG-18 | Profile 合并优先级修正 |
| RISK-1 | 归档文件与元数据原子写 |
| 新增 | JSONL 单行损坏不再导致整文件加载失败 |
| 新增 | `/health` 正确报告静态 Token 模式 |

### 1.3 工程门禁

- `npm run typecheck`
- `npm run test:unit` / `test:integration` / `test:e2e` / `test:soak`
- `npm run test:ci`：覆盖率 + JUnit + 分目录门禁
- ESLint：0 error
- CI 增加 typecheck、unit、E2E、JUnit artifact
- Nightly 增加放大版浸泡测试

## 2. 当前指标

| 指标 | 数值 | 目标 |
|------|------|------|
| 单元 + 集成测试 | 45 文件 / 432 通过 / 2 跳过 | 持续增长 |
| E2E | 2 场景通过 | 覆盖主链路 |
| 浸泡（短跑） | 2 会话 × 3 轮通过，RSS +11MB | nightly 5×50 |
| 语句覆盖率 | **39.39%** | 阶段目标 55% |
| 分支覆盖率 | 67.45% | — |
| 函数覆盖率 | 50.0% | 70% |
| `src/core` 语句 | 62.0% | 75% |
| `src/memory` 语句 | 55.8% | 60% |
| `src/tools` 语句 | 39.5% | 60% |
| `src/gateway` 语句 | 15.7% | 50% |
| `src/core/providers` | 48.7% | 70% |

### 稳定性复跑

- `npm test` 连续 **10 次** 0 失败
- `npm run test:e2e` 连续 **3 次** 0 失败
- `npm run test:ci` 覆盖率门禁通过

## 3. 与验收标准对照

| 验收项 | 状态 | 说明 |
|--------|------|------|
| 连续 10 次 0 失败 | ✅ | 已完成 |
| 覆盖率全局 ≥ 55% | ⏳ | 当前 39.2%，需继续补 Gateway/Tools |
| 核心 ≥ 75% | ⏳ | 当前 62.0% |
| P0 修复 + 回归测试 | ✅ | 见 `defect-triage.md` |
| E2E 主链路 | ✅ | 对话、权限、工具落盘 |
| 浸泡 2h/24h | ⏳ | 短跑通过；24h 需 nightly 实跑 |
| Docker 构建/启动/健康检查 | ⏳ | 配置已修复；本机无 Docker CLI，未实跑 |
| 生产构建入口冒烟 | ✅ | `node dist/cli/index.js --gateway` + `/health` 返回 200 |
| 文档 | ✅ | testing-guide / defect-triage / known-issues |

## 4. 下一步建议

1. 在具备 Docker 的环境执行：`docker build` + `docker run` + `/health` + WS 冒烟。
2. 补 Gateway 鉴权矩阵、IM 适配器 mock、Provider SSE 分片解析测试，把 Gateway/Provider 覆盖率拉起来。
3. 运行放大版浸泡（`SOAK_SESSIONS=5 SOAK_ROUNDS=50`），再安排 nightly 24h。
4. 处理 `known-issues.md` 中的 K-1~K-5。
5. 覆盖率达标后，再恢复"自主进化智能体"设计与实施。
