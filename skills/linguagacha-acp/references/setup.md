# 无 GUI 环境安装与配置指南

外部 Agent 在无桌面环境（Linux 服务器、容器、WSL、CI 或纯终端会话）接入 `LinguaGacha` 时，可按本文完成安装、无 GUI 写入模型配置与 ACP 握手验证，或直接运行配套脚本向导 [setup.mjs](../scripts/setup.mjs)。

## 1. 安装 LinguaGacha

从 GitHub Releases 下载对应平台的发行包（如支持 ACP 的发行版本 `https://github.com/codysk/LinguaGacha/releases`）：

### Linux（x64 / arm64）

```bash
# 下载后赋予可执行权限
chmod +x LinguaGacha*_Linux_*.AppImage

# 验证 CLI 入口
./LinguaGacha*_Linux_*.AppImage --cli --version
```

**容器 / 无 FUSE 环境说明**：
- 若运行 AppImage 报错 `dlopen(): error loading libfuse.so.2` 或 `Cannot mount AppImage`，可使用免 FUSE 方式：
  - 临时运行：`APPIMAGE_EXTRACT_AND_RUN=1 ./LinguaGacha*.AppImage --ozone-platform=headless --cli acp`
  - 或永久解压到目录（推荐频繁调用时使用，避免每次解包）：
    ```bash
    ./LinguaGacha*.AppImage --appimage-extract
    mv squashfs-root /opt/linguagacha
    /opt/linguagacha/AppRun --ozone-platform=headless --cli acp
    ```
- **无显示会话必加参数**：当环境变量 `DISPLAY` 为空，且 `XDG_RUNTIME_DIR` / `WAYLAND_DISPLAY` 未同时设置时，**必须在 `--cli` 之前传入 `--ozone-platform=headless`**（Chromium 绘字在进程启动时选定 Ozone 平台）。

### macOS（x64 / arm64）

```bash
# 挂载 DMG 并复制 LinguaGacha.app 到 /Applications 后移除隔离属性
sudo xattr -rd com.apple.quarantine /Applications/LinguaGacha.app

# 验证 CLI 入口
/Applications/LinguaGacha.app/Contents/MacOS/LinguaGacha --cli --version
```

### Windows（x64 / arm64）

解压 `*_Windows_*.zip` 到目标目录（如 `C:\Tools\LinguaGacha`），使用同目录下的 `cli.exe`：

```powershell
.\cli.exe --version
.\cli.exe acp --help
```

## 2. 配置文件路径（`userdata/config.json`）

`LinguaGacha` 启动时按以下优先级决定数据根目录 `<data_root>`，配置文件位于 `<data_root>/userdata/config.json`：

|运行形态|`<data_root>` 规则|`config.json` 路径|
|---|---|---|
|Linux AppImage（设置了 `APPIMAGE` 环境变量）|用户主目录下 `LinguaGacha`|`~/LinguaGacha/userdata/config.json`|
|macOS `.app` 包（路径含 `.app/Contents/MacOS`）|用户主目录下 `LinguaGacha`|`~/LinguaGacha/userdata/config.json`|
|Windows 解压目录 / 解压后的 Linux 目录 / 源码目录|安装目录可写时取安装目录，只读时回退 `~/LinguaGacha`|`<安装目录>/userdata/config.json`（或 `~/LinguaGacha/userdata/config.json`）|

## 3. 使用脚本向导快速配置（推荐）

配套脚本 [setup.mjs](../scripts/setup.mjs) 仅依赖 Node.js 内置模块，支持**非交互模式**（适合 Agent 直接调用）与**交互向导模式**（适合人工在终端操作）。

### 非交互写入模型配置（推荐给 Agent）

```bash
# 通过环境变量传递密钥（避免 API Key 留在命令历史中）
export LG_API_KEY="sk-..."

node skills/linguagacha-acp/scripts/setup.mjs configure \
  --provider deepseek \
  --model deepseek-chat \
  --api-key-env LG_API_KEY
```

常用可选参数：
- `--provider <id>`：内置供应商 ID（`openai`、`anthropic`、`google`、`deepseek`、`openrouter`、`aliyun`、`zhipu`、`volcengine`、`moonshotai-cn`、`minimax-cn`、`stepfun`、`xai`、`mistral`、`custom` 等）。
- `--protocol <proto>`：传输协议（`openai-responses`、`openai-completions`、`anthropic-messages`、`google-generative-ai`、`google-vertex`、`mistral-conversations`），省略时取供应商默认协议。
- `--api-url <url>`：自定义接口根地址（省略时取供应商默认地址；使用中转站或 `custom` 供应商时必填）。
- `--model <model_id>`：远端模型标识（如 `deepseek-chat`、`gpt-5.4`、`claude-sonnet-4-5`、`gemini-2.5-pro`）。
- `--thinking <level>`：思考等级（`DEFAULT`、`OFF`、`LOW`、`MEDIUM`、`HIGH`、`XHIGH`、`MAX`，默认 `DEFAULT`）。
- `--concurrency <n>`：并发上限，同时约束批量请求与并行子代理并发槽数（`0` 表示自动调度，子代理上限 4 槽；默认 `0`）。
- `--app-root <dir>`：Windows 便携目录或已解压的 Linux 目录（自动定位 `<dir>/userdata/config.json`）。
- `--config <path>`：显式指定 `config.json` 路径（优先级最高）。

### 交互式向导（适合人工配置）

```bash
node skills/linguagacha-acp/scripts/setup.mjs
```

### 检查配置与验证 ACP 握手

```bash
# 检查配置是否就绪（返回退出码 0 表示就绪）
node skills/linguagacha-acp/scripts/setup.mjs check

# 启动真实 LinguaGacha 子进程并验证 initialize + session/options 握手
node skills/linguagacha-acp/scripts/setup.mjs verify --bin ./LinguaGacha.AppImage
```

`verify` 子命令在无显示会话的 Linux 上会自动为可执行文件补充 `--ozone-platform=headless` 与 `--cli acp`（对 Windows `cli.exe` 自动使用 `acp`）。

## 4. 手动编写 `userdata/config.json`

如果不使用脚本，也可直接生成最小合法 JSON（注意将 `providers[0].models[0].id` 与 `model_selection.agent` 设为同一个 UUID）：

```json
{
  "app_language": "ZH",
  "providers": [
    {
      "id": "11111111-1111-4111-8111-111111111111",
      "provider": "deepseek",
      "name": "DeepSeek",
      "protocol": "openai-responses",
      "api_url": "https://api.deepseek.com",
      "api_key": "sk-your-api-key",
      "models": [
        {
          "id": "22222222-2222-4222-8222-222222222222",
          "model_id": "deepseek-chat",
          "thinking": { "level": "DEFAULT" },
          "threshold": {
            "input_token_limit": 768,
            "output_token_limit": 0,
            "concurrency_limit": 0,
            "rpm_limit": 0
          }
        }
      ]
    }
  ],
  "model_selection": {
    "agent": "22222222-2222-4222-8222-222222222222",
    "agent_search": null,
    "agent_media": null,
    "agent_batch_translation": null
  }
}
```

- 使用兼容 OpenAI / Anthropic / Gemini 的第三方代理时，可将 `provider` 设为 `"custom"`，并显式填写 `protocol`、`api_url`、`api_key` 与 `model_id`。
- 可选顶层字段 `agent_instruction`（字符串）用于配置跨工程生效的全局自定义指令，ACP 会话会自动继承。
- 建议将 `config.json` 权限设为 `600`（仅当前用户可读），避免密钥泄露。

## 5. 代理与首次运行准备

- **网络代理**：通过环境变量 `LG_PROXY` 传入（支持 `http://host:port`、`https://host:port`、`socks5://host:port`，**不支持** URL 内嵌用户名密码）。`LinguaGacha` 会将该代理统一应用到后端 HTTP、工作区 Node 与 Chromium；代理不可达时直接失败，不静默直连。
- **首次运行联网**：首次执行漫画/PDF/媒体等技能会自动下载工作区 Node/Python 运行时、依赖及数百 MB 推理模型并缓存在 `<data_root>/userdata/`（`node/`、`python/`、`models/`），首次冷启动耗时较长，后续运行可直接复用。
