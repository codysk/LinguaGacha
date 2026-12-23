import type {
  AgentContext,
  ClientCapabilities,
  ContentBlock,
  McpServer,
  SessionUpdate,
  StopReason,
} from "@agentclientprotocol/sdk";
import type { ConfiguredSourceLanguageCode, TargetLanguageCode } from "../../domain/language";

/** 新会话只接收业务运行所需字段，不携带 ACP 会话建立参数。 */
export interface AcpAgentRuntimeSessionOptions {
  sessionId: string;
  cwd: string;
  sourceLanguage: ConfiguredSourceLanguageCode;
  targetLanguage: TargetLanguageCode;
  clientCapabilities: Readonly<ClientCapabilities>;
  client: AgentContext; // 保留连接上下文，供运行时后续发起 permission 或 elicitation。
  mcpServers: readonly McpServer[];
}

/** 单轮 prompt 的更新观察与取消边界。 */
export interface AcpAgentRuntimePromptOptions {
  observe: (update: SessionUpdate) => void | Promise<void>;
  signal: AbortSignal;
}

/** 协议层持有的单会话运行端口。 */
export interface AcpAgentRuntimeSession {
  setLanguages(
    sourceLanguage: ConfiguredSourceLanguageCode,
    targetLanguage: TargetLanguageCode,
  ): Promise<void>;
  prompt(
    content: readonly ContentBlock[],
    options: AcpAgentRuntimePromptOptions,
  ): Promise<StopReason | void>;
  close(): Promise<void>;
}

/** 入站 ACP 与产品运行时之间的协议中性端口。 */
export interface AcpAgentRuntime {
  readonly agentVersion?: string | undefined;
  newSession(options: AcpAgentRuntimeSessionOptions): Promise<AcpAgentRuntimeSession>;
  close(): Promise<void>;
}
