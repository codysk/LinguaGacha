# ACP 服务端实现 — 阶段性交接报告

本文件是任务临时材料，用于把当前实现交接给下一个 Agent。它不是长期工程文档，评审与合并后应删除。

- 需求来源：fork `codysk/LinguaGacha` issue [#2](https://github.com/codysk/LinguaGacha/issues/2)「ACP 服务端：让外部 Agent 将 LinguaGacha 作为子能力调用」。
- 分支：`feat/acp-agent-server`。
- 基线：`main` 上的 `591581a9`，另叠加上游 `dev` 三个提交（Vite、Pi 1.11.0 `#1270`、ModelScope `#1271`）。
- 状态：功能实现与验证已完成，**尚未提交、尚未推送、尚未开 PR**；无未决实现阻塞。

## 1. 目标与已完成阶段

按批准的路线分阶段落地，全部完成：

| 阶段 | 内容 | 状态 |
|---|---|---|
| 1 | 收敛运行时基线：引入上游 `AgentRuntimeHost` | 完成 |
| 2 | 统一 GUI、`translate`、`agent` 与 ACP 的 Agent 宿主 | 完成 |
| 3 | ACP v1 stdio 服务端、session 状态机、`--cli acp` 入口 | 完成 |
| 4 | 接入 `AgentService`、事件映射、工程与产物生命周期 | 完成 |
| 5 | elicitation、执行权限、取消收尾语义 | 完成 |
| 6 | stdio MCP 工具桥、协议/集成/回归测试、工程文档 | 完成 |
| 7 | 静态检查 + 全量单测 + ACP TCK + 差异审查 | 完成 |

## 2. 关键设计决策

- **协议**：固定 ACP v1（Schema `v1.39.1`），官方 SDK `@agentclientprotocol/sdk@2.16.0`；不启用 v2 Preview。
- **复用而非新造**：内部仍驱动完整产品 `AgentService`（`builtin/` 系统指令 + 技能），不把技能拆成外部工具。
- **统一宿主**：fork 原有 `agent-backend-bootstrap.ts` 升格为 [`agent-runtime-host.ts`](../src/backend/bootstrap/agent-runtime-host.ts)，GUI 与现有 CLI 行为不变；ACP 经薄的 [`acp-agent-runtime-host.ts`](../src/backend/bootstrap/acp-agent-runtime-host.ts) 叠加协议适配。
- **文件根**：`session/new.cwd` 是唯一真实文件根与输出根；只接受该根内的本机 `file:` `resource_link`；工程与成果保留在 `cwd/linguagacha-output/<sessionId>/`。
- **语言**：`source_language` / `target_language` 为标准 session select option，复用 `domain/language` 常量与归一化。
- **事件投影**：产品事件（全量 upsert）按 revision 去重/缺口重建后只发送新增 suffix；历史条目为静默基线，压缩移除不误报；取消中的工具不发终态，由 `stopReason: cancelled` 终结。
- **双向提问**：`ask_user` → 标准 `elicitation/create`（支持自定义答案），Client 不支持时五分钟回退第 1 项。
- **执行授权**：`workspace_run` 每次 `session/request_permission`，仅 `allow_once` / `reject_once`，不持久化。
- **stdio MCP**：ACP v1 基线要求，用官方 `@modelcontextprotocol/client@2.6.0` 随 session 启动并初始化 Client 提供的 stdio MCP server，其工具经 `define_agent_tool` 以命名空间注册进产品 Agent，关闭时回收子进程。
- **并发**：同 session 单 prompt，当前 Backend 同时只运行一个 ACP 产品回合（`-32600` 拒绝并发），避免任务级设置串扰。
- **信任模型**：root set 不是沙箱，面向本机受信任 Client；`workspace_run` 以系统账户运行。

## 3. 变更文件

新增：

- [`src/backend/acp-agent/acp-agent-runtime.ts`](../src/backend/acp-agent/acp-agent-runtime.ts) — 协议中性端口。
- [`src/backend/acp-agent/acp-agent-server.ts`](../src/backend/acp-agent/acp-agent-server.ts) — ACP v1 app、session 状态机、stdio 服务。
- [`src/backend/acp-agent/acp-agent-event-mapper.ts`](../src/backend/acp-agent/acp-agent-event-mapper.ts) — 产品事件 → `session/update` 投影。
- [`src/backend/acp-agent/acp-agent-backend-runtime.ts`](../src/backend/acp-agent/acp-agent-backend-runtime.ts) — 真实 Backend 适配（工程、产物、权限、提问路由）。
- [`src/backend/acp-agent/acp-agent-mcp.ts`](../src/backend/acp-agent/acp-agent-mcp.ts) — stdio MCP Client 与工具桥。
- [`src/backend/bootstrap/acp-agent-runtime-host.ts`](../src/backend/bootstrap/acp-agent-runtime-host.ts) — ACP 组合适配器。
- [`src/backend/bootstrap/agent-runtime-host.ts`](../src/backend/bootstrap/agent-runtime-host.ts) — 由 `agent-backend-bootstrap.ts` 升格（删除旧文件）。
- [`src/shared/agent-input-steps.ts`](../src/shared/agent-input-steps.ts) — 由 `frontend/app/navigation/agent-input-steps.ts` 移入共享层，GUI / CLI / ACP 共用默认翻译指令。
- 同目录测试：`acp-agent-server.test.ts`、`acp-agent-event-mapper.test.ts`、`acp-agent-backend-runtime.test.ts`、`acp-agent-mcp.test.ts`、`acp-agent-stdio.test.ts`。

修改（要点）：

- [`src/backend/agent/agent-service.ts`](../src/backend/agent/agent-service.ts) — `run_to_completion()` 固定结算 + `additionalTools`；预检失败也写入终态。
- [`src/backend/agent/agent-question.ts`](../src/backend/agent/agent-question.ts) — 可注入异步 `answer`，取消/超时会中止反向请求。
- [`src/backend/agent/tools/workspace-run.ts`](../src/backend/agent/tools/workspace-run.ts) — 可选执行前 `authorize`。
- [`src/cli/cli-parser.ts`](../src/cli/cli-parser.ts) / [`cli-entry.ts`](../src/cli/cli-entry.ts) / [`cli-output.ts`](../src/cli/cli-output.ts) / [`cli-runner.ts`](../src/cli/cli-runner.ts) — 新增 `acp` 子命令、Linux headless 门禁、协议运行器与原生宿主逆序释放。
- [`buildtools/check/backend-rules.mjs`](../buildtools/check/backend-rules.mjs) — CLI 依赖边界白名单精确增加 `acp-agent-runtime-host`。
- [`docs/BACKEND.md`](../docs/BACKEND.md) / [`docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md) / [`docs/WORKFLOW.md`](../docs/WORKFLOW.md) — 记录 ACP 服务端事实与验证入口。
- [`package.json`](../package.json) — 精确锁定 `@agentclientprotocol/sdk@2.16.0`、`@modelcontextprotocol/client@2.6.0`、`zod@4.6.7`。

## 4. 验证证据（已实际执行）

| 验证 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | 通过 |
| Lint | `npm run lint` | 0 警告 0 错误（1726 文件） |
| 架构/文档门禁 | `npm run check` | 全部通过 |
| Node 全量单测 | `npm test -- --project node` | 541/541 文件，1173/1173 项 |
| Renderer 全量单测 | `npm test -- --project renderer` | 301/301 文件，496/496 项 |
| ACP TCK `v0.6.0`（v1） | 见下 | **CONFORMANT**：mandatory 41/41，capability 10/10，0 失败 |

- TCK schema commit：`6cfd016aa671d049c7ae35a0354f09b68168050c`；报告位于 `/tmp/linguagacha-acp-tck-report.json`（未入库）。
- TCK 覆盖并通过：stdio MCP（`ACP-SESSION-003/004/006`）、取消（`ACP-CANCEL-*`）、transport hygiene（`ACP-TRANSPORT-*`）、错误、初始化、config options、plan、client capabilities。

### 本机环境注意

- 项目要求 Node **26**；本机默认 Node 24 会让 `node:sqlite.Database` 相关测试失败。已用 `nvm use 26`。
- macOS 上 `/var` 是指向 `/private/var` 的符号链接，会让部分路径断言与脱敏断言误报。全量测试须设 `TMPDIR=/Users/hailan/.cache/linguagacha-test-tmp`（无符号链接的临时根）后再跑。

## 5. 未完成 / 未验证（交接重点）

1. **真实 Electron 无头漫画样本验收未执行**。本机 `node_modules/electron/dist` 缺失（`postinstall` 因网络未能下载 Electron 二进制），integration 项目的 Go 1.27 下载也超时。因此以下未经真机验证：
   - `--cli acp` 在发行包与 Linux `--ozone-platform=headless` 下启动；
   - 真实模型驱动完整翻译回合、绘字、成果交付；
   - 无头绘字测试（`src/native/image-text-host-headless.integration.test.ts`）。
   接手者需在具备 Electron 二进制与联网的环境按 [`docs/WORKFLOW.md`](../docs/WORKFLOW.md) 补跑。
2. **integration 项目未运行**（依赖 Electron 宿主与联网下载）。
3. **尚未提交 / 推送 / 开 PR**。
4. **未验证的上游同步**：仅叠加了上游 `dev` 的三个提交，未处理 upstream `dev` 的 `#1272` 无人值守 CLI（与本实现存在职责重叠，见下）。

## 6. 建议的后续动作（按优先级）

1. **提交并推送本分支**，以 PR 形式评审；评审后删除本报告文件。
2. **决定与上游 `dev` `#1272` 的整合**。它引入了 `AgentRuntimeHost` / 临时工程 / JSONL 事件，与 fork 的 `agent` 命令职责重叠。当前实现以 fork 现状为基线，未吸收 `#1272`；若未来同步上游，需重新对齐 CLI UX、事件 schema 与工程生命周期。
3. **补真实环境验收**（第 5 节第 1 条）。
4. 可选增强（非本次范围）：`session/load`/`resume`、HTTP/SSE MCP、会话标题、plan 之外的进度能力。

## 7. 工作树状态

- 分支 `feat/acp-agent-server`，工作树包含上述改动（`git status` 显示约 29 个改动/新增路径）。
- `git diff --check` 无空白错误。
- 未改动 `main`，未推送任何远端。
