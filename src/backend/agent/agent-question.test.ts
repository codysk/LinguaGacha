import { expect, it, vi, type FakeTimersConfig } from "vitest";

import {
  type AgentPendingQuestion,
  type AgentQuestion,
  AGENT_QUESTION_TIMEOUT_MS,
} from "../../shared/agent";
import { AgentQuestionCoordinator } from "./agent-question";

const question: AgentQuestion = {
  prompt: "选择范围",
  options: [
    { id: "safe", label: "安全范围" },
    { id: "all", label: "完整范围" },
  ],
};

it("只接受当前问题的有效回答，区分用户取消、运行中止和会话关闭", async () => {
  const coordinator = new AgentQuestionCoordinator(() => {});
  const controller = new AbortController();
  const opt = coordinator.wait_for_answer("q1", question, controller.signal);
  expect(() => coordinator.wait_for_answer("busy", question)).toThrow(
    expect.objectContaining({ code: "runtime.busy" }),
  );
  expect(() =>
    coordinator.resolve_question({ id: "old", response: { kind: "option", optionId: "safe" } }),
  ).toThrow(expect.objectContaining({ code: "runtime.busy" }));
  expect(() =>
    coordinator.resolve_question({ id: "q1", response: { kind: "option", optionId: "unknown" } }),
  ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
  coordinator.resolve_question({ id: "q1", response: { kind: "option", optionId: "all" } });
  expect(coordinator.read_pending()).toBeNull();
  await expect(opt).resolves.toEqual({ outcome: "selected", optionId: "all" });

  const custom = coordinator.wait_for_answer("q2", question);
  controller.abort(); // 上一轮的取消不能影响新问题。
  coordinator.resolve_question({ id: "q2", response: { kind: "custom", text: "  按章节  " } });
  await expect(custom).resolves.toEqual({ outcome: "custom", text: "按章节" });

  const cancelled = coordinator.wait_for_answer("q3", question);
  coordinator.resolve_question({ id: "q3", response: { kind: "cancel" } });
  await expect(cancelled).resolves.toEqual({ outcome: "cancelled" });

  const run = new AbortController();
  const interrupted = coordinator.wait_for_answer("q4", question, run.signal);
  run.abort();
  await expect(interrupted).rejects.toBe(run.signal.reason);

  const reset_pending = coordinator.wait_for_answer("q5", question);
  coordinator.reset();
  await expect(reset_pending).rejects.toThrow(
    expect.objectContaining({ code: "runtime.cancelled" }),
  );
});

// 只伪造到期计时器；结算沿用真实的 setImmediate，与运行时的异步时序一致。
const FAKE_TIMEOUT_ONLY: FakeTimersConfig = { toFake: ["setTimeout", "clearTimeout"] };

it("注入等待期限后到期采用第 1 项，回答、取消与中止都先于到期且不残留计时器", async () => {
  vi.useFakeTimers(FAKE_TIMEOUT_ONLY);
  try {
    const asked: AgentPendingQuestion[] = [];
    const coordinator = new AgentQuestionCoordinator(() => undefined, false, {
      timeoutMs: AGENT_QUESTION_TIMEOUT_MS,
      onAsked: (pending) => asked.push(pending),
    });

    // 期限未到时仍可正常回答，到期计时器随问题清除。
    const answered = coordinator.wait_for_answer("t1", question);
    coordinator.resolve_question({ id: "t1", response: { kind: "option", optionId: "safe" } });
    await expect(answered).resolves.toEqual({ outcome: "selected", optionId: "safe" });
    await vi.advanceTimersByTimeAsync(AGENT_QUESTION_TIMEOUT_MS);
    expect(coordinator.read_pending()).toBeNull();

    // 运行中止拒绝等待，到期后不得再结算出默认选项。
    const run = new AbortController();
    const interrupted = coordinator.wait_for_answer("t2", question, run.signal);
    run.abort();
    await expect(interrupted).rejects.toBe(run.signal.reason);
    await vi.advanceTimersByTimeAsync(AGENT_QUESTION_TIMEOUT_MS);

    // 无人回答：到期采用推荐顺序的第 1 项，提问时已通知宿主。
    const expired = coordinator.wait_for_answer("t3", question);
    expect(asked.map(({ id }) => id)).toEqual(["t1", "t2", "t3"]);
    await vi.advanceTimersByTimeAsync(AGENT_QUESTION_TIMEOUT_MS - 1);
    expect(coordinator.read_pending()?.id).toBe("t3");
    await vi.advanceTimersByTimeAsync(1);
    await expect(expired).resolves.toEqual({ outcome: "selected", optionId: "safe" });
    expect(coordinator.read_pending()).toBeNull();

    // 到期后可以继续提问，旧计时器不会误清新问题。
    const next = coordinator.wait_for_answer("t4", question);
    await vi.advanceTimersByTimeAsync(AGENT_QUESTION_TIMEOUT_MS);
    await expect(next).resolves.toEqual({ outcome: "selected", optionId: "safe" });
  } finally {
    vi.useRealTimers();
  }
});

it("宿主回答器可直接恢复工具，无法回答时保留原等待与超时回退", async () => {
  vi.useFakeTimers(FAKE_TIMEOUT_ONLY);
  try {
    const responses: Array<AgentPendingQuestion["id"]> = [];
    const coordinator = new AgentQuestionCoordinator(() => undefined, false, {
      timeoutMs: AGENT_QUESTION_TIMEOUT_MS,
      answer: async (pending) => {
        responses.push(pending.id);
        return pending.id === "host" ? { kind: "option", optionId: "all" } : null;
      },
    });

    await expect(coordinator.wait_for_answer("host", question)).resolves.toEqual({
      outcome: "selected",
      optionId: "all",
    });
    const fallback = coordinator.wait_for_answer("fallback", question);
    await vi.advanceTimersByTimeAsync(AGENT_QUESTION_TIMEOUT_MS);
    await expect(fallback).resolves.toEqual({ outcome: "selected", optionId: "safe" });
    expect(responses).toEqual(["host", "fallback"]);
  } finally {
    vi.useRealTimers();
  }
});

it("宿主回答器失败或返回非法选项时拒绝当前工具、清除待回答状态，且变更通知先于回答发起", async () => {
  const order: string[] = [];
  const failure = new Error("client disconnected");
  const coordinator = new AgentQuestionCoordinator(
    () => {
      order.push(`change:${coordinator.read_pending()?.id ?? "none"}`);
    },
    false,
    {
      answer: async (pending) => {
        order.push(`answer:${pending.id}`);
        if (pending.id === "host-error") throw failure;
        return { kind: "option", optionId: "nonexistent" };
      },
    },
  );
  await expect(coordinator.wait_for_answer("host-error", question)).rejects.toBe(failure);
  expect(coordinator.read_pending()).toBeNull();
  expect(order).toEqual(["change:host-error", "answer:host-error", "change:none"]);

  await expect(coordinator.wait_for_answer("host-invalid", question)).rejects.toMatchObject({
    code: "request.validation_failed",
  });
  expect(coordinator.read_pending()).toBeNull();
});

it("未注入等待期限时提问一直等到回答，保持有提问卡片的 GUI 行为不变", async () => {
  vi.useFakeTimers(FAKE_TIMEOUT_ONLY);
  try {
    const coordinator = new AgentQuestionCoordinator(() => undefined);
    const waiting = coordinator.wait_for_answer("q1", question);
    await vi.advanceTimersByTimeAsync(AGENT_QUESTION_TIMEOUT_MS * 2);
    expect(coordinator.read_pending()?.id).toBe("q1");
    coordinator.resolve_question({ id: "q1", response: { kind: "custom", text: "自定义" } });
    await expect(waiting).resolves.toEqual({ outcome: "custom", text: "自定义" });
  } finally {
    vi.useRealTimers();
  }
});

it("无人值守模式不挂起，直接采纳推荐首项且不进入待决状态", async () => {
  const changed = vi.fn();
  const coordinator = new AgentQuestionCoordinator(changed, true);
  await expect(coordinator.wait_for_answer("q1", question)).resolves.toEqual({
    outcome: "selected",
    optionId: "safe",
  });
  expect(changed).not.toHaveBeenCalled();

  const aborted = new AbortController();
  aborted.abort(new Error("stopped"));
  expect(() => coordinator.wait_for_answer("q2", question, aborted.signal)).toThrow("stopped");
});
