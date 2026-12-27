import { isDeepStrictEqual } from "node:util";
import type {
  ClientCapabilities,
  SessionUpdate,
  StopReason,
  ToolCallStatus,
} from "@agentclientprotocol/sdk";
import type {
  AgentAssistantMessageParts,
  AgentChatChange,
  AgentChatEvent,
  AgentChatSnapshot,
  AgentEntry,
  AgentEntryStatus,
  AgentRunOutputSnapshot,
  AgentToolEntry,
} from "../../shared/agent";

const DOING_PLAN_ID = "linguagacha-doing";

type Observe = (update: SessionUpdate) => void | Promise<void>;
type SnapshotReader = () => AgentChatSnapshot | Promise<AgentChatSnapshot>;
type AssistantParts = readonly AgentAssistantMessageParts[number][];
const EMPTY_ASSISTANT_PARTS: AssistantParts = [];
export type AcpAgentTurnStatus = Exclude<AgentEntryStatus, "running"> | StopReason;

export type AcpAgentEventMapperOptions = Readonly<{
  snapshot: AgentChatSnapshot;
  clientCapabilities: Readonly<ClientCapabilities>;
  observe: Observe;
  contextWindow?: number | null;
}>;

type AcpAgentEventMapperSessionOptions = Omit<AcpAgentEventMapperOptions, "snapshot">;
type ToolOutputFields = Readonly<{
  content: NonNullable<Extract<SessionUpdate, { sessionUpdate: "tool_call" }>["content"]>;
  rawOutput: unknown;
}>;

/** 投影不变量破坏后，本 ACP session 不能继续复用不完整的客户端状态。 */
export class AcpAgentEventProjectionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "AcpAgentEventProjectionError";
  }
}

/**
 * 一个 ACP session 独占一个 mapper。产品快照是可重建事实，ACP update 只是该 session
 * 已观察到的增量，因此初始化和缺口恢复不能把历史当成新输出重放。
 */
export class AcpAgentEventMapper {
  private snapshot: AgentChatSnapshot;
  private context_window: number | undefined;
  private queue: Promise<void> = Promise.resolve();
  private queued = 0;
  private failure: unknown;
  private readonly baseline_entry_ids = new Set<string>();
  private readonly announced_assistants = new Set<string>();
  private readonly announced_tools = new Set<string>();
  private readonly pending_stopped_tools = new Set<string>();
  private cancelling = false;
  private finish_requested = false;
  private plan_active = false;

  public constructor(options: AcpAgentEventMapperOptions);
  public constructor(snapshot: AgentChatSnapshot, options: AcpAgentEventMapperSessionOptions);
  public constructor(
    snapshot: AgentChatSnapshot,
    clientCapabilities: Readonly<ClientCapabilities>,
    observe: Observe,
    contextWindow?: number | null,
  );
  public constructor(
    snapshot_or_options: AgentChatSnapshot | AcpAgentEventMapperOptions,
    capabilities_or_options?: Readonly<ClientCapabilities> | AcpAgentEventMapperSessionOptions,
    observe?: Observe,
    context_window?: number | null,
  ) {
    const options = read_options(
      snapshot_or_options,
      capabilities_or_options,
      observe,
      context_window,
    );
    this.client_capabilities = options.clientCapabilities;
    this.observe = options.observe;
    this.context_window = read_context_window(options.contextWindow);
    this.snapshot = clone_snapshot(options.snapshot);
    assert_snapshot(this.snapshot);
    for (const entry of this.snapshot.entries) this.baseline_entry_ids.add(entry.id);
  }

  private readonly client_capabilities: Readonly<ClientCapabilities>;
  private readonly observe: Observe;

  /** 为下一轮建立静默基线；上一轮必须已经 drain，fatal mapper 不可复用。 */
  public initialize(snapshot: AgentChatSnapshot, contextWindow?: number | null): void {
    if (this.queued !== 0) {
      throw new AcpAgentEventProjectionError("Cannot initialize while ACP updates are pending.");
    }
    if (this.failure !== undefined) throw this.failure;
    const baseline = clone_snapshot(snapshot);
    assert_snapshot(baseline);
    this.snapshot = baseline;
    this.baseline_entry_ids.clear();
    for (const entry of baseline.entries) this.baseline_entry_ids.add(entry.id);
    this.context_window = read_context_window(contextWindow);
    this.announced_assistants.clear();
    this.announced_tools.clear();
    this.pending_stopped_tools.clear();
    this.cancelling = baseline.state === "stopping";
    this.finish_requested = false;
    this.plan_active = false;
  }

  /** 在当前事件队列尾对账权威快照；相同 revision 也必须核对尚未发布的事实。 */
  public reconcile(snapshot: AgentChatSnapshot): void {
    const authoritative = clone_snapshot(snapshot);
    assert_snapshot(authoritative);
    this.enqueue(async () => {
      if (authoritative.chatId !== this.snapshot.chatId) {
        throw chat_changed_error(this.snapshot.chatId, authoritative.chatId);
      }
      if (authoritative.revision < this.snapshot.revision) {
        throw new AcpAgentEventProjectionError(
          `Agent reconciliation revision moved backwards ${this.snapshot.revision} -> ${authoritative.revision}.`,
        );
      }
      await this.project_snapshot(authoritative);
    });
  }

  /** 记录调用者确认的真实窗口，并在队列尾按当前快照补发上下文用量。 */
  public set_context_window(value: number | null): void {
    const window = read_context_window(value);
    this.enqueue(async () => {
      this.context_window = window;
      if (window !== undefined) await this.emit_usage(this.snapshot);
    });
  }

  /** 构造入口的显式别名，便于 session 装配在取得初始快照后再创建 mapper。 */
  public static initialize(options: AcpAgentEventMapperOptions): AcpAgentEventMapper;
  public static initialize(
    snapshot: AgentChatSnapshot,
    options: AcpAgentEventMapperSessionOptions,
  ): AcpAgentEventMapper;
  public static initialize(
    snapshot: AgentChatSnapshot,
    clientCapabilities: Readonly<ClientCapabilities>,
    observe: Observe,
    contextWindow?: number | null,
  ): AcpAgentEventMapper;
  public static initialize(
    snapshot_or_options: AgentChatSnapshot | AcpAgentEventMapperOptions,
    capabilities_or_options?: Readonly<ClientCapabilities> | AcpAgentEventMapperSessionOptions,
    observe?: Observe,
    context_window?: number | null,
  ): AcpAgentEventMapper {
    if (is_mapper_options(snapshot_or_options)) return new AcpAgentEventMapper(snapshot_or_options);
    if (is_session_options(capabilities_or_options)) {
      return new AcpAgentEventMapper(snapshot_or_options, capabilities_or_options);
    }
    if (capabilities_or_options === undefined || observe === undefined) {
      throw new TypeError("ACP event mapper requires clientCapabilities and observe.");
    }
    return new AcpAgentEventMapper(
      snapshot_or_options,
      capabilities_or_options,
      observe,
      context_window,
    );
  }

  /**
   * 事件按 revision 串行进入投影。旧帧直接忽略；增量缺口读取权威快照，随后仅发送
   * 相对上一份已投影快照的变化。完整 snapshot_seed 自身即可修复缺口。
   */
  public apply(event: AgentChatEvent, readSnapshot: SnapshotReader): void {
    this.enqueue(async () => {
      if (!is_revision(event.revision)) {
        throw new AcpAgentEventProjectionError("Agent chat event has an invalid revision.");
      }
      if (event.type === "snapshot_seed" && event.snapshot.chatId !== this.snapshot.chatId) {
        throw chat_changed_error(this.snapshot.chatId, event.snapshot.chatId);
      }
      if (event.revision <= this.snapshot.revision) return;
      if (event.type === "snapshot_seed") {
        if (event.snapshot.revision !== event.revision) {
          throw new AcpAgentEventProjectionError(
            "Agent snapshot_seed revision does not match its event revision.",
          );
        }
        await this.project_snapshot(clone_snapshot(event.snapshot));
        return;
      }

      if (event.revision !== this.snapshot.revision + 1) {
        const recovered = clone_snapshot(await readSnapshot());
        assert_snapshot(recovered);
        if (recovered.chatId !== this.snapshot.chatId) {
          throw chat_changed_error(this.snapshot.chatId, recovered.chatId);
        }
        if (recovered.revision <= this.snapshot.revision) {
          throw new AcpAgentEventProjectionError(
            `Agent snapshot did not repair revision gap ${this.snapshot.revision} -> ${event.revision}.`,
          );
        }
        await this.project_snapshot(recovered);
        if (event.revision <= this.snapshot.revision) return;
        if (event.revision !== this.snapshot.revision + 1) {
          throw new AcpAgentEventProjectionError(
            `Agent snapshot left revision gap ${this.snapshot.revision} -> ${event.revision}.`,
          );
        }
      }

      await this.project_snapshot(apply_chat_update(this.snapshot, event));
    });
  }

  /** 回合终态结算延后的 stopped 工具，并让 plan 不再保持进行中。 */
  public finish(status: AcpAgentTurnStatus): void {
    if (this.finish_requested) return;
    this.finish_requested = true;
    const cancelled = status === "stopped" || status === "cancelled";
    if (cancelled) this.cancelling = true; // 在已排队的终帧投影前固定取消语义。
    this.enqueue(async () => {
      if (cancelled) this.pending_stopped_tools.clear();
      else await this.flush_stopped_tools("failed");
      if (!this.plan_active || this.snapshot.doing === null) return;
      if (status === "success" || status === "end_turn") {
        await this.emit_plan(this.snapshot.doing, "completed");
      } else if (supports_plan_operations(this.client_capabilities)) {
        await this.send({ sessionUpdate: "plan_removed", planId: DOING_PLAN_ID });
        this.plan_active = false;
      } else {
        await this.emit_plan(null, "completed");
      }
    });
  }

  /** 等待当前及 observe 回调期间追加的工作，并交付原始发送错误或投影 fatal error。 */
  public async drain(): Promise<void> {
    for (;;) {
      const pending = this.queue;
      await pending;
      if (pending === this.queue) break;
    }
    if (this.failure !== undefined) throw this.failure;
  }

  private enqueue(work: () => Promise<void>): void {
    this.queued++;
    this.queue = this.queue
      .then(async () => {
        if (this.failure !== undefined) return;
        try {
          await work();
        } catch (error) {
          this.failure = error;
        }
      })
      .finally(() => {
        this.queued--;
      });
  }

  private async project_snapshot(next: AgentChatSnapshot): Promise<void> {
    assert_snapshot(next);
    const previous = this.snapshot;
    if (next.chatId !== previous.chatId) throw chat_changed_error(previous.chatId, next.chatId);
    if (next.revision < previous.revision) {
      throw new AcpAgentEventProjectionError(
        `Agent snapshot revision moved backwards ${previous.revision} -> ${next.revision}.`,
      );
    }
    assert_assistants_monotonic(previous.entries, next.entries, this.announced_assistants);
    if (next.state === "stopping" || previous.state === "stopping") this.cancelling = true;

    const previous_entries = new Map(previous.entries.map((entry) => [entry.id, entry]));
    for (const entry of next.entries) {
      const old = previous_entries.get(entry.id);
      if (this.baseline_entry_ids.has(entry.id)) continue;
      if (entry.kind === "assistant_message") {
        await this.project_assistant(old, entry);
      } else if (entry.kind === "tool_call") {
        await this.project_tool(old, entry);
      } else if (entry.kind === "context_compaction") {
        await this.project_compaction(old, entry);
      }
    }

    await this.project_run_output(previous.runOutput, next.runOutput, next.entries);
    if (this.cancelling) this.pending_stopped_tools.clear();
    if (previous.doing !== next.doing) await this.emit_plan(next.doing, "in_progress");
    if (previous.context.tokens !== next.context.tokens) await this.emit_usage(next);
    this.snapshot = next;
  }

  private async project_assistant(
    previous: AgentEntry | undefined,
    entry: Extract<AgentEntry, { kind: "assistant_message" }>,
  ): Promise<void> {
    const previous_parts =
      previous?.kind === "assistant_message" ? previous.parts : EMPTY_ASSISTANT_PARTS;
    for (let index = 0; index < entry.parts.length; index++) {
      const part = entry.parts[index]!;
      const old = previous_parts[index];
      const suffix = old === undefined ? part.text : part.text.slice(old.text.length);
      if (suffix === "") continue;
      await this.send({
        sessionUpdate: part.kind === "text" ? "agent_message_chunk" : "agent_thought_chunk",
        messageId: entry.id,
        content: { type: "text", text: suffix },
      });
      this.announced_assistants.add(entry.id);
    }
  }

  private async project_tool(
    previous: AgentEntry | undefined,
    entry: AgentToolEntry,
  ): Promise<void> {
    if (!this.announced_tools.has(entry.id)) {
      if (previous?.kind === "tool_call" && isDeepStrictEqual(previous, entry)) return;
      await this.announce_tool(entry);
      return;
    }
    if (previous?.kind !== "tool_call") return;

    const update: Extract<SessionUpdate, { sessionUpdate: "tool_call_update" }> = {
      sessionUpdate: "tool_call_update",
      toolCallId: entry.id,
    };
    let changed = false;
    if (previous.toolName !== entry.toolName) {
      update.title = entry.toolName;
      update.name = entry.toolName;
      changed = true;
    }
    if (previous.input !== entry.input) {
      update.rawInput = read_tool_input(entry.input);
      changed = true;
    }
    if (previous.status !== entry.status) {
      const status = this.read_tool_status(entry);
      if (status !== undefined) {
        update.status = status;
        changed = true;
      }
    }
    if (!isDeepStrictEqual(previous.output, entry.output)) {
      Object.assign(update, tool_output_fields(entry.output));
      changed = true;
    }
    if (changed) await this.send(update);
  }

  private async announce_tool(entry: AgentToolEntry): Promise<void> {
    const status = this.read_tool_status(entry);
    const update: Extract<SessionUpdate, { sessionUpdate: "tool_call" }> = {
      sessionUpdate: "tool_call",
      toolCallId: entry.id,
      title: entry.toolName,
      name: entry.toolName,
      rawInput: read_tool_input(entry.input),
      ...(status === undefined ? {} : { status }),
      ...tool_output_fields(entry.output),
    };
    await this.send(update);
    this.announced_tools.add(entry.id);
  }

  private read_tool_status(entry: AgentToolEntry): ToolCallStatus | undefined {
    if (entry.status === "running") {
      this.pending_stopped_tools.delete(entry.id);
      return "in_progress";
    }
    if (entry.status === "success") {
      this.pending_stopped_tools.delete(entry.id);
      return "completed";
    }
    if (entry.status === "error") {
      this.pending_stopped_tools.delete(entry.id);
      return "failed";
    }
    if (this.cancelling) {
      this.pending_stopped_tools.delete(entry.id);
      return undefined; // ACP v1 无 cancelled；保留客户端最后的 in_progress，不能谎报成功或失败。
    }
    this.pending_stopped_tools.add(entry.id); // ACP v1 无 cancelled，等回合终态再裁决。
    return undefined;
  }

  private async flush_stopped_tools(status: ToolCallStatus): Promise<void> {
    for (const id of this.pending_stopped_tools) {
      if (this.announced_tools.has(id)) {
        await this.send({ sessionUpdate: "tool_call_update", toolCallId: id, status });
      }
      this.pending_stopped_tools.delete(id);
    }
  }

  private async project_run_output(
    previous: AgentRunOutputSnapshot,
    next: AgentRunOutputSnapshot,
    next_entries: readonly AgentEntry[],
  ): Promise<void> {
    if (isDeepStrictEqual(previous, next)) return;
    const next_by_id = new Map(next_entries.map((entry) => [entry.id, entry]));
    for (const entry_id of Object.keys(previous)) {
      if (Object.hasOwn(next, entry_id)) continue;
      const current = next_by_id.get(entry_id);
      if (
        this.announced_tools.has(entry_id) &&
        (current?.kind !== "tool_call" || current.status === "running")
      ) {
        await this.send({
          sessionUpdate: "tool_call_update",
          toolCallId: entry_id,
          content: [],
          rawOutput: null,
        });
      }
    }
    for (const [entry_id, output] of Object.entries(next)) {
      if (isDeepStrictEqual(previous[entry_id], output)) continue;
      const entry = next_by_id.get(entry_id);
      // 子代理并发脚本的输出不归属主会话条目，此处忽略避免误报未知条目。
      if (entry === undefined) continue;
      if (entry.kind !== "tool_call") {
        throw new AcpAgentEventProjectionError(
          `Agent runOutput references non-tool entry '${entry_id}'.`,
        );
      }
      if (!this.announced_tools.has(entry.id)) await this.announce_tool(entry);
      if (entry.status !== "running") continue;
      await this.send({
        sessionUpdate: "tool_call_update",
        toolCallId: entry_id,
        content:
          output.line === ""
            ? []
            : [{ type: "content", content: { type: "text", text: output.line } }],
        rawOutput: { stdout: output.stdout, stderr: output.stderr },
      });
    }
  }

  private async project_compaction(
    previous: AgentEntry | undefined,
    entry: Extract<AgentEntry, { kind: "context_compaction" }>,
  ): Promise<void> {
    if (!supports_compaction(this.client_capabilities)) return;
    if (previous?.kind === "context_compaction" && previous.status === entry.status) return;
    await this.send({
      sessionUpdate: "compaction_update",
      compactionId: entry.id,
      status:
        entry.status === "running"
          ? "in_progress"
          : entry.status === "success"
            ? "completed"
            : entry.status === "stopped"
              ? "cancelled"
              : "failed",
    });
  }

  private async emit_plan(
    doing: string | null,
    status: "in_progress" | "completed",
  ): Promise<void> {
    const entries = doing === null ? [] : [{ content: doing, priority: "medium" as const, status }];
    if (supports_plan_operations(this.client_capabilities)) {
      if (doing === null) {
        if (this.plan_active) {
          await this.send({ sessionUpdate: "plan_removed", planId: DOING_PLAN_ID });
        }
      } else {
        await this.send({
          sessionUpdate: "plan_update",
          plan: { type: "items", planId: DOING_PLAN_ID, entries },
        });
      }
    } else {
      await this.send({ sessionUpdate: "plan", entries });
    }
    this.plan_active = doing !== null;
  }

  private async emit_usage(snapshot: AgentChatSnapshot): Promise<void> {
    const used = snapshot.context.tokens;
    if (this.context_window === undefined || used === null) return;
    if (!Number.isSafeInteger(used) || used < 0) {
      throw new AcpAgentEventProjectionError("Agent context token count is invalid.");
    }
    await this.send({ sessionUpdate: "usage_update", used, size: this.context_window });
  }

  private async send(update: SessionUpdate): Promise<void> {
    await this.observe(update);
  }
}

export function create_acp_agent_event_mapper(
  options: AcpAgentEventMapperOptions,
): AcpAgentEventMapper {
  return new AcpAgentEventMapper(options);
}

function read_options(
  snapshot_or_options: AgentChatSnapshot | AcpAgentEventMapperOptions,
  capabilities_or_options:
    | Readonly<ClientCapabilities>
    | AcpAgentEventMapperSessionOptions
    | undefined,
  observe: Observe | undefined,
  context_window: number | null | undefined,
): AcpAgentEventMapperOptions {
  if (is_mapper_options(snapshot_or_options)) return snapshot_or_options;
  if (is_session_options(capabilities_or_options)) {
    return { snapshot: snapshot_or_options, ...capabilities_or_options };
  }
  if (capabilities_or_options === undefined || observe === undefined) {
    throw new TypeError("ACP event mapper requires clientCapabilities and observe.");
  }
  return {
    snapshot: snapshot_or_options,
    clientCapabilities: capabilities_or_options,
    observe,
    ...(context_window === undefined ? {} : { contextWindow: context_window }),
  };
}

function is_mapper_options(
  value: AgentChatSnapshot | AcpAgentEventMapperOptions,
): value is AcpAgentEventMapperOptions {
  return "snapshot" in value;
}

function is_session_options(
  value: Readonly<ClientCapabilities> | AcpAgentEventMapperSessionOptions | undefined,
): value is AcpAgentEventMapperSessionOptions {
  return value !== undefined && "observe" in value;
}

function clone_snapshot(snapshot: AgentChatSnapshot): AgentChatSnapshot {
  return structuredClone(snapshot);
}

function assert_snapshot(snapshot: AgentChatSnapshot): void {
  if (snapshot.chatId === "" || !is_revision(snapshot.revision)) {
    throw new AcpAgentEventProjectionError("Agent chat snapshot identity is invalid.");
  }
}

function is_revision(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function read_context_window(value: number | null | undefined): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError("contextWindow must be a positive safe integer.");
  }
  return value;
}

function chat_changed_error(previous: string, next: string): AcpAgentEventProjectionError {
  return new AcpAgentEventProjectionError(
    `Agent chatId changed during an ACP turn ('${previous}' -> '${next}').`,
  );
}

function assert_assistants_monotonic(
  previous_entries: readonly AgentEntry[],
  next_entries: readonly AgentEntry[],
  announced: ReadonlySet<string>,
): void {
  const next = new Map(
    next_entries
      .filter(
        (entry): entry is Extract<AgentEntry, { kind: "assistant_message" }> =>
          entry.kind === "assistant_message",
      )
      .map((entry) => [entry.id, entry]),
  );
  for (const previous of previous_entries) {
    if (previous.kind !== "assistant_message" || !announced.has(previous.id)) continue;
    const current = next.get(previous.id);
    if (current === undefined || !assistant_parts_are_monotonic(previous.parts, current.parts)) {
      throw new AcpAgentEventProjectionError(
        `Agent assistant entry '${previous.id}' changed non-monotonically during an ACP turn.`,
      );
    }
  }
}

function assistant_parts_are_monotonic(previous: AssistantParts, next: AssistantParts): boolean {
  if (next.length < previous.length) return false;
  for (let index = 0; index < previous.length; index++) {
    const old = previous[index]!;
    const current = next[index]!;
    if (old.kind !== current.kind || !current.text.startsWith(old.text)) return false;
  }
  return true;
}

function apply_chat_update(
  snapshot: AgentChatSnapshot,
  event: Extract<AgentChatEvent, { type: "chat_update" }>,
): AgentChatSnapshot {
  const next = clone_snapshot(snapshot);
  for (const change of event.changes) apply_change(next, change);
  next.revision = event.revision;
  return next;
}

function apply_change(snapshot: AgentChatSnapshot, change: AgentChatChange): void {
  switch (change.type) {
    case "entry_upsert": {
      const index = snapshot.entries.findIndex((entry) => entry.id === change.entry.id);
      if (index < 0) snapshot.entries.push(structuredClone(change.entry));
      else snapshot.entries[index] = structuredClone(change.entry);
      return;
    }
    case "chat_status":
      snapshot.state = change.state;
      return;
    case "model":
      snapshot.model = structuredClone(change.model);
      return;
    case "skills_changed":
      snapshot.skills = structuredClone(change.skills);
      return;
    case "pending_question":
      snapshot.pendingQuestion = structuredClone(change.pendingQuestion);
      return;
    case "input_queue":
      snapshot.inputQueue = structuredClone(change.inputQueue);
      return;
    case "doing":
      snapshot.doing = change.doing;
      return;
    case "token_speed":
      snapshot.tokenSpeed = structuredClone(change.tokenSpeed);
      return;
    case "run_output":
      snapshot.runOutput = structuredClone(change.runOutput);
      return;
    case "subagents":
      snapshot.subagents = structuredClone(change.subagents);
      return;
    case "subagent_entry_upsert":
    case "subagent_entries_replace":
    case "subagent_metrics":
      // 子会话内部明细暂不单独投影为 ACP 主时间线，主会话的 1:N 委派条目已由 entry_upsert 覆盖。
      return;
    case "completed_round":
      snapshot.completedRound = structuredClone(change.completedRound);
      return;
    case "context":
      snapshot.context = structuredClone(change.context);
      return;
    case "usage":
      snapshot.usage = structuredClone(change.usage);
      return;
  }
}

function read_tool_input(input: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return input;
  }
}

function tool_output_fields(output: AgentToolEntry["output"]): ToolOutputFields | object {
  if (output === null) return {};
  return {
    content: output.map((text) => ({
      type: "content" as const,
      content: { type: "text" as const, text },
    })),
    rawOutput: output,
  };
}

function supports_plan_operations(capabilities: Readonly<ClientCapabilities>): boolean {
  return capabilities.plan !== undefined && capabilities.plan !== null;
}

function supports_compaction(capabilities: Readonly<ClientCapabilities>): boolean {
  return capabilities.session?.compaction !== undefined && capabilities.session.compaction !== null;
}
