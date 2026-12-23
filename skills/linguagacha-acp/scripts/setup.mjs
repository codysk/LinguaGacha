#!/usr/bin/env node
/**
 * LinguaGacha ACP 无 GUI 安装配置向导与验证脚本。
 * 仅依赖 Node.js 内置模块，支持交互式向导与非交互式 CLI 参数（configure / check / verify）。
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";

const THINKING_LEVELS = new Set(["DEFAULT", "OFF", "LOW", "MEDIUM", "HIGH", "XHIGH", "MAX"]);
const PROTOCOLS = new Set([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "google-vertex",
  "mistral-conversations",
]);

/** 常用内置供应商默认连接参数，与 builtin/providers/*.json 保持一致。 */
const PROVIDER_PRESETS = {
  deepseek: {
    name: "DeepSeek",
    protocol: "openai-responses",
    urls: {
      "openai-responses": "https://api.deepseek.com",
      "openai-completions": "https://api.deepseek.com",
      "anthropic-messages": "https://api.deepseek.com/anthropic",
    },
    defaultModel: "deepseek-chat",
  },
  openai: {
    name: "OpenAI",
    protocol: "openai-responses",
    urls: {
      "openai-responses": "https://api.openai.com/v1",
      "openai-completions": "https://api.openai.com/v1",
    },
    defaultModel: "gpt-4o",
  },
  anthropic: {
    name: "Anthropic",
    protocol: "anthropic-messages",
    urls: {
      "anthropic-messages": "https://api.anthropic.com",
    },
    defaultModel: "claude-sonnet-4-5",
  },
  google: {
    name: "Google",
    protocol: "google-generative-ai",
    urls: {
      "google-generative-ai": "https://generativelanguage.googleapis.com/v1beta",
    },
    defaultModel: "gemini-2.5-pro",
  },
  openrouter: {
    name: "OpenRouter",
    protocol: "openai-completions",
    urls: {
      "openai-completions": "https://openrouter.ai/api/v1",
    },
    defaultModel: "deepseek/deepseek-chat",
  },
  custom: {
    name: "Custom Provider",
    protocol: "openai-completions",
    urls: {
      "openai-completions": "https://api.openai.com/v1",
      "openai-responses": "https://api.openai.com/v1",
      "anthropic-messages": "https://api.anthropic.com",
      "google-generative-ai": "https://generativelanguage.googleapis.com/v1beta",
      "google-vertex": "https://aiplatform.googleapis.com/v1",
    },
    defaultModel: "",
  },
};

function printUsage() {
  process.stdout.write(`用法 / Usage:
  node setup.mjs                         交互式配置向导
  node setup.mjs configure [options]     非交互写入 userdata/config.json
  node setup.mjs check [options]         检查 config.json 与运行环境
  node setup.mjs verify --bin <path>     启动 LinguaGacha 并验证 ACP v1 握手

configure 选项:
  --provider <id>         供应商 ID（如 deepseek / openai / anthropic / google / openrouter / custom）
  --model <model_id>      远端模型标识（如 deepseek-chat）
  --api-key <key>         API Key（推荐优先用 --api-key-env 避免留在命令历史）
  --api-key-env <var>     从指定环境变量读取 API Key
  --protocol <proto>      可选；传输协议（省略时取供应商默认协议）
  --api-url <url>         可选；接口根地址（省略时取供应商默认地址）
  --name <display_name>   可选；供应商显示名
  --thinking <level>      可选；DEFAULT/OFF/LOW/MEDIUM/HIGH/XHIGH/MAX（默认 DEFAULT）
  --concurrency <n>       可选；并发上限，非负整数（默认 0 自动）
  --app-language <ZH|EN>  可选；界面/默认语言（默认 ZH）
  --app-root <dir>        可选；便携安装目录（写入 <dir>/userdata/config.json）
  --config <path>         可选；显式指定 config.json 路径（优先级最高）

check / verify 选项:
  --bin <path>            LinguaGacha 可执行文件路径（cli.exe / LinguaGacha / LinguaGacha.AppImage）
  --app-root <dir>        便携安装目录
  --config <path>         显式指定 config.json 路径
  --timeout-ms <ms>       verify 握手超时毫秒数（默认 30000）
`);
}

function parseArgs(argv) {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith("--") ? args.shift() : "wizard";
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === "--help" || token === "-h") {
      return { command: "help", options };
    }
    if (!token.startsWith("--")) {
      throw new Error(`未知位置参数: ${token}`);
    }
    const key = token.slice(2);
    const next = args[index + 1];
    if (next === undefined || next.startsWith("--")) {
      options[key] = true;
    } else {
      options[key] = next;
      index += 1;
    }
  }
  return { command, options };
}

function hasLinuxDisplaySession(env = process.env) {
  if ((env["DISPLAY"] ?? "") !== "") return true;
  return (env["XDG_RUNTIME_DIR"] ?? "") !== "" && (env["WAYLAND_DISPLAY"] ?? "") !== "";
}

function resolveDefaultConfigPath(options) {
  if (typeof options["config"] === "string" && options["config"].trim() !== "") {
    return path.resolve(options["config"].trim());
  }
  if (typeof options["app-root"] === "string" && options["app-root"].trim() !== "") {
    return path.join(path.resolve(options["app-root"].trim()), "userdata", "config.json");
  }
  return path.join(os.homedir(), "LinguaGacha", "userdata", "config.json");
}

function readExistingConfig(configPath) {
  if (!fs.existsSync(configPath)) return {};
  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`现有配置文件不是 JSON 对象: ${configPath}`);
  }
  return parsed;
}

function writeConfigAtomically(configPath, payload) {
  const directory = path.dirname(configPath);
  fs.mkdirSync(directory, { recursive: true });
  const tempPath = `${configPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tempPath, configPath);
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(configPath, 0o600);
    } catch {
      // 某些挂载文件系统不支持 chmod，忽略即可。
    }
  }
}

function applyProviderConfig(existingConfig, input) {
  const providerId = input.provider.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(providerId)) {
    throw new Error(`非法 provider ID: ${input.provider}`);
  }
  const preset = PROVIDER_PRESETS[providerId] ?? PROVIDER_PRESETS.custom;
  const protocol = (input.protocol || preset.protocol).trim();
  if (!PROTOCOLS.has(protocol)) {
    throw new Error(`不支持的 protocol: ${protocol}`);
  }
  const apiUrl = (input.apiUrl || preset.urls[protocol] || "").trim();
  if (apiUrl === "") {
    throw new Error("缺少 api-url，请通过 --api-url 显式指定接口根地址");
  }
  const apiKey = input.apiKey.trim();
  if (apiKey === "") {
    throw new Error("缺少 API Key，请通过 --api-key-env 或 --api-key 提供");
  }
  const modelId = input.model.trim();
  if (modelId === "") {
    throw new Error("缺少模型标识，请通过 --model 提供");
  }
  const thinking = (input.thinking || "DEFAULT").trim().toUpperCase();
  if (!THINKING_LEVELS.has(thinking)) {
    throw new Error(`不支持的 thinking 等级: ${thinking}`);
  }
  const concurrency = Number.parseInt(String(input.concurrency ?? "0"), 10);
  if (!Number.isInteger(concurrency) || concurrency < 0) {
    throw new Error(`concurrency 必须为非负整数: ${input.concurrency}`);
  }

  const nextConfig = { ...existingConfig };
  if (typeof input.appLanguage === "string" && input.appLanguage.trim() !== "") {
    nextConfig["app_language"] = input.appLanguage.trim().toUpperCase();
  } else if (typeof nextConfig["app_language"] !== "string") {
    nextConfig["app_language"] = "ZH";
  }

  const providers = Array.isArray(nextConfig["providers"])
    ? nextConfig["providers"].filter((item) => typeof item === "object" && item !== null)
    : [];

  const matchedProvider = providers.find(
    (item) => item["provider"] === providerId && item["api_url"] === apiUrl,
  );
  const modelUuid = randomUUID();
  const newModelEntry = {
    id: modelUuid,
    model_id: modelId,
    thinking: { level: thinking },
    threshold: {
      input_token_limit: 768,
      output_token_limit: 0,
      concurrency_limit: concurrency,
      rpm_limit: 0,
    },
  };

  let activeModelId = modelUuid;
  if (matchedProvider) {
    matchedProvider["protocol"] = protocol;
    matchedProvider["api_key"] = apiKey;
    if (input.name) matchedProvider["name"] = input.name.trim();
    const models = Array.isArray(matchedProvider["models"]) ? matchedProvider["models"] : [];
    const existingModel = models.find(
      (item) => typeof item === "object" && item !== null && item["model_id"] === modelId,
    );
    if (existingModel && typeof existingModel["id"] === "string" && existingModel["id"] !== "") {
      existingModel["thinking"] = newModelEntry.thinking;
      existingModel["threshold"] = {
        ...(typeof existingModel["threshold"] === "object" && existingModel["threshold"] !== null
          ? existingModel["threshold"]
          : {}),
        concurrency_limit: concurrency,
      };
      activeModelId = existingModel["id"];
    } else {
      models.push(newModelEntry);
      matchedProvider["models"] = models;
    }
  } else {
    providers.push({
      id: randomUUID(),
      provider: providerId,
      name: (input.name || preset.name || providerId).trim(),
      protocol,
      api_url: apiUrl,
      api_key: apiKey,
      models: [newModelEntry],
    });
  }

  nextConfig["providers"] = providers;
  const selection =
    typeof nextConfig["model_selection"] === "object" && nextConfig["model_selection"] !== null
      ? { ...nextConfig["model_selection"] }
      : {
          agent: activeModelId,
          agent_search: null,
          agent_media: null,
          agent_batch_translation: null,
        };
  selection["agent"] = activeModelId;
  nextConfig["model_selection"] = selection;
  delete nextConfig["models"];

  return { config: nextConfig, activeModelId };
}

function runConfigure(options) {
  const configPath = resolveDefaultConfigPath(options);
  let apiKey = typeof options["api-key"] === "string" ? options["api-key"] : "";
  if (typeof options["api-key-env"] === "string" && options["api-key-env"].trim() !== "") {
    const envName = options["api-key-env"].trim();
    apiKey = process.env[envName] ?? "";
    if (apiKey.trim() === "") {
      throw new Error(`环境变量 ${envName} 未设置或为空`);
    }
  }
  const existing = readExistingConfig(configPath);
  const { config, activeModelId } = applyProviderConfig(existing, {
    provider: String(options["provider"] ?? ""),
    protocol: typeof options["protocol"] === "string" ? options["protocol"] : "",
    apiUrl: typeof options["api-url"] === "string" ? options["api-url"] : "",
    apiKey,
    model: String(options["model"] ?? ""),
    name: typeof options["name"] === "string" ? options["name"] : "",
    thinking: typeof options["thinking"] === "string" ? options["thinking"] : "DEFAULT",
    concurrency: typeof options["concurrency"] === "string" ? options["concurrency"] : "0",
    appLanguage: typeof options["app-language"] === "string" ? options["app-language"] : "",
  });
  writeConfigAtomically(configPath, config);
  process.stdout.write(`${JSON.stringify({ ok: true, configPath, activeModelId }, null, 2)}\n`);
}

function inspectConfig(configPath) {
  if (!fs.existsSync(configPath)) {
    return { ok: false, reason: `未找到配置文件: ${configPath}`, configPath };
  }
  const config = readExistingConfig(configPath);
  const providers = Array.isArray(config["providers"]) ? config["providers"] : [];
  const agentId =
    typeof config["model_selection"] === "object" && config["model_selection"] !== null
      ? config["model_selection"]["agent"]
      : "";

  let matchedProvider = null;
  let matchedModel = null;
  for (const provider of providers) {
    if (typeof provider !== "object" || provider === null) continue;
    const models = Array.isArray(provider["models"]) ? provider["models"] : [];
    for (const model of models) {
      if (typeof model === "object" && model !== null && model["id"] === agentId) {
        matchedProvider = provider;
        matchedModel = model;
        break;
      }
    }
    if (matchedModel) break;
  }

  if (!matchedProvider || !matchedModel) {
    return {
      ok: false,
      reason: "model_selection.agent 未指向 providers 中的有效模型",
      configPath,
    };
  }
  const apiKey = typeof matchedProvider["api_key"] === "string" ? matchedProvider["api_key"] : "";
  if (apiKey.trim() === "" || apiKey.trim() === "no_key_required") {
    return {
      ok: false,
      reason: `主控供应商 ${matchedProvider["provider"]} 尚未配置有效 API Key`,
      configPath,
    };
  }

  return {
    ok: true,
    configPath,
    provider: matchedProvider["provider"],
    protocol: matchedProvider["protocol"],
    apiUrl: matchedProvider["api_url"],
    modelId: matchedModel["model_id"],
    needsHeadlessFlag: process.platform === "linux" && !hasLinuxDisplaySession(),
  };
}

function buildAcpSpawnSpec(binPath) {
  const resolved = path.resolve(binPath);
  const baseName = path.basename(resolved).toLowerCase();
  if (baseName === "cli.exe") {
    return { command: resolved, args: ["acp"] };
  }
  const args = [];
  if (process.platform === "linux" && !hasLinuxDisplaySession()) {
    args.push("--ozone-platform=headless");
  }
  args.push("--cli", "acp");
  return { command: resolved, args };
}

async function runVerify(options) {
  const binPath = typeof options["bin"] === "string" ? options["bin"].trim() : "";
  if (binPath === "") {
    throw new Error("verify 需要通过 --bin 指定 LinguaGacha 可执行文件路径");
  }
  const timeoutMs = Number.parseInt(String(options["timeout-ms"] ?? "30000"), 10);
  const { command, args } = buildAcpSpawnSpec(binPath);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "lg-acp-verify-"));

  try {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
      let stderr = "";
      let buffer = "";
      const responses = new Map();

      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`ACP 握手超时（${timeoutMs}ms）。stderr:\n${stderr}`));
      }, timeoutMs);

      const finish = (err, value) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(value);
      };

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", (err) => finish(err));
      child.on("exit", (code) => {
        if (!responses.has(1) || !responses.has(2)) {
          finish(new Error(`LinguaGacha 提前退出（code=${code}）。stderr:\n${stderr}`));
        }
      });

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed === "") continue;
          let message;
          try {
            message = JSON.parse(trimmed);
          } catch {
            finish(new Error(`stdout 出现非 JSON-RPC 输出: ${trimmed}`));
            return;
          }
          if (message.id !== undefined) {
            responses.set(message.id, message);
          }
          if (responses.has(1) && responses.has(2)) {
            child.stdin.end();
            finish(null, {
              command,
              args,
              initialize: responses.get(1),
              sessionOptions: responses.get(2),
            });
          }
        }
      });

      const send = (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`);
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientInfo: { name: "linguagacha-acp-setup", version: "1.0.0" },
          clientCapabilities: { elicitation: { form: {} } },
        },
      });
      send({
        jsonrpc: "2.0",
        id: 2,
        method: "session/options",
        params: { cwd },
      });
    });

    process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

async function runWizard(options) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const defaultConfigPath = resolveDefaultConfigPath(options);
    process.stdout.write("LinguaGacha ACP 无 GUI 配置向导\n\n");
    const configPath =
      (await rl.question(`config.json 路径 [${defaultConfigPath}]: `)).trim() || defaultConfigPath;
    const provider =
      (
        await rl.question(
          "供应商 ID (deepseek/openai/anthropic/google/openrouter/custom) [deepseek]: ",
        )
      ).trim() || "deepseek";
    const preset = PROVIDER_PRESETS[provider.toLowerCase()] ?? PROVIDER_PRESETS.custom;
    const protocol =
      (await rl.question(`传输协议 [${preset.protocol}]: `)).trim() || preset.protocol;
    const defaultUrl = preset.urls[protocol] ?? "";
    const apiUrl = (await rl.question(`API 根地址 [${defaultUrl}]: `)).trim() || defaultUrl;
    const model =
      (await rl.question(`模型 ID [${preset.defaultModel}]: `)).trim() || preset.defaultModel;
    const apiKey = (await rl.question("API Key: ")).trim();
    const thinking =
      (await rl.question("思考等级 (DEFAULT/OFF/LOW/MEDIUM/HIGH) [DEFAULT]: "))
        .trim()
        .toUpperCase() || "DEFAULT";

    const existing = readExistingConfig(configPath);
    const { config, activeModelId } = applyProviderConfig(existing, {
      provider,
      protocol,
      apiUrl,
      apiKey,
      model,
      thinking,
    });
    writeConfigAtomically(configPath, config);
    process.stdout.write(`\n已写入配置: ${configPath}\n主控模型条目 ID: ${activeModelId}\n`);

    const binPath = (
      await rl.question("\n可选：输入 LinguaGacha 可执行文件路径以验证 ACP 握手（回车跳过）: ")
    ).trim();
    if (binPath !== "") {
      await runVerify({ bin: binPath });
    }
  } finally {
    rl.close();
  }
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (command === "help") {
    printUsage();
    return;
  }
  if (command === "configure") {
    runConfigure(options);
    return;
  }
  if (command === "check") {
    const report = inspectConfig(resolveDefaultConfigPath(options));
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (command === "verify") {
    await runVerify(options);
    return;
  }
  if (command === "wizard") {
    await runWizard(options);
    return;
  }
  throw new Error(`未知子命令: ${command}`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
