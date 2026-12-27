import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  client,
  methods,
  PROTOCOL_VERSION,
  type ClientCapabilities,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import {
  createFauxCore,
  createProvider,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  getCurrentSystemPrompt,
  type FauxResponseStep,
  type Model,
  type ProviderStreams,
  type StreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { afterEach, beforeEach, describe, expect, it, vi, type FakeTimersConfig } from "vitest";

import { normalize_model_config } from "../../domain/model";
import { AGENT_QUESTION_TIMEOUT_MS } from "../../shared/agent";
import { workspace_execution } from "../../test/agent-workspace-fixture";
import { AppPathService } from "../app/app-path-service";
import { AgentWorkspaceService } from "../agent/workspace/service";
import { PiModelCatalog } from "../llm/pi-model-catalog";
import { AcpAgentBackendRuntime } from "../acp-agent/acp-agent-backend-runtime";
import { create_acp_agent_app } from "../acp-agent/acp-agent-server";
import { AgentRuntimeHost } from "./agent-runtime-host";
import { BackendResources, collect_failure } from "./backend-resources";

type Scenario = "full_flow" | "followup" | "pending_cancel" | "question_timeout" | "subagent_flow";

const faux_state = vi.hoisted(() => ({
  scenario: "full_flow" as Scenario,
  step: 0,
  prompts: [] as string[],
  system_prompts: [] as string[],
  tool_results: [] as Array<{ toolName: string; isError: boolean; text: string }>,
  pending_entered: null as (() => void) | null,
  release_pending: null as (() => void) | null,
}));

vi.mock("../agent/agent-model", async (orig) => ({
  ...(await orig<typeof import("../agent/agent-model")>()),
  register_agent_model: (runtime: MutableModels) => {
    const model: Model<"faux"> = {
      id: "faux-vision-model",
      name: "faux-vision-model",
      api: "faux",
      provider: "faux",
      baseUrl: "http://localhost:0",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 16_000,
    };
    const streams: ProviderStreams = {
      stream: (m, c, o) => create_faux_stream(m, c, o),
      streamSimple: (m, c, o) => create_faux_stream(m, c, o),
    };
    runtime.setProvider(
      createProvider({
        id: "faux",
        auth: {
          apiKey: {
            name: "Faux ACP Provider",
            resolve: async () => ({ auth: { headers: {} }, source: "Faux ACP Provider" }),
          },
        },
        models: [model],
        api: streams,
      }),
    );
    return {
      model,
      thinkingLevel: "low" as const,
      model_config: normalize_model_config(null, "faux-active"),
    };
  },
}));

const MCP_FIXTURE_SOURCE = `
import readline from "node:readline";
const lines = readline.createInterface({ input: process.stdin });
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
for await (const line of lines) {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    reply(message.id, {
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "fixture", version: "1.0.0" },
    });
  } else if (message.method === "tools/list") {
    reply(message.id, {
      tools: [{
        name: "echo",
        description: "Echo text back to product Agent",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
      }],
    });
  } else if (message.method === "tools/call") {
    reply(message.id, {
      content: [{ type: "text", text: "mcp:" + message.params.arguments.text }],
      isError: false,
    });
  } else if (message.id !== undefined) {
    reply(message.id, {});
  }
}
`;

const FAKE_TIMEOUT_ONLY: FakeTimersConfig = { toFake: ["setTimeout", "clearTimeout"] };

function create_faux_stream(
  model: Model<string>,
  context: TranscriptContext,
  options: StreamOptions | undefined,
) {
  const system_prompt = getCurrentSystemPrompt(context.messages) ?? "";
  faux_state.system_prompts.push(system_prompt);
  const last_user = context.messages.findLast((m) => m.role === "user");
  if (last_user && typeof last_user.content !== "string") {
    const text = last_user.content
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    if (faux_state.prompts.at(-1) !== text) faux_state.prompts.push(text);
  }
  const last = context.messages.at(-1);
  if (last?.role === "toolResult") {
    const text = last.content
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    faux_state.tool_results.push({
      toolName: last.toolName,
      isError: last.isError,
      text,
    });
  }

  const faux = createFauxCore({ api: model.api, provider: model.provider });
  faux.setResponses([build_scenario_step(context, system_prompt)]);
  return faux.streamSimple(model, context, options);
}

function build_scenario_step(
  context: TranscriptContext,
  system_prompt: string,
): FauxResponseStep {
  if (faux_state.scenario === "subagent_flow") {
    const is_main = system_prompt.includes("Test system prompt.");
    const has_tool_result = context.messages.some((message) => message.role === "toolResult");
    if (is_main) {
      if (!has_tool_result) {
        return fauxAssistantMessage(
          fauxToolCall(
            "subagent",
            { prompts: ["核验第 1 页", "核验第 2 页"] },
            { id: "call-subagent-batch" },
          ),
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("全册子代理复核已完成。");
    }
    if (!has_tool_result) {
      const sub_index = ++faux_state.step;
      return fauxAssistantMessage(
        fauxToolCall(
          "workspace_run",
          { script: `verifyPage(${sub_index});` },
          { id: `call-sub-run-${sub_index}` },
        ),
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage("单页核验通过。");
  }
  const step = faux_state.step++;
  if (faux_state.scenario === "full_flow") {
    if (step === 0) {
      return fauxAssistantMessage(
        [
          fauxThinking("先向用户确认译文风格。"),
          fauxText("开始处理漫画翻译。"),
          fauxToolCall(
            "ask_user",
            {
              prompt: "请选择翻译风格",
              options: [
                { id: "natural", label: "自然口语" },
                { id: "literal", label: "直译保留" },
              ],
            },
            { id: "call-ask" },
          ),
        ],
        { stopReason: "toolUse" },
      );
    }
    if (step === 1) {
      return fauxAssistantMessage(
        fauxToolCall("workspace_run", { script: "firstAttempt();" }, { id: "call-run-denied" }),
        { stopReason: "toolUse" },
      );
    }
    if (step === 2) {
      return fauxAssistantMessage(
        fauxToolCall("workspace_run", { script: "renderManga();" }, { id: "call-run-allowed" }),
        { stopReason: "toolUse" },
      );
    }
    if (step === 3) {
      return fauxAssistantMessage(
        fauxToolCall("mcp__fixture__echo", { text: "manga-ok" }, { id: "call-mcp" }),
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage("漫画翻译与导图已完成。");
  }
  if (faux_state.scenario === "followup") {
    return fauxAssistantMessage("术语一致性复核通过。");
  }
  if (faux_state.scenario === "question_timeout") {
    if (step === 0) {
      return fauxAssistantMessage(
        fauxToolCall(
          "ask_user",
          {
            prompt: "无人值守确认",
            options: [
              { id: "first", label: "推荐第 1 项" },
              { id: "second", label: "备选项" },
            ],
          },
          { id: "call-timeout" },
        ),
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage("已按默认推荐完成。");
  }
  return async (_context, opts) =>
    await new Promise((resolve) => {
      faux_state.pending_entered?.();
      const finish = () => resolve(fauxAssistantMessage("已中断", { stopReason: "aborted" }));
      if (opts?.signal?.aborted) {
        finish();
        return;
      }
      opts?.signal?.addEventListener("abort", finish, { once: true });
      faux_state.release_pending = () => resolve(fauxAssistantMessage("不应走到这里"));
    });
}

function create_host_options(app_root: string) {
  const builtin_root = path.join(app_root, "builtin");
  const paths = new AppPathService({ appRoot: app_root, builtinRoot: builtin_root });
  fs.mkdirSync(paths.get_builtin_path("providers"), { recursive: true });
  fs.copyFileSync(
    "builtin/providers/custom.json",
    paths.get_builtin_path("providers", "custom.json"),
  );
  fs.writeFileSync(path.join(app_root, "version.txt"), "1.2.3");
  fs.writeFileSync(
    paths.get_agent_system_prompt_path(),
    "Test system prompt.\n{{agent_personality}}\n{{agent_instruction}}",
  );
  fs.writeFileSync(path.join(builtin_root, "subagent.md"), "Test subagent prompt.");
  fs.writeFileSync(path.join(builtin_root, "personality.md"), "Test personality.");
  return {
    resourceOptions: {
      appRoot: app_root,
      defaultAppLanguage: "ZH" as const,
      builtinRoot: builtin_root,
      readOnlySettings: { configPath: null },
      logTargets: { console: false, window: false },
      proxyResolver: { resolveProxy: async () => "DIRECT" },
    },
    hostOptions: {
      appResources: {
        builtinRoot: builtin_root,
        fontsDirectory: path.join(app_root, "fonts"),
        binDirectory: path.join(app_root, "bin"),
        backendParsersDirectory: path.join(app_root, "backend-parsers"),
        agentNpmCliDirectory: path.join(app_root, "agent-npm-cli"),
        agentRuntimeDirectory: path.join(app_root, "agent-runtime"),
      },
      workerExecution: { kind: "in_process" as const },
      imageHost: async (): Promise<never> => {
        throw new Error("Unexpected imageHost call");
      },
      openDirectory: async () => undefined,
      pickSavePath: async () => null,
      publishEvent: () => undefined,
    },
  };
}

describe("ACP Agent 端到端集成（真实 AgentRuntimeHost + AgentService + .lg）", () => {
  beforeEach(() => {
    faux_state.scenario = "full_flow";
    faux_state.step = 0;
    faux_state.prompts = [];
    faux_state.system_prompts = [];
    faux_state.tool_results = [];
    faux_state.pending_entered = null;
    faux_state.release_pending = null;
    vi.spyOn(PiModelCatalog.prototype, "check").mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("驱动完整回合（思考、提问、权限拒绝与放行、运行输出、MCP 工具、多轮、取消与重开接续）", async () => {
    using app_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-e2e-app-"));
    using workspace_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-e2e-cwd-"));
    const manga_dir = path.join(workspace_root.path, "chapter01");
    const extra_page = path.join(workspace_root.path, "glossary.csv");
    fs.mkdirSync(manga_dir);
    fs.writeFileSync(extra_page, "src,dst\n");
    const mcp_script = path.join(workspace_root.path, "mcp-fixture.mjs");
    fs.writeFileSync(mcp_script, MCP_FIXTURE_SOURCE);

    let runtime: AcpAgentBackendRuntime | null = null;
    let active_output_dir = "";
    vi.spyOn(AgentWorkspaceService.prototype, "run").mockImplementation(async (input) => {
      await input.doing?.("正在绘字输出第 1 页");
      input.output?.({ stdout: "render page 1\n", stderr: "", line: "render page 1" });
      fs.writeFileSync(path.join(active_output_dir, "page01_translated.png"), "png");
      return { images: [], execution: workspace_execution({ rendered: 1 }) };
    });

    const { resourceOptions, hostOptions } = create_host_options(app_root.path);
    const failures: unknown[] = [];
    const resources = await BackendResources.start(resourceOptions);
    const host = await AgentRuntimeHost.start({
      resources,
      ...hostOptions,
      publishAgent: (topic, payload) => runtime?.publish_event(topic, payload),
      questionWait: (project) => runtime?.question_wait(project),
      additionalTools: (project) => runtime?.additional_tools(project) ?? [],
      authorizeWorkspaceRun: (project, request, signal) =>
        runtime!.authorize_workspace_run(project, request, signal),
    });
    const { services } = host;
    runtime = new AcpAgentBackendRuntime(services);
    try {
      const updates: SessionUpdate[] = [];
      const order: string[] = [];
      const elicitations: unknown[] = [];
      const permissions: Array<{ toolCallId: string; decision: string }> = [];
      let permission_calls = 0;

      const test_client = client({ name: "acp-e2e-client" })
        .onNotification(methods.client.session.update, ({ params }) => {
          updates.push(params.update);
          if (params.update.sessionUpdate === "tool_call" && params.update.name === "ask_user") {
            order.push("tool_call:ask_user");
          }
        })
        .onRequest(methods.client.elicitation.create, ({ params }) => {
          order.push("elicitation:create");
          elicitations.push(params);
          return { action: "accept", content: { answer: "__custom__", custom: "贴近原作语气" } };
        })
        .onRequest(methods.client.session.requestPermission, ({ params }) => {
          permission_calls += 1;
          const decision = permission_calls === 1 ? "reject_once" : "allow_once";
          permissions.push({ toolCallId: params.toolCall.toolCallId, decision });
          return { outcome: { outcome: "selected", optionId: decision } };
        });

      let saved_project_path = "";
      await test_client.connectWith(create_acp_agent_app(runtime), async (context) => {
        const init = await context.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            elicitation: { form: {} },
            plan: {},
          } satisfies ClientCapabilities,
        });
        expect(init.agentInfo).toMatchObject({ name: "linguagacha", version: "1.2.3" });

        const created = await context.request(methods.agent.session.new, {
          cwd: workspace_root.path,
          mcpServers: [
            {
              name: "fixture",
              command: process.execPath,
              args: [mcp_script],
              env: [],
            },
          ],
          configOptions: [
            { configId: "source_language", value: "JA" },
            { configId: "target_language", value: "ZH" },
          ],
        });
        active_output_dir = path.join(
          fs.realpathSync(workspace_root.path),
          "linguagacha-output",
          created.sessionId,
        );

        // 第 1 轮：完整产品 Agent 回合（思考、正文、双向提问、权限拒/放行、doing、run_output、MCP、deliverables）
        const first = await context.request(methods.agent.session.prompt, {
          sessionId: created.sessionId,
          prompt: [
            { type: "text", text: "帮我翻译这本漫画" },
            { type: "resource_link", uri: pathToFileURL(manga_dir).href, name: "chapter01" },
          ],
        });
        expect(first).toEqual({ stopReason: "end_turn" });

        expect(elicitations).toHaveLength(1);
        expect(order).toEqual(["tool_call:ask_user", "elicitation:create"]);
        expect(permissions).toHaveLength(2);
        expect(permissions.map((p) => p.decision)).toEqual(["reject_once", "allow_once"]);
        expect(faux_state.tool_results).toEqual([
          expect.objectContaining({
            toolName: "ask_user",
            isError: false,
            text: expect.stringContaining("贴近原作语气"),
          }),
          expect.objectContaining({
            toolName: "workspace_run",
            isError: true,
            text: expect.stringContaining("permission_denied"),
          }),
          expect.objectContaining({
            toolName: "workspace_run",
            isError: false,
            text: expect.stringContaining('"rendered":1'),
          }),
          expect.objectContaining({
            toolName: "mcp__fixture__echo",
            isError: false,
            text: "mcp:manga-ok",
          }),
        ]);

        // 核对关键 ACP session/update 投影
        expect(updates).toContainEqual(
          expect.objectContaining({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: expect.stringContaining("先向用户确认译文风格") },
          }),
        );
        expect(updates).toContainEqual(
          expect.objectContaining({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: expect.stringContaining("漫画翻译与导图已完成") },
          }),
        );
        expect(updates).toContainEqual(
          expect.objectContaining({
            sessionUpdate: "plan_update",
            plan: expect.objectContaining({
              entries: [
                expect.objectContaining({ content: "正在绘字输出第 1 页", status: "in_progress" }),
              ],
            }),
          }),
        );
        expect(updates).toContainEqual(
          expect.objectContaining({
            sessionUpdate: "plan_update",
            plan: expect.objectContaining({
              entries: [
                expect.objectContaining({ content: "正在绘字输出第 1 页", status: "completed" }),
              ],
            }),
          }),
        );
        expect(updates).toContainEqual(
          expect.objectContaining({
            sessionUpdate: "tool_call_update",
            content: [{ type: "content", content: { type: "text", text: "render page 1" } }],
          }),
        );
        expect(updates).toContainEqual(
          expect.objectContaining({
            sessionUpdate: "tool_call",
            name: "mcp__fixture__echo",
          }),
        );
        expect(updates).toContainEqual(
          expect.objectContaining({
            sessionUpdate: "usage_update",
            size: 128_000,
          }),
        );

        const project_link = updates.find(
          (item): item is Extract<SessionUpdate, { sessionUpdate: "agent_message_chunk" }> =>
            item.sessionUpdate === "agent_message_chunk" &&
            item.content.type === "resource_link" &&
            item.content.title === "LinguaGacha project",
        );
        expect(project_link).toBeDefined();
        saved_project_path = fileURLToPath((project_link!.content as { uri: string }).uri);
        expect(fs.existsSync(saved_project_path)).toBe(true);
        expect(updates).toContainEqual(
          expect.objectContaining({
            sessionUpdate: "agent_message_chunk",
            content: expect.objectContaining({
              type: "resource_link",
              title: "LinguaGacha output directory",
            }),
          }),
        );

        // 第 2 轮：同 session 附带资源不套首轮四步模板
        faux_state.scenario = "followup";
        faux_state.step = 0;
        const second = await context.request(methods.agent.session.prompt, {
          sessionId: created.sessionId,
          prompt: [
            { type: "text", text: "对照这份术语表复核" },
            { type: "resource_link", uri: pathToFileURL(extra_page).href, name: "glossary.csv" },
          ],
        });
        expect(second).toEqual({ stopReason: "end_turn" });
        expect(faux_state.prompts[0]).toContain('@skill("glossary")');
        expect(faux_state.prompts[1]).toContain("对照这份术语表复核");
        expect(faux_state.prompts[1]).toContain(
          `@file(${JSON.stringify(fs.realpathSync(extra_page))})`,
        );
        expect(faux_state.prompts[1]).not.toContain("@skill(");

        // 第 3 轮：session/cancel 触发真实 AgentService 停止并等待收尾，随后仍可继续会话
        faux_state.scenario = "pending_cancel";
        faux_state.step = 0;
        const entered = Promise.withResolvers<void>();
        faux_state.pending_entered = () => entered.resolve();
        const pending = context.request(methods.agent.session.prompt, {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "耗时任务" }],
        });
        await entered.promise;
        await context.notify(methods.agent.session.cancel, { sessionId: created.sessionId });
        await expect(pending).resolves.toEqual({ stopReason: "cancelled" });

        // 取消后同一工程仍可正常开展下一轮
        faux_state.scenario = "followup";
        faux_state.step = 0;
        await expect(
          context.request(methods.agent.session.prompt, {
            sessionId: created.sessionId,
            prompt: [{ type: "text", text: "继续复核" }],
          }),
        ).resolves.toEqual({ stopReason: "end_turn" });

        await context.request(methods.agent.session.close, { sessionId: created.sessionId });
      });

      // 关闭 session 后，保留的 .lg 可被 GUI 路径正常重新打开并接续历史对话
      const reopened = await services.open_project({ path: saved_project_path });
      const reopened_id = (reopened.project as { projectId: string }).projectId;
      const reopened_project = services.projects.require(reopened_id);
      const snapshot = reopened_project.agent!.get_snapshot();
      expect(snapshot.entries.some((e) => e.kind === "assistant_message")).toBe(true);
      expect(
        snapshot.entries.some((e) => e.kind === "tool_call" && e.toolName === "mcp__fixture__echo"),
      ).toBe(true);
      await services.close_project(reopened_id);
    } finally {
      await collect_failure(failures, async () => await runtime?.close());
      await host.dispose(failures);
      await collect_failure(failures, () => resources.dispose());
    }
    expect(failures).toEqual([]);
  });

  it("Client 未声明 elicitation 时 ask_user 到期自动采用推荐第 1 项并完成回合", async () => {
    vi.useFakeTimers(FAKE_TIMEOUT_ONLY);
    using app_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-timeout-app-"));
    using workspace_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-timeout-cwd-"));
    faux_state.scenario = "question_timeout";
    faux_state.step = 0;

    let runtime: AcpAgentBackendRuntime | null = null;
    const { resourceOptions, hostOptions } = create_host_options(app_root.path);
    const failures: unknown[] = [];
    const resources = await BackendResources.start(resourceOptions);
    const host = await AgentRuntimeHost.start({
      resources,
      ...hostOptions,
      publishAgent: (topic, payload) => runtime?.publish_event(topic, payload),
      questionWait: (project) => runtime?.question_wait(project),
    });
    const { services } = host;
    runtime = new AcpAgentBackendRuntime(services);
    try {
      const test_client = client({ name: "no-elicitation-client" });
      await test_client.connectWith(create_acp_agent_app(runtime), async (context) => {
        await context.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        const session = await context.request(methods.agent.session.new, {
          cwd: workspace_root.path,
          mcpServers: [],
        });
        const prompt = context.request(methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "无人值守处理" }],
        });
        await vi.waitFor(() => {
          const open = [...services.projects.values()][0];
          expect(open?.agent?.get_snapshot().pendingQuestion?.id).toBe("call-timeout");
        });
        await vi.advanceTimersByTimeAsync(AGENT_QUESTION_TIMEOUT_MS);
        await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
        expect(faux_state.tool_results).toEqual([
          expect.objectContaining({
            toolName: "ask_user",
            isError: false,
            text: expect.stringContaining('"optionId":"first"'),
          }),
        ]);
        await context.request(methods.agent.session.close, { sessionId: session.sessionId });
      });
    } finally {
      vi.useRealTimers();
      await collect_failure(failures, async () => await runtime?.close());
      await host.dispose(failures);
      await collect_failure(failures, () => resources.dispose());
    }
    expect(failures).toEqual([]);
  });

  it("ACP 回合支持主代理批派发 subagent、子代理 workspace_run 逐次审批及跨工程自定义指令", async () => {
    using app_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-subagent-app-"));
    using workspace_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-subagent-cwd-"));
    faux_state.scenario = "subagent_flow";
    faux_state.step = 0;

    fs.mkdirSync(path.join(app_root.path, "userdata"), { recursive: true });
    fs.writeFileSync(
      path.join(app_root.path, "userdata", "config.json"),
      JSON.stringify({ agent_instruction: "ACP 跨工程自定义指令：保留角色敬称" }),
    );

    vi.spyOn(AgentWorkspaceService.prototype, "run").mockImplementation(async (input) => {
      input.output?.({ stdout: "subagent check ok\n", stderr: "", line: "subagent check ok" });
      return { images: [], execution: workspace_execution({ checked: true }) };
    });

    let runtime: AcpAgentBackendRuntime | null = null;
    const { resourceOptions, hostOptions } = create_host_options(app_root.path);
    const failures: unknown[] = [];
    const resources = await BackendResources.start(resourceOptions);
    const host = await AgentRuntimeHost.start({
      resources,
      ...hostOptions,
      publishAgent: (topic, payload) => runtime?.publish_event(topic, payload),
      questionWait: (project) => runtime?.question_wait(project),
      authorizeWorkspaceRun: (project, request, signal) =>
        runtime!.authorize_workspace_run(project, request, signal),
    });
    const { services } = host;
    runtime = new AcpAgentBackendRuntime(services);
    try {
      const updates: SessionUpdate[] = [];
      const permission_calls: string[] = [];
      const test_client = client({ name: "acp-subagent-client" })
        .onNotification(methods.client.session.update, ({ params }) => {
          updates.push(params.update);
        })
        .onRequest(methods.client.session.requestPermission, ({ params }) => {
          permission_calls.push(params.toolCall.toolCallId);
          return { outcome: { outcome: "selected", optionId: "allow_once" } };
        });

      await test_client.connectWith(create_acp_agent_app(runtime), async (context) => {
        await context.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        const session = await context.request(methods.agent.session.new, {
          cwd: workspace_root.path,
          mcpServers: [],
        });
        const result = await context.request(methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "派发子代理复核全册" }],
        });
        expect(result).toEqual({ stopReason: "end_turn" });

        // 两个并行子代理各自的 workspace_run 都经由 ACP 权限审批后执行。
        expect(permission_calls).toHaveLength(2);
        // 主会话收到了跨工程自定义指令。
        expect(
          faux_state.system_prompts.some((prompt) =>
            prompt.includes("ACP 跨工程自定义指令：保留角色敬称"),
          ),
        ).toBe(true);
        // 主时间线的 1:N 子代理委派条目正常投影给 ACP Client，且最终文本送达。
        expect(
          updates.filter((u) => u.sessionUpdate === "tool_call" && u.name === "subagent").length,
        ).toBeGreaterThanOrEqual(2);
        expect(
          updates.some(
            (u) =>
              u.sessionUpdate === "agent_message_chunk" &&
              u.content.type === "text" &&
              u.content.text.includes("全册子代理复核已完成"),
          ),
        ).toBe(true);
        await context.request(methods.agent.session.close, { sessionId: session.sessionId });
      });
    } finally {
      await collect_failure(failures, async () => await runtime?.close());
      await host.dispose(failures);
      await collect_failure(failures, () => resources.dispose());
    }
    expect(failures).toEqual([]);
  });

  it("断连关闭后可通过新连接 session/list + session/load/resume 重开真实 .lg 工程并续跑", async () => {
    using app_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-resume-app-"));
    using workspace_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-resume-cwd-"));
    faux_state.scenario = "followup";
    faux_state.step = 0;

    let runtime: AcpAgentBackendRuntime | null = null;
    const { resourceOptions, hostOptions } = create_host_options(app_root.path);
    const failures: unknown[] = [];
    const resources = await BackendResources.start(resourceOptions);
    const host = await AgentRuntimeHost.start({
      resources,
      ...hostOptions,
      publishAgent: (topic, payload) => runtime?.publish_event(topic, payload),
      questionWait: (project) => runtime?.question_wait(project),
    });
    runtime = new AcpAgentBackendRuntime(host.services);
    try {
      let saved_session_id = "";
      // 第 1 次连接：创建会话、跑完一轮后关闭（模拟中断后保留 project.lg）。
      await client({ name: "first-conn" }).connectWith(
        create_acp_agent_app(runtime),
        async (context) => {
          await context.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {},
          });
          const session = await context.request(methods.agent.session.new, {
            cwd: workspace_root.path,
            mcpServers: [],
            configOptions: [
              { configId: "source_language", value: "JA" },
              { configId: "target_language", value: "EN" },
            ],
          });
          saved_session_id = session.sessionId;
          await context.request(methods.agent.session.prompt, {
            sessionId: saved_session_id,
            prompt: [{ type: "text", text: "第一轮翻译" }],
          });
          await context.request(methods.agent.session.close, { sessionId: saved_session_id });
        },
      );

      // 第 2 次全新连接：list 发现会话 -> load 回放历史并还原语言 -> resume 续跑第二轮。
      const replayed: SessionUpdate[] = [];
      const second_client = client({ name: "second-conn" }).onNotification(
        methods.client.session.update,
        ({ params }) => {
          replayed.push(params.update);
        },
      );
      await second_client.connectWith(create_acp_agent_app(runtime), async (context) => {
        const init = await context.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        expect(init.agentCapabilities).toMatchObject({
          loadSession: true,
          sessionCapabilities: { options: {}, list: {}, resume: {}, close: {} },
        });

        const listed = await context.request(methods.agent.session.list, {
          cwd: workspace_root.path,
        });
        expect(listed.sessions).toEqual([
          expect.objectContaining({ sessionId: saved_session_id }),
        ]);

        const loaded = await context.request(methods.agent.session.load, {
          sessionId: saved_session_id,
          cwd: workspace_root.path,
          mcpServers: [],
        });
        expect(loaded.configOptions).toMatchObject([
          { id: "source_language", currentValue: "JA" },
          { id: "target_language", currentValue: "EN" },
        ]);
        await vi.waitFor(() =>
          expect(replayed).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                sessionUpdate: "user_message_chunk",
                content: { type: "text", text: "第一轮翻译" },
              }),
              expect.objectContaining({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "术语一致性复核通过。" },
              }),
            ]),
          ),
        );

        await context.request(methods.agent.session.close, { sessionId: saved_session_id });
        const resumed = await context.request(methods.agent.session.resume, {
          sessionId: saved_session_id,
          cwd: workspace_root.path,
          mcpServers: [],
        });
        expect(resumed.configOptions).toMatchObject([
          { id: "source_language", currentValue: "JA" },
          { id: "target_language", currentValue: "EN" },
        ]);
        await expect(
          context.request(methods.agent.session.prompt, {
            sessionId: saved_session_id,
            prompt: [{ type: "text", text: "从断点继续导出译图" }],
          }),
        ).resolves.toEqual({ stopReason: "end_turn" });
        await context.request(methods.agent.session.close, { sessionId: saved_session_id });
      });
    } finally {
      await collect_failure(failures, async () => await runtime?.close());
      await host.dispose(failures);
      await collect_failure(failures, () => resources.dispose());
    }
    expect(failures).toEqual([]);
  });
});
