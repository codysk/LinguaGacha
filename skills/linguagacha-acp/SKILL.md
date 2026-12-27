---
name: linguagacha-acp
description: 通过 ACP v1（stdio NDJSON JSON-RPC）接入 LinguaGacha 翻译 Agent 时使用。适用于将漫画/图片、游戏（RPGMaker/Ren'Py/Godot/Tyrano/WOLF 等）、电子书（PDF/EPUB）、文档、字幕或音视频翻译任务委托给本机 LinguaGacha，进行多轮翻译、术语审校与成果获取。Use when connecting an external agent or ACP client to LinguaGacha via stdio ACP v1.
---

# 通过 ACP 接入 LinguaGacha

本技能说明外部 Agent 或 ACP Client 如何通过 **ACP v1**（`@agentclientprotocol/sdk` 2.16.0 / Schema `v1.39.1`，stdio 逐行 JSON-RPC 2.0）驱动本机 `LinguaGacha` 的完整产品 Agent 执行翻译任务。

## 0. 无 GUI 环境安装与配置（首次接入必看）

若当前环境尚未安装 `LinguaGacha` 或未通过桌面端配置模型，**先阅读 [无 GUI 安装与配置指南](references/setup.md)** 或直接运行配套零依赖向导脚本 [scripts/setup.mjs](scripts/setup.mjs)：

```bash
# 1) 检查本机 userdata/config.json 是否已有可用主控模型
node scripts/setup.mjs check

# 2) 无 GUI 非交互写入模型配置（通过环境变量传 Key，避免密钥进入命令历史）
export LG_API_KEY="sk-..."
node scripts/setup.mjs configure --provider deepseek --model deepseek-chat --api-key-env LG_API_KEY

# 3) 可选：验证真实 LinguaGacha 子进程的 ACP initialize + session/options 握手
node scripts/setup.mjs verify --bin ./LinguaGacha.AppImage
```

- 需要交互式引导时直接运行 `node scripts/setup.mjs`。
- Windows 便携目录或已解压的 Linux 目录可通过 `--app-root <dir>` 指定写入 `<dir>/userdata/config.json`；默认写入 `~/LinguaGacha/userdata/config.json`（匹配 Linux AppImage 与 macOS `.app` 的数据根目录）。
- 容器 / 无 FUSE 的 Linux 宿主运行 AppImage 时，使用 `APPIMAGE_EXTRACT_AND_RUN=1` 或 `--appimage-extract` 解压后运行；代理通过环境变量 `LG_PROXY` 传入（支持 `http://`、`https://`、`socks5://`，不支持内嵌账密）。

## 1. 运行前提与启动命令

- **模型、并发与全局指令**：ACP 模式直接沿用 `LinguaGacha` 桌面端位于 `userdata/config.json` 的全局配置（包括主控模型、并发上限 `concurrency_limit`、跨工程自定义指令 `agent_instruction` 与人格设定），首版不通过 ACP `configOptions` 切换模型。`concurrency_limit` 同时约束批量请求与并行子代理的并发槽数（`0` 为自动，子代理上限 4 槽）。无 GUI 机器需预先准备配置好的 `userdata/`。
- **首次运行联网**：漫画、PDF、媒体等任务首次运行会自动下载工作区 Node/Python 运行时、依赖及数百 MB 推理模型并缓存在 `userdata/`，须保持网络可用并为首次冷启动预留充足超时。
- **传输约束**：`stdin`/`stdout` 仅用于 UTF-8 NDJSON JSON-RPC 2.0 协议帧；所有日志、诊断与启动错误都输出到 `stderr`，切勿将 `stderr` 当作协议帧解析。

按平台启动 ACP 服务端（作为子进程拉起并接管其 `stdin`/`stdout`）：

|平台|启动命令|
|---|---|
|Windows|`cli.exe acp`|
|macOS|`/Applications/LinguaGacha.app/Contents/MacOS/LinguaGacha --cli acp`（或已加入 PATH 的 `LinguaGacha --cli acp`）|
|Linux（有桌面环境）|`./LinguaGacha.AppImage --cli acp`|
|Linux（无显示会话 / 服务器）|`./LinguaGacha.AppImage --ozone-platform=headless --cli acp`|

> [!IMPORTANT]
> 漫画绘字依赖 Chromium 离屏窗口。在无 `DISPLAY` 且无 Wayland（`XDG_RUNTIME_DIR` + `WAYLAND_DISPLAY`）的 Linux 环境上，`--ozone-platform=headless` **必须位于 `--cli` 之前**；缺失时进程会向 `stderr` 打印完整可用命令行并以退出码 `1` 退出。

## 2. 会话生命周期与支持的方法

按以下顺序与 `LinguaGacha` 交互：

1. **`initialize`**（必选）
   - 发送 `protocolVersion: 1`、`clientInfo` 与 `clientCapabilities`。
   - 若客户端能交互回答提问，声明 `clientCapabilities: { elicitation: { form: {} } }`；未声明时，Agent 提问会在 5 分钟后自动采用推荐第 1 项。
   - 服务端返回 `agentInfo`（`name: "linguagacha"`、`title: "LinguaGacha"`、`version`）与 `agentCapabilities`（`loadSession: true`、`sessionCapabilities: { options: {}, list: {}, resume: {}, close: {} }`）。
   - 服务端不声明 Client 文件系统或终端能力。

2. **`session/options`**（可选，预览配置项）
   - 参数：`{ cwd, sessionId? }`。`cwd` 须为现存绝对目录；仅返回当前可用 `configOptions`，不会创建会话。

3. **`session/new`**（创建会话）
   - 参数：`{ cwd, mcpServers, configOptions? }`。
   - **`cwd`**：必须是**已存在的绝对目录路径**，同时作为该会话的唯一文件根与输出根。
   - **`configOptions`**（可选初始值，重复 `configId` 返回 `-32602`）：
     - `source_language`（默认 `"ALL"`）：允许 `ALL`、`ZH`、`EN`、`JA`、`KO`、`RU`、`AR`、`DE`、`FR`、`PL`、`ES`、`IT`、`PT`、`HU`、`TR`、`TH`、`ID`、`VI`（大小写不敏感；**不接受** `ZH-HANT`）。
     - `target_language`（默认 `"ZH"`）：允许 `ZH`、`ZH-HANT`、`EN`、`JA`、`KO`、`RU`、`AR`、`DE`、`FR`、`PL`、`ES`、`IT`、`PT`、`HU`、`TR`、`TH`、`ID`、`VI`（**不接受** `ALL`）。
   - **`mcpServers`**：仅支持 stdio MCP（`{ name, command, args, env }`），不需要时传 `[]`。`command` 须为绝对路径，各 server 的 `name` 不可重复。其工具会以 `mcp__<serverName>__<toolName>` 暴露给 LinguaGacha Agent，并在 `session/close` 时回收子进程。
   - **明确拒绝的参数**（返回 `-32602`）：非空 `additionalDirectories`、非 stdio（如 `http`/`sse`）的 `mcpServers`、以及 `systemPrompt`。
   - 返回 `{ sessionId: "linguagacha-<uuid>", configOptions }`。

4. **`session/set_config_option`**（可选，回合间隙修改语言）
   - 参数：`{ sessionId, configId, value }`（`value` 必须为字符串）。
   - 仅可在无在途 `session/prompt` 时调用；在途调用返回 `-32600`。

5. **`session/prompt`**（发起翻译或追问回合）
   - 参数：`{ sessionId, prompt: ContentBlock[] }`。
   - 仅支持两类内容块（其余类型如 `image`/`audio`/`resource` 返回 `-32602`）：
     - `{ type: "text", text: "..." }`
     - `{ type: "resource_link", uri: "file:///...", name: "..." }`
   - 每个 `resource_link` 的 `uri` 必须是**存在且真实路径位于 `cwd` 内**的本机 `file:` URI（指向 `cwd` 外的符号链接也会被拒绝）。`prompt` 至少包含一个非空 `text` 或 `resource_link`。
   - **首轮 vs 后续轮次**：
     - 同一 `sessionId` 对应一个持久化 `.lg` 工程。
     - **首轮**附带 `resource_link` 时，自动套用 LinguaGacha 默认完整翻译流程（识别来源 → 提取术语 → 翻译 → 审校 → 导出）。
     - **后续轮次**附带 `resource_link` 时，仅作为 `@file` 引用附加，不强制重跑完整流程，便于针对特定文件校对、改术语或局部重译。
   - **并发限制**：同一 session 同时只能有一个在途 `session/prompt`，且整个 LinguaGacha 进程同一时间只运行一个 ACP 回合；并发调用返回 `-32600`。
   - **返回结果**：等真实回合与全部 `session/update` 排空后返回 `{ stopReason: "end_turn" | "cancelled" }`；执行失败返回 JSON-RPC `-32603`（`data.details` 附带错误摘要）。

6. **`session/cancel`**（通知，无回执）
   - 参数：`{ sessionId }`。触发停止当前回合；**必须等待**在途 `session/prompt` 返回 `{ stopReason: "cancelled" }` 后再发起下一轮。

7. **`session/list` / `session/resume` / `session/load`**（断点发现与续跑）
   - **`session/list`**：传 `{ cwd }` 扫描 `<cwd>/linguagacha-output/*/project.lg`，按修改时间倒序返回该工作目录下可恢复的 `{ sessionId, cwd, updatedAt }` 列表（断连或进程重启后可直接找回未完成会话）。
   - **`session/resume`**：传 `{ sessionId, cwd, mcpServers?, configOptions? }` 重新打开既有 `<cwd>/linguagacha-output/<sessionId>/project.lg` 并还原原语言设置，**不回放历史消息**，返回 `{ configOptions }` 后可直接发送 `session/prompt`（如“继续完成剩余翻译并导出译图”）从断点接续。
   - **`session/load`**：参数与 `session/resume` 相同，在返回 `{ configOptions }` 前会先按顺序把已持久化的历史消息与工具终态通过 `session/update`（`user_message_chunk` / `agent_message_chunk` / `agent_thought_chunk` / `tool_call`）回放给客户端，适合带 UI 的客户端恢复展示。
   - 恢复后的会话已有持久化历史，后续 `session/prompt` 不会误套用首轮默认翻译流程；`sessionId` 须位于 `cwd/linguagacha-output/` 内，不存在或越界返回 `-32002`。

8. **`session/close`**（幂等关闭会话）
   - 参数：`{ sessionId }`。若仍有在途回合会先取消并等待收尾，再卸载 `.lg` 工程并回收 MCP 子进程。**不会删除**磁盘上的工程与译文成果。

## 3. 必须处理的双向消息

接入方在等待 `session/prompt` 返回期间，必须持续读取并处理服务端发来的通知与请求：

### 3.1 `session/update`（通知）

服务端按顺序推送：
- `agent_message_chunk` / `agent_thought_chunk`：助手输出与思考增量。
- `tool_call` / `tool_call_update`：工具调用状态与输出（包括主代理批派发的 `subagent` 1:N 委派条目）。
- `plan`：当前阶段计划（`doing`）。
- `usage_update`：上下文窗口用量。

成功回合结束前，服务端会推送一条收尾 `agent_message_chunk`，包含：
- 状态文本（`"LinguaGacha output is ready."` 或 `"LinguaGacha turn completed."`）
- 工程文件 `resource_link`（`title: "LinguaGacha project"`，指向 `project.lg`）
- 输出目录 `resource_link`（`title: "LinguaGacha output directory"`，当目录内已产出除 `.lg` 及其 SQLite 副文件以外的成果文件时出现）

### 3.2 `session/request_permission`（服务端 → 客户端请求）

LinguaGacha 主代理及其并行子代理每次执行 `workspace_run` 脚本前都会发起一次授权请求（**不持久化**）：

- `toolCall.name` 为 `"workspace_run"`，`toolCall.kind` 为 `"execute"`，`toolCall.rawInput` 包含 `{ script, timeout_ms }`。
- 可选 `options`：`allow_once`（`kind: "allow_once"`）与 `reject_once`（`kind: "reject_once"`）。
- 返回格式：`{ outcome: { outcome: "selected", optionId: "allow_once" } }` 或 `"reject_once"`。
- **并发与子代理说明**：漫画视觉 QA、PDF 并行翻译以及并行术语提取/译文审校等流程会同时运行多个 `subagent`，服务端可能**并发**发出多条 `session/request_permission`，且子代理脚本的 `toolCallId` 属于子会话（未必先出现过主会话 `tool_call` 通知）。客户端须按 JSON-RPC 请求 `id` 独立并发响应，切勿假设同一时刻仅有一条在途权限请求或因未见过 `toolCallId` 而拒签。

> [!WARNING]
> 漫画/图片、PDF、音视频与多数游戏引擎流程高度依赖 `workspace_run`，忽略或拒绝该请求会导致任务阻塞或失败。同时注意：`workspace_run` 以当前系统账户直接执行，**无操作系统沙箱**，客户端应审查 `rawInput.script` 或仅在受信任的本机环境放行。

### 3.3 `elicitation/create`（服务端 → 客户端请求）

当 `initialize` 声明了 `clientCapabilities.elicitation.form` 且 LinguaGacha Agent 调用 `ask_user` 时触发：

- `mode: "form"`，`message` 为问题正文。
- `requestedSchema.properties` 包含：
  - `answer`（必填）：选项 `oneOf` 中的某个 `const`（选项 ID），或 `"__custom__"`（自定义回答）。
  - `custom`（可选，最多 2000 字符）：当 `answer` 为 `"__custom__"` 时填写自定义文本。
- 返回格式：
  - 选预设项：`{ action: "accept", content: { answer: "<optionId>" } }`
  - 自定义回答：`{ action: "accept", content: { answer: "__custom__", custom: "按漫画原意直译" } }`
  - 取消提问：`{ action: "decline" }` 或 `{ action: "cancel" }`

## 4. 产出目录与交付物

每个会话的全部产出固定保留在：

```text
<cwd>/linguagacha-output/<sessionId>/
├── project.lg        # 持久化 LinguaGacha 工程（后续可在桌面端打开继续校对或重导）
└── ...               # 译图、译文文件、字幕或导出产物
```

- 读取交付物时，优先解析收尾 `agent_message_chunk` 中的 `resource_link`，或直接扫描 `<cwd>/linguagacha-output/<sessionId>/`（忽略 `project.lg`、`project.lg-wal`、`project.lg-shm`、`project.lg-journal`）。
- 会话关闭后文件仍保留在原处，需要清理时由调用方自行管理。

## 5. 最小协议交互示例（NDJSON）

每条 JSON-RPC 消息占一行（以 `\n` 结尾），写入子进程 `stdin`，从 `stdout` 逐行读取响应与通知：

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientInfo":{"name":"my-agent","version":"1.0.0"},"clientCapabilities":{"elicitation":{"form":{}}}}}
{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/abs/path/to/workdir","mcpServers":[],"configOptions":[{"configId":"source_language","value":"JA"},{"configId":"target_language","value":"ZH"}]}}
{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"linguagacha-<uuid>","prompt":[{"type":"text","text":"翻译这部漫画并导出译图"},{"type":"resource_link","uri":"file:///abs/path/to/workdir/manga","name":"manga"}]}}
```

收到服务端 `session/request_permission`（示例 `id: 10`）时立即回复：

```json
{"jsonrpc":"2.0","id":10,"result":{"outcome":{"outcome":"selected","optionId":"allow_once"}}}
```

全部轮次结束后关闭会话：

```json
{"jsonrpc":"2.0","id":4,"method":"session/close","params":{"sessionId":"linguagacha-<uuid>"}}
```

若使用 TypeScript/Node 编写客户端，推荐直接复用 `@agentclientprotocol/sdk`（`client(...)` + `ndJsonStream(...)` + `methods`）。

## 6. 常见故障排查

|现象 / 错误码|原因与处理|
|---|---|
|Linux 启动即退出码 `1`，`stderr` 提示缺少显示会话|未在 `--cli` 前传入 `--ozone-platform=headless`|
|`-32602` (`cwd must be an absolute path` / `is outside the session cwd`)|`cwd` 不是现存绝对目录，或 `resource_link` 指向了 `cwd` 之外（含跨出根目录的符号链接）|
|`-32602` (`Unsupported source language` / `target language`)|`source_language` 传了 `ZH-HANT`，或 `target_language` 传了 `ALL`|
|`-32602` (`Only stdio MCP servers are supported` / `must be absolute`)|`mcpServers` 含 `http`/`sse` 类型，或 `command` 不是绝对路径|
|`-32600` (`already active` / `already running another session`)|前一轮 `session/prompt` 尚未结束就发起新请求或修改语言配置|
|Agent 长时间卡在提问|未在 `initialize` 声明 `elicitation.form`，触发了 5 分钟超时回退；或收到 `elicitation/create` 未回复|
|漫画/游戏/PDF 翻译工具执行失败|未处理或拒绝了 `session/request_permission` 中的 `workspace_run`|
