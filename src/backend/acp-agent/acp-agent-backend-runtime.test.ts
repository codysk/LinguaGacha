import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { client, methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { expect, it, vi } from "vitest";

import type { JsonRecord } from "../../domain/json";
import type { AgentChatSnapshot, AgentQuestionResponse } from "../../shared/agent";
import type { AgentService } from "../agent/agent-service";
import type { AgentRuntimeProject } from "../bootstrap/agent-runtime-host";
import { AcpAgentBackendRuntime } from "./acp-agent-backend-runtime";
import { create_acp_agent_app } from "./acp-agent-server";

function empty_snapshot(): AgentChatSnapshot {
  return {
    chatId: "chat-1",
    revision: 0,
    state: "idle",
    model: null,
    pendingQuestion: null,
    entries: [],
    skills: [],
    inputQueue: { paused: false, canSendNow: true, items: [] },
    doing: null,
    context: { tokens: 0, compactable: false },
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    tokenSpeed: null,
    runOutput: null,
    completedRound: null,
  };
}

function fixture_services(options: { output?: boolean; sidecars?: boolean } = {}) {
  let snapshot = empty_snapshot();
  let project_id: string | null = null;
  let created_project_path: string | null = null;
  const agent = {
    get_snapshot: vi.fn(() => structuredClone(snapshot)),
    run_to_completion: vi.fn(async (_text: string, signal: AbortSignal) => {
      signal.throwIfAborted();
      snapshot = {
        ...snapshot,
        revision: snapshot.revision + 1,
        entries: [
          ...snapshot.entries,
          {
            kind: "user_message",
            id: `round-${snapshot.revision + 1}`,
            delivery: "round",
            text: _text,
            status: "success",
            createdAt: 1,
            endedAt: 2,
            averageTokensPerSecond: null,
          },
        ],
      };
      return {
        status: "success" as const,
        usage: snapshot.usage,
        contextWindow: 128_000,
      };
    }),
  } as unknown as AgentService;
  const overrides = vi.fn();
  const create_project = vi.fn(async (request: JsonRecord) => {
    project_id = "project-1";
    const project_path = request["path"];
    if (typeof project_path !== "string") throw new Error("Expected project path");
    created_project_path = project_path;
    fs.writeFileSync(created_project_path, "project");
    if (options.sidecars === true) {
      fs.writeFileSync(`${created_project_path}-wal`, "wal");
      fs.writeFileSync(`${created_project_path}-shm`, "shm");
    }
    if (options.output === true) {
      fs.mkdirSync(path.join(path.dirname(created_project_path), "translated"));
    }
    return { project: { projectId: project_id, path: request["path"] } };
  });
  const update_project_settings = vi.fn(async () => ({}));
  const close_project = vi.fn(async () => ({}));
  const services = {
    app: {
      settings: { set_transient_overrides: overrides },
      metadata: { read_version_or_default: () => "0.153.0" },
    },
    create_project,
    close_project,
    projects: {
      require: (id: unknown) => {
        expect(id).toBe(project_id);
        return { agent, content: { update_project_settings } };
      },
    },
  };
  return {
    services,
    agent,
    overrides,
    create_project,
    close_project,
    update_project_settings,
    setSnapshot: (next: AgentChatSnapshot) => (snapshot = next),
  };
}

it("首轮创建保留工程、固定输出设置并把 root 内 resource_link 交给产品 Agent", async () => {
  using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-backend-"));
  const source = path.join(root.path, "chapter");
  fs.mkdirSync(source);
  const fixture = fixture_services({ output: true });
  const runtime = new AcpAgentBackendRuntime(fixture.services as never);
  const updates: unknown[] = [];
  const app = client({ name: "backend-runtime-test" }).onNotification(
    methods.client.session.update,
    ({ params }) => {
      updates.push(params.update);
    },
  );

  await app.connectWith(create_acp_agent_app(runtime), async (context) => {
    await context.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
    });
    const { sessionId } = await context.request(methods.agent.session.new, {
      cwd: root.path,
      mcpServers: [],
    });
    const running = context.request(methods.agent.session.prompt, {
      sessionId,
      prompt: [
        { type: "text", text: "翻译这本漫画" },
        { type: "resource_link", uri: pathToFileURL(source).href, name: "chapter" },
      ],
    });
    await vi.waitFor(() => expect(fixture.create_project).toHaveBeenCalledOnce());
    const result = await running;
    expect(result).toEqual({ stopReason: "end_turn" });
    expect(fixture.create_project).toHaveBeenCalledWith({
      path: path.join(fs.realpathSync(root.path), "linguagacha-output", sessionId, "project.lg"),
      source_paths: [],
      languages: { source_language: "ALL", target_language: "ZH" },
    });
    const sent = vi.mocked(fixture.agent.run_to_completion).mock.calls[0]?.[0];
    expect(sent).toContain("翻译这本漫画");
    expect(sent).toContain(`@file(${JSON.stringify(fs.realpathSync(source))})`);
    expect(sent?.match(/@skill\(/gu)).toHaveLength(4);
    expect(fixture.overrides.mock.calls).toEqual([
      [
        expect.objectContaining({
          translation_save_mode: "FIXED",
          translation_fixed_path: path.join(
            fs.realpathSync(root.path),
            "linguagacha-output",
            sessionId,
          ),
        }),
      ],
      [null],
    ]);

    expect(updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionUpdate: "agent_message_chunk",
          content: expect.objectContaining({ type: "resource_link", title: "LinguaGacha project" }),
        }),
        expect.objectContaining({
          sessionUpdate: "agent_message_chunk",
          content: expect.objectContaining({
            type: "resource_link",
            title: "LinguaGacha output directory",
          }),
        }),
      ]),
    );

    await context.request(methods.agent.session.setConfigOption, {
      sessionId,
      configId: "target_language",
      value: "EN",
    });
    expect(fixture.update_project_settings).toHaveBeenCalledWith({
      source_language: "ALL",
      target_language: "EN",
    });

    await context.request(methods.agent.session.prompt, {
      sessionId,
      prompt: [
        { type: "text", text: "再检查一次术语" },
        { type: "resource_link", uri: pathToFileURL(source).href, name: "chapter" },
      ],
    });
    expect(fixture.create_project).toHaveBeenCalledOnce();
    const second_sent = vi.mocked(fixture.agent.run_to_completion).mock.calls[1]?.[0];
    expect(second_sent).toContain("再检查一次术语");
    expect(second_sent).toContain(`@file(${JSON.stringify(fs.realpathSync(source))})`);
    expect(second_sent).not.toContain("@skill("); // 后续轮次不强制套用首轮四步翻译模板。
    const result_message_ids = updates
      .filter(
        (item): item is { sessionUpdate: string; messageId?: string } =>
          typeof item === "object" &&
          item !== null &&
          "sessionUpdate" in item &&
          item.sessionUpdate === "agent_message_chunk",
      )
      .map((item) => item.messageId);
    expect(new Set(result_message_ids).size).toBe(2);

    await context.request(methods.agent.session.close, { sessionId });
    expect(fixture.close_project).toHaveBeenCalledWith("project-1");
  });
});

it("忽略 SQLite 副文件不误报已产出译文，并保留回合错误诊断与参数前置校验", async () => {
  using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-sidecar-"));
  const fixture = fixture_services({ output: false, sidecars: true });
  const runtime = new AcpAgentBackendRuntime(fixture.services as never);
  const updates: unknown[] = [];
  const app = client({ name: "sidecar-test" }).onNotification(
    methods.client.session.update,
    ({ params }) => {
      updates.push(params.update);
    },
  );

  await app.connectWith(create_acp_agent_app(runtime), async (context) => {
    await context.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
    });
    const session = await context.request(methods.agent.session.new, {
      cwd: root.path,
      mcpServers: [],
    });

    await context.request(methods.agent.session.prompt, {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "只读检查" }],
    });
    expect(updates).toContainEqual(
      expect.objectContaining({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "LinguaGacha turn completed." },
      }),
    );
    expect(updates).not.toContainEqual(
      expect.objectContaining({
        content: expect.objectContaining({ title: "LinguaGacha output directory" }),
      }),
    );

    vi.mocked(fixture.agent.run_to_completion).mockResolvedValueOnce({
      status: "error",
      usage: empty_snapshot().usage,
      contextWindow: 128_000,
      error: new Error("Upstream rate limit exceeded"),
    });
    await expect(
      context.request(methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "触发失败" }],
      }),
    ).rejects.toMatchObject({
      code: -32603,
      message: expect.stringContaining("Upstream rate limit exceeded"),
      data: { details: "Upstream rate limit exceeded" },
    });
  });
});

it("直接 runtime.close 会中止在途 prompt 并等待结算，MCP 启动失败不残留空会话目录", async () => {
  using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-direct-close-"));
  const fixture = fixture_services();
  const entered = Promise.withResolvers<void>();
  let aborted = false;
  vi.mocked(fixture.agent.run_to_completion).mockImplementationOnce(async (_text, signal) => {
    entered.resolve();
    await new Promise<void>((resolve) => {
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
          resolve();
        },
        { once: true },
      );
    });
    return { status: "stopped", usage: empty_snapshot().usage, contextWindow: null };
  });
  const runtime = new AcpAgentBackendRuntime(fixture.services as never);
  const app = client({ name: "direct-close-client" });

  await app.connectWith(create_acp_agent_app(runtime), async (context) => {
    await context.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
    });
    await expect(
      context.request(methods.agent.session.new, {
        cwd: root.path,
        mcpServers: [
          {
            name: "broken",
            command: path.join(root.path, "missing-mcp-binary"),
            args: [],
            env: [],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: -32603 });
    const output_root = path.join(fs.realpathSync(root.path), "linguagacha-output");
    expect(fs.existsSync(output_root) ? fs.readdirSync(output_root) : []).toEqual([]);

    const session = await context.request(methods.agent.session.new, {
      cwd: root.path,
      mcpServers: [],
    });
    const prompt = context.request(methods.agent.session.prompt, {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "运行中" }],
    });
    await entered.promise;
    await runtime.close();
    expect(aborted).toBe(true);
    expect(fixture.close_project).toHaveBeenCalledWith("project-1");
    await expect(prompt).resolves.toEqual({ stopReason: "cancelled" });
  });
});

it("拒绝 root 外资源、活动回合外的第二个 session，并在连接关闭时卸载工程", async () => {
  using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-boundary-"));
  using outside = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-outside-"));
  const external = path.join(outside.path, "outside.txt");
  fs.writeFileSync(external, "outside");
  const fixture = fixture_services();
  const runtime = new AcpAgentBackendRuntime(fixture.services as never);
  const app = client({ name: "backend-runtime-test" });

  await app.connectWith(create_acp_agent_app(runtime), async (context) => {
    await context.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
    });
    const first = await context.request(methods.agent.session.new, {
      cwd: root.path,
      mcpServers: [],
    });
    await expect(
      context.request(methods.agent.session.prompt, {
        sessionId: first.sessionId,
        prompt: [{ type: "resource_link", uri: pathToFileURL(external).href, name: "outside" }],
      }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(fixture.create_project).not.toHaveBeenCalled();

    await context.request(methods.agent.session.prompt, {
      sessionId: first.sessionId,
      prompt: [{ type: "text", text: "初始化工程" }],
    });
  });
  await runtime.close();
  expect(fixture.close_project).toHaveBeenCalledWith("project-1");
});

it("close 等活动 prompt 完整结算后再卸载工程", async () => {
  using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-close-wait-"));
  const fixture = fixture_services();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.mocked(fixture.agent.run_to_completion).mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    return { status: "stopped", usage: empty_snapshot().usage, contextWindow: null };
  });
  const runtime = new AcpAgentBackendRuntime(fixture.services as never);
  const app = client({ name: "close-wait-client" });

  await app.connectWith(create_acp_agent_app(runtime), async (context) => {
    await context.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
    });
    const session = await context.request(methods.agent.session.new, {
      cwd: root.path,
      mcpServers: [],
    });
    const prompt = context.request(methods.agent.session.prompt, {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "等待" }],
    });
    await entered.promise;
    await context.notify(methods.agent.session.cancel, { sessionId: session.sessionId });
    const close = context.request(methods.agent.session.close, { sessionId: session.sessionId });
    await Promise.resolve();
    expect(fixture.close_project).not.toHaveBeenCalled();
    release.resolve();
    await expect(prompt).resolves.toEqual({ stopReason: "cancelled" });
    await close;
    expect(fixture.close_project).toHaveBeenCalledWith("project-1");
  });
});

it("按工程把 elicitation 与 workspace_run 权限路由到对应 ACP client", async () => {
  using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-interaction-"));
  const fixture = fixture_services();
  const runtime = new AcpAgentBackendRuntime(fixture.services as never);
  let answer_request: unknown;
  let permission_request: unknown;
  const app = client({ name: "interaction-client" })
    .onRequest(methods.client.elicitation.create, ({ params }) => {
      answer_request = params;
      return { action: "accept", content: { answer: "__custom__", custom: "  按章节  " } };
    })
    .onRequest(methods.client.session.requestPermission, ({ params }) => {
      permission_request = params;
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    });

  await app.connectWith(create_acp_agent_app(runtime), async (context) => {
    await context.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { elicitation: { form: {} } },
    });
    const session = await context.request(methods.agent.session.new, {
      cwd: root.path,
      mcpServers: [],
    });
    await context.request(methods.agent.session.prompt, {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "初始化工程" }],
    });
    const project = { id: "project-1", path: path.join(root.path, "project.lg") };
    const question = runtime.question_wait(project as AgentRuntimeProject)!;
    const response = await question.answer!(
      {
        id: "tool-1",
        question: { prompt: "选择范围", options: [{ id: "safe", label: "安全范围" }] },
      },
      new AbortController().signal,
    );
    expect(response).toEqual<AgentQuestionResponse>({ kind: "custom", text: "按章节" });
    expect(answer_request).toMatchObject({ sessionId: session.sessionId });
    expect(answer_request).not.toHaveProperty("toolCallId");

    await expect(
      runtime.authorize_workspace_run(
        project,
        { script: "console.log('ok')", timeoutMs: 1000, toolCallId: "tool-2" },
        new AbortController().signal,
      ),
    ).resolves.toBe(true);
    expect(permission_request).toMatchObject({
      sessionId: session.sessionId,
      toolCall: { toolCallId: "tool-2", name: "workspace_run" },
    });
  });
});
