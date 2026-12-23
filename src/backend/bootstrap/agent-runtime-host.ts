import type { ToolRegistration } from "@earendil-works/pi-durable";
import path from "node:path";
import { is_temporary_project_file_name } from "../app/app-path-service";
import type { AppLanguage } from "../../domain/app-language";
import { AgentExecutionRuntime } from "../agent/execution/runtime";
import { AgentSkillsService } from "../agent/agent-skills-service";
import type { PDFHost } from "../../shared/pdf";
import type { ImageTextHost } from "../../shared/image-text";
import type { AgentImageHost } from "../../shared/agent-image";
import { AgentImageService } from "../agent/agent-image-service";
import { AgentService, load_agent_resources } from "../agent/agent-service";
import type { AgentQuestionWaitOptions } from "../agent/agent-question";
import { AgentWorkspaceDirectories } from "../agent/workspace/directories";
import { default_native_fs } from "../../native/native-fs";
import { AgentWorkspaceService } from "../agent/workspace/service";
import { AgentWorkspaceRunner } from "../agent/workspace/runtime/runner";
import { AgentPackageSources } from "../agent/package-source";
import { t_main_log } from "../log/log-text";
import type { ProxyResolver } from "../../native/proxy-route";
import type { BackendWorkerExecution } from "../worker/worker-execution";
import type { JsonRecord, JsonSnapshot } from "../../domain/json";
import type { LogTargets } from "../../shared/log";
import { BackendResources } from "./backend-resources";
import { BackendServices } from "./backend-services";
import type { AppResources } from "../../native/app-resources";

/** Agent 与宿主之间的端口；无人值守入口对目录打开与保存选择提供空实现。 */
export type AgentRuntimeHostPorts = Readonly<{
  imageHost: AgentImageHost;
  imageTextHost?: ImageTextHost; // 漫画绘字必需，缺失时 `render_image_text` 以不可用失败
  pdfHost?: PDFHost; // 仅 `pdf` 技能的 `print_pdf` 使用
  openDirectory: (path: string) => Promise<void>; // 只由用户点击触发，模型与技能脚本不会调用
  pickSavePath: (defaultName: string) => Promise<string | null>; // 取消返回 null
}>;

export type AgentRuntimeProject = Readonly<{ id: string; path: string }>;

export interface AgentRuntimeHostOptions {
  defaultAppLanguage: AppLanguage;
  appRoot: string; // 安装根与便携数据位置
  resources: AppResources; // 当前版本完整只读资源快照
  logTargets?: Partial<LogTargets>;
  proxyResolver: ProxyResolver;
  workerExecution: BackendWorkerExecution;
  hosts: AgentRuntimeHostPorts;
  // 业务服务发可变记录，Agent 发只读快照；入口层只读消费，两者共用同一出口。
  publishEvent: (
    topic: string,
    payload: JsonRecord | Readonly<Record<string, JsonSnapshot>>,
  ) => void;
  questionWait?:
    | AgentQuestionWaitOptions
    | ((project: AgentRuntimeProject) => AgentQuestionWaitOptions | undefined); // ACP 按工程绑定对应 Client
  authorizeWorkspaceRun?: (
    project: AgentRuntimeProject,
    request: Readonly<{ script: string; timeoutMs: number; toolCallId: string }>,
    signal: AbortSignal,
  ) => Promise<boolean>; // GUI 与现有 CLI 不传，ACP 入口逐次请求权限
  additionalTools?: (project: AgentRuntimeProject) => readonly ToolRegistration[];
}

/** 启动结果直接暴露给入口层，GUI 用 skills 与 resources 叠加 Gateway 与 SSE。 */
export interface AgentRuntimeStartResult {
  services: BackendServices<AgentService>;
  skills: AgentSkillsService;
  resources: BackendResources;
}

/**
 * 业务服务释放之间的插入点。入口层在此排空并释放自己的传输层（如 Gateway），
 * 并调用 `services.dispose`；失败须归入 `failures`，不得向上抛出。
 */
export type AgentRuntimeReleaseHook = (
  services: BackendServices<AgentService> | null,
  failures: unknown[],
) => Promise<void>;

/**
 * Backend 与 Agent 的共享组合根。GUI 在此之上叠加 Gateway 与 SSE，CLI 直接驱动服务。
 * 该文件是 CLI 触达 Agent 的唯一入口，`backend-rules.mjs` 的 CLI 依赖边界据此放行。
 */
export class AgentRuntimeHost {
  private resources: BackendResources | null = null;
  private directories: AgentWorkspaceDirectories | null = null; // 关闭时等待后台工作区回收收尾。
  private services: BackendServices<AgentService> | null = null;
  private execution: AgentExecutionRuntime | null = null; // Agent 停止后统一释放共享执行资源。
  private package_sources: AgentPackageSources | null = null; // 跨工程切换保留，应用关闭时释放。
  private images: AgentImageService | null = null; // 关闭 Gateway 前取消模型图片准备，排空正在受理的发送请求

  /** 保存入口注入的宿主端口，资源只在 start 中创建。 */
  public constructor(private readonly options: AgentRuntimeHostOptions) {}

  /** 按共享资源、业务服务、Agent 的顺序完成装配，并返回可直接使用的服务与只读资源。 */
  public async start(): Promise<AgentRuntimeStartResult> {
    if (this.resources !== null) {
      throw new Error("Agent backend bootstrap can only start once.");
    }
    const { options } = this;
    const resources = await BackendResources.start({
      defaultAppLanguage: options.defaultAppLanguage,
      appRoot: options.appRoot,
      builtinRoot: options.resources.builtinRoot,
      ...(options.logTargets === undefined ? {} : { logTargets: options.logTargets }),
      proxyResolver: options.proxyResolver,
    });
    this.resources = resources;
    try {
      const directories = new AgentWorkspaceDirectories(
        resources.paths.get_agent_workspace_root_dir(),
        default_native_fs,
        (error) =>
          resources.logManager.warning("Agent 工作区目录操作失败。", {
            source: "agent_workspace",
            error,
          }),
      );
      this.directories = directories;
      await clear_stale_temporary_projects(resources);
      const services = new BackendServices<AgentService>({
        proxyResolver: resources.proxyResolver,
        paths: resources.paths,
        metadata: resources.metadata,
        appSettingService: resources.settings,
        database: resources.database,
        logManager: resources.logManager,
        publishEvent: options.publishEvent,
        openOutputFolder: options.hosts.openDirectory,
        backendParsersDirectory: options.resources.backendParsersDirectory,
        fontsDirectory: options.resources.fontsDirectory,
        workerExecution: options.workerExecution,
      });
      this.services = services;
      const images = new AgentImageService(options.hosts.imageHost);
      this.images = images;
      // runner 与 catalog 共用同一 AppPathService，避免重复维护可写数据根的选择。
      const execution = new AgentExecutionRuntime({
        paths: resources.paths,
        binDirectory: options.resources.binDirectory,
        fontsDirectory: options.resources.fontsDirectory,
        agentRuntimeDirectory: options.resources.agentRuntimeDirectory,
        agentNpmCliDirectory: options.resources.agentNpmCliDirectory,
        proxyResolver: options.proxyResolver,
      });
      this.execution = execution;
      const skills = new AgentSkillsService(
        resources.paths,
        resources.settings,
        resources.logManager,
        services.globalGate,
      );
      const runner = new AgentWorkspaceRunner({
        execution,
        paths: resources.paths,
        getSkillDirectories: () =>
          Object.fromEntries(
            skills.get_current().map((skill) => [skill.name, path.dirname(skill.filePath)]),
          ),
      });
      const package_sources = new AgentPackageSources({
        t: t_main_log,
        log: (message) => resources.logManager.info(message, { source: "agent_package_source" }),
      });
      this.package_sources = package_sources;
      const protectedChatIds = new Set<string>();
      const agent_resources = load_agent_resources(resources.paths);
      await skills.refresh();
      services.openAgent = (project) => {
        const runtime_project = { id: project.id, path: project.path };
        const question_wait =
          typeof options.questionWait === "function"
            ? options.questionWait(runtime_project)
            : options.questionWait;
        return AgentService.open({
          projectId: project.id,
          projectPath: project.path,
          database: resources.database,
          auth: services.modelAuth,
          acp: services.acp,
          skills,
          catalog: services.modelCatalog,
          providers: services.modelProviders,
          images,
          batchTranslation: project.batchTranslation,
          batchRequests: project.batchRequests,
          resources: agent_resources,
          settings: resources.settings,
          userAgent: resources.metadata.build_linguagacha_user_agent(),
          runtimeGate: project.gate,
          directories,
          protectedChatIds,
          ...(question_wait === undefined ? {} : { questionWait: question_wait }),
          ...(options.authorizeWorkspaceRun === undefined
            ? {}
            : {
                authorizeWorkspaceRun: (request, signal) =>
                  options.authorizeWorkspaceRun!(runtime_project, request, signal),
              }),
          ...(options.additionalTools === undefined
            ? {}
            : { additionalTools: options.additionalTools(runtime_project) }),
          workspace: new AgentWorkspaceService({
            images,
            paths: resources.paths,
            projectPath: project.path,
            cache: project.cache,
            proofreading: project.proofreading.query,
            database: resources.database,
            knowledge: project.knowledge,
            runtimeGate: project.gate,
            writeStore: project.writes,
            files: project.content,
            generation: project.generation,
            logManager: project.log,
            run: runner.run.bind(runner),
            packageSources: package_sources,
            imageTextHost: options.hosts.imageTextHost,
            pdfHost: options.hosts.pdfHost,
            openDirectory: options.hosts.openDirectory,
            pickSavePath: options.hosts.pickSavePath,
          }),
          logManager: project.log,
          publish: options.publishEvent,
        });
      };
      return { services, skills, resources };
    } catch (error) {
      const failures: unknown[] = [error];
      await this.release_services(failures, async () => undefined);
      await this.dispose_resources(failures);
      if (failures.length > 1) {
        throw new AggregateError(failures, "Agent runtime startup and cleanup failed.");
      }
      throw error;
    }
  }

  /**
   * 逆序释放业务服务与 Agent 共享资源，单项失败不跳过后续资源。
   * `release_hook` 在 Agent 专属资源之后、工作区与执行环境之前执行。
   * 未创建过资源时直接返回，重复调用安全。
   */
  public async release_services(
    failures: unknown[],
    release_hook: AgentRuntimeReleaseHook,
  ): Promise<void> {
    if (this.resources === null) return;
    for (const project of this.services?.projects.values() ?? []) project.agent?.cancel_uploads();
    this.images?.clear();
    this.images = null;

    const services = this.services;
    this.services = null;
    // 入口层的传输层释放失败不得阻断下层资源，异常统一归入共享结果。
    await collect_failure(failures, async () => await release_hook(services, failures));

    const directories = this.directories;
    this.directories = null;
    await collect_failure(failures, async () => await directories?.drain_prune());

    const execution = this.execution;
    this.execution = null;
    await collect_failure(failures, async () => await execution?.close());
    this.package_sources?.close();
    this.package_sources = null;
  }

  /** 释放最下层共享资源；须在 `release_services` 与入口层自己的传输层清理之后调用。 */
  public async dispose_resources(failures: unknown[]): Promise<void> {
    const resources = this.resources;
    this.resources = null;
    await collect_failure(failures, async () => await resources?.dispose());
  }
}

/** 正式工程可与草稿共存，只回收直接子项中的保留文件名。 */
async function clear_stale_temporary_projects(resources: BackendResources): Promise<void> {
  const directory = resources.paths.get_projects_dir();
  if (!default_native_fs.exists(directory)) return;
  const warn = (error: unknown, location: string) =>
    resources.logManager.warning("未命名工程清理失败。", {
      source: "temporary_project_cleanup",
      context: { path: location },
      error,
    });
  try {
    for (const entry of default_native_fs.read_dirents(directory)) {
      if (!entry.isFile() || !is_temporary_project_file_name(entry.name)) continue;
      const file = path.join(directory, entry.name);
      try {
        await default_native_fs.remove_async(file, { force: true });
      } catch (error) {
        warn(error, file);
      }
    }
  } catch (error) {
    warn(error, directory);
  }
}

/** 将一次清理失败追加到共享生命周期结果。 */
export async function collect_failure(
  failures: unknown[],
  operation: () => void | Promise<void>,
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    failures.push(error);
  }
}
