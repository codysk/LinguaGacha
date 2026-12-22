import { describe, expect, it } from "vitest";
import type { AgentChatSnapshot } from "../shared/agent";
import { CLIJsonStatusReporter } from "./cli-status-reporter";

const TIMESTAMP = "2026-05-19T10:00:00.000Z";

function create_reporter(command: "translate" | "agent" = "translate") {
  const events: Array<Record<string, unknown>> = [];
  return {
    events,
    reporter: new CLIJsonStatusReporter({
      command,
      now: () => new Date(TIMESTAMP),
      writeLine: (line) => events.push(JSON.parse(line) as Record<string, unknown>),
    }),
  };
}

/** 只填进度读取用到的字段，其余按快照类型断言。 */
function create_snapshot(overrides: Partial<AgentChatSnapshot> = {}): AgentChatSnapshot {
  return {
    chatId: "c1",
    state: "running",
    entries: [],
    doing: null,
    runOutput: null,
    pendingQuestion: null,
    ...overrides,
  } as AgentChatSnapshot;
}

function tool_entry(toolName: string, running: boolean, status: "success" | "error" = "success") {
  return {
    kind: "tool_call",
    toolName,
    status,
    endedAt: running ? null : 1,
  } as AgentChatSnapshot["entries"][number];
}

describe("CLIJsonStatusReporter", () => {
  it("去重输出 started/progress/finished JSONL 生命周期并计算 pending", () => {
    const { events, reporter } = create_reporter();
    reporter.emit_started();
    reporter.emit_started();
    reporter.emit_progress({ status: "running", progress: null });
    reporter.emit_progress({ status: "running", progress: { total: 4, succeeded: 2, failed: 1 } });
    reporter.emit_progress({ status: "stopping", progress: { total: 4, succeeded: 2, failed: 1 } });
    reporter.emit_finished("done");
    reporter.emit_finished("done");

    expect(events).toEqual([
      { type: "started", command: "translate", timestamp: TIMESTAMP },
      {
        type: "progress",
        command: "translate",
        status: "running",
        timestamp: TIMESTAMP,
        stats: { total: 4, skipped: 0, failed: 1, completed: 2, pending: 1, percent: 50 },
      },
      { type: "finished", command: "translate", status: "done", timestamp: TIMESTAMP },
    ]);
  });

  it("失败结束时自动补发 started 并只暴露错误消息", () => {
    const { events, reporter } = create_reporter();
    reporter.emit_finished("error", new Error("导出失败"));
    expect(events).toEqual([
      { type: "started", command: "translate", timestamp: TIMESTAMP },
      {
        type: "finished",
        command: "translate",
        status: "error",
        timestamp: TIMESTAMP,
        error: { message: "导出失败" },
      },
    ]);
  });

  it("agent_progress 输出阶段、在途工具与运行日志末行并按内容去重", () => {
    const { events, reporter } = create_reporter("agent");
    reporter.emit_started();
    const snapshot = create_snapshot({
      doing: "识字",
      entries: [
        tool_entry("workspace_run", false),
        tool_entry("workspace_run", true),
        tool_entry("read_skill", false),
      ],
      runOutput: { entryId: "e1", stdout: "扫描第 3 页", stderr: "", line: "扫描第 3 页" },
    });
    reporter.emit_agent_progress([{ type: "doing", doing: "识字" }], snapshot);
    // 同内容重复变化不再刷屏。
    reporter.emit_agent_progress([{ type: "doing", doing: "识字" }], snapshot);
    reporter.emit_agent_progress(
      [{ type: "pending_question", pendingQuestion: null }],
      create_snapshot({
        doing: "识字",
        entries: snapshot.entries,
        runOutput: snapshot.runOutput,
        pendingQuestion: { id: "q1", question: { prompt: "继续？", options: [] } } as never,
      }),
    );
    reporter.emit_finished("done");
    reporter.emit_agent_progress([{ type: "doing", doing: "迟到" }], snapshot);

    expect(events).toEqual([
      { type: "started", command: "agent", timestamp: TIMESTAMP },
      {
        type: "agent_progress",
        command: "agent",
        timestamp: TIMESTAMP,
        progress: {
          doing: "识字",
          tool_calls: [
            { tool: "workspace_run", status: "success" },
            { tool: "workspace_run", status: "running" },
            { tool: "read_skill", status: "success" },
          ],
          run_output: "扫描第 3 页",
        },
      },
      {
        type: "agent_progress",
        command: "agent",
        timestamp: TIMESTAMP,
        progress: {
          doing: "识字",
          tool_calls: [
            { tool: "workspace_run", status: "success" },
            { tool: "workspace_run", status: "running" },
            { tool: "read_skill", status: "success" },
          ],
          run_output: "扫描第 3 页",
          pending_question: { id: "q1", question: { prompt: "继续？", options: [] } },
        },
      },
      { type: "finished", command: "agent", status: "done", timestamp: TIMESTAMP },
    ]);
  });

  it("agent_progress 只保留最近 5 个工具调用，finished 可携带结构化结果", () => {
    const { events, reporter } = create_reporter("agent");
    reporter.emit_started();
    const entries = Array.from({ length: 8 }, () => tool_entry("workspace_run", false));
    reporter.emit_agent_progress([{ type: "chat_status", state: "running" }], create_snapshot({ entries }));
    reporter.emit_finished("done", undefined, [], undefined, { output_dir: "/out" });

    const progress = events[1]?.["progress"] as { tool_calls: unknown[] };
    expect(progress.tool_calls).toHaveLength(5);
    expect(events[2]).toEqual({
      type: "finished",
      command: "agent",
      status: "done",
      timestamp: TIMESTAMP,
      result: { output_dir: "/out" },
    });
  });
});
