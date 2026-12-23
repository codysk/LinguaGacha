import { read_json_string } from "../domain/json";
import { default_native_fs as fs } from "../native/native-fs";
import path from "node:path";

import { build_cli_help, build_headless_hint, write_stderr, write_stdout } from "./cli-output";
import { CLIUsageError, parse_cli_args, type CLIAgentCommandOptions } from "./cli-parser";
import { run_cli_acp_command, run_cli_agent_command, run_cli_command } from "./cli-runner";
import type { BackendWorkerExecution } from "../backend/worker/worker-execution";

/** 入口读取的宿主事实；生产沿用进程默认值，测试注入以覆盖平台与显示会话。 */
export interface CLIEntryHost {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  process_argv: readonly string[]; // 完整进程参数，Ozone 平台在 `--cli` 之前
}

/**
 * 执行 CLI 入口并返回进程退出码；worker_execution 由产品入口显式决定 Backend worker 执行配置。
 */
export async function run_cli_entry(
  argv: string[],
  app_root: string,
  worker_execution: BackendWorkerExecution,
  host: CLIEntryHost = {
    platform: process.platform,
    env: process.env,
    process_argv: process.argv,
  },
): Promise<number> {
  try {
    const parse_result = parse_cli_args(argv);
    if (parse_result.kind === "help") {
      write_stdout(build_cli_help(parse_result.command));
      return 0;
    }
    if (parse_result.kind === "version") {
      write_stdout(read_cli_version(app_root));
      return 0;
    }
    const { command } = parse_result;
    if (command.command === "agent" || command.command === "acp") {
      // 绘字依赖 Chromium 离屏窗口；Ozone 平台在进程启动时选定，缺失时只能由调用方重新发起。
      if (needs_headless_switch(host.platform, host.env, host.process_argv)) {
        write_stderr(build_headless_hint(host.platform, argv));
        return 1;
      }
      return command.command === "acp"
        ? await run_cli_acp_command(app_root, worker_execution)
        : await run_agent_command(app_root, command, worker_execution);
    }
    await run_cli_command(app_root, command, worker_execution);
    return 0;
  } catch (error) {
    if (error instanceof CLIUsageError) {
      write_stderr(error.message);
      write_stderr(build_cli_help());
      return error.exitCode;
    }
    write_stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/** Linux 上 Chromium 找到显示会话的两个来源；全部缺失时才需要 Ozone headless。 */
function has_linux_display_session(env: NodeJS.ProcessEnv): boolean {
  if ((env["DISPLAY"] ?? "") !== "") return true;
  return (env["XDG_RUNTIME_DIR"] ?? "") !== "" && (env["WAYLAND_DISPLAY"] ?? "") !== "";
}

/** 仅 Linux 无显示会话、且调用方未传 `--ozone-platform` 时为真。 */
export function needs_headless_switch(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  argv: readonly string[],
): boolean {
  if (platform !== "linux" || has_linux_display_session(env)) return false;
  return !argv.some((arg) => arg === "--ozone-platform" || arg.startsWith("--ozone-platform="));
}

/**
 * Agent 命令耗时且无人值守：首次中断信号只请求停止并等收尾，再次中断才立即退出。
 */
async function run_agent_command(
  app_root: string,
  command: CLIAgentCommandOptions,
  worker_execution: BackendWorkerExecution,
): Promise<number> {
  const stop = new AbortController();
  const on_interrupt = () => {
    if (stop.signal.aborted) {
      write_stderr("Interrupted again. Exiting without cleanup.");
      process.exit(130);
    }
    write_stderr("Stopping agent and cleaning up. Press Ctrl+C again to exit immediately.");
    stop.abort(new Error("Agent command interrupted."));
  };
  // 持续监听：首次请求停止并等收尾，收尾期间的再次中断才立即退出。
  process.on("SIGINT", on_interrupt);
  process.on("SIGTERM", on_interrupt);
  try {
    await run_cli_agent_command(app_root, command, worker_execution, stop.signal);
    return 0;
  } catch (error) {
    if (stop.signal.aborted) {
      write_stderr("Agent command interrupted.");
      return 130;
    }
    throw error;
  } finally {
    process.removeListener("SIGINT", on_interrupt);
    process.removeListener("SIGTERM", on_interrupt);
  }
}

/**
 * 版本优先读取发布包旁的 version.txt，开发态回退 package.json。
 */
function read_cli_version(app_root: string): string {
  const version_path = path.join(app_root, "version.txt");
  if (fs.exists(version_path)) {
    return fs.read_text_file(version_path, "utf-8").trim();
  }
  const package_path = path.join(process.cwd(), "package.json");
  if (fs.exists(package_path)) {
    const package_json = JSON.parse(fs.read_text_file(package_path, "utf-8")) as {
      version?: unknown;
    };
    return read_json_string(package_json.version, "0.0.0");
  }
  return "0.0.0";
}
