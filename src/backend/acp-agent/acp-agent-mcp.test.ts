import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";

import { AcpAgentMcpSessions } from "./acp-agent-mcp";

const MCP_FIXTURE_SOURCE = `
import readline from "node:readline";
const lines = readline.createInterface({ input: process.stdin });
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
for await (const line of lines) {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    reply(message.id, {
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "fixture", version: "1.0.0" },
    });
  } else if (message.method === "tools/list") {
    reply(message.id, {
      tools: [{ name: "echo", description: "Echo text", inputSchema: {
        type: "object", properties: { text: { type: "string" } }, required: ["text"]
      } }],
    });
  } else if (message.method === "tools/call") {
    reply(message.id, { content: [{ type: "text", text: message.params.arguments.text }], isError: false });
  } else if (message.id !== undefined) {
    reply(message.id, {});
  }
}
`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { force: true, recursive: true });
});

it("连接 stdio MCP、注册命名空间工具并转发调用结果", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-acp-mcp-"));
  roots.push(root);
  const server = path.join(root, "server.mjs");
  fs.writeFileSync(server, MCP_FIXTURE_SOURCE);
  const sessions = await AcpAgentMcpSessions.connect(root, [
    {
      name: "fixture",
      command: process.execPath,
      args: [server],
      env: [],
    },
  ]);
  try {
    const [tool] = sessions.list_tools();
    expect(tool).toMatchObject({
      name: "mcp__fixture__echo",
      parameters: expect.objectContaining({ type: "object" }),
    });
    const result = await tool!.execute(
      { text: "hello" },
      { callId: "call-1" } as never,
      { abortSignal: new AbortController().signal } as never,
    );
    expect(result).toMatchObject({
      output: [{ type: "text", text: "hello" }],
      details: { isError: false },
    });
  } finally {
    await sessions.close();
  }
});

it("拒绝重复名称、非绝对命令与非 stdio 传输", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-acp-mcp-invalid-"));
  roots.push(root);
  await expect(
    AcpAgentMcpSessions.connect(root, [{ name: "bad", command: "node", args: [], env: [] }]),
  ).rejects.toThrow(/absolute/u);
  await expect(
    AcpAgentMcpSessions.connect(root, [
      { type: "http", name: "http", url: "https://example.test", headers: [] },
    ]),
  ).rejects.toThrow(/Unsupported MCP transport/u);
});
