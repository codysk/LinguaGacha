import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AgentContext,
  PROTOCOL_VERSION,
  RequestError,
  client,
  methods,
  type ClientCapabilities,
  type ClientContext,
  type ContentBlock,
  type SessionUpdate,
  type StopReason,
} from "@agentclientprotocol/sdk";
import { expect, it, vi } from "vitest";
import { create_acp_agent_app } from "./acp-agent-server";
import type {
  AcpAgentRuntime,
  AcpAgentRuntimePromptOptions,
  AcpAgentRuntimeSession,
  AcpAgentRuntimeSessionOptions,
} from "./acp-agent-runtime";

const text = (value: string): ContentBlock => ({ type: "text", text: value });

type PendingPrompt = {
  content: readonly ContentBlock[];
  options: AcpAgentRuntimePromptOptions;
  finish: (reason?: StopReason) => void;
};

function fixture_runtime() {
  const opened: AcpAgentRuntimeSessionOptions[] = [];
  const prompts: PendingPrompt[] = [];
  const close = vi.fn(async () => {});
  const setLanguages = vi.fn(async () => {});
  const runtime_session: AcpAgentRuntimeSession = {
    setLanguages,
    prompt: vi.fn(
      async (content: readonly ContentBlock[], options: AcpAgentRuntimePromptOptions) =>
        await new Promise<StopReason | void>((resolve) => {
          prompts.push({ content, options, finish: resolve });
        }),
    ),
    close,
  };
  const runtime: AcpAgentRuntime = {
    agentVersion: "0.153.0",
    newSession: vi.fn(async (options) => {
      opened.push(options);
      return runtime_session;
    }),
    close: vi.fn(async () => {}),
  };
  return { runtime, runtime_session, opened, prompts, close, setLanguages };
}

async function with_client<T>(
  runtime: AcpAgentRuntime,
  operation: (agent_context: ClientContext) => Promise<T>,
  updates: SessionUpdate[] = [],
): Promise<T> {
  const client_app = client({ name: "acp-agent-test" }).onNotification(
    methods.client.session.update,
    ({ params }) => {
      updates.push(params.update);
    },
  );
  return await client_app.connectWith(create_acp_agent_app(runtime), operation);
}

async function initialize(
  agent_context: ClientContext,
  clientCapabilities: ClientCapabilities = {},
) {
  return await agent_context.request(methods.agent.initialize, {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities,
    clientInfo: { name: "test-client", version: "1" },
  });
}

it("声明 options/close 并以领域语言常量提供默认 select options", async () => {
  const fixture = fixture_runtime();
  using cwd = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-agent-options-"));

  await with_client(fixture.runtime, async (agent_context) => {
    const capabilities = { elicitation: { form: {} } } satisfies ClientCapabilities;
    const initialized = await initialize(agent_context, capabilities);
    expect(initialized).toMatchObject({
      protocolVersion: 1,
      agentInfo: { name: "linguagacha", title: "LinguaGacha", version: "0.153.0" },
      agentCapabilities: { sessionCapabilities: { options: {}, close: {} } },
    });

    const options = await agent_context.request(methods.agent.session.options, { cwd: cwd.path });
    expect(options.configOptions).toMatchObject([
      {
        type: "select",
        id: "source_language",
        currentValue: "ALL",
      },
      {
        type: "select",
        id: "target_language",
        currentValue: "ZH",
      },
    ]);
    const [source_option, target_option] = options.configOptions ?? [];
    expect(source_option?.type === "select" ? source_option.options : []).toEqual(
      expect.arrayContaining([
        { value: "ALL", name: "ALL" },
        { value: "ZH", name: "ZH" },
      ]),
    );
    expect(target_option?.type === "select" ? target_option.options : []).toEqual(
      expect.arrayContaining([
        { value: "ZH", name: "ZH" },
        { value: "ZH-HANT", name: "ZH-HANT" },
      ]),
    );
    expect(fixture.opened).toEqual([]); // options 预览不能创建 runtime session。

    const session = await agent_context.request(methods.agent.session.new, {
      cwd: cwd.path,
      mcpServers: [],
      configOptions: [
        { configId: "source_language", value: " ja " },
        { configId: "unknown", value: "ignored" },
        { configId: "target_language", value: "en" },
      ],
    });
    expect(session).toMatchObject({
      sessionId: expect.stringMatching(/^linguagacha-[0-9a-f-]{36}$/u),
      configOptions: [
        { id: "source_language", currentValue: "JA" },
        { id: "target_language", currentValue: "EN" },
      ],
    });
    expect(fixture.opened[0]).toMatchObject({
      sessionId: session.sessionId,
      cwd: cwd.path,
      sourceLanguage: "JA",
      targetLanguage: "EN",
      clientCapabilities: capabilities,
      mcpServers: [],
    });
    expect(fixture.opened[0]?.client).toBeInstanceOf(AgentContext);

    const changed = await agent_context.request(methods.agent.session.setConfigOption, {
      sessionId: session.sessionId,
      configId: "target_language",
      value: "zh-hant",
    });
    expect(changed.configOptions).toMatchObject([
      { id: "source_language", currentValue: "JA" },
      { id: "target_language", currentValue: "ZH-HANT" },
    ]);
    expect(fixture.setLanguages).toHaveBeenCalledWith("JA", "ZH-HANT");
    await expect(
      agent_context.request(methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "source_language",
        value: "ZH-HANT",
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });
});

it("校验 cwd 并显式拒绝 additionalDirectories、mcpServers 与 systemPrompt", async () => {
  const fixture = fixture_runtime();
  using cwd = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-agent-params-"));
  const file = path.join(cwd.path, "file.txt");
  fs.writeFileSync(file, "fixture");

  await with_client(fixture.runtime, async (agent_context) => {
    await initialize(agent_context);
    const expect_invalid = async (request: Parameters<ClientContext["request"]>[1]) =>
      await expect(
        agent_context.request(methods.agent.session.new, request as never),
      ).rejects.toMatchObject({ code: -32602 });

    await expect_invalid({ cwd: "relative", mcpServers: [] });
    await expect_invalid({ cwd: path.join(cwd.path, "missing"), mcpServers: [] });
    await expect_invalid({ cwd: file, mcpServers: [] });
    await expect_invalid({ cwd: cwd.path, mcpServers: [], additionalDirectories: [cwd.path] });
    await expect_invalid({
      cwd: cwd.path,
      mcpServers: [{ type: "http", name: "fixture", url: "https://example.test", headers: [] }],
    });
    await expect_invalid({
      cwd: cwd.path,
      mcpServers: [{ name: "relative", command: "node", args: [], env: [] }],
    });
    await expect_invalid({
      cwd: cwd.path,
      mcpServers: [
        { name: "dup", command: process.execPath, args: [], env: [] },
        { name: "dup", command: process.execPath, args: [], env: [] },
      ],
    });
    await expect_invalid({
      cwd: cwd.path,
      mcpServers: [],
      systemPrompt: { mode: "append", content: [text("system")] },
    });
    await expect(
      agent_context.request(methods.agent.session.options, {
        cwd: cwd.path,
        additionalDirectories: [cwd.path],
      }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(fixture.opened).toEqual([]);
  });
});

it("转发 ContentBlock 与 prompt updates，并拒绝未知 session 和同会话并发 prompt", async () => {
  const fixture = fixture_runtime();
  const updates: SessionUpdate[] = [];
  using cwd = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-agent-prompt-"));

  await with_client(
    fixture.runtime,
    async (agent_context) => {
      await initialize(agent_context);
      await expect(
        agent_context.request(methods.agent.session.prompt, {
          sessionId: "missing",
          prompt: [text("missing")],
        }),
      ).rejects.toMatchObject({ code: -32002, data: { sessionId: "missing" } });
      await expect(
        agent_context.request(methods.agent.session.setConfigOption, {
          sessionId: "missing",
          configId: "target_language",
          value: "EN",
        }),
      ).rejects.toMatchObject({ code: -32002 });

      const session = await agent_context.request(methods.agent.session.new, {
        cwd: cwd.path,
        mcpServers: [],
      });
      const content = [
        text("translate"),
        { type: "resource_link", uri: "file:///fixture.txt", name: "fixture" } as const,
      ];
      const running = agent_context.request(methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: content,
      });
      await vi.waitFor(() => expect(fixture.prompts).toHaveLength(1));
      expect(fixture.prompts[0]?.content).toEqual(content);

      await fixture.prompts[0]?.options.observe({
        sessionUpdate: "agent_message_chunk",
        content: text("done"),
      });
      await vi.waitFor(() =>
        expect(updates).toEqual([{ sessionUpdate: "agent_message_chunk", content: text("done") }]),
      );

      await expect(
        agent_context.request(methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [text("second")],
        }),
      ).rejects.toMatchObject({ code: -32600 });
      await expect(
        agent_context.request(methods.agent.session.setConfigOption, {
          sessionId: session.sessionId,
          configId: "target_language",
          value: "EN",
        }),
      ).rejects.toMatchObject({ code: -32600 });
      fixture.prompts[0]?.finish("end_turn");
      await expect(running).resolves.toEqual({ stopReason: "end_turn" });
    },
    updates,
  );
});

it("cancel 等 runtime prompt 收尾后让原 prompt 返回 cancelled", async () => {
  const fixture = fixture_runtime();
  using cwd = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-agent-cancel-"));

  await with_client(fixture.runtime, async (agent_context) => {
    await initialize(agent_context);
    const session = await agent_context.request(methods.agent.session.new, {
      cwd: cwd.path,
      mcpServers: [],
    });
    const prompt = agent_context.request(methods.agent.session.prompt, {
      sessionId: session.sessionId,
      prompt: [text("wait")],
    });
    await vi.waitFor(() => expect(fixture.prompts).toHaveLength(1));

    const signal = fixture.prompts[0]!.options.signal;
    expect(signal.aborted).toBe(false);
    await agent_context.notify(methods.agent.session.cancel, { sessionId: session.sessionId });
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    let settled = false;
    void prompt.finally(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    fixture.prompts[0]!.finish("end_turn");
    await expect(prompt).resolves.toEqual({ stopReason: "cancelled" });
    await agent_context.notify(methods.agent.session.cancel, { sessionId: "missing" });
  });
});

it("close 取消活动 prompt、等待 prompt 与 runtime close 收尾并保持幂等", async () => {
  using cwd = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-agent-close-"));
  const prompt_finished = Promise.withResolvers<void>();
  const close_finished = Promise.withResolvers<void>();
  let prompt_signal: AbortSignal | undefined;
  const runtime_session: AcpAgentRuntimeSession = {
    setLanguages: vi.fn(async () => {}),
    async prompt(_content, options) {
      prompt_signal = options.signal;
      await prompt_finished.promise;
    },
    close: vi.fn(async () => await close_finished.promise),
  };
  const runtime: AcpAgentRuntime = {
    newSession: vi.fn(async () => runtime_session),
    close: vi.fn(async () => {}),
  };

  await with_client(runtime, async (agent_context) => {
    await initialize(agent_context);
    const session = await agent_context.request(methods.agent.session.new, {
      cwd: cwd.path,
      mcpServers: [],
    });
    const prompt = agent_context.request(methods.agent.session.prompt, {
      sessionId: session.sessionId,
      prompt: [text("wait")],
    });
    await vi.waitFor(() => expect(prompt_signal).toBeDefined());

    const first_close = agent_context.request(methods.agent.session.close, {
      sessionId: session.sessionId,
    });
    await vi.waitFor(() => expect(prompt_signal?.aborted).toBe(true));
    const second_close = agent_context.request(methods.agent.session.close, {
      sessionId: session.sessionId,
    });
    expect(runtime_session.close).not.toHaveBeenCalled();

    prompt_finished.resolve();
    await expect(prompt).resolves.toEqual({ stopReason: "cancelled" });
    await vi.waitFor(() => expect(runtime_session.close).toHaveBeenCalledOnce());
    close_finished.resolve();
    await expect(Promise.all([first_close, second_close])).resolves.toEqual([{}, {}]);
    expect(runtime_session.close).toHaveBeenCalledOnce();

    await expect(
      agent_context.request(methods.agent.session.close, { sessionId: session.sessionId }),
    ).resolves.toEqual({});
    await expect(
      agent_context.request(methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [text("closed")],
      }),
    ).rejects.toMatchObject({ code: -32002 });
  });
});

it("重复初始 configId 拒绝创建 session", async () => {
  const fixture = fixture_runtime();
  using cwd = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-agent-duplicate-"));

  await with_client(fixture.runtime, async (agent_context) => {
    await initialize(agent_context);
    await expect(
      agent_context.request(methods.agent.session.new, {
        cwd: cwd.path,
        mcpServers: [],
        configOptions: [
          { configId: "target_language", value: "EN" },
          { configId: "target_language", value: "JA" },
        ],
      }),
    ).rejects.toBeInstanceOf(RequestError);
    expect(fixture.opened).toEqual([]);
  });
});

it("运行时提供 list/resume/load 时声明对应能力，并支持恢复、历史回放与 configOptions 覆盖", async () => {
  using cwd = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-acp-agent-restore-"));
  const set_languages = vi.fn(async () => undefined);
  const close = vi.fn(async () => undefined);
  const prompt = vi.fn(async () => "end_turn" as const);
  const restored_session: AcpAgentRuntimeSession = {
    setLanguages: set_languages,
    prompt,
    close,
  };
  const runtime: AcpAgentRuntime = {
    newSession: vi.fn(async () => restored_session),
    listSessions: vi.fn(async ({ cwd: filter_cwd }) => [
      {
        sessionId: "linguagacha-saved-1",
        cwd: filter_cwd ?? cwd.path,
        updatedAt: "2026-12-27T00:00:00.000Z",
      },
    ]),
    resumeSession: vi.fn(async () => ({
      session: restored_session,
      sourceLanguage: "JA" as const,
      targetLanguage: "ZH" as const,
    })),
    loadSession: vi.fn(async ({ observe }) => {
      await observe({
        sessionUpdate: "user_message_chunk",
        messageId: "u-1",
        content: text("上一轮消息"),
      });
      await observe({
        sessionUpdate: "agent_message_chunk",
        messageId: "a-1",
        content: text("上一轮回复"),
      });
      return {
        session: restored_session,
        sourceLanguage: "EN" as const,
        targetLanguage: "ZH-HANT" as const,
      };
    }),
    close: vi.fn(async () => undefined),
  };

  const updates: SessionUpdate[] = [];
  await with_client(
    runtime,
    async (agent_context) => {
      const init = await initialize(agent_context);
      expect(init.agentCapabilities).toEqual({
        loadSession: true,
        sessionCapabilities: { options: {}, list: {}, resume: {}, close: {} },
      });

      const listed = await agent_context.request(methods.agent.session.list, { cwd: cwd.path });
      expect(listed.sessions).toEqual([
        {
          sessionId: "linguagacha-saved-1",
          cwd: cwd.path,
          updatedAt: "2026-12-27T00:00:00.000Z",
        },
      ]);

      const resumed = await agent_context.request(methods.agent.session.resume, {
        sessionId: "linguagacha-saved-1",
        cwd: cwd.path,
        mcpServers: [],
        configOptions: [{ configId: "target_language", value: "EN" }],
      });
      expect(set_languages).toHaveBeenCalledWith("JA", "EN");
      expect(resumed.configOptions).toMatchObject([
        { id: "source_language", currentValue: "JA" },
        { id: "target_language", currentValue: "EN" },
      ]);
      // 同一连接重复 resume 同一 sessionId 须拒绝。
      await expect(
        agent_context.request(methods.agent.session.resume, {
          sessionId: "linguagacha-saved-1",
          cwd: cwd.path,
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: -32600 });
      await agent_context.request(methods.agent.session.close, {
        sessionId: "linguagacha-saved-1",
      });

      const loaded = await agent_context.request(methods.agent.session.load, {
        sessionId: "linguagacha-saved-1",
        cwd: cwd.path,
        mcpServers: [],
      });
      expect(loaded.configOptions).toMatchObject([
        { id: "source_language", currentValue: "EN" },
        { id: "target_language", currentValue: "ZH-HANT" },
      ]);
      await vi.waitFor(() =>
        expect(updates).toEqual([
          { sessionUpdate: "user_message_chunk", messageId: "u-1", content: text("上一轮消息") },
          { sessionUpdate: "agent_message_chunk", messageId: "a-1", content: text("上一轮回复") },
        ]),
      );
      await agent_context.request(methods.agent.session.prompt, {
        sessionId: "linguagacha-saved-1",
        prompt: [text("继续导出")],
      });
      expect(prompt).toHaveBeenCalledTimes(1);
    },
    updates,
  );
});
