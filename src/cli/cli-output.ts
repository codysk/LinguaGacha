import type { Writable } from "node:stream";
import { format_agent_translation_request } from "../shared/agent-input-steps";
import { create_text_resolver } from "../shared/i18n";

const CLI_WIKI_URL_ZH = "https://github.com/neavo/LinguaGacha/wiki/CLIMode";
const CLI_WIKI_URL_EN = "https://github.com/neavo/LinguaGacha/wiki/CLIModeEN";

/** 复用实际翻译指令，仅为帮助页缩进非空行。 */
function translate_example(locale: "zh-CN" | "en-US"): string {
  const { text } = format_agent_translation_request(create_text_resolver(locale), ["<path>"]);
  return text.replace(/^(.+)/gmu, "  $1");
}

function resolve_cli_executable_name(platform: NodeJS.Platform): string {
  return platform === "win32"
    ? "cli.exe"
    : platform === "darwin"
      ? "LinguaGacha --cli"
      : "./LinguaGacha.AppImage --cli";
}

/** 全局帮助和子命令帮助共用同一份无人值守用法说明。 */
export function build_cli_help(): string {
  const executable = resolve_cli_executable_name(process.platform);
  return `无人值守 | Unattended CLI

translate - 翻译文件或目录 | Translate a file or directory:
  ${executable} translate -i <path> -t <code> [-o <dir>] [-c <file>]

  -i, --input            必填，指定一个文件或目录
                         Required. Specify one file or directory.
  -t, --target-language  必填，目标语言，不能为 ALL
                         Required. Target language other than ALL.
  -o, --output           输出目录，默认使用输入所在目录
                         Output directory. Defaults to the input's parent.
  -c, --config           只读配置文件，默认使用 userdata/config.json
                         Read-only settings file. Defaults to userdata/config.json.

  示例 | Examples:
    ${executable} translate -i ./manga -t ZH
    ${executable} translate -i ./game -t EN -o ./out -c ./config.json

run - 按提示词执行任务 | Run with a custom prompt:
  ${executable} run -p <text> -t <code> [-o <dir>] [-c <file>]

  -p, --prompt           必填，直接传入提示词文本
                         Required. Pass the prompt as text.
  -t, --target-language  必填，目标语言，不能为 ALL
                         Required. Target language other than ALL.
  -o, --output           输出目录，默认使用当前目录
                         Output directory. Defaults to the current directory.
  -c, --config           只读配置文件，默认使用 userdata/config.json
                         Read-only settings file. Defaults to userdata/config.json.

  示例 | Examples:
    ${executable} run -p "列出可用的翻译步骤" -t ZH

acp - 以 stdio 提供 ACP v1 Agent 服务端 | Serve ACP v1 Agent over stdio:
  ${executable} acp

  说明 | Notes:
    通过标准输入输出与外部 ACP 客户端交互，进程不向 stdout 写入非协议文本。
    Linux 无显示会话须在 --cli 前附加 --ozone-platform=headless。
    Communicates with an external ACP client over stdio; stdout is reserved for ACP messages.
    On headless Linux without a display session, pass --ozone-platform=headless before --cli.

全局选项 | Global options:
  -h, --help             查看帮助 | Show help
  -v, --version          查看版本 | Show version

translate 启动提示词 | Default translate startup prompt:

  [ZH]
${translate_example("zh-CN")}

  [EN]
${translate_example("en-US")}

文档 | Docs:
  ZH: ${CLI_WIKI_URL_ZH}
  EN: ${CLI_WIKI_URL_EN}
`;
}

/** Linux 无显示会话下提示调用方以 Ozone headless 平台重新启动。 */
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

/** 结束每一行，方便调用方实时读取 JSONL。 */
export function write_stdout(message: string): void {
  process.stdout.write(message.endsWith("\n") ? message : message + "\n");
}

/** 启动错误、用法和备份提醒独立于任务事件流。 */
export function write_stderr(message: string): void {
  process.stderr.write(message.endsWith("\n") ? message : message + "\n");
}

/** 产品入口会主动退出进程。管道尚有缓冲时，用最后一次写入回调等待前面的事件排完。 */
export async function flush_cli_output(stream: Writable): Promise<void> {
  if (stream.writableLength === 0) return;
  await new Promise<void>((resolve, reject) =>
    stream.write("", (error) => (error ? reject(error) : resolve())),
  );
}
