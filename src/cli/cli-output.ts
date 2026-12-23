import { AGENT_QUESTION_TIMEOUT_MS } from "../shared/agent";
import type { CLICommandName } from "./cli-parser";

/**
 * 构造全局帮助文本，入口名按平台展示真实可用的 CLI 调用方式。
 */
function build_global_help_text(executable_name: string): string {
  return `全局参数 | Global Options:
  --help                 显示帮助 | Show help
  --version              显示版本 | Show version

命令 | Commands:
  translate              执行翻译任务 | Run translation task
  agent                  交给 Agent 按 GUI 默认流程处理 | Run the Agent with the GUI default flow
  acp                    以 stdio 启动 ACP Agent 服务 | Serve the ACP Agent over stdio

示例 | Samples:
  ${executable_name} translate --input <文件或目录 | file-or-dir> --output-dir <目录 | dir> --target-language <语言码 | code>
  ${executable_name} agent --input <漫画目录 | manga-dir> --output-dir <目录 | dir>
  ${executable_name} acp

更多说明 | More Info:
  https://github.com/neavo/LinguaGacha/wiki/CLIMode
  https://github.com/neavo/LinguaGacha/wiki/CLIModeEN

`;
}

/**
 * 构造单命令帮助文本，只暴露该命令实际支持的文件进出参数。
 */
function build_command_help_text(executable_name: string): string {
  return `用法 | Usage:
  ${executable_name} translate --input <文件或目录 | file-or-dir> --output-dir <目录 | dir> --target-language <语言码 | code> [--source-language <语言码 | code>]

参数 | Options:
  --input                必填，可重复；文件或目录 | Required, repeatable; file or directory
  --output-dir           必填；输出目录 | Required; output directory
  --target-language      必填；不允许 ALL | Required; does not allow ALL
  --source-language      可选，默认 ALL（关闭源语言预过滤） | Optional, ALL disables the source language filter (default)
  --prompt               可选；.txt 翻译提示词 | Optional; .txt translation prompt
  --glossary             可选；.json / .xlsx 术语表 | Optional; .json / .xlsx glossary
  --pre-replacement      可选；.json / .xlsx 译前替换规则 | Optional; .json / .xlsx pre-translation replacements
  --post-replacement     可选；.json / .xlsx 译后替换规则 | Optional; .json / .xlsx post-translation replacements
  --text-preserve        可选；.json / .xlsx 文本保护规则 | Optional; .json / .xlsx text preserve rules

示例 | Sample:
  ${executable_name} translate --input ./game --output-dir ./out --target-language ZH

更多说明 | More Info:
  https://github.com/neavo/LinguaGacha/wiki/CLIMode
  https://github.com/neavo/LinguaGacha/wiki/CLIModeEN

`;
}

/**
 * 构造 agent 命令帮助文本，说明它与 GUI 拖入来源共用同一份默认指令。
 */
function build_agent_help_text(executable_name: string): string {
  return `用法 | Usage:
  ${executable_name} agent --input <本机路径 | local-path> --output-dir <目录 | dir> [--target-language <语言码 | code>] [--source-language <语言码 | code>] [--prompt <.txt>]

参数 | Options:
  --input                必填，可重复；本机文件或目录，由 Agent 识别材料 | Required, repeatable; local file or directory
  --output-dir           必填；须已存在，译图与工程 .lg 保留在此 | Required; must exist, keeps translated images and the .lg project
  --target-language      可选，默认 ZH | Optional, ZH by default
  --source-language      可选，默认 ALL | Optional, ALL by default
  --prompt               可选；.txt 替换默认指令正文 | Optional; .txt replacing the default request text

说明 | Notes:
  与 GUI 拖入来源后发送的默认指令一致：识别来源 → 提取术语 → 翻译 → 审校 → 导出。
  Agent 提问时无人值守，${Math.round(AGENT_QUESTION_TIMEOUT_MS / 60_000)} 分钟后默认采用第 1 项，问题输出到 stderr。
  Uses the same default request as dropping sources into the GUI. Questions default to option 1 after ${Math.round(AGENT_QUESTION_TIMEOUT_MS / 60_000)} min and are printed to stderr.
  模型与并发沿用桌面端配置 | Model and concurrency come from the desktop app configuration.
  无桌面的 Linux 服务器须以 --ozone-platform=headless 启动，缺失时命令会给出完整命令行 | On a headless Linux server start with --ozone-platform=headless; the command prints the full invocation when it is missing

示例 | Sample:
  ${executable_name} agent --input ./manga --output-dir ./out

更多说明 | More Info:
  https://github.com/neavo/LinguaGacha/wiki/CLIMode
  https://github.com/neavo/LinguaGacha/wiki/CLIModeEN

`;
}

function build_acp_help_text(executable_name: string): string {
  return `用法 | Usage:
  ${executable_name} acp

说明 | Notes:
  通过 stdin/stdout 提供 ACP v1 NDJSON JSON-RPC；stdout 不输出日志。
  Serves ACP v1 NDJSON JSON-RPC over stdin/stdout; stdout contains protocol frames only.
  session/new 的 cwd 是会话文件根与输出根，成果保留在 cwd/linguagacha-output/<sessionId>/。
  session/new cwd is the session file/output root; results remain under cwd/linguagacha-output/<sessionId>/.
  模型与并发沿用桌面端配置 | Model and concurrency come from the desktop app configuration.
  无桌面的 Linux 服务器须以 --ozone-platform=headless 启动。
  On a headless Linux server start the executable with --ozone-platform=headless.

`;
}

/**
 * 输出 CLI 帮助文本；命令帮助只展示当前命令需要的参数。
 */
export function build_cli_help(
  command?: CLICommandName,
  platform: NodeJS.Platform = process.platform,
): string {
  const executable_name = resolve_cli_executable_name(platform);
  if (command === "agent") return build_agent_help_text(executable_name);
  if (command === "acp") return build_acp_help_text(executable_name);
  return command === undefined
    ? build_global_help_text(executable_name)
    : build_command_help_text(executable_name);
}

/**
 * Windows 有轻量 cli.exe；macOS 与 Linux 直接通过主程序显式 --cli 进入命令模式。
 */
function resolve_cli_executable_name(platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return "cli.exe";
  }
  if (platform === "darwin") {
    return "LinguaGacha --cli";
  }
  return "LinguaGacha.AppImage --cli";
}

/**
 * 无显示会话下 `agent` 命令无法启动时，给出可直接复制执行的完整命令行。
 * Ozone 平台在进程启动时选定，必须在 `--cli` 之前作为主程序参数传入。
 */
export function build_headless_hint(platform: NodeJS.Platform, argv: readonly string[]): string {
  const executable = resolve_cli_executable_name(platform).split(" ");
  const quoted = argv.map((arg) => (/\s/u.test(arg) ? JSON.stringify(arg) : arg));
  const command = [
    ...executable.slice(0, -1),
    "--ozone-platform=headless",
    ...executable.slice(-1),
    ...quoted,
  ];
  return [
    "未检测到显示会话。绘字需要 Chromium，在无桌面的 Linux 服务器上须以 Ozone headless 平台启动。",
    "No display session found. Rendering text into images needs Chromium, which must start with the Ozone headless platform on a headless Linux server.",
    "",
    `  ${command.join(" ")}`,
    "",
  ].join("\n");
}

/**
 * stdout 写入口集中在这里，方便测试替换并保持换行语义一致。
 */
export function write_stdout(message: string): void {
  process.stdout.write(message.endsWith("\n") ? message : `${message}\n`);
}

/**
 * stderr 写入口集中在这里，错误路径不混入业务服务。
 */
export function write_stderr(message: string): void {
  process.stderr.write(message.endsWith("\n") ? message : `${message}\n`);
}
