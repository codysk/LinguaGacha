import type { AppLanguage } from "../../domain/app-language";
import type { AppResources } from "../../native/app-resources";
import type { AgentImageHost } from "../../shared/agent-image";
import type { ImageTextHost } from "../../shared/image-text";
import type { PDFHost } from "../../shared/pdf";
import type { ProxyResolver } from "../../native/proxy-route";
import type { BackendWorkerExecution } from "../worker/worker-execution";
import { AcpAgentBackendRuntime } from "../acp-agent/acp-agent-backend-runtime";
import { serve_acp_agent_stdio } from "../acp-agent/acp-agent-server";
import { AgentRuntimeHost, collect_failure } from "./agent-runtime-host";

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
    let runtime: AcpAgentBackendRuntime | null = null;
    const host = new AgentRuntimeHost({
      defaultAppLanguage: this.options.defaultAppLanguage,
      appRoot: this.options.appRoot,
      resources: this.options.resources,
      logTargets: { console: false, window: false },
      proxyResolver: this.options.proxyResolver,
      workerExecution: this.options.workerExecution,
      hosts: {
        ...this.options.hosts,
        openDirectory: async () => undefined,
        pickSavePath: async () => null,
      },
      publishEvent: (topic, payload) => runtime?.publish_event(topic, payload),
      questionWait: (project) => runtime?.question_wait(project),
      additionalTools: (project) => runtime?.additional_tools(project) ?? [],
      authorizeWorkspaceRun: (project, request, signal) => {
        if (runtime === null) throw new Error("ACP Agent runtime is not ready.");
        return runtime.authorize_workspace_run(project, request, signal);
      },
    });
    try {
      const { services } = await host.start();
      runtime = new AcpAgentBackendRuntime(services);
      await serve_acp_agent_stdio(runtime);
    } catch (error) {
      failures.push(error);
    }
    await collect_failure(failures, async () => await runtime?.close());
    await host.release_services(failures, async (services, shared) => {
      await collect_failure(shared, async () => await services?.dispose());
    });
    await host.dispose_resources(failures);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(failures, "ACP Agent execution or Backend cleanup failed.");
    }
  }
}
