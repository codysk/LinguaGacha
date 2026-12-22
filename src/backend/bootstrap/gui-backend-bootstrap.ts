import { AgentPersonalityService } from "../agent/agent-personality-service";
import { AgentService } from "../agent/agent-service";
import type { ProxyResolver } from "../../native/proxy-route";
import type { BackendWorkerExecution } from "../worker/worker-execution";
import { AppError } from "../../shared/error";
import type { LogTargets } from "../../shared/log";
import { t_main_log } from "../log/log-text";
import { write_bootstrap_error } from "./bootstrap-log";
import { ApiGatewayServer } from "../api/api-gateway-server";
import { ApiStreamHub } from "../api/api-stream-hub";
import {
  AgentBackendBootstrap,
  type AgentBackendHostPorts,
  collect_failure,
} from "./agent-backend-bootstrap";
import type { BackendServices } from "./backend-services";
import type { BackendResources } from "./backend-resources";
import type { AppLanguage } from "../../domain/app-language";
import type { AppResources } from "../../native/app-resources";

type GuiBackendBootstrapState = "idle" | "starting" | "ready" | "stopping" | "stopped" | "failed";

export interface GuiBackendBootstrapOptions extends AgentBackendHostPorts {
  defaultAppLanguage: AppLanguage; // 宿主解析的首次设置默认语言。
  appRoot: string; // 安装根与便携数据位置
  resources: AppResources; // 当前版本完整只读资源快照
  logTargets?: Partial<LogTargets>; // GUI Backend 日志出口
  proxyResolver: ProxyResolver; // Electron main 提供的代理解析端口
  workerExecution: BackendWorkerExecution; // 正式 worker_threads 与测试执行策略
}

export interface GuiBackendBootstrapStartResult {
  apiBaseUrl: string;
  backendServices: BackendServices<AgentService>;
  readAppLanguage: () => unknown;
}

/** GUI Backend 的完整组合根。Agent、SSE 与 Gateway 在该入口恒定存在。 */
export class GuiBackendBootstrap {
  private state: GuiBackendBootstrapState = "idle";
  private agent: AgentBackendBootstrap | null = null;
  private resources: BackendResources | null = null; // 共享资源就绪后保存，释放期间供 Gateway 与日志出口使用
  private event_stream: ApiStreamHub | null = null;
  private gateway: ApiGatewayServer | null = null;
  private start_promise: Promise<GuiBackendBootstrapStartResult> | null = null; // stop 等待在途启动后再释放资源
  private stop_promise: Promise<void> | null = null; // 并发 stop 共用一次清理，清理期间拒绝 start

  /** 保存入口注入的宿主端口，资源只在 start 中创建。 */
  public constructor(private readonly options: GuiBackendBootstrapOptions) {}

  /** idle、stopped 与已清理的 failed 都没有活动 GUI Backend 资源。 */
  public isStopped(): boolean {
    return this.state === "idle" || this.state === "stopped" || this.state === "failed";
  }

  /** 串行启动完整 GUI Backend，并处理启动期间到达的 stop。 */
  public async start(): Promise<GuiBackendBootstrapStartResult> {
    const stop_in_progress = this.stop_promise !== null;
    if ((this.state !== "idle" && this.state !== "stopped") || stop_in_progress) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: {
          reason: "gui_backend_bootstrap_start_invalid_state",
          state: this.state,
          stop_in_progress,
        },
      });
    }
    const starting = this.start_runtime();
    this.start_promise = starting;
    try {
      const result = await starting;
      const stopping = this.stop_promise;
      if (stopping !== null) {
        await stopping;
        throw new AppError("runtime.disposed", {
          diagnostic_context: { reason: "gui_backend_bootstrap_stopped_during_start" },
        });
      }
      return result;
    } finally {
      if (this.start_promise === starting) this.start_promise = null;
    }
  }

  /** 按共享资源、业务服务、Agent、Gateway 的顺序完成装配。 */
  private async start_runtime(): Promise<GuiBackendBootstrapStartResult> {
    this.state = "starting";
    const event_stream = new ApiStreamHub();
    this.event_stream = event_stream;
    const agent = new AgentBackendBootstrap({
      defaultAppLanguage: this.options.defaultAppLanguage,
      appRoot: this.options.appRoot,
      resources: this.options.resources,
      ...(this.options.logTargets === undefined ? {} : { logTargets: this.options.logTargets }),
      proxyResolver: this.options.proxyResolver,
      workerExecution: this.options.workerExecution,
      hosts: {
        imageHost: this.options.imageHost,
        ...(this.options.imageTextHost === undefined
          ? {}
          : { imageTextHost: this.options.imageTextHost }),
        ...(this.options.pdfHost === undefined ? {} : { pdfHost: this.options.pdfHost }),
        openDirectory: this.options.openDirectory,
        pickSavePath: this.options.pickSavePath,
      },
      publishEvent: (topic, payload) => event_stream.publish(topic, payload),
    });
    this.agent = agent;
    try {
      const { services, skills, resources } = await agent.start();
      this.resources = resources;
      resources.settings.set_stream_publisher(event_stream);
      const gateway = new ApiGatewayServer({
        backendServices: services,
        skillsService: skills,
        personalityService: new AgentPersonalityService(
          resources.paths,
          resources.settings,
          services.globalGate,
        ),
        eventStream: event_stream,
      });
      this.gateway = gateway;
      const gateway_result = await gateway.start();
      this.state = "ready";
      services.start_model_catalog_check();
      return {
        apiBaseUrl: gateway_result.baseUrl,
        backendServices: services,
        readAppLanguage: () => resources.settings.read_app_language(),
      };
    } catch (error) {
      this.state = "failed";
      const failures: unknown[] = [error];
      // 共享资源可能尚未建立，日志出口只在已就绪时使用。
      const log_manager = this.resources?.logManager;
      if (log_manager !== undefined) {
        try {
          write_bootstrap_error(
            t_main_log("app.diagnostic.lifecycle.backend_gateway_start_failed"),
            { error },
            log_manager,
          );
        } catch (log_error) {
          failures.push(log_error);
        }
      }
      await this.dispose_runtime(failures);
      if (failures.length > 1) {
        throw new AggregateError(failures, "GUI Backend startup and cleanup failed.");
      }
      throw error;
    }
  }

  /** 幂等等待在途启动并逆序释放当前已创建的资源。 */
  public async stop(): Promise<void> {
    if (this.stop_promise !== null) {
      await this.stop_promise;
      return;
    }
    const starting = this.start_promise;
    const stopping = (async () => {
      if (starting !== null) await starting.catch(() => undefined);
      const failures: unknown[] = [];
      await this.dispose_runtime(failures);
      if (failures.length > 0) {
        throw new AggregateError(failures, "Failed to close GUI Backend resources.");
      }
    })();
    this.stop_promise = stopping;
    try {
      await stopping;
    } finally {
      if (this.stop_promise === stopping) this.stop_promise = null;
    }
  }

  /** 单项清理失败不跳过后续资源，最终由调用方统一汇总。 */
  private async dispose_runtime(failures: unknown[]): Promise<void> {
    if (this.state === "stopped" && this.agent === null) return;
    this.state = "stopping";
    const agent = this.agent;
    if (agent !== null) {
      const resources = this.resources;
      this.resources = null;
      await agent.release_services(failures, async (services, shared) => {
        const gateway = this.gateway;
        this.gateway = null;
        const drained = collect_failure(shared, async () => await gateway?.stop());
        await collect_failure(shared, async () => await services?.dispose(drained));
        await drained;
        resources?.settings.set_stream_publisher(null);
      });
      this.event_stream?.stop();
      this.event_stream = null;
      await agent.dispose_resources(failures);
    }
    this.agent = null;
    this.state = "stopped";
  }
}
