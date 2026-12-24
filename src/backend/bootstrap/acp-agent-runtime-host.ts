import type { AppLanguage } from "../../domain/app-language";
import type { AppResources } from "../../native/app-resources";
import type { AgentImageHost } from "../../shared/agent-image";
import type { ImageTextHost } from "../../shared/image-text";
import type { PDFHost } from "../../shared/pdf";
import type { ProxyResolver } from "../../native/proxy-route";
import type { BackendWorkerExecution } from "../worker/worker-execution";
import { AcpAgentBackendRuntime } from "../acp-agent/acp-agent-backend-runtime";
import { serve_acp_agent_stdio } from "../acp-agent/acp-agent-server";
import { AgentRuntimeHost } from "./agent-runtime-host";
import { BackendResources, collect_failure } from "./backend-resources";

export type AcpAgentRuntimeHostOptions = Readonly<{
  defaultAppLanguage: AppLanguage;
  appRoot: string;
  resources: AppResources;
  proxyResolver: ProxyResolver;
  workerExecution: BackendWorkerExecution;
  hosts: {
    imageHost: AgentImageHost;
    imageTextHost: ImageTextHost;
    pdfHost: PDFHost;
  };
}>;

/** ACP stdio 入口的组合适配器；协议、产品 Agent 与 Backend 仍由各自状态拥有者持有。 */
export class AcpAgentRuntimeHost {
  public constructor(private readonly options: AcpAgentRuntimeHostOptions) {}

  public async run(): Promise<void> {
    const failures: unknown[] = [];
    let resources: BackendResources | undefined;
    let host: AgentRuntimeHost | undefined;
    let runtime: AcpAgentBackendRuntime | null = null;
    try {
      resources = await BackendResources.start({
        defaultAppLanguage: this.options.defaultAppLanguage,
        appRoot: this.options.appRoot,
        builtinRoot: this.options.resources.builtinRoot,
        readOnlySettings: { configPath: null },
        logTargets: { console: false, window: false },
        proxyResolver: this.options.proxyResolver,
      });
      host = await AgentRuntimeHost.start({
        resources,
        appResources: this.options.resources,
        workerExecution: this.options.workerExecution,
        imageHost: this.options.hosts.imageHost,
        imageTextHost: this.options.hosts.imageTextHost,
        pdfHost: this.options.hosts.pdfHost,
        openDirectory: async () => undefined,
        pickSavePath: async () => null,
        publishEvent: () => undefined,
        publishAgent: (topic, payload) => runtime?.publish_event(topic, payload),
        questionWait: (project) => runtime?.question_wait(project),
        additionalTools: (project) => runtime?.additional_tools(project) ?? [],
        authorizeWorkspaceRun: (project, request, signal) => {
          if (runtime === null) throw new Error("ACP Agent runtime is not ready.");
          return runtime.authorize_workspace_run(project, request, signal);
        },
      });
      runtime = new AcpAgentBackendRuntime(host.services);
      await serve_acp_agent_stdio(runtime);
    } catch (error) {
      failures.push(error);
    }
    await collect_failure(failures, async () => await runtime?.close());
    await host?.dispose(failures);
    await collect_failure(failures, () => resources?.dispose());
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(failures, "ACP Agent execution or Backend cleanup failed.");
    }
  }
}
