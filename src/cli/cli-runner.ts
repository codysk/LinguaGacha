import { resolve_system_app_language } from "../domain/app-language";
import { resolve_app_resources } from "../native/app-resources";
import { create_agent_image_host } from "../native/agent-image-host";
import { create_image_text_host } from "../native/image-text-host";
import { create_pdf_host } from "../native/pdf-host";
import { AcpAgentRuntimeHost } from "../backend/bootstrap/acp-agent-runtime-host";
import { app, session } from "electron";
import { configure_app_proxy } from "../native/app-proxy";
import { AGENT_QUESTION_TIMEOUT_MS } from "../shared/agent";

import { BackendResources } from "../backend/bootstrap/backend-resources";
import { BackendServices } from "../backend/bootstrap/backend-services";
import { run_cli_job } from "./job/cli-job-runner";
import type { CLIAgentCommandOptions, CLICommandOptions } from "./cli-parser";
import type { BackendWorkerExecution } from "../backend/worker/worker-execution";
import { CLIJsonStatusReporter } from "./cli-status-reporter";
import { write_stdout } from "./cli-output";
import { AgentRuntimeHost, collect_failure } from "../backend/bootstrap/agent-runtime-host";
import {
  create_agent_progress_reporter,
  report_agent_question,
  run_cli_agent_job,
  type CLIAgentJobProject,
} from "./job/cli-agent-job-runner";

export async function run_cli_acp_command(
  app_root: string,
  worker_execution: BackendWorkerExecution,
): Promise<number> {
  await app.whenReady();
  await configure_app_proxy();
  const app_resources = resolve_app_resources({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    projectRoot: app_root,
  });
  const proxy_resolver = {
    resolveProxy: (url: string) => session.defaultSession.resolveProxy(url),
  };
  const image_text_host = create_image_text_host(app_resources);
  const agent_image_host = create_agent_image_host();
  const pdf_host = create_pdf_host(app_resources);
  const failures: unknown[] = [];
  try {
    await new AcpAgentRuntimeHost({
      defaultAppLanguage: resolve_system_app_language(app.getPreferredSystemLanguages()),
      appRoot: app_root,
      resources: app_resources,
      proxyResolver: proxy_resolver,
      workerExecution: worker_execution,
      hosts: {
        imageHost: agent_image_host,
        imageTextHost: image_text_host,
        pdfHost: pdf_host,
      },
    }).run();
  } catch (error) {
    failures.push(error);
  }
  await collect_failure(failures, async () => pdf_host.dispose());
  await collect_failure(failures, async () => image_text_host.dispose());
  await collect_failure(failures, async () => agent_image_host.dispose());
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, "ACP Agent execution or cleanup failed.");
  }
  return 0;
}

/**
 * 组装不含 Agent、SSE 与 Gateway 的 CLI Backend，并沿入口契约下传 worker_execution。
 */
export async function run_cli_command(
  app_root: string,
  command: CLICommandOptions,
  worker_execution: BackendWorkerExecution,
): Promise<void> {
  await app.whenReady();
  await configure_app_proxy();
  const app_resources = resolve_app_resources({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    projectRoot: app_root,
  });
  const resources = await BackendResources.start({
    appRoot: app_root,
    defaultAppLanguage: resolve_system_app_language(app.getPreferredSystemLanguages()),
    builtinRoot: app_resources.builtinRoot,
    logTargets: { console: false, window: false },
    proxyResolver: {
      resolveProxy: (url) => session.defaultSession.resolveProxy(url),
    },
  });
  let services: BackendServices | null = null;
  const failures: unknown[] = [];
  try {
    services = new BackendServices({
      proxyResolver: resources.proxyResolver,
      paths: resources.paths,
      metadata: resources.metadata,
      appSettingService: resources.settings,
      database: resources.database,
      logManager: resources.logManager,
      publishEvent: () => undefined,
      openOutputFolder: async () => undefined,
      backendParsersDirectory: app_resources.backendParsersDirectory,
      fontsDirectory: app_resources.fontsDirectory,
      workerExecution: worker_execution,
    });
    await run_cli_job(
      services,
      command,
      new CLIJsonStatusReporter({
        command: command.command,
        writeLine: write_stdout,
      }),
    );
  } catch (error) {
    failures.push(error);
  }
  await collect_failure(failures, async () => await services?.dispose());
  await collect_failure(failures, async () => await resources.dispose());
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, "CLI execution or Backend cleanup failed.");
  }
}

/**
 * 组装带 Agent 的 CLI Backend：后端在当前进程内，宿主直接注入而不经 MessagePort。
 * Agent 事件汇入同一 JSONL 上报器，提问按超时默认处理并把问题写到 stderr。
 */
export async function run_cli_agent_command(
  app_root: string,
  command: CLIAgentCommandOptions,
  worker_execution: BackendWorkerExecution,
  signal?: AbortSignal,
): Promise<void> {
  await app.whenReady();
  await configure_app_proxy();
  const app_resources = resolve_app_resources({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    projectRoot: app_root,
  });
  const proxy_resolver = {
    resolveProxy: (url: string) => session.defaultSession.resolveProxy(url),
  };
  const status_reporter = new CLIJsonStatusReporter({
    command: command.command,
    writeLine: write_stdout,
  });
  // 后端就在当前进程内，宿主直接注入而不经 MessagePort；两者都是可调用对象并带 dispose。
  const image_text_host = create_image_text_host(app_resources);
  const agent_image_host = create_agent_image_host();
  const failures: unknown[] = [];
  // 进度须读取当前工程的 Agent 快照，而事件出口在组合根构造时就要给出，故经引用延后绑定。
  let active_agent: CLIAgentJobProject["agent"] | null = null;
  const publish_event = create_agent_progress_reporter(status_reporter, () =>
    active_agent === null ? null : active_agent.get_snapshot(),
  );
  const bootstrap = new AgentRuntimeHost({
    defaultAppLanguage: resolve_system_app_language(app.getPreferredSystemLanguages()),
    appRoot: app_root,
    resources: app_resources,
    logTargets: { console: false, window: false },
    proxyResolver: proxy_resolver,
    workerExecution: worker_execution,
    hosts: {
      imageHost: agent_image_host,
      imageTextHost: image_text_host,
      openDirectory: async () => undefined,
      pickSavePath: async () => null,
    },
    publishEvent: publish_event,
    questionWait: {
      timeoutMs: AGENT_QUESTION_TIMEOUT_MS,
      onAsked: report_agent_question,
    },
  });
  try {
    const { services } = await bootstrap.start();
    const result = await run_cli_agent_job(
      {
        app: { settings: services.app.settings },
        create_project: (request) => services.create_project(request),
        close_project: async (id) => await services.close_project(id),
        // openAgent 已注入，工程安装后必有 Agent；缺失属于不变量破坏，不静默跳过。
        projects: {
          require: (id) => {
            const project = services.projects.require(id);
            const { agent, gate } = project;
            if (agent === undefined) {
              throw new Error("Project was installed without an Agent.");
            }
            active_agent = agent;
            return { agent, gate };
          },
        },
      },
      command,
      status_reporter,
      signal,
    );
    if (result.status === "error") throw result.error;
  } catch (error) {
    failures.push(error);
  }
  await bootstrap.release_services(failures, async (services, shared) => {
    await collect_failure(shared, async () => await services?.dispose());
  });
  await bootstrap.dispose_resources(failures);
  await collect_failure(failures, async () => image_text_host.dispose());
  await collect_failure(failures, async () => agent_image_host.dispose());
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, "CLI execution or Backend cleanup failed.");
  }
}
