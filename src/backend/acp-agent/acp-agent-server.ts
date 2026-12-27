import { randomUUID } from "node:crypto";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import {
  PROTOCOL_VERSION,
  RequestError,
  agent,
  methods,
  ndJsonStream,
  type AgentApp,
  type ClientCapabilities,
  type InitialSessionConfigOption,
  type McpServer,
  type SessionConfigOption,
  type StopReason,
} from "@agentclientprotocol/sdk";
import {
  ALL_LANGUAGE_CODE,
  SOURCE_LANGUAGE_CODES,
  TARGET_LANGUAGE_CODES,
  normalize_source_language_code,
  normalize_target_language_code,
  type ConfiguredSourceLanguageCode,
  type TargetLanguageCode,
} from "../../domain/language";
import { DEFAULT_PROJECT_LANGUAGE_SETTINGS } from "../../domain/project-settings";
import { default_native_fs as fs } from "../../native/native-fs";
import type { AcpAgentRuntime, AcpAgentRuntimeSession } from "./acp-agent-runtime";

const SOURCE_LANGUAGE_OPTION_ID = "source_language";
const TARGET_LANGUAGE_OPTION_ID = "target_language";
const AGENT_NAME = "linguagacha";
const AGENT_VERSION = "0.0.0";

type LanguageSettings = {
  sourceLanguage: ConfiguredSourceLanguageCode;
  targetLanguage: TargetLanguageCode;
};

type PromptState = {
  abort: AbortController;
  done: Promise<void>;
};

type SessionState = {
  runtime: AcpAgentRuntimeSession;
  settings: LanguageSettings;
  activePrompt?: PromptState;
  closePromise?: Promise<void>;
};

type ConnectionState = {
  clientCapabilities: Readonly<ClientCapabilities>;
  sessions: Map<string, SessionState>;
};

export type AcpAgentStdioStreams = Readonly<{
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}>;

/** 语言码本身是稳定标识；客户端可自行本地化展示。 */
const language_option = (value: string) => ({ value, name: value });

function config_options(settings: LanguageSettings): SessionConfigOption[] {
  return [
    {
      type: "select",
      id: SOURCE_LANGUAGE_OPTION_ID,
      name: "Source language",
      currentValue: settings.sourceLanguage,
      options: [ALL_LANGUAGE_CODE, ...SOURCE_LANGUAGE_CODES].map(language_option),
    },
    {
      type: "select",
      id: TARGET_LANGUAGE_OPTION_ID,
      name: "Target language",
      currentValue: settings.targetLanguage,
      options: TARGET_LANGUAGE_CODES.map(language_option),
    },
  ];
}

function default_language_settings(): LanguageSettings {
  return {
    sourceLanguage: DEFAULT_PROJECT_LANGUAGE_SETTINGS.source_language,
    targetLanguage: DEFAULT_PROJECT_LANGUAGE_SETTINGS.target_language,
  };
}

function apply_option_overrides(
  base: LanguageSettings,
  initial: readonly InitialSessionConfigOption[] | undefined,
): { settings: LanguageSettings; changed: boolean } {
  const settings: LanguageSettings = { ...base };
  let changed = false;
  const seen = new Set<string>();
  for (const option of initial ?? []) {
    if (seen.has(option.configId)) {
      throw RequestError.invalidParams(
        { configId: option.configId },
        `Duplicate config option '${option.configId}'`,
      );
    }
    seen.add(option.configId);
    if ("type" in option) continue;
    if (option.configId === SOURCE_LANGUAGE_OPTION_ID) {
      const value = normalize_source_language_code(option.value);
      if (value !== null && value !== settings.sourceLanguage) {
        settings.sourceLanguage = value;
        changed = true;
      }
    } else if (option.configId === TARGET_LANGUAGE_OPTION_ID) {
      const value = normalize_target_language_code(option.value);
      if (value !== null && value !== settings.targetLanguage) {
        settings.targetLanguage = value;
        changed = true;
      }
    }
  }
  return { settings, changed };
}

function apply_initial_options(
  initial: readonly InitialSessionConfigOption[] | undefined,
): LanguageSettings {
  return apply_option_overrides(default_language_settings(), initial).settings;
}

function set_language_option(
  current: LanguageSettings,
  configId: string,
  value: string | boolean,
): LanguageSettings {
  if (typeof value !== "string") {
    throw RequestError.invalidParams({ configId, value }, "Language options require string values");
  }
  if (configId === SOURCE_LANGUAGE_OPTION_ID) {
    const sourceLanguage = normalize_source_language_code(value);
    if (sourceLanguage === null) {
      throw RequestError.invalidParams({ configId, value }, "Unsupported source language");
    }
    return { ...current, sourceLanguage };
  }
  if (configId === TARGET_LANGUAGE_OPTION_ID) {
    const targetLanguage = normalize_target_language_code(value);
    if (targetLanguage === null) {
      throw RequestError.invalidParams({ configId, value }, "Unsupported target language");
    }
    return { ...current, targetLanguage };
  }
  throw RequestError.invalidParams({ configId }, `Unknown config option '${configId}'`);
}

async function validate_cwd(cwd: string): Promise<void> {
  if (!path.isAbsolute(cwd)) {
    throw RequestError.invalidParams({ cwd }, "cwd must be an absolute path");
  }
  try {
    if (!(await fs.stat_async(cwd)).isDirectory()) {
      throw RequestError.invalidParams({ cwd }, "cwd must be a directory");
    }
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw RequestError.invalidParams({ cwd }, "cwd must exist and be a directory");
  }
}

function reject_unsupported_session_parameters(params: {
  additionalDirectories?: readonly string[];
  mcpServers?: readonly McpServer[];
  systemPrompt?: unknown;
}): void {
  if ((params.additionalDirectories?.length ?? 0) > 0) {
    throw RequestError.invalidParams(
      { additionalDirectories: params.additionalDirectories },
      "additionalDirectories are not supported",
    );
  }
  const unsupported_mcp = params.mcpServers?.find((server) => "type" in server);
  if (unsupported_mcp !== undefined) {
    throw RequestError.invalidParams(
      { type: unsupported_mcp.type },
      "Only stdio MCP servers are supported",
    );
  }
  const seen_mcp_names = new Set<string>();
  for (const server of params.mcpServers ?? []) {
    if ("type" in server) continue;
    if (seen_mcp_names.has(server.name)) {
      throw RequestError.invalidParams(
        { name: server.name },
        `Duplicate MCP server name: ${server.name}`,
      );
    }
    seen_mcp_names.add(server.name);
    if (!path.isAbsolute(server.command)) {
      throw RequestError.invalidParams(
        { name: server.name, command: server.command },
        `MCP server command must be absolute: ${server.name}`,
      );
    }
  }
  if (params.systemPrompt !== undefined && params.systemPrompt !== null) {
    throw RequestError.invalidParams(undefined, "systemPrompt is not supported");
  }
}

function session_or_throw(state: ConnectionState, sessionId: string): SessionState {
  const session = state.sessions.get(sessionId);
  if (session === undefined || session.closePromise !== undefined) {
    throw RequestError.sessionNotFound(sessionId);
  }
  return session;
}

/** 取消后等待运行时 prompt 真正退出；通知本身没有协议回执。 */
async function cancel_prompt(session: SessionState): Promise<void> {
  const prompt = session.activePrompt;
  if (prompt === undefined) return;
  prompt.abort.abort(RequestError.requestCancelled());
  await prompt.done;
}

function close_session(state: ConnectionState, sessionId: string): Promise<void> {
  const existing = state.sessions.get(sessionId);
  if (existing === undefined) return Promise.resolve(); // close 按协议保持幂等。
  if (existing.closePromise !== undefined) return existing.closePromise;

  existing.closePromise = (async () => {
    await cancel_prompt(existing);
    await existing.runtime.close();
    state.sessions.delete(sessionId);
  })();
  return existing.closePromise;
}

function create_state(): ConnectionState {
  return { clientCapabilities: {}, sessions: new Map() };
}

/** 创建可与官方 SDK client app 直接连接的 ACP v1 Agent。 */
export function create_acp_agent_app(runtime: AcpAgentRuntime): AgentApp {
  const state = create_state();

  return agent({ name: AGENT_NAME })
    .onRequest(methods.agent.initialize, ({ params }) => {
      state.clientCapabilities = Object.freeze({ ...params.clientCapabilities });
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: {
          name: AGENT_NAME,
          title: "LinguaGacha",
          version: runtime.agentVersion ?? AGENT_VERSION,
        },
        agentCapabilities: {
          ...(runtime.loadSession !== undefined ? { loadSession: true } : {}),
          sessionCapabilities: {
            options: {},
            ...(runtime.listSessions !== undefined ? { list: {} } : {}),
            ...(runtime.resumeSession !== undefined ? { resume: {} } : {}),
            close: {},
          },
        },
      };
    })
    .onRequest(methods.agent.session.options, async ({ params }) => {
      reject_unsupported_session_parameters(params);
      await validate_cwd(params.cwd);
      if (params.sessionId !== undefined && params.sessionId !== null) {
        return {
          configOptions: config_options(session_or_throw(state, params.sessionId).settings),
        };
      }
      return { configOptions: config_options(default_language_settings()) };
    })
    .onRequest(methods.agent.session.new, async ({ params, client }) => {
      reject_unsupported_session_parameters(params);
      await validate_cwd(params.cwd);
      const settings = apply_initial_options(params.configOptions);
      const sessionId = `linguagacha-${randomUUID()}`;
      const runtime_session = await runtime.newSession({
        sessionId,
        cwd: params.cwd,
        ...settings,
        clientCapabilities: state.clientCapabilities,
        client,
        mcpServers: params.mcpServers,
      });
      state.sessions.set(sessionId, { runtime: runtime_session, settings });
      return { sessionId, configOptions: config_options(settings) };
    })
    .onRequest(methods.agent.session.list, async ({ params }) => {
      if (runtime.listSessions === undefined) {
        throw RequestError.methodNotFound(methods.agent.session.list);
      }
      if (params.cwd !== undefined && params.cwd !== null) {
        await validate_cwd(params.cwd);
      }
      const sessions = await runtime.listSessions(
        params.cwd !== undefined && params.cwd !== null ? { cwd: params.cwd } : {},
      );
      return {
        sessions: sessions.map((item) => ({
          sessionId: item.sessionId,
          cwd: item.cwd,
          ...(item.updatedAt === undefined ? {} : { updatedAt: item.updatedAt }),
        })),
      };
    })
    .onRequest(methods.agent.session.resume, async ({ params, client }) => {
      if (runtime.resumeSession === undefined) {
        throw RequestError.methodNotFound(methods.agent.session.resume);
      }
      reject_unsupported_session_parameters(params);
      await validate_cwd(params.cwd);
      // 先校验初始覆盖列表无重复 configId，避免无效请求触碰磁盘工程。
      apply_initial_options(params.configOptions);
      if (state.sessions.has(params.sessionId)) {
        throw RequestError.invalidRequest(
          { sessionId: params.sessionId },
          "Session is already active on this connection",
        );
      }
      const restored = await runtime.resumeSession({
        sessionId: params.sessionId,
        cwd: params.cwd,
        clientCapabilities: state.clientCapabilities,
        client,
        mcpServers: params.mcpServers ?? [],
      });
      const { settings, changed } = apply_option_overrides(
        {
          sourceLanguage: restored.sourceLanguage,
          targetLanguage: restored.targetLanguage,
        },
        params.configOptions,
      );
      if (changed) {
        try {
          await restored.session.setLanguages(settings.sourceLanguage, settings.targetLanguage);
        } catch (error) {
          await restored.session.close().catch(() => undefined);
          throw error;
        }
      }
      state.sessions.set(params.sessionId, { runtime: restored.session, settings });
      return { configOptions: config_options(settings) };
    })
    .onRequest(methods.agent.session.load, async ({ params, client }) => {
      if (runtime.loadSession === undefined) {
        throw RequestError.methodNotFound(methods.agent.session.load);
      }
      reject_unsupported_session_parameters(params);
      await validate_cwd(params.cwd);
      apply_initial_options(params.configOptions);
      if (state.sessions.has(params.sessionId)) {
        throw RequestError.invalidRequest(
          { sessionId: params.sessionId },
          "Session is already active on this connection",
        );
      }
      const restored = await runtime.loadSession({
        sessionId: params.sessionId,
        cwd: params.cwd,
        clientCapabilities: state.clientCapabilities,
        client,
        mcpServers: params.mcpServers,
        observe: async (update) => {
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update,
          });
        },
      });
      const { settings, changed } = apply_option_overrides(
        {
          sourceLanguage: restored.sourceLanguage,
          targetLanguage: restored.targetLanguage,
        },
        params.configOptions,
      );
      if (changed) {
        try {
          await restored.session.setLanguages(settings.sourceLanguage, settings.targetLanguage);
        } catch (error) {
          await restored.session.close().catch(() => undefined);
          throw error;
        }
      }
      state.sessions.set(params.sessionId, { runtime: restored.session, settings });
      return { configOptions: config_options(settings) };
    })
    .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
      const session = session_or_throw(state, params.sessionId);
      if (session.activePrompt !== undefined) {
        throw RequestError.invalidRequest(
          { sessionId: params.sessionId },
          "Language options cannot change during an active prompt",
        );
      }
      const settings = set_language_option(session.settings, params.configId, params.value);
      await session.runtime.setLanguages(settings.sourceLanguage, settings.targetLanguage);
      session.settings = settings;
      return { configOptions: config_options(settings) };
    })
    .onRequest(methods.agent.session.prompt, async ({ params, signal, client }) => {
      const session = session_or_throw(state, params.sessionId);
      if (session.activePrompt !== undefined) {
        throw RequestError.invalidRequest(
          { sessionId: params.sessionId },
          "A prompt is already active for this session",
        );
      }

      const abort = new AbortController();
      const combined_signal = AbortSignal.any([signal, abort.signal]);
      let stop_reason: StopReason = "end_turn";
      const done = (async () => {
        try {
          stop_reason =
            (await session.runtime.prompt(params.prompt, {
              signal: combined_signal,
              observe: async (update) => {
                if (!combined_signal.aborted) {
                  await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update,
                  });
                }
              },
            })) ?? "end_turn";
        } catch (error) {
          if (!combined_signal.aborted) throw error;
        }
      })();
      session.activePrompt = { abort, done };
      try {
        await done;
        return { stopReason: combined_signal.aborted ? "cancelled" : stop_reason };
      } finally {
        if (session.activePrompt?.done === done) delete session.activePrompt;
      }
    })
    .onNotification(methods.agent.session.cancel, ({ params }) => {
      const session = state.sessions.get(params.sessionId);
      if (session === undefined || session.closePromise !== undefined) return;
      void cancel_prompt(session).catch(() => {}); // prompt 请求和 close 负责交付同一收尾失败。
    })
    .onRequest(methods.agent.session.close, async ({ params }) => {
      await close_session(state, params.sessionId);
      return {};
    });
}

/** 在 NDJSON stdio 上服务 ACP；协议帧只写 output，日志应使用 stderr。 */
export async function serve_acp_agent_stdio(
  runtime: AcpAgentRuntime,
  streams: AcpAgentStdioStreams = {},
): Promise<void> {
  const input = streams.input ?? process.stdin;
  const output = streams.output ?? process.stdout;
  const stream = ndJsonStream(
    Writable.toWeb(output) as WritableStream<Uint8Array>,
    Readable.toWeb(input) as ReadableStream<Uint8Array>,
  );
  const connection = create_acp_agent_app(runtime).connect(stream);
  const close = () =>
    connection.close(RequestError.requestCancelled(undefined, "ACP Agent stopped"));
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  try {
    await connection.closed;
  } finally {
    process.removeListener("SIGINT", close);
    process.removeListener("SIGTERM", close);
    await runtime.close();
  }
}
