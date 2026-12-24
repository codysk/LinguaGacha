import type { ClientCapabilities, SessionUpdate } from "@agentclientprotocol/sdk";
import { describe, expect, it, vi } from "vitest";
import type {
  AgentAssistantMessageParts,
  AgentChatChange,
  AgentChatEvent,
  AgentChatSnapshot,
  AgentEntry,
  AgentToolEntry,
} from "../../shared/agent";
import { AcpAgentEventMapper, AcpAgentEventProjectionError } from "./acp-agent-event-mapper";

const EMPTY_SNAPSHOT: Omit<AgentChatSnapshot, "chatId" | "revision"> = {
  state: "running",
  model: null,
  pendingQuestion: null,
  entries: [],
  skills: [],
  inputQueue: { paused: false, canSendNow: true, items: [] },
  doing: null,
  context: { tokens: null, compactable: false },
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  tokenSpeed: null,
  runOutput: {},
  completedRound: null,
  subagents: [],
};

function snapshot(
  revision: number,
  patch: Partial<Omit<AgentChatSnapshot, "chatId" | "revision">> = {},
  chatId = "chat-1",
): AgentChatSnapshot {
  return structuredClone({ ...EMPTY_SNAPSHOT, ...patch, chatId, revision });
}

function assistant(
  id: string,
  parts: AgentAssistantMessageParts,
  status: "running" | "success" | "error" | "stopped" = "running",
): Extract<AgentEntry, { kind: "assistant_message" }> {
  return { kind: "assistant_message", id, parts, status, createdAt: 1 };
}

function tool(
  id: string,
  status: AgentToolEntry["status"],
  output: AgentToolEntry["output"],
): AgentToolEntry {
  return {
    kind: "tool_call",
    id,
    toolName: "workspace_run",
    input: '{"script":"work()"}',
    imageCount: 0,
    createdAt: 2,
    endedAt: status === "running" ? null : 3,
    status,
    output,
  } as AgentToolEntry;
}

function update(revision: number, ...changes: AgentChatChange[]): AgentChatEvent {
  return { type: "chat_update", revision, changes };
}

function fixture(
  baseline: AgentChatSnapshot,
  clientCapabilities: Readonly<ClientCapabilities> = {},
  contextWindow?: number,
) {
  const updates: SessionUpdate[] = [];
  const observe = vi.fn(async (value: SessionUpdate) => {
    updates.push(value);
  });
  const mapper = new AcpAgentEventMapper({
    snapshot: baseline,
    clientCapabilities,
    observe,
    ...(contextWindow === undefined ? {} : { contextWindow }),
  });
  return { mapper, observe, updates };
}

const unused_snapshot_reader = async (): Promise<AgentChatSnapshot> => {
  throw new Error("snapshot recovery should not run");
};

describe("AcpAgentEventMapper assistant projection", () => {
  it("以快照建立静默基线，按 revision 去重并只发送本轮全量 upsert 的正文/思考 suffix", async () => {
    const { mapper, observe, updates } = fixture(snapshot(0));
    expect(updates).toEqual([]);
    const initial = assistant("assistant:7", [
      { kind: "thinking", text: "先分析" },
      { kind: "text", text: "答案" },
    ]);
    mapper.apply(update(1, { type: "entry_upsert", entry: initial }), unused_snapshot_reader);

    const next = assistant("assistant:7", [
      { kind: "thinking", text: "先分析完" },
      { kind: "text", text: "答案如下" },
    ]);
    mapper.apply(update(2, { type: "entry_upsert", entry: next }), unused_snapshot_reader);
    mapper.apply(update(2, { type: "entry_upsert", entry: next }), unused_snapshot_reader);
    await mapper.drain();

    expect(observe).toHaveBeenCalledTimes(4);
    expect(updates.slice(-2)).toEqual([
      {
        sessionUpdate: "agent_thought_chunk",
        messageId: "assistant:7",
        content: { type: "text", text: "完" },
      },
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "assistant:7",
        content: { type: "text", text: "如下" },
      },
    ] satisfies SessionUpdate[]);
  });

  it("revision 缺口读取权威快照，只投影本轮已发送 assistant 的新 suffix，并吞掉迟到事件", async () => {
    const initial = assistant("assistant:9", [{ kind: "text", text: "A" }]);
    const recovered = snapshot(4, {
      entries: [assistant("assistant:9", [{ kind: "text", text: "ABC" }])],
    });
    const read_snapshot = vi.fn(async () => recovered);
    const { mapper, updates } = fixture(snapshot(0));
    mapper.apply(update(1, { type: "entry_upsert", entry: initial }), unused_snapshot_reader);

    mapper.apply(
      update(3, {
        type: "entry_upsert",
        entry: assistant("assistant:9", [{ kind: "text", text: "AB" }]),
      }),
      read_snapshot,
    );
    await mapper.drain();

    expect(read_snapshot).toHaveBeenCalledOnce();
    expect(updates.slice(-1)).toEqual([
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "assistant:9",
        content: { type: "text", text: "BC" },
      },
    ] satisfies SessionUpdate[]);
  });

  it("reconcile 在相同 revision 投影本轮 assistant 差异，并保持单调约束", async () => {
    const initial = assistant("assistant:reconcile", [{ kind: "text", text: "A" }]);
    const reconciled = fixture(snapshot(0));
    reconciled.mapper.apply(
      update(1, { type: "entry_upsert", entry: initial }),
      unused_snapshot_reader,
    );
    await reconciled.mapper.drain();
    reconciled.updates.length = 0;
    reconciled.mapper.reconcile(
      snapshot(1, {
        entries: [assistant("assistant:reconcile", [{ kind: "text", text: "AB" }])],
      }),
    );
    await reconciled.mapper.drain();
    expect(reconciled.updates).toEqual([
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "assistant:reconcile",
        content: { type: "text", text: "B" },
      },
    ] satisfies SessionUpdate[]);

    const rewritten = fixture(snapshot(0));
    rewritten.mapper.apply(
      update(1, { type: "entry_upsert", entry: initial }),
      unused_snapshot_reader,
    );
    await rewritten.mapper.drain();
    rewritten.mapper.reconcile(
      snapshot(1, {
        entries: [assistant("assistant:reconcile", [{ kind: "text", text: "X" }])],
      }),
    );
    await expect(rewritten.mapper.drain()).rejects.toThrow(/non-monotonically/u);
  });

  it("历史 assistant 是静默基线，压缩移除或改写时不重放也不报撤回", async () => {
    const historical = assistant("assistant:history", [{ kind: "text", text: "旧答案" }]);
    const { mapper, updates } = fixture(snapshot(1, { entries: [historical] }));
    mapper.reconcile(snapshot(2, { entries: [] }));
    await mapper.drain();
    expect(updates).toEqual([]);
  });

  it("把 turn 内 chatId 改变和已发送 assistant 非单调替换作为 fatal 投影错误", async () => {
    const first = assistant("assistant:fatal", [{ kind: "text", text: "完整" }]);
    const changed = fixture(snapshot(1));
    changed.mapper.apply(
      {
        type: "snapshot_seed",
        revision: 2,
        snapshot: snapshot(2, { entries: [first] }, "chat-2"),
      },
      unused_snapshot_reader,
    );
    await expect(changed.mapper.drain()).rejects.toBeInstanceOf(AcpAgentEventProjectionError);

    const shortened = fixture(snapshot(0));
    shortened.mapper.apply(
      update(1, { type: "entry_upsert", entry: first }),
      unused_snapshot_reader,
    );
    shortened.mapper.apply(
      update(2, {
        type: "entry_upsert",
        entry: assistant("assistant:fatal", [{ kind: "text", text: "完" }]),
      }),
      unused_snapshot_reader,
    );
    await expect(shortened.mapper.drain()).rejects.toThrow(/non-monotonically/u);
  });
});

describe("AcpAgentEventMapper tool projection", () => {
  it("发送工具首帧、字段更新、终态 output，并把 runOutput 投影为同一 toolCallId 的实时更新", async () => {
    const { mapper, updates } = fixture(snapshot(0));
    const running = tool("tool:1", "running", null);
    mapper.apply(
      update(
        1,
        { type: "entry_upsert", entry: running },
        {
          type: "run_output",
          runOutput: { [running.id]: { stdout: "one\ntwo\n", stderr: "", line: "two" } },
        },
      ),
      unused_snapshot_reader,
    );
    const succeeded = tool("tool:1", "success", ["done"]);
    mapper.apply(
      update(
        2,
        { type: "entry_upsert", entry: succeeded },
        { type: "run_output", runOutput: {} },
      ),
      unused_snapshot_reader,
    );
    await mapper.drain();

    expect(updates).toEqual([
      {
        sessionUpdate: "tool_call",
        toolCallId: "tool:1",
        title: "workspace_run",
        name: "workspace_run",
        rawInput: { script: "work()" },
        status: "in_progress",
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool:1",
        content: [{ type: "content", content: { type: "text", text: "two" } }],
        rawOutput: { stdout: "one\ntwo\n", stderr: "" },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool:1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "done" } }],
        rawOutput: ["done"],
      },
    ] satisfies SessionUpdate[]);
  });

  it("取消模式下 stopped 工具只更新实际 output，不伪装成功或失败", async () => {
    const { mapper, updates } = fixture(snapshot(0));
    const running = tool("tool:cancel", "running", null);
    mapper.apply(update(1, { type: "entry_upsert", entry: running }), unused_snapshot_reader);
    mapper.apply(update(2, { type: "chat_status", state: "stopping" }), unused_snapshot_reader);
    mapper.apply(
      update(3, {
        type: "entry_upsert",
        entry: tool("tool:cancel", "stopped", ["cancelled by user"]),
      }),
      unused_snapshot_reader,
    );
    mapper.finish("cancelled");
    await mapper.drain();

    expect(updates).toEqual([
      {
        sessionUpdate: "tool_call",
        toolCallId: "tool:cancel",
        title: "workspace_run",
        name: "workspace_run",
        rawInput: { script: "work()" },
        status: "in_progress",
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool:cancel",
        content: [{ type: "content", content: { type: "text", text: "cancelled by user" } }],
        rawOutput: ["cancelled by user"],
      },
    ] satisfies SessionUpdate[]);
    expect(updates).not.toContainEqual(
      expect.objectContaining({
        sessionUpdate: "tool_call_update",
        status: expect.stringMatching(/^(?:completed|failed)$/u),
      }),
    );
  });

  it("非取消回合把 stopped 工具在 finish 时结算为 failed", async () => {
    const { mapper, updates } = fixture(snapshot(0));
    mapper.apply(
      update(1, { type: "entry_upsert", entry: tool("tool:failed", "running", null) }),
      unused_snapshot_reader,
    );
    mapper.apply(
      update(2, {
        type: "entry_upsert",
        entry: tool("tool:failed", "stopped", ["interrupted"]),
      }),
      unused_snapshot_reader,
    );
    mapper.finish("error");
    await mapper.drain();

    expect(updates.at(-1)).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "tool:failed",
      status: "failed",
    } satisfies SessionUpdate);
  });
});

describe("AcpAgentEventMapper control projection", () => {
  it("按 plan capability 使用稳定 plan_update/remove；旧客户端使用 plan，并由 finish 完成活动 plan", async () => {
    const capable = fixture(snapshot(0), { plan: {} });
    capable.mapper.apply(update(1, { type: "doing", doing: "翻译" }), unused_snapshot_reader);
    capable.mapper.apply(update(2, { type: "doing", doing: "审校" }), unused_snapshot_reader);
    capable.mapper.finish("success");
    await capable.mapper.drain();
    expect(capable.updates).toEqual([
      {
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "linguagacha-doing",
          entries: [{ content: "翻译", priority: "medium", status: "in_progress" }],
        },
      },
      {
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "linguagacha-doing",
          entries: [{ content: "审校", priority: "medium", status: "in_progress" }],
        },
      },
      {
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "linguagacha-doing",
          entries: [{ content: "审校", priority: "medium", status: "completed" }],
        },
      },
    ] satisfies SessionUpdate[]);

    const removed = fixture(snapshot(0), { plan: {} });
    removed.mapper.apply(update(1, { type: "doing", doing: "翻译" }), unused_snapshot_reader);
    removed.mapper.apply(update(2, { type: "doing", doing: null }), unused_snapshot_reader);
    await removed.mapper.drain();
    expect(removed.updates.at(-1)).toEqual({
      sessionUpdate: "plan_removed",
      planId: "linguagacha-doing",
    } satisfies SessionUpdate);

    const legacy = fixture(snapshot(0));
    legacy.mapper.apply(update(1, { type: "doing", doing: "翻译" }), unused_snapshot_reader);
    legacy.mapper.apply(update(2, { type: "doing", doing: null }), unused_snapshot_reader);
    await legacy.mapper.drain();
    expect(legacy.updates).toEqual([
      {
        sessionUpdate: "plan",
        entries: [{ content: "翻译", priority: "medium", status: "in_progress" }],
      },
      { sessionUpdate: "plan", entries: [] },
    ] satisfies SessionUpdate[]);
  });

  it("仅有真实 contextWindow 时发送 usage_update，并按 capability 门控 compaction", async () => {
    const compaction: AgentEntry = {
      kind: "context_compaction",
      id: "compaction:1",
      status: "running",
      createdAt: 1,
    };
    const capable = fixture(snapshot(0), { session: { compaction: {} } }, 128_000);
    capable.mapper.apply(
      update(
        1,
        { type: "context", context: { tokens: 12_345, compactable: true } },
        { type: "entry_upsert", entry: compaction },
      ),
      unused_snapshot_reader,
    );
    await capable.mapper.drain();
    expect(capable.updates).toEqual([
      {
        sessionUpdate: "compaction_update",
        compactionId: "compaction:1",
        status: "in_progress",
      },
      { sessionUpdate: "usage_update", used: 12_345, size: 128_000 },
    ] satisfies SessionUpdate[]);

    const gated = fixture(snapshot(0));
    gated.mapper.apply(
      update(
        1,
        { type: "context", context: { tokens: 12_345, compactable: true } },
        { type: "entry_upsert", entry: compaction },
      ),
      unused_snapshot_reader,
    );
    gated.mapper.set_context_window(64_000);
    await gated.mapper.drain();
    expect(gated.updates).toEqual([
      { sessionUpdate: "usage_update", used: 12_345, size: 64_000 },
    ] satisfies SessionUpdate[]);

    const cleared = fixture(snapshot(0), {}, 64_000);
    cleared.mapper.set_context_window(null);
    cleared.mapper.apply(
      update(1, { type: "context", context: { tokens: 99, compactable: false } }),
      unused_snapshot_reader,
    );
    await cleared.mapper.drain();
    expect(cleared.updates).toEqual([]);
  });
});

describe("AcpAgentEventMapper delivery", () => {
  it("串行等待异步 observe，并由 drain 抛出发送错误", async () => {
    const first_observed = Promise.withResolvers<void>();
    const release_first = Promise.withResolvers<void>();
    const order: string[] = [];
    const mapper = AcpAgentEventMapper.initialize(snapshot(0), {}, async (value) => {
      const text =
        (value.sessionUpdate === "agent_message_chunk" ||
          value.sessionUpdate === "agent_thought_chunk") &&
        value.content.type === "text"
          ? value.content.text
          : "";
      order.push(`start:${text}`);
      if (text === "A") {
        first_observed.resolve();
        await release_first.promise;
      }
      order.push(`end:${text}`);
      if (text === "B") throw new Error("send failed");
    });
    mapper.apply(
      update(1, {
        type: "entry_upsert",
        entry: assistant("assistant:serial", [{ kind: "text", text: "A" }]),
      }),
      unused_snapshot_reader,
    );
    mapper.apply(
      update(2, {
        type: "entry_upsert",
        entry: assistant("assistant:serial", [{ kind: "text", text: "AB" }]),
      }),
      unused_snapshot_reader,
    );

    await first_observed.promise;
    expect(order).toEqual(["start:A"]);
    release_first.resolve();
    await expect(mapper.drain()).rejects.toThrow("send failed");
    expect(order).toEqual(["start:A", "end:A", "start:B", "end:B"]);
  });
});
