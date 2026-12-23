import path from "node:path";
import { Client, type CallToolResult, type Tool } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { RequestError, type McpServer, type McpServerStdio } from "@agentclientprotocol/sdk";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

import { define_agent_tool } from "../agent/tool-definition";
import type { JsonRecord, JsonValue } from "../../domain/json";

const MCP_CLIENT_NAME = "linguagacha-acp";
const MCP_CLIENT_VERSION = "1.0.0";

/** 一个 ACP session 独占 Client 提供的 MCP 进程和工具；关闭按逆序回收全部子进程。 */
export class AcpAgentMcpSessions {
  private readonly clients: Client[] = [];
  private readonly tools: ToolRegistration[] = [];
  private readonly tool_names = new Set<string>();

  public static async connect(cwd: string, declarations: readonly McpServer[]) {
    const sessions = new AcpAgentMcpSessions();
    try {
      const names = new Set<string>();
      for (const declaration of declarations) {
        if (!("command" in declaration)) {
          throw RequestError.invalidParams(
            { type: "type" in declaration ? declaration.type : "unknown" },
            `Unsupported MCP transport: ${"type" in declaration ? declaration.type : "unknown"}`,
          );
        }
        if (names.has(declaration.name)) {
          throw RequestError.invalidParams(
            { name: declaration.name },
            `Duplicate MCP server name: ${declaration.name}`,
          );
        }
        names.add(declaration.name);
        await sessions.connect_stdio(cwd, declaration);
      }
      return sessions;
    } catch (error) {
      await sessions.close().catch(() => undefined);
      throw error;
    }
  }

  public list_tools(): readonly ToolRegistration[] {
    return this.tools;
  }

  public async close(): Promise<void> {
    const results = await Promise.allSettled(
      this.clients.reverse().map((client) => client.close()),
    );
    this.clients.length = 0;
    this.tools.length = 0;
    this.tool_names.clear();
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0) throw new AggregateError(failures, "Failed to close ACP MCP servers.");
  }

  private async connect_stdio(cwd: string, declaration: McpServerStdio): Promise<void> {
    if (!path.isAbsolute(declaration.command)) {
      throw RequestError.invalidParams(
        { name: declaration.name, command: declaration.command },
        `MCP server command must be absolute: ${declaration.name}`,
      );
    }
    const client = new Client({ name: MCP_CLIENT_NAME, version: MCP_CLIENT_VERSION });
    const env = {
      ...getDefaultEnvironment(),
      ...Object.fromEntries(declaration.env.map(({ name, value }) => [name, value])),
    };
    const transport = new StdioClientTransport({
      command: declaration.command,
      args: declaration.args,
      env,
      cwd,
      stderr: "pipe",
    });
    transport.stderr?.on("data", () => undefined); // 排空子进程日志，避免 stderr 管道反压。
    await client.connect(transport);
    this.clients.push(client);
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const adapted = adapt_mcp_tool(declaration.name, client, tool);
      if (this.tool_names.has(adapted.name)) {
        throw new Error(`Duplicate MCP tool name after normalization: ${adapted.name}`);
      }
      this.tool_names.add(adapted.name);
      this.tools.push(adapted);
    }
  }
}

function adapt_mcp_tool(server_name: string, client: Client, tool: Tool): ToolRegistration {
  const name = `mcp__${normalize_segment(server_name)}__${normalize_segment(tool.name)}`;
  return define_agent_tool({
    name,
    description: `[MCP ${server_name}] ${tool.description ?? tool.name}`,
    parameters: tool.inputSchema as object,
    executionMode: "sequential",
    replay: "unsafe",
    outputLimits: { maxBytes: Number.MAX_SAFE_INTEGER, maxLines: Number.MAX_SAFE_INTEGER },
    execute: async (args, _api, context) => {
      const result = await client.callTool(
        { name: tool.name, arguments: args as JsonRecord },
        context.abortSignal === undefined ? {} : { signal: context.abortSignal },
      );
      return project_mcp_result(result);
    },
  });
}

function project_mcp_result(result: CallToolResult) {
  const output: Array<TextContent | ImageContent> = [];
  for (const content of result.content) {
    if (content.type === "text") output.push({ type: "text", text: content.text });
    else if (content.type === "image") {
      output.push({ type: "image", data: content.data, mimeType: content.mimeType });
    } else if (content.type === "resource" || content.type === "resource_link") {
      output.push({ type: "text", text: JSON.stringify(content) });
    }
  }
  return {
    output,
    ...(result.isError === undefined ? {} : { isError: result.isError }),
    details: sanitize_json({
      ...(result.structuredContent === undefined
        ? {}
        : { structuredContent: result.structuredContent }),
      isError: result.isError ?? false,
    }),
  };
}

function sanitize_json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function normalize_segment(value: string): string {
  const normalized = value.replace(/[^A-Za-z0-9_-]+/gu, "_").replace(/^_+|_+$/gu, "");
  if (normalized === "") throw new Error("MCP server and tool names must contain safe characters.");
  return normalized;
}
