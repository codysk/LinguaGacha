import type { ToolRegistration } from "@earendil-works/pi-durable";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  AgentContext,
  ClientCapabilities,
  ContentBlock,
  SessionUpdate,
  StopReason,
  ToolCallStatus,
} from "@agentclientprotocol/sdk";
import { methods, RequestError } from "@agentclientprotocol/sdk";

import {
  normalize_source_language_code,
  normalize_target_language_code,
  type ConfiguredSourceLanguageCode,
  type TargetLanguageCode,
} from "../../domain/language";
import { DEFAULT_PROJECT_LANGUAGE_SETTINGS } from "../../domain/project-settings";
import type { JsonRecord, JsonSnapshot } from "../../domain/json";
import {
  format_agent_path_request,
  format_agent_translation_text,
} from "../../shared/agent-input-steps";
import {
  AGENT_QUESTION_TIMEOUT_MS,
  type AgentChatEvent,
  type AgentChatSnapshot,
  type AgentEntry,
  type AgentPendingQuestion,
  type AgentQuestionResponse,
} from "../../shared/agent";
import { format_i18n_message, type LocaleKey } from "../../shared/i18n";
import { default_native_fs as fs } from "../../native/native-fs";
import type { AgentService, AgentRunSummary } from "../agent/agent-service";
import { is_inside_path } from "../agent/workspace/file-access";
import type { BackendServices } from "../bootstrap/backend-services";
import type { AgentRuntimeProject } from "../bootstrap/agent-runtime-host";
import { AcpAgentEventMapper } from "./acp-agent-event-mapper";
import { AcpAgentMcpSessions } from "./acp-agent-mcp";
import type {
  AcpAgentRuntime,
  AcpAgentRuntimeLoadOptions,
  AcpAgentRuntimePromptOptions,
  AcpAgentRuntimeRestoredSession,
  AcpAgentRuntimeResumeOptions,
  AcpAgentRuntimeSession,
  AcpAgentRuntimeSessionOptions,
  AcpAgentRuntimeSessionSummary,
} from "./acp-agent-runtime";

const OUTPUT_ROOT_NAME = "linguagacha-output";
const PROJECT_FILE_NAME = "project.lg";
const PROJECT_SIDECAR_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;
const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/u;

export type AcpAgentBackendRuntimeServices = Pick<
  BackendServices<AgentService>,
  "create_project" | "open_project" | "close_project" | "projects"
> & {
  app: {
    settings: BackendServices<AgentService>["app"]["settings"];
    metadata?: Pick<BackendServices<AgentService>["app"]["metadata"], "read_version_or_default">;
  };
  projects: {
    require(id: unknown): {
      agent?: AgentService;
      content: { update_project_settings(request: JsonRecord): Promise<unknown> };
    };
  };
};

type SessionBinding = {
  sessionId: string;
  cwd: string;
  outputDir: string;
  projectPath: string;
  sourceLanguage: ConfiguredSourceLanguageCode;
  targetLanguage: TargetLanguageCode;
  clientCapabilities: Readonly<ClientCapabilities>;
  client: AgentContext;
  mcp: AcpAgentMcpSessions;
  projectId: string | null;
  turnCount: number;
  mapper: AcpAgentEventMapper | null;
  promptAbort: AbortController | null;
  promptDone: Promise<void> | null;
  closePromise: Promise<void> | null;
  closed: boolean;
};

/** 一条连接共用 Backend；真实产品回合串行运行，避免任务级设置覆盖互相污染。 */
export class AcpAgentBackendRuntime implements AcpAgentRuntime {
  private readonly sessions = new Map<string, SessionBinding>();
  private active: SessionBinding | null = null;
  public readonly agentVersion: string | undefined;

  public constructor(private readonly services: AcpAgentBackendRuntimeServices) {
    this.agentVersion = services.app.metadata?.read_version_or_default();
  }

  public async newSession(options: AcpAgentRuntimeSessionOptions): Promise<AcpAgentRuntimeSession> {
    const cwd = fs.real_path(options.cwd);
    const output_parent = path.join(cwd, OUTPUT_ROOT_NAME);
    await fs.make_dir_async(output_parent);
    const real_output_parent = fs.real_path(output_parent);
    if (!is_inside_path(cwd, real_output_parent)) {
      throw RequestError.invalidParams(
        { cwd },
        "LinguaGacha output directory resolves outside the session cwd",
      );
    }
    const requested_output = path.join(real_output_parent, options.sessionId);
    await fs.make_dir_async(requested_output);
    const outputDir = fs.real_path(requested_output);
    if (!is_inside_path(real_output_parent, outputDir)) {
      throw RequestError.invalidParams(
        { cwd },
        "LinguaGacha session directory resolves outside the output root",
      );
    }
    let mcp: AcpAgentMcpSessions;
    try {
      mcp = await AcpAgentMcpSessions.connect(cwd, options.mcpServers ?? []);
    } catch (error) {
      await fs.remove_async(outputDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    const binding: SessionBinding = {
      sessionId: options.sessionId,
      cwd,
      outputDir,
      projectPath: path.join(outputDir, PROJECT_FILE_NAME),
      sourceLanguage: options.sourceLanguage,
      targetLanguage: options.targetLanguage,
      clientCapabilities: options.clientCapabilities,
      client: options.client,
      mcp,
      projectId: null,
      turnCount: 0,
      mapper: null,
      promptAbort: null,
      promptDone: null,
      closePromise: null,
      closed: false,
    };
    this.sessions.set(binding.sessionId, binding);
    return this.bind_session_handle(binding);
  }

  public async resumeSession(
    options: AcpAgentRuntimeResumeOptions,
  ): Promise<AcpAgentRuntimeRestoredSession> {
    return await this.restore_session(options);
  }

  public async loadSession(
    options: AcpAgentRuntimeLoadOptions,
  ): Promise<AcpAgentRuntimeRestoredSession> {
    return await this.restore_session(options, options.observe);
  }

  public async listSessions(
    options: Readonly<{ cwd?: string | undefined }>,
  ): Promise<readonly AcpAgentRuntimeSessionSummary[]> {
    if (options.cwd === undefined) {
      return [...this.sessions.values()]
        .filter((binding) => !binding.closed)
        .map((binding) => ({
          sessionId: binding.sessionId,
          cwd: binding.cwd,
          ...(fs.exists(binding.projectPath)
            ? { updatedAt: new Date(fs.stat(binding.projectPath).mtimeMs).toISOString() }
            : {}),
        }));
    }
    const cwd = fs.real_path(options.cwd);
    const output_parent = path.join(cwd, OUTPUT_ROOT_NAME);
    if (!fs.exists(output_parent) || !fs.stat(output_parent).isDirectory()) return [];
    const real_output_parent = fs.real_path(output_parent);
    if (!is_inside_path(cwd, real_output_parent)) return [];

    const items: Array<AcpAgentRuntimeSessionSummary & { mtimeMs: number }> = [];
    for (const name of fs.read_dir_names(real_output_parent)) {
      if (!is_safe_session_id(name)) continue;
      const candidate_dir = path.join(real_output_parent, name);
      if (!fs.exists(candidate_dir) || !fs.stat(candidate_dir).isDirectory()) continue;
      const real_dir = fs.real_path(candidate_dir);
      if (!is_inside_path(real_output_parent, real_dir)) continue;
      const project_path = path.join(real_dir, PROJECT_FILE_NAME);
      if (!fs.exists(project_path)) continue;
      const stat = fs.stat(project_path);
      if (!stat.isFile()) continue;
      const real_project = fs.real_path(project_path);
      if (!is_inside_path(real_dir, real_project)) continue;
      items.push({
        sessionId: name,
        cwd,
        updatedAt: new Date(stat.mtimeMs).toISOString(),
        mtimeMs: stat.mtimeMs,
      });
    }
    items.sort((left, right) => right.mtimeMs - left.mtimeMs);
    return items.map(({ sessionId, cwd: session_cwd, updatedAt }) => ({
      sessionId,
      cwd: session_cwd,
      updatedAt,
    }));
  }

  private bind_session_handle(binding: SessionBinding): AcpAgentRuntimeSession {
    return {
      setLanguages: async (sourceLanguage, targetLanguage) => {
        if (binding.projectId === null) {
          binding.sourceLanguage = sourceLanguage;
          binding.targetLanguage = targetLanguage;
          return;
        }
        const project = this.services.projects.require(binding.projectId);
        await project.content.update_project_settings({
          source_language: sourceLanguage,
          target_language: targetLanguage,
        });
        binding.sourceLanguage = sourceLanguage;
        binding.targetLanguage = targetLanguage;
      },
      prompt: (content, prompt_options) => this.prompt(binding, content, prompt_options),
      close: () => this.close_session(binding),
    };
  }

  /** 按 `<cwd>/linguagacha-output/<sessionId>/project.lg` 重开既有工程并可选回放历史。 */
  private async restore_session(
    options: AcpAgentRuntimeResumeOptions,
    replay_observe?: (update: SessionUpdate) => void | Promise<void>,
  ): Promise<AcpAgentRuntimeRestoredSession> {
    if (this.sessions.has(options.sessionId)) {
      throw RequestError.invalidRequest(
        { sessionId: options.sessionId },
        "Session is already active",
      );
    }
    const { cwd, outputDir, projectPath } = resolve_existing_session_paths(
      options.cwd,
      options.sessionId,
    );
    const mcp = await AcpAgentMcpSessions.connect(cwd, options.mcpServers ?? []);
    let projectId: string;
    let sourceLanguage: ConfiguredSourceLanguageCode;
    let targetLanguage: TargetLanguageCode;
    try {
      const opened = await this.services.open_project({ path: projectPath });
      const parsed = read_opened_project_receipt(opened);
      projectId = parsed.projectId;
      sourceLanguage = parsed.sourceLanguage;
      targetLanguage = parsed.targetLanguage;
    } catch (error) {
      await mcp.close().catch(() => undefined);
      throw error;
    }
    const binding: SessionBinding = {
      sessionId: options.sessionId,
      cwd,
      outputDir,
      projectPath,
      sourceLanguage,
      targetLanguage,
      clientCapabilities: options.clientCapabilities,
      client: options.client,
      mcp,
      projectId,
      turnCount: 0,
      mapper: null,
      promptAbort: null,
      promptDone: null,
      closePromise: null,
      closed: false,
    };
    this.sessions.set(binding.sessionId, binding);
    if (replay_observe !== undefined) {
      try {
        const snapshot = this.require_agent(binding).get_snapshot();
        await replay_history_entries(snapshot, replay_observe);
      } catch (error) {
        await this.close_session(binding).catch(() => undefined);
        throw error;
      }
    }
    return {
      session: this.bind_session_handle(binding),
      sourceLanguage,
      targetLanguage,
    };
  }

  /** 连接关闭后收尾全部 session；单项失败不跳过其它工程。 */
  public async close(): Promise<void> {
    const results = await Promise.allSettled(
      [...this.sessions.values()].map((binding) => this.close_session(binding)),
    );
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0) throw new AggregateError(failures, "ACP session cleanup failed.");
  }

  public additional_tools(project: AgentRuntimeProject): readonly ToolRegistration[] {
    return this.find_project(project)?.mcp.list_tools() ?? [];
  }

  /** `AgentRuntimeHost` 按工程调用；没有绑定的工程沿用 GUI/CLI 默认策略。 */
  public question_wait(project: AgentRuntimeProject) {
    const binding = this.find_project(project);
    if (binding === undefined) return undefined;
    return {
      timeoutMs: AGENT_QUESTION_TIMEOUT_MS,
      answer: (question: AgentPendingQuestion, signal?: AbortSignal) =>
        this.answer_question(binding, question, signal),
    };
  }

  /** workspace_run 在脚本真正启动前请求一次授权，不持久化 allow 决定。 */
  public async authorize_workspace_run(
    project: AgentRuntimeProject,
    request: Readonly<{ script: string; timeoutMs: number; toolCallId: string }>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const binding = this.find_project(project);
    if (binding === undefined) return false;
    await binding.mapper?.drain();
    const response = await binding.client.request(
      methods.client.session.requestPermission,
      {
        sessionId: binding.sessionId,
        toolCall: {
          toolCallId: request.toolCallId,
          title: "Run a LinguaGacha workspace script",
          name: "workspace_run",
          kind: "execute",
          status: "pending",
          rawInput: { script: request.script, timeout_ms: request.timeoutMs },
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      },
      {
        ...(signal === undefined ? {} : { cancellationSignal: signal }),
        stopWaitingOnCancel: true,
      },
    );
    return response.outcome.outcome === "selected" && response.outcome.optionId === "allow_once";
  }

  /** Host 的同步事件出口按工程 ID 路由到当前 prompt 的投影器。 */
  public publish_event(
    topic: string,
    payload: JsonRecord | Readonly<Record<string, JsonSnapshot>>,
  ): void {
    if (topic !== "agent.chat_event" || typeof payload["projectId"] !== "string") return;
    const binding = [...this.sessions.values()].find(
      (candidate) => candidate.projectId === payload["projectId"],
    );
    if (binding?.mapper === null || binding === undefined) return;
    binding.mapper.apply(payload as AgentChatEvent, () =>
      this.require_agent(binding).get_snapshot(),
    );
  }

  private async prompt(
    binding: SessionBinding,
    content: readonly ContentBlock[],
    options: AcpAgentRuntimePromptOptions,
  ): Promise<StopReason> {
    if (binding.closed) throw RequestError.sessionNotFound(binding.sessionId);
    if (this.active !== null && this.active !== binding) {
      throw RequestError.invalidRequest(
        { sessionId: binding.sessionId },
        "LinguaGacha is already running another session",
      );
    }
    // 参数校验先于懒建工程，非法资源引用或空内容不得在磁盘上留下空工程。
    const parsed_prompt = parse_prompt_content(binding, content);
    this.active = binding;
    const prompt_abort = new AbortController();
    const combined_signal = AbortSignal.any([options.signal, prompt_abort.signal]);
    binding.promptAbort = prompt_abort;
    const done = Promise.withResolvers<void>();
    binding.promptDone = done.promise;
    this.services.app.settings.update_app_settings(build_session_overrides(binding.outputDir));
    let mapper: AcpAgentEventMapper | null = null;
    try {
      await this.ensure_project(binding);
      const agent = this.require_agent(binding);
      const snapshot = agent.get_snapshot();
      mapper = new AcpAgentEventMapper({
        snapshot,
        clientCapabilities: binding.clientCapabilities,
        observe: options.observe,
      });
      binding.mapper = mapper;
      const text = format_parsed_prompt(parsed_prompt, snapshot.entries.length === 0);
      const turn = ++binding.turnCount;
      let summary: AgentRunSummary;
      try {
        summary = await agent.run_unattended(text, combined_signal);
      } catch (error) {
        mapper.finish(combined_signal.aborted ? "cancelled" : "error");
        await mapper.drain().catch(() => undefined); // 保留原始执行故障，不让次生排水错误覆盖它。
        if (combined_signal.aborted) return "cancelled";
        throw error;
      }
      mapper.reconcile(agent.get_snapshot());
      mapper.set_context_window(summary.contextWindow);
      mapper.finish(combined_signal.aborted ? "cancelled" : summary.status);
      await mapper.drain();
      if (summary.status === "success") {
        const has_outputs = read_deliverables(binding);
        const messageId = `linguagacha-result-${binding.sessionId}-${turn}`;
        const contents: ContentBlock[] = [
          {
            type: "text",
            text: has_outputs ? "LinguaGacha output is ready." : "LinguaGacha turn completed.",
          },
          {
            type: "resource_link",
            uri: pathToFileURL(binding.projectPath).href,
            name: path.basename(binding.projectPath),
            title: "LinguaGacha project",
          },
        ];
        if (has_outputs) {
          contents.push({
            type: "resource_link",
            uri: pathToFileURL(binding.outputDir + path.sep).href,
            name: path.basename(binding.outputDir),
            title: "LinguaGacha output directory",
          });
        }
        for (const content of contents) {
          await options.observe({ sessionUpdate: "agent_message_chunk", messageId, content });
        }
      }
      return summary_stop_reason(summary, combined_signal);
    } finally {
      done.resolve();
      if (binding.promptDone === done.promise) binding.promptDone = null;
      if (binding.promptAbort === prompt_abort) binding.promptAbort = null;
      binding.mapper = null;
      if (this.active === binding) this.active = null;
    }
  }

  private async ensure_project(binding: SessionBinding): Promise<void> {
    if (binding.projectId !== null) return;
    const created = await this.services.create_project({
      path: binding.projectPath,
      source_paths: [],
      languages: {
        source_language: binding.sourceLanguage,
        target_language: binding.targetLanguage,
      },
    });
    const project = created.project;
    if (typeof project !== "object" || project === null || !("projectId" in project)) {
      throw new Error("ACP session project was created without an identity.");
    }
    const projectId = (project as { projectId?: unknown }).projectId;
    if (typeof projectId !== "string" || projectId === "") {
      throw new Error("ACP session project was created without an identity.");
    }
    binding.projectId = projectId;
  }

  private require_agent(binding: SessionBinding): AgentService {
    if (binding.projectId === null) throw new Error("ACP session project is not initialized.");
    const project = this.services.projects.require(binding.projectId);
    if (project.agent === undefined) throw new Error("ACP session project has no Agent.");
    return project.agent;
  }

  private find_project(project: AgentRuntimeProject): SessionBinding | undefined {
    return [...this.sessions.values()].find(
      (binding) => binding.projectId === project.id || binding.projectPath === project.path,
    );
  }

  private async answer_question(
    binding: SessionBinding,
    question: AgentPendingQuestion,
    signal?: AbortSignal,
  ): Promise<AgentQuestionResponse | null> {
    if (binding.clientCapabilities.elicitation?.form === undefined) return null;
    await binding.mapper?.drain();
    signal?.throwIfAborted();
    const response = await binding.client.request(
      methods.client.elicitation.create,
      {
        sessionId: binding.sessionId,
        mode: "form",
        message: question.question.prompt,
        requestedSchema: {
          type: "object",
          properties: {
            answer: {
              type: "string",
              title: question.question.prompt,
              ...(question.question.description === undefined
                ? {}
                : { description: question.question.description }),
              oneOf: [
                ...question.question.options.map((option) => ({
                  const: option.id,
                  title: option.label,
                })),
                { const: "__custom__", title: "Other" },
              ],
            },
            custom: {
              type: "string",
              title: "Other answer",
              description: "Used when answer is Other.",
              maxLength: 2000,
            },
          },
          required: ["answer"],
        },
      },
      {
        ...(signal === undefined ? {} : { cancellationSignal: signal }),
        stopWaitingOnCancel: true,
      },
    );
    if (response.action !== "accept") return { kind: "cancel" };
    const content =
      "content" in response ? (response.content as Record<string, unknown> | null) : null;
    const answer = content?.["answer"];
    if (answer === "__custom__") {
      const custom = content?.["custom"];
      return typeof custom === "string" && custom.trim() !== ""
        ? { kind: "custom", text: custom.trim() }
        : { kind: "cancel" };
    }
    return typeof answer === "string" ? { kind: "option", optionId: answer } : { kind: "cancel" };
  }

  private close_session(binding: SessionBinding): Promise<void> {
    if (binding.closePromise !== null) return binding.closePromise;
    binding.closed = true;
    // 直接调用 runtime.close()（含未先发 session/cancel 的断连收尾）也须中止在途回合。
    binding.promptAbort?.abort(RequestError.requestCancelled());
    const close = (async () => {
      await binding.promptDone;
      const failures: unknown[] = [];
      if (binding.projectId !== null) {
        try {
          await this.services.close_project(binding.projectId);
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        await binding.mcp.close();
      } catch (error) {
        failures.push(error);
      }
      this.sessions.delete(binding.sessionId);
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, "ACP session cleanup failed.");
    })();
    binding.closePromise = close;
    return close;
  }
}

function read_deliverables(binding: Pick<SessionBinding, "projectPath" | "outputDir">): boolean {
  if (!fs.exists(binding.projectPath)) {
    throw RequestError.internalError(undefined, "LinguaGacha project was not written");
  }
  const project_name = path.basename(binding.projectPath);
  const ignored = new Set(PROJECT_SIDECAR_SUFFIXES.map((suffix) => `${project_name}${suffix}`));
  return fs.read_dir_names(binding.outputDir).some((name) => !ignored.has(name));
}

function build_session_overrides(output_dir: string): JsonRecord {
  return {
    glossary_default_preset: "",
    text_preserve_default_preset: "",
    pre_translation_replacement_default_preset: "",
    post_translation_replacement_default_preset: "",
    translation_custom_prompt_default_preset: "",
    translation_save_mode: "FIXED",
    translation_fixed_path: output_dir,
    output_folder_open_on_finish: false,
  };
}

function summary_stop_reason(summary: AgentRunSummary, signal: AbortSignal): StopReason {
  if (signal.aborted || summary.status === "stopped") return "cancelled";
  if (summary.status === "error") {
    const detail =
      summary.error instanceof Error && summary.error.message.trim() !== ""
        ? summary.error.message.trim()
        : undefined;
    throw RequestError.internalError(
      detail === undefined ? undefined : { details: detail },
      detail ?? "LinguaGacha Agent turn failed",
    );
  }
  return "end_turn";
}

type ParsedPromptContent = Readonly<{
  prompt: string;
  paths: readonly string[];
}>;

function parse_prompt_content(
  binding: Pick<SessionBinding, "cwd">,
  content: readonly ContentBlock[],
): ParsedPromptContent {
  const texts: string[] = [];
  const paths: string[] = [];
  for (const block of content) {
    if (block.type === "text") {
      if (block.text.trim() !== "") texts.push(block.text.trim());
      continue;
    }
    if (block.type !== "resource_link") {
      throw RequestError.invalidParams(undefined, `Unsupported prompt content: ${block.type}`);
    }
    let file_path: string;
    try {
      const url = new URL(block.uri);
      if (url.protocol !== "file:") throw new Error("not file");
      file_path = fs.real_path(fileURLToPath(url));
    } catch {
      throw RequestError.invalidParams(
        { uri: block.uri },
        "resource_link must be an existing file URI",
      );
    }
    if (!is_inside_path(binding.cwd, file_path)) {
      throw RequestError.invalidParams(
        { uri: block.uri },
        "resource_link is outside the session cwd",
      );
    }
    paths.push(file_path);
  }
  if (texts.length === 0 && paths.length === 0) {
    throw RequestError.invalidParams(undefined, "prompt must contain text or local resource links");
  }
  return { prompt: texts.join("\n\n"), paths };
}

/** 首轮附带资源沿用 GUI 拖入来源的四步流程；后续轮次只附带 `@file` 引用，不强制套用完整翻译步骤。 */
function format_parsed_prompt({ prompt, paths }: ParsedPromptContent, first_turn: boolean): string {
  if (paths.length === 0) return prompt;
  const heading = prompt || zh_text("app.agent_input.import_sources");
  return first_turn
    ? format_agent_translation_text(zh_text, paths, heading)
    : format_agent_path_request(zh_text, heading, paths).text;
}

const zh_text = (key: LocaleKey) => format_i18n_message("zh-CN", key);

function is_safe_session_id(session_id: string): boolean {
  return (
    session_id !== "" &&
    session_id !== "." &&
    session_id !== ".." &&
    SAFE_SESSION_ID_PATTERN.test(session_id)
  );
}

/** 仅允许在 `<cwd>/linguagacha-output/<sessionId>/project.lg` 真实边界内恢复既有工程。 */
function resolve_existing_session_paths(
  raw_cwd: string,
  session_id: string,
): { cwd: string; outputDir: string; projectPath: string } {
  if (!is_safe_session_id(session_id)) throw RequestError.sessionNotFound(session_id);
  const cwd = fs.real_path(raw_cwd);
  const output_parent = path.join(cwd, OUTPUT_ROOT_NAME);
  if (!fs.exists(output_parent) || !fs.stat(output_parent).isDirectory()) {
    throw RequestError.sessionNotFound(session_id);
  }
  const real_output_parent = fs.real_path(output_parent);
  if (!is_inside_path(cwd, real_output_parent)) throw RequestError.sessionNotFound(session_id);

  const requested_output = path.join(real_output_parent, session_id);
  if (!fs.exists(requested_output) || !fs.stat(requested_output).isDirectory()) {
    throw RequestError.sessionNotFound(session_id);
  }
  const outputDir = fs.real_path(requested_output);
  if (!is_inside_path(real_output_parent, outputDir)) {
    throw RequestError.sessionNotFound(session_id);
  }
  const requested_project = path.join(outputDir, PROJECT_FILE_NAME);
  if (!fs.exists(requested_project) || !fs.stat(requested_project).isFile()) {
    throw RequestError.sessionNotFound(session_id);
  }
  const projectPath = fs.real_path(requested_project);
  if (!is_inside_path(outputDir, projectPath)) {
    throw RequestError.sessionNotFound(session_id);
  }
  return { cwd, outputDir, projectPath };
}

function read_opened_project_receipt(opened: JsonRecord): {
  projectId: string;
  sourceLanguage: ConfiguredSourceLanguageCode;
  targetLanguage: TargetLanguageCode;
} {
  const project = opened["project"];
  if (typeof project !== "object" || project === null) {
    throw new Error("ACP session project was opened without metadata.");
  }
  const record = project as Record<string, unknown>;
  const projectId = record["projectId"];
  if (typeof projectId !== "string" || projectId === "") {
    throw new Error("ACP session project was opened without an identity.");
  }
  const settings =
    typeof record["settings"] === "object" && record["settings"] !== null
      ? (record["settings"] as Record<string, unknown>)
      : null;
  const sourceLanguage =
    normalize_source_language_code(
      typeof settings?.["source_language"] === "string" ? settings["source_language"] : "",
    ) ?? DEFAULT_PROJECT_LANGUAGE_SETTINGS.source_language;
  const targetLanguage =
    normalize_target_language_code(
      typeof settings?.["target_language"] === "string" ? settings["target_language"] : "",
    ) ?? DEFAULT_PROJECT_LANGUAGE_SETTINGS.target_language;
  return { projectId, sourceLanguage, targetLanguage };
}

/** `session/load` 按持久化时间线回放历史消息与工具终态，不触发新执行。 */
async function replay_history_entries(
  snapshot: AgentChatSnapshot,
  observe: (update: SessionUpdate) => void | Promise<void>,
): Promise<void> {
  for (const entry of snapshot.entries) {
    await replay_entry(entry, observe);
  }
}

async function replay_entry(
  entry: AgentEntry,
  observe: (update: SessionUpdate) => void | Promise<void>,
): Promise<void> {
  if (entry.kind === "user_message") {
    await observe({
      sessionUpdate: "user_message_chunk",
      messageId: entry.id,
      content: { type: "text", text: entry.text },
    });
    return;
  }
  if (entry.kind === "assistant_message") {
    for (const part of entry.parts) {
      if (part.text === "") continue;
      await observe({
        sessionUpdate: part.kind === "text" ? "agent_message_chunk" : "agent_thought_chunk",
        messageId: entry.id,
        content: { type: "text", text: part.text },
      });
    }
    return;
  }
  if (entry.kind === "tool_call") {
    const status: ToolCallStatus =
      entry.status === "success"
        ? "completed"
        : entry.status === "running"
          ? "in_progress"
          : "failed";
    await observe({
      sessionUpdate: "tool_call",
      toolCallId: entry.id,
      title: entry.toolName,
      name: entry.toolName,
      rawInput: parse_json_or_raw(entry.input),
      status,
      ...(entry.output === null
        ? {}
        : {
            content: entry.output.map((text) => ({
              type: "content" as const,
              content: { type: "text" as const, text },
            })),
            rawOutput: entry.output,
          }),
    });
  }
}

function parse_json_or_raw(input: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return input;
  }
}
