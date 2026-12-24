import { is_json_record, type JsonRecord } from "../../domain/json";
import type {
  AgentPendingQuestion,
  AgentQuestion,
  AgentQuestionResponse,
} from "../../shared/agent";
import * as AppErrors from "../../shared/error";

/** `ask_user` 的结果只返回原工具轮次，不追加用户消息。 */
type AgentQuestionResult = JsonRecord &
  (
    | { outcome: "selected"; optionId: string }
    | { outcome: "custom"; text: string }
    | { outcome: "cancelled" }
  );

type PendingQuestion = {
  snapshot: AgentPendingQuestion;
  resolve: (result: AgentQuestionResult) => void;
  reject: (error: unknown) => void;
  unsubscribe: () => void;
  answerAbort: AbortController;
  timeout: ReturnType<typeof setTimeout> | null; // 仅宿主注入超时时存在，随问题清除
};

/** 宿主接管提问时的等待策略；缺省表示一直等到用户回答或运行中止。 */
export type AgentQuestionWaitOptions = Readonly<{
  timeoutMs?: number;
  onAsked?: (question: AgentPendingQuestion) => void; // 配置超时的宿主没有提问卡片，提问时通知它留痕
  answer?: (
    question: AgentPendingQuestion,
    signal?: AbortSignal,
  ) => Promise<AgentQuestionResponse | null>; // null 表示宿主无法回答，继续等待已有入口或超时
}>;

/** 每个会话只允许一个工具等待回答，取消运行和用户取消回答有不同的结果。 */
export class AgentQuestionCoordinator {
  private pending: PendingQuestion | null = null;

  /** 仅交互模式需要通知界面刷新提问和输入队列。 */
  public constructor(
    private readonly on_change: () => void,
    private readonly unattended = false,
    private readonly wait: AgentQuestionWaitOptions = {},
  ) {}

  /** 只复制公开字段，避免事件订阅者修改待校验的选项。 */
  public read_pending(): AgentPendingQuestion | null {
    return this.pending === null ? null : structuredClone(this.pending.snapshot);
  }

  /** 服务层只需知道提问是否占用当前会话，不感知具体问题内容。 */
  public get has_pending(): boolean {
    return this.pending !== null;
  }

  /** 先检查取消。交互模式发布待答问题，无人值守模式直接返回首项。 */
  public wait_for_answer(
    tool_call_id: string,
    question: AgentQuestion,
    signal?: AbortSignal,
  ): Promise<AgentQuestionResult> {
    signal?.throwIfAborted();
    if (this.unattended) {
      return Promise.resolve({ outcome: "selected", optionId: question.options[0].id });
    }
    if (this.pending !== null) throw new AppErrors.AppError("runtime.busy");
    const { promise, resolve, reject } = Promise.withResolvers<AgentQuestionResult>();
    const on_abort = () => this.reset(signal?.reason);
    const answer_abort = new AbortController();
    const answer_signal = signal
      ? AbortSignal.any([signal, answer_abort.signal])
      : answer_abort.signal;
    this.pending = {
      snapshot: { id: tool_call_id, question },
      resolve,
      reject,
      unsubscribe: () => signal?.removeEventListener("abort", on_abort),
      answerAbort: answer_abort,
      timeout: null,
    };
    signal?.addEventListener("abort", on_abort);
    const { timeoutMs, onAsked, answer } = this.wait;
    if (timeoutMs !== undefined) {
      // 到期与用户回答走同一结算入口，问题身份不再匹配时不重复结算。
      this.pending.timeout = setTimeout(() => this.expire(tool_call_id), timeoutMs);
    }
    if (onAsked !== undefined) onAsked(this.pending.snapshot);
    this.on_change();
    if (answer !== undefined) {
      const snapshot = this.read_pending()!;
      void answer(snapshot, answer_signal)
        .then((response) => {
          if (response === null || this.pending?.snapshot.id !== tool_call_id) return;
          this.resolve_question({ id: tool_call_id, response });
        })
        .catch((error: unknown) => {
          // 宿主回答抛错或返回非法选项时统一清理待回答态，避免未处理拒绝并卡住超时。
          const pending = this.pending;
          if (pending === null || pending.snapshot.id !== tool_call_id) return;
          this.clear(pending);
          setImmediate(() => pending.reject(error));
        });
    }
    return promise;
  }

  /** 仅当前待回答问题接受结构化回答，过期身份不会影响现有等待。 */
  public resolve_question(request: JsonRecord): void {
    const pending = this.pending;
    if (pending === null || request["id"] !== pending.snapshot.id) {
      throw new AppErrors.AppError("runtime.busy");
    }
    const result = question_result(request["response"], pending.snapshot.question);
    this.clear(pending);
    // 先发布问题已清除的修订，下一轮事件循环才恢复工具，避免回执混入后续进度。
    setImmediate(() => pending.resolve(result));
  }

  /** 上游中止时保留原始原因，关闭会话时主动取消等待。 */
  public reset(reason?: unknown): void {
    const pending = this.pending;
    if (pending === null) return;
    this.clear(pending);
    const error =
      reason ??
      new AppErrors.AppError("runtime.cancelled", {
        diagnostic_context: { resource: "agent_question" },
      });
    setImmediate(() => pending.reject(error));
  }

  /** 先解除订阅，旧工具的中止信号不能取消下一个问题。 */
  private clear(pending: PendingQuestion): void {
    pending.unsubscribe();
    pending.answerAbort.abort(new AppErrors.AppError("runtime.cancelled"));
    if (pending.timeout !== null) clearTimeout(pending.timeout);
    this.pending = null;
    this.on_change();
  }

  /** 等待超时后采用推荐顺序的第 1 项，效果与用户选择该选项相同。 */
  private expire(tool_call_id: string): void {
    const pending = this.pending;
    if (pending === null || pending.snapshot.id !== tool_call_id) return;
    this.resolve_question({
      id: tool_call_id,
      response: { kind: "option", optionId: pending.snapshot.question.options[0].id },
    });
  }
}

/** 按当前选项校验外部回答，直接生成工具结果。校验失败时保留原问题。 */
function question_result(response: unknown, question: AgentQuestion): AgentQuestionResult {
  if (!is_json_record(response)) throw validation_error("agent_question_response_invalid");
  if (response["kind"] === "cancel") return { outcome: "cancelled" };
  if (response["kind"] === "option") {
    const option = question.options.find(({ id }) => id === response["optionId"]);
    if (!option) throw validation_error("agent_question_option_invalid");
    return { outcome: "selected", optionId: option.id };
  }
  if (response["kind"] === "custom" && typeof response["text"] === "string") {
    const text = response["text"].trim();
    if (text !== "") return { outcome: "custom", text };
  }
  throw validation_error("agent_question_response_invalid");
}

/** 回答载荷统一使用请求校验错误，并保留可诊断原因。 */
function validation_error(reason: string): AppErrors.AppError {
  return new AppErrors.AppError("request.validation_failed", {
    diagnostic_context: { reason },
  });
}
