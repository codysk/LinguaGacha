import { randomUUID } from "node:crypto";
import path from "node:path";

import {
  AGENT_CHAT_EVENT_TOPIC,
  AGENT_QUESTION_TIMEOUT_MS,
  type AgentChatChange,
  type AgentChatSnapshot,
  type AgentPendingQuestion,
} from "../../shared/agent";
import { format_i18n_message, type LocaleKey } from "../../shared/i18n";
import { format_agent_reference } from "../../shared/agent-reference";
import {
  is_json_record,
  read_json_record,
  read_json_string,
  type JsonRecord,
} from "../../domain/json";
import { default_native_fs as fs } from "../../native/native-fs";
import type { CLIAgentCommandOptions } from "../cli-parser";
import { write_stderr } from "../cli-output";
import type { CLIJsonStatusReporter } from "../cli-status-reporter";

type CLIJobStatusReporter = Pick<
  CLIJsonStatusReporter,
  "emit_started" | "emit_progress" | "emit_finished"
>;

/** Agent 命令只用到服务的这几项能力，便于用桩驱动完整回合。 */
export interface CLIAgentJobProject {
  agent: {
    get_snapshot(): AgentChatSnapshot;
    input_command(
      kind: "send",
      request: JsonRecord,
    ): Promise<{ revision: number; status: string }>;
  };
  gate: { subscribe(listener: () => void): () => void };
}

export interface CLIAgentJobServices {
  app: {
    settings: { set_transient_overrides(overrides: JsonRecord | null): void };
  };
  create_project(request: JsonRecord): Promise<JsonRecord>; // job 从回执读取 projectId
  close_project(id: string): Promise<unknown>; // 回执不参与 job 结果
  projects: { require(id: string): CLIAgentJobProject };
}

/** 一次 Agent 命令的终态，供入口层决定退出码与上报。 */
export type CLIAgentJobResult =
  | { status: "done"; projectId: string }
  | { status: "error"; projectId: string | null; error: unknown };

const AGENT_IDLE_POLL_INTERVAL_MS = 250; // 订阅是主信号，轮询只兜底事件丢失
const CLI_AGENT_PROJECT_FILE_NAME = "agent-job.lg";

/**
 * 等待 Agent 回到空闲。批量工具在回合内同步等待完成，排队输入也在同一次运行内排空，
 * 因此 `state === "idle"` 即表示本轮全部结束。
 */
export async function wait_for_agent_idle(
  project: CLIAgentJobProject,
  signal?: AbortSignal,
): Promise<void> {
  if (project.agent.get_snapshot().state === "idle") return;
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const on_change = () => {
      if (project.agent.get_snapshot().state !== "idle") return;
      cleanup();
      resolve();
    };
    const on_abort = () => {
      cleanup();
      reject(signal?.reason ?? new Error("Agent wait aborted."));
    };
    const cleanup = () => {
      unsubscribe();
      clearInterval(timer);
      signal?.removeEventListener("abort", on_abort);
    };
    const unsubscribe = project.gate.subscribe(on_change);
    const timer = setInterval(on_change, AGENT_IDLE_POLL_INTERVAL_MS);
    signal?.addEventListener("abort", on_abort);
    on_change();
  });
}

/**
 * 把 Agent 会话事件流接到上报器。`snapshot_seed` 只用来建立基线不输出进度，
 * `chat_update` 携带的变化连同当前快照一起交给上报器去重后输出。
 */
export function create_agent_progress_reporter(
  reporter: Pick<CLIJsonStatusReporter, "emit_agent_progress">,
  read_snapshot: () => AgentChatSnapshot | null,
): (topic: string, payload: unknown) => void {
  return (topic, payload) => {
    if (topic !== AGENT_CHAT_EVENT_TOPIC || !is_json_record(payload)) return;
    if (payload["type"] !== "chat_update" || !Array.isArray(payload["changes"])) return;
    const snapshot = read_snapshot();
    if (snapshot === null) return;
    reporter.emit_agent_progress(payload["changes"] as AgentChatChange[], snapshot);
  };
}

/**
 * 执行 Agent 命令：建工程、发默认指令、等空闲。工程与译图保留在输出目录，供 GUI 接续。
 */
export async function run_cli_agent_job(
  backend_services: CLIAgentJobServices,
  command: CLIAgentCommandOptions,
  status_reporter: CLIJobStatusReporter,
  signal?: AbortSignal,
): Promise<CLIAgentJobResult> {
  status_reporter.emit_started();
  const output_dir = path.resolve(command.outputDir);
  let project_id: string | null = null; // 只有成功创建后才需要卸载工程
  let transient_overrides_active = false; // 防止输入校验失败时写入多余撤销调用
  const failures: unknown[] = []; // 按发生顺序保留业务与收尾错误，同时继续后续清理
  let turn_error: unknown = null; // 回合内部的模型或工具错误不会抛出发送命令，须读快照

  try {
    assert_existing_inputs(command, output_dir);
    backend_services.app.settings.set_transient_overrides({
      ...build_cli_default_preset_overrides(),
      // 固定交付目录让 Agent 的 getOutputPaths 直接得到 manual=false，不触发交付位置提问。
      translation_save_mode: "FIXED",
      translation_fixed_path: output_dir,
      output_folder_open_on_finish: false,
    });
    transient_overrides_active = true;
    const created = await backend_services.create_project({
      path: path.join(output_dir, CLI_AGENT_PROJECT_FILE_NAME),
      source_paths: [], // 来源由 Agent 在指令中按 @file 路径调查后导入
      languages: {
        source_language: command.sourceLanguage,
        target_language: command.targetLanguage,
      },
    });
    project_id = read_json_string(read_json_record(created.project).projectId);
    const project = backend_services.projects.require(project_id);
    await project.agent.input_command("send", {
      chatId: project.agent.get_snapshot().chatId,
      commandId: randomUUID(), // 幂等键按本次调用唯一，重试不与历史命令冲突
      text: build_cli_agent_request(command),
    });
    await wait_for_agent_idle(project, signal);
    turn_error = read_turn_error(project);
  } catch (error) {
    failures.push(error);
  }

  if (transient_overrides_active) {
    try {
      backend_services.app.settings.set_transient_overrides(null);
    } catch (error) {
      failures.push(error);
    }
  }
  if (project_id !== null) {
    try {
      await backend_services.close_project(project_id);
    } catch (error) {
      failures.push(error);
    }
  }

  if (failures.length > 0 || turn_error !== null) {
    const error =
      failures.length === 0
        ? turn_error
        : failures.length === 1 && turn_error === null
          ? failures[0]
          : new AggregateError([...failures, ...(turn_error === null ? [] : [turn_error])]);
    status_reporter.emit_finished("error", error, [], undefined, build_result(output_dir, project_id));
    return { status: "error", projectId: project_id, error };
  }
  if (project_id === null) {
    // 走到这里说明建工程后未留下身份，属于不变量破坏，按失败上报而不是返回空标识。
    const error = new Error("Agent job finished without a project identity.");
    status_reporter.emit_finished("error", error);
    return { status: "error", projectId: null, error };
  }
  status_reporter.emit_finished("done", undefined, [], undefined, build_result(output_dir, project_id));
  return { status: "done", projectId: project_id };
}

/** 调用方可直接使用的结构化结果：工程可在 GUI 中打开接续，译图在输出目录下。 */
function build_result(output_dir: string, project_id: string | null): Record<string, unknown> {
  return {
    project_id: project_id,
    project_path: path.join(output_dir, CLI_AGENT_PROJECT_FILE_NAME),
    output_dir,
  };
}

/**
 * 与 GUI 拖入来源共用同一份指令：识别来源后，依次提取术语、翻译、审校、导出。
 */
export function build_cli_agent_request(command: CLIAgentCommandOptions): string {
  const t = (key: LocaleKey) => format_i18n_message("zh-CN", key);
  const references = command.inputPaths
    .map((input) => format_agent_reference({ kind: "file", path: path.resolve(input) }))
    .join("\n");
  const prompt =
    command.promptPath === null
      ? t("app.agent_input.import_sources")
      : read_prompt_text(command.promptPath);
  const steps = [
    ["app.agent_input.steps.glossary", "glossary"],
    ["app.agent_input.steps.translate", "translation"],
    ["app.agent_input.steps.review", "translation"],
    ["app.translation_export.action", "project-operation"],
  ] as const satisfies readonly (readonly [LocaleKey, string])[];
  const step_lines = steps.map(
    ([label_key, skill], index) =>
      `${index + 1}. ${t(label_key)} ${format_agent_reference({ kind: "skill", name: skill })}`,
  );
  return `${prompt}\n${references}\n\n${t("app.agent_input.steps_intro")}\n${step_lines.join("\n")}`;
}

/** Agent 提问时没有提问卡片，把问题与到期采用的默认选项写到 stderr 供值守人员查看。 */
export function report_agent_question(question: AgentPendingQuestion): void {
  const options = question.question.options.map(({ label }) => label).join(" | ");
  const minutes = Math.round(AGENT_QUESTION_TIMEOUT_MS / 60_000);
  write_stderr(
    `[agent] ${question.question.prompt} (${options}) -> ${minutes} 分钟后默认采用第 1 项 | defaulting to option 1 in ${minutes} min`,
  );
}

/** 提示词文件统一去掉 BOM 与首尾空白。 */
function read_prompt_text(file_path: string): string {
  return fs.read_text_file(file_path, "utf-8").replace(/^\uFEFF/u, "").trim();
}

/**
 * 本轮结果以最后一条用户消息条目为准：它代表刚受理的这次指令。
 * 回合内的模型或工具错误不会抛出发送命令，只落在条目状态上。
 */
function read_turn_error(project: CLIAgentJobProject): unknown {
  const snapshot = project.agent.get_snapshot();
  const round_index = snapshot.entries.findLastIndex((entry) => entry.kind === "user_message");
  if (round_index < 0) return null;
  const round = snapshot.entries[round_index];
  if (round === undefined || round.status === "success") return null;
  // 只看本轮用户消息之后的条目，历史轮次的修订结果不计入。
  const detail = snapshot.entries
    .slice(round_index + 1)
    .flatMap((entry): string[] => {
      if (entry.kind !== "tool_call" || entry.status !== "error" || !Array.isArray(entry.output))
        return [];
      return entry.output.filter((line): line is string => typeof line === "string");
    })
    .join("\n");
  const reason =
    round.status === "stopped"
      ? "Agent turn was stopped before completion."
      : "Agent turn ended with an error.";
  return new Error(detail === "" ? reason : `${reason}\n${detail}`);
}

/** CLI 不继承 GUI 默认预设。 */
function build_cli_default_preset_overrides(): JsonRecord {
  return {
    glossary_default_preset: "",
    text_preserve_default_preset: "",
    pre_translation_replacement_default_preset: "",
    post_translation_replacement_default_preset: "",
    translation_custom_prompt_default_preset: "",
  };
}

/** 输入与输出目录必须真实存在，避免建出空工程后才报错。 */
function assert_existing_inputs(command: CLIAgentCommandOptions, output_dir: string): void {
  for (const input_path of command.inputPaths) {
    if (!fs.exists(input_path)) {
      throw new Error(`Input path does not exist: ${input_path}`);
    }
  }
  if (command.promptPath !== null && !fs.exists(command.promptPath)) {
    throw new Error(`Prompt file does not exist: ${command.promptPath}`);
  }
  if (!fs.exists(output_dir) || !fs.stat(output_dir).isDirectory()) {
    throw new Error(`Output directory does not exist: ${output_dir}`);
  }
}
