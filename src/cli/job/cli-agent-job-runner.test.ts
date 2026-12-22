import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AGENT_CHAT_EVENT_TOPIC,
  type AgentChatChange,
  type AgentChatSnapshot,
  type AgentEntry,
  type AgentEntryStatus,
} from "../../shared/agent";
import { read_json_string, type JsonRecord } from "../../domain/json";
import type { CLIAgentCommandOptions } from "../cli-parser";
import {
  build_cli_agent_request,
  create_agent_progress_reporter,
  run_cli_agent_job,
  wait_for_agent_idle,
  type CLIAgentJobProject,
} from "./cli-agent-job-runner";

const cleanup_roots: string[] = [];

afterEach(() => {
  for (const root of cleanup_roots.splice(0)) fs.rmSync(root, { force: true, recursive: true });
});

describe("run_cli_agent_job", () => {
  it("建工程后发送 GUI 默认指令，等 Agent 空闲后保留工程并上报 done", async () => {
    const paths = create_paths();
    const harness = create_harness();
    const run_promise = run_cli_agent_job(harness.services, create_command(paths), harness.reporter);
    await vi.waitFor(() => expect(harness.agent.sent).toHaveLength(1));
    expect(harness.agent.state).toBe("running");

    const text = harness.agent.sent[0]!.text;
    expect(text).toContain(path.resolve(paths.input));
    expect(text.match(/@skill\("/gu)).toHaveLength(4);
    expect(harness.overrides.mock.calls[0]).toEqual([
      expect.objectContaining({
        translation_save_mode: "FIXED",
        translation_fixed_path: paths.output_dir,
        glossary_default_preset: "",
        output_folder_open_on_finish: false,
      }),
    ]);
    expect(harness.create_project).toHaveBeenCalledWith({
      path: path.join(paths.output_dir, "agent-job.lg"),
      source_paths: [],
      languages: { source_language: "ALL", target_language: "ZH" },
    });

    harness.finish([user_entry("success")]);
    await expect(run_promise).resolves.toEqual({ status: "done", projectId: "p1" });

    // 覆盖先于建工程生效，收尾时先撤销覆盖再卸载工程；发指令由假 Agent 记录在 sent 中。
    expect(harness.events).toEqual(["overrides", "create", "overrides", "close"]);
    expect(harness.overrides.mock.calls[1]).toEqual([null]);
    expect(harness.reporter.emit_started).toHaveBeenCalledOnce();
    expect(harness.reporter.emit_finished).toHaveBeenCalledExactlyOnceWith(
      "done",
      undefined,
      [],
      undefined,
      {
        project_id: "p1",
        project_path: path.join(paths.output_dir, "agent-job.lg"),
        output_dir: paths.output_dir,
      },
    );
    expect(harness.subscriber_count()).toBe(0); // 等待结束后不留订阅
  });

  it("指令沿用 GUI 拖入来源的正文与步骤，--prompt 只替换正文", () => {
    const command = create_command(create_paths());
    expect(build_cli_agent_request(command)).toBe(
      [
        "请先从以下路径中识别可翻译内容并以合适的形式添加到工程中：",
        `@file("${path.resolve(command.inputPaths[0]!)}")`,
        "",
        "按顺序执行步骤：",
        '1. 提取术语 @skill("glossary")',
        '2. 翻译全文 @skill("translation")',
        '3. 审校译文 @skill("translation")',
        '4. 导出翻译成果 @skill("project-operation")',
      ].join("\n"),
    );
    const prompt = path.join(create_paths().output_dir, "request.txt");
    fs.writeFileSync(prompt, "\uFEFF  只翻译第 3 章  ");
    const custom = build_cli_agent_request({ ...command, promptPath: prompt });
    expect(custom.startsWith("只翻译第 3 章\n")).toBe(true);
    expect(custom).toContain('4. 导出翻译成果 @skill("project-operation")');
  });

  it("回合内模型或工具错误不抛出发送命令，按最后一条用户消息判定并带上错误工具输出", async () => {
    const paths = create_paths();
    const harness = create_harness();
    const run_promise = run_cli_agent_job(harness.services, create_command(paths), harness.reporter);
    await vi.waitFor(() => expect(harness.agent.sent).toHaveLength(1));

    harness.finish([
      user_entry("success"), // 上一轮成功，不计入
      assistant_entry("error"),
      user_entry("error"),
      tool_entry("error", ["model rate limited"]),
      tool_entry("success", ["ok"]),
    ]);
    const result = await run_promise;

    expect(result.status).toBe("error");
    expect((result as { error: Error }).error.message).toBe(
      "Agent turn ended with an error.\nmodel rate limited",
    );
    expect(harness.reporter.emit_finished).toHaveBeenCalledExactlyOnceWith(
      "error",
      expect.any(Error),
      [],
      undefined,
      {
        project_id: "p1",
        project_path: path.join(paths.output_dir, "agent-job.lg"),
        output_dir: paths.output_dir,
      },
    );
    expect(harness.events).toContain("close"); // 失败同样卸载工程并撤销覆盖
    expect(harness.overrides.mock.calls.at(-1)).toEqual([null]);
  });

  it("输入、提示词或输出目录缺失时在任何副作用前失败", async () => {
    const paths = create_paths();
    const harness = create_harness();
    const missing_input = await run_cli_agent_job(
      harness.services,
      { ...create_command(paths), inputPaths: [path.join(paths.root, "missing")] },
      harness.reporter,
    );
    expect((missing_input as { error: Error }).error.message).toMatch(
      /Input path does not exist/u,
    );

    const missing_prompt = await run_cli_agent_job(
      harness.services,
      { ...create_command(paths), promptPath: path.join(paths.root, "no-request.txt") },
      harness.reporter,
    );
    expect((missing_prompt as { error: Error }).error.message).toMatch(
      /Prompt file does not exist/u,
    );

    const missing_output = await run_cli_agent_job(
      harness.services,
      { ...create_command(paths), outputDir: path.join(paths.root, "no-out") },
      harness.reporter,
    );
    expect((missing_output as { error: Error }).error.message).toMatch(
      /Output directory does not exist/u,
    );

    expect(harness.create_project).not.toHaveBeenCalled();
    expect(harness.overrides).not.toHaveBeenCalled();
    expect(harness.reporter.emit_finished).toHaveBeenCalledTimes(3);
  });

  it("中断信号结束等待并卸载工程，卸载失败与中断原因一并保留", async () => {
    const paths = create_paths();
    const harness = create_harness();
    harness.close_project.mockRejectedValueOnce(new Error("close failed"));
    const stop = new AbortController();
    const run_promise = run_cli_agent_job(
      harness.services,
      create_command(paths),
      harness.reporter,
      stop.signal,
    );
    await vi.waitFor(() => expect(harness.agent.sent).toHaveLength(1));
    stop.abort(new Error("Agent command interrupted."));
    const result = await run_promise;

    expect(result.status).toBe("error");
    const { error } = result as { error: AggregateError };
    expect(error.errors.map((item: Error) => item.message)).toEqual([
      "Agent command interrupted.",
      "close failed",
    ]);
    expect(harness.agent.state).toBe("running"); // 停止由卸载工程触发，job 自身不等待回合结束
    expect(harness.subscriber_count()).toBe(0);
  });
});

describe("wait_for_agent_idle", () => {
  it("已空闲时立即返回且不订阅，运行中经闸门通知后解除订阅", async () => {
    const idle = create_fake_agent();
    idle.agent.state = "idle";
    const idle_unsubscribe = vi.fn();
    const unsubscribe = wait_for_agent_idle({
      agent: idle.project.agent,
      gate: { subscribe: () => idle_unsubscribe },
    });
    await expect(unsubscribe).resolves.toBeUndefined();
    expect(idle_unsubscribe).not.toHaveBeenCalled();

    const running = create_fake_agent();
    const waiting = wait_for_agent_idle(running.project);
    running.notify(); // 仍在运行，不结束
    await Promise.resolve();
    let settled = false;
    void waiting.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(running.subscriber_count()).toBe(1);

    running.agent.state = "idle";
    running.notify();
    await expect(waiting).resolves.toBeUndefined();
    expect(running.subscriber_count()).toBe(0);
  });
});

describe("create_agent_progress_reporter", () => {
  it("只把 chat_update 连同当前快照交给上报器，其他主题与种子载荷被忽略", () => {
    const emit = vi.fn();
    const snapshot = { chatId: "c1", state: "running" } as AgentChatSnapshot;
    const publish = create_agent_progress_reporter({ emit_agent_progress: emit }, () => snapshot);
    const changes: AgentChatChange[] = [{ type: "doing", doing: "翻译" }];

    publish("batch_task.snapshot_changed", { changes });
    publish(AGENT_CHAT_EVENT_TOPIC, { type: "snapshot_seed", snapshot, revision: 1 });
    publish(AGENT_CHAT_EVENT_TOPIC, { type: "chat_update", changes: "bad", revision: 2 });
    expect(emit).not.toHaveBeenCalled();

    publish(AGENT_CHAT_EVENT_TOPIC, { type: "chat_update", changes, revision: 3 });
    expect(emit).toHaveBeenCalledExactlyOnceWith(changes, snapshot);

    // 快照尚不可读时跳过，不让进度读取阻断事件流。
    const unavailable = create_agent_progress_reporter({ emit_agent_progress: emit }, () => null);
    unavailable(AGENT_CHAT_EVENT_TOPIC, { type: "chat_update", changes, revision: 4 });
    expect(emit).toHaveBeenCalledOnce();
  });
});

function create_paths() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-cli-agent-"));
  cleanup_roots.push(root);
  const input = path.join(root, "book");
  const output_dir = path.join(root, "out");
  fs.mkdirSync(input);
  fs.mkdirSync(output_dir);
  return { root, input, output_dir };
}

function create_command(paths: ReturnType<typeof create_paths>): CLIAgentCommandOptions {
  return {
    command: "agent",
    inputPaths: [paths.input],
    outputDir: paths.output_dir,
    sourceLanguage: "ALL",
    targetLanguage: "ZH",
    promptPath: null,
  };
}

let entry_seq = 0;

/** 以下工厂只填满足 `AgentEntry` 的必填字段，测试只关心 kind 与 status。 */
function user_entry(status: AgentEntryStatus): AgentEntry {
  return {
    id: `e${++entry_seq}`,
    createdAt: 0,
    kind: "user_message",
    text: "hi",
    delivery: "round",
    status,
    endedAt: null,
    averageTokensPerSecond: null,
  };
}

function assistant_entry(status: AgentEntryStatus): AgentEntry {
  return { id: `e${++entry_seq}`, createdAt: 0, kind: "assistant_message", parts: [{ kind: "text", text: "ok" }], status };
}

function tool_entry(status: "error" | "success", output: string[]): AgentEntry {
  return { id: `e${++entry_seq}`, createdAt: 0, kind: "tool_call", toolName: "workspace_run", input: "", imageCount: 0, endedAt: null, status, output };
}

interface FakeAgent {
  project: CLIAgentJobProject;
  agent: { state: AgentChatSnapshot["state"]; sent: Array<{ text: string }> };
  notify(): void;
  finish(entries: AgentEntry[]): void;
  subscriber_count(): number;
}

/** 可控的假 Agent：闸门订阅可手动触发，便于精确驱动空闲判定。 */
function create_fake_agent(): FakeAgent {
  const listeners = new Set<() => void>();
  const sent: Array<{ text: string }> = [];
  const agent: FakeAgent["agent"] = { state: "running", sent };
  let entries: AgentEntry[] = [];
  const project: CLIAgentJobProject = {
    agent: {
      get_snapshot: () =>
        ({ chatId: "c1", state: agent.state, entries }) as unknown as AgentChatSnapshot,
      input_command: vi.fn(async (_kind, request: JsonRecord) => {
        sent.push({ text: read_json_string(request["text"]) });
        agent.state = "running";
        return { revision: 1, status: "accepted" };
      }),
    },
    gate: {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
  // 回调可能自行取消订阅，遍历快照避免迭代中增删 Set。
  const notify_all = () => {
    for (const listener of Array.from(listeners)) listener();
  };
  return {
    project,
    agent,
    notify: notify_all,
    finish: (next) => {
      entries = next;
      agent.state = "idle";
      notify_all();
    },
    subscriber_count: () => listeners.size,
  };
}

function create_harness() {
  const fake = create_fake_agent();
  const events: string[] = [];
  const overrides = vi.fn<(overrides: JsonRecord | null) => void>();
  const create_project = vi.fn(async (_request: JsonRecord) => {
    events.push("create");
    expect(overrides.mock.calls.at(-1)?.[0]).not.toBeNull(); // 覆盖先于建工程生效
    return { project: { projectId: "p1" } };
  });
  const close_project = vi.fn(async () => {
    events.push("close");
  });
  overrides.mockImplementation(() => {
    events.push("overrides");
  });
  const reporter = {
    emit_started: vi.fn(),
    emit_progress: vi.fn(),
    emit_finished: vi.fn(),
  };
  return {
    ...fake,
    events,
    overrides,
    create_project,
    close_project,
    reporter,
    services: {
      app: {
        settings: {
          set_transient_overrides: (next: JsonRecord | null) => {
            overrides(next);
          },
        },
      },
      create_project,
      close_project,
      projects: { require: () => fake.project },
    },
  };
}
