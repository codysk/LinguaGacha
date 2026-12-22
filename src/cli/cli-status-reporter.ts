import type { CLICommandName } from "./cli-parser";
import type { BatchTaskProgress, BatchTaskStatus } from "../domain/batch-task";
import { format_diagnostic_value } from "../shared/error";
import type { AgentChatChange, AgentChatSnapshot } from "../shared/agent";
import { JsonTool } from "../shared/utils/json-tool";
import type { SourceOperationResult } from "../shared/source-operation";

type NowProvider = () => Date;
type JsonLineWriter = (line: string) => void;

/** 进度事件只保留最近的工具调用，长回合不随历史线性增长。 */
const AGENT_PROGRESS_TOOL_LIMIT = 5;

export interface CLIProgressStats {
  total: number; // 外部协议中的任务总量，不暴露内部 total_line 命名
  skipped: number; // 保留四卡片形状，CLI 全量任务第一版固定由读取层计算
  failed: number; // 对应任务失败行数
  completed: number; // 对应任务成功处理行数
  pending: number; // total 扣除 skipped / failed / completed 后的剩余量
  percent: number; // completed + skipped 在 total 中的占比，保持 number 而非带百分号文本
}

export interface CLIJsonStatusReporterOptions {
  command: CLICommandName;
  now?: NowProvider;
  writeLine: JsonLineWriter;
}

interface CLIProgressInput {
  status: string;
  progress: Pick<BatchTaskProgress, "total" | "succeeded" | "failed"> | null;
}

/**
 * CLI JSONL 状态事件输出器；输出 started / progress / agent_progress / finished 机器协议事件。
 */
export class CLIJsonStatusReporter {
  private readonly command: CLICommandName; // 外部协议的命令标识
  private readonly now: NowProvider; // 注入用于测试稳定时间戳，不读取全局时间
  private readonly write_line: JsonLineWriter; // stdout 的窄写入口，便于 CLI 入口统一替换
  private started = false; // 防止异常路径重复写开始事件
  private finished = false; // 保证最终态只写一次，避免任务错误和导出错误双重上报
  private last_progress_key: string | null = null; // 只记录外部 stats，内部 snapshot revision 不影响协议节流
  private last_agent_progress_key: string | null = null; // Agent 进度按内容去重，同一状态的重复变化不输出

  /**
   * 构造 CLI 状态状态事件输出器，调用方负责提供具体输出目标。
   */
  public constructor(options: CLIJsonStatusReporterOptions) {
    this.command = options.command;
    this.now = options.now ?? (() => new Date());
    this.write_line = options.writeLine;
  }

  /**
   * 输出命令开始事件；运行期错误也会先补发 started，保证调用方看到完整生命周期。
   */
  public emit_started(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.write_event({
      type: "started",
      command: this.command,
      timestamp: this.timestamp(),
    });
  }

  /**
   * 从任务快照组装本轮进度；外部 stats 未变化时不重复刷屏。
   */
  public emit_progress(snapshot: CLIProgressInput): void {
    const stats = build_cli_progress_stats(snapshot.progress);
    if (this.last_progress_key === null && is_empty_stats(stats)) {
      return;
    }
    const progress_key = JsonTool.stringifyStrict(stats);
    if (progress_key === this.last_progress_key) {
      return;
    }
    this.last_progress_key = progress_key;
    this.write_event({
      type: "progress",
      command: this.command,
      status: String(snapshot.status),
      timestamp: this.timestamp(),
      stats,
    });
  }

  /**
   * 输出最终态；成功和失败都由同一事件表达，进程退出码仍由 CLI 入口负责。
   * `result` 携带调用方可直接使用的结构化结果，缺省时事件形状不变。
   */
  public emit_finished(
    status: BatchTaskStatus,
    error?: unknown,
    excluded_files: readonly string[] = [],
    source_operation?: SourceOperationResult,
    result?: Readonly<Record<string, unknown>>,
  ): void {
    if (this.finished) {
      return;
    }
    this.emit_started();
    this.finished = true;
    const event: Record<string, unknown> = {
      type: "finished",
      command: this.command,
      status,
      timestamp: this.timestamp(),
    };
    if (excluded_files.length) event["excluded_files"] = [...excluded_files];
    if (source_operation) event["source_operation"] = source_operation;
    if (result !== undefined) event["result"] = { ...result };
    if (status === "error" && error !== undefined) {
      event["error"] = {
        message:
          error instanceof Error ? error.message : format_diagnostic_value(error, "unknown_error"),
      };
    }
    this.write_event(event);
  }

  /**
   * 把 Agent 会话变化翻译成机器可读的进度。模型阶段、在途工具与运行日志末尾
   * 组成当前状态，内容不变时不重复输出；`run_output` 刷新频繁，只保留末行。
   */
  public emit_agent_progress(
    changes: readonly AgentChatChange[],
    snapshot: AgentChatSnapshot,
  ): void {
    if (this.finished) return;
    const tool_calls = snapshot.entries
      .filter((entry) => entry.kind === "tool_call")
      .map((entry) => ({
        tool: entry.toolName,
        status: entry.endedAt === null ? "running" : entry.status,
      }));
    const progress: Record<string, unknown> = {
      doing: snapshot.doing,
      tool_calls: tool_calls.slice(-AGENT_PROGRESS_TOOL_LIMIT),
    };
    if (snapshot.runOutput !== null) progress["run_output"] = snapshot.runOutput.line;
    if (changes.some((change) => change.type === "pending_question"))
      progress["pending_question"] = snapshot.pendingQuestion;
    const key = JsonTool.stringifyStrict(progress);
    if (key === this.last_agent_progress_key) return;
    this.last_agent_progress_key = key;
    this.write_event({
      type: "agent_progress",
      command: this.command,
      timestamp: this.timestamp(),
      progress,
    });
  }

  /**
   * 统一写出紧凑 JSON 行，避免调用点散落 JSON.stringify 和换行处理。
   */
  private write_event(event: Record<string, unknown>): void {
    this.write_line(JsonTool.stringifyStrict(event));
  }

  /**
   * 所有状态事件统一使用 ISO 时间戳，便于调用方按文本排序和解析。
   */
  private timestamp(): string {
    return this.now().toISOString();
  }
}

/**
 * 全零 stats 只表示任务刚受理但还没有真实进度，started 事件已经覆盖该状态。
 */
function is_empty_stats(stats: CLIProgressStats): boolean {
  return (
    stats.total === 0 &&
    stats.skipped === 0 &&
    stats.failed === 0 &&
    stats.completed === 0 &&
    stats.pending === 0
  );
}

/** 共享批次事实直接构造既有 JSONL 字段，百分比沿用 CLI 的成功口径。 */
export function build_cli_progress_stats(progress: CLIProgressInput["progress"]): CLIProgressStats {
  const total = progress?.total ?? 0;
  const completed = progress?.succeeded ?? 0;
  const failed = progress?.failed ?? 0;
  const skipped = 0;
  const pending = total - failed - completed;
  const percent = total > 0 ? (completed / total) * 100 : 0;
  return { total, skipped, failed, completed, pending, percent };
}
