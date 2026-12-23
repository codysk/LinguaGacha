import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";

import type { AcpAgentRuntime, AcpAgentRuntimeSession } from "./acp-agent-runtime";
import { serve_acp_agent_stdio } from "./acp-agent-server";

it("stdio 只输出逐行 JSON-RPC，并在 EOF 后关闭 runtime", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let bytes = "";
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    bytes += chunk;
  });
  const runtime_session: AcpAgentRuntimeSession = {
    setLanguages: vi.fn(async () => {}),
    prompt: vi.fn<AcpAgentRuntimeSession["prompt"]>(async (_content, options) => {
      await options.observe({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "ready" },
      });
      return "end_turn";
    }),
    close: vi.fn(async () => {}),
  };
  const runtime: AcpAgentRuntime = {
    newSession: vi.fn(async () => runtime_session),
    close: vi.fn(async () => {}),
  };
  const serving = serve_acp_agent_stdio(runtime, { input, output });
  const send = (value: unknown) => input.write(`${JSON.stringify(value)}\n`);

  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: 1, clientCapabilities: {} },
  });
  send({
    jsonrpc: "2.0",
    id: 2,
    method: "session/new",
    params: { cwd: process.cwd(), mcpServers: [] },
  });
  await vi.waitFor(() => expect(bytes.split("\n").filter(Boolean)).toHaveLength(2));
  const session = JSON.parse(bytes.split("\n")[1]!) as { result: { sessionId: string } };
  send({
    jsonrpc: "2.0",
    id: 3,
    method: "session/prompt",
    params: {
      sessionId: session.result.sessionId,
      prompt: [{ type: "text", text: "hello" }],
    },
  });
  await vi.waitFor(() => expect(bytes.split("\n").filter(Boolean)).toHaveLength(4));
  input.end();
  await serving;

  const lines = bytes.split("\n").filter(Boolean);
  expect(lines.every((line) => JSON.parse(line).jsonrpc === "2.0")).toBe(true);
  expect(lines.some((line) => line.includes("ready"))).toBe(true);
  expect(lines.at(-1)).toContain('"stopReason":"end_turn"');
  expect(runtime.close).toHaveBeenCalledOnce();
  expect(runtime_session.prompt).toHaveBeenCalledOnce();
});
