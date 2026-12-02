# 测试指南

> 目标：任何开发者能在 30 分钟内跑通分层测试；CI 与本地使用同一套命令。

## 1. 环境要求

- Node.js ≥ 18（CI 使用 20.x；本机若 Node 未加入 PATH，可使用绝对路径）
- 首次运行：`npm ci`；前端：`cd web && npm ci`

```bash
# 本机示例：Node 位于 D:\env\nodejs
export PATH="/d/env/nodejs:$PATH"
node -v
```

## 2. 测试分层

| 层 | 命令 | 内容 | 典型耗时 |
|----|------|------|---------|
| Unit | `npm run test:unit` | 纯函数/单模块，mock 外部依赖 | 3–5s |
| Integration | `npm run test:integration` | 真实临时目录、SQLite、Gateway HTTP/WS | 3–5s |
| E2E | `npm run test:e2e` | Gateway + 假 LLM 服务 + 工具/权限全链路 | 3–5s |
| Soak | `npm run test:soak` | 多会话多轮、资源增长与未捕获异常 | 3s（短跑）/ 分钟级 |
| 全量 | `npm test` | Unit + Integration | 5–10s |
| 覆盖率 | `npm run test:coverage` | 全量 + 分目录门禁 | 10–20s |

### 2.1 常用参数

```bash
# 单个文件
npx vitest --run --config vitest.unit.config.ts tests/unit/QueryEngine.test.ts

# 按名称过滤
npx vitest --run --config vitest.unit.config.ts -t "权限"

# 放大浸泡测试
SOAK_SESSIONS=5 SOAK_ROUNDS=50 npm run test:soak

# 排查日志噪音（默认 error）
LOG_LEVEL=debug npm run test:unit
```

## 3. 测试隔离

- `tests/setup.ts` 为**每个测试进程**创建独立临时目录，并设置 `HRIDS_CONFIG_DIR`。
- 业务代码通过 `getConfigDir()` 动态读取配置目录，不会写入真实 `~/.hrids`。
- 数据库、会话、日志、审计全部落在临时目录，进程退出时清理。
- Gateway 测试使用 `port: 0`，由系统分配端口，可并行运行。

## 4. 测试夹层

| Helper | 用途 |
|--------|------|
| `tests/helpers/tempHome.ts` | 临时配置目录、JSONL 读取、文件写入 |
| `tests/helpers/scriptedProvider.ts` | 脚本化 LLM：文本/thinking/工具调用/usage/错误/延迟/中止 |
| `tests/helpers/eventRecorder.ts` | RuntimeEvent 收集、查找、`waitFor` |
| `tests/helpers/gatewayHarness.ts` | 随机端口 Gateway、HTTP 请求、WS 客户端与消息等待 |

## 5. 覆盖率门禁

```bash
npm run test:coverage
```

- `vitest.config.ts` 提供全局阈值；
- `scripts/check-coverage.mjs` 校验分目录 statements 阈值（棘轮，只升不降）：
  - `src/core/` ≥ 55%
  - `src/core/providers/` ≥ 40%
  - `src/gateway/` ≥ 15%
  - `src/memory/` ≥ 50%
  - `src/tools/` ≥ 35%
  - `src/runtime/` ≥ 60%
  - `src/skills/` ≥ 40%
  - `src/cli/` ≥ 4%
- 目录无覆盖率数据视为失败；提升阈值时同步修改脚本。

## 6. 版本发布前完整验证清单

按顺序执行；任何一步失败先修复再继续。

```bash
export PATH="/d/env/nodejs:$PATH"   # 本机 Node 路径

npm run lint          # 0 error
npm run typecheck
npm test              # unit + integration + 覆盖率门禁
npm run test:parity   # 运行循环行为回归（6 场景）
npm run test:e2e      # Gateway 对话 / 权限 / 鉴权（7 用例）
npm run test:soak     # 短跑浸泡
npm run build         # web + tsc
npm run start -- --help   # 编译产物冒烟（可选）
```

手工冒烟（可选，使用临时配置目录避免污染真实数据）：

```bash
export HRIDS_CONFIG_DIR=$(mktemp -d)
node dist/cli/index.js init
node dist/cli/index.js goals create --description "冒烟目标" --max-rounds 2
node dist/cli/index.js goals
node dist/cli/index.js usage
node dist/cli/index.js learning
node dist/cli/index.js trajectory --json | head -40
node dist/cli/index.js sessions
```

生产前置（具备 Docker/长稳环境时）：

- `docker build` + `docker run` + `/health` + WS 冒烟（U-29）
- `SOAK_SESSIONS=5 SOAK_ROUNDS=50 npm run test:soak`，再跑 nightly 24h（U-30）

## 7. 修复纪律

1. 先写失败测试（红），确认能复现。
2. 最小化修复。
3. 测试转绿，并覆盖正常路径 + 错误路径 + 边界/并发。
4. 更新 `docs/defect-triage.md` 与相关设计文档。
5. 不在同一 PR 混入无关重构。

## 8. CI

`.github/workflows/ci.yml` 依次执行：

```
lint → typecheck → web lint → build → unit → coverage+gate → e2e
```

产物：`coverage/`、`test-results.xml`。

`.github/workflows/nightly.yml` 每天运行放大版浸泡测试（5 会话 × 50 轮）。

## 9. 常见问题

| 现象 | 处理 |
|------|------|
| `HRIDS_CONFIG_DIR 未设置` | 确认使用 `npm run test:*`（会加载 `tests/setup.ts`），不要直接 `npx vitest` 不带 config |
| 端口占用 | Gateway 测试使用随机端口；若手动启动占用 3282，先停止旧进程 |
| Windows 下 BashTool 用例跳过 | 预期行为（平台相关命令） |
| 覆盖率门禁失败 | 查看 `[coverage-gate]` 输出的分目录数值，补测试或说明原因后调整阈值 |
| 测试写入真实 home | 检查是否绕过了 setup 或直接 import 了未使用 `getConfigDir()` 的旧路径 |
