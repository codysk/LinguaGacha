import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CLICommandOptions } from "./cli-parser";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  when_ready: vi.fn(),
  configure_proxy: vi.fn(),
  dispose_resources: vi.fn(),
  dispose_services: vi.fn(),
  run_cli_job: vi.fn(),
  run_acp_host: vi.fn(),
  dispose_pdf: vi.fn(),
  dispose_text: vi.fn(),
  dispose_image: vi.fn(),
}));

const backend_services = { dispose: mocks.dispose_services };
const backend_resources = {
  paths: {},
  metadata: {},
  settings: {},
  database: {},
  logManager: {},
  dispose: mocks.dispose_resources,
};

vi.mock("electron", () => ({
  app: {
    whenReady: mocks.when_ready,
    isPackaged: false,
    getPreferredSystemLanguages: () => ["de-AT"],
  },
  session: { defaultSession: { resolveProxy: vi.fn(async () => "DIRECT") } },
}));
vi.mock("../backend/bootstrap/backend-resources", () => ({
  BackendResources: class {
    static async start() {
      mocks.events.push("resources");
      return backend_resources;
    }
  },
}));
vi.mock("../backend/bootstrap/backend-services", () => ({
  BackendServices: class {
    constructor() {
      mocks.events.push("services");
      return backend_services;
    }
  },
}));
vi.mock("./job/cli-job-runner", () => ({ run_cli_job: mocks.run_cli_job }));
vi.mock("../native/app-proxy", () => ({ configure_app_proxy: mocks.configure_proxy }));
vi.mock("../native/app-resources", () => ({
  resolve_app_resources: () => ({
    builtinRoot: "builtin",
    fontsDirectory: "fonts",
    binDirectory: "bin",
    backendParsersDirectory: "parsers",
    agentNpmCliDirectory: "npm-cli",
    agentRuntimeDirectory: "runtime",
  }),
}));
vi.mock("../native/agent-image-host", () => ({
  create_agent_image_host: () => Object.assign(vi.fn(), { dispose: mocks.dispose_image }),
}));
vi.mock("../native/image-text-host", () => ({
  create_image_text_host: () => Object.assign(vi.fn(), { dispose: mocks.dispose_text }),
}));
vi.mock("../native/pdf-host", () => ({
  create_pdf_host: () => Object.assign(vi.fn(), { dispose: mocks.dispose_pdf }),
}));
vi.mock("../backend/bootstrap/acp-agent-runtime-host", () => ({
  AcpAgentRuntimeHost: class {
    async run() {
      await mocks.run_acp_host();
    }
  },
}));
vi.mock("./cli-output", () => ({ write_stdout: vi.fn() }));

import { run_cli_acp_command, run_cli_command } from "./cli-runner";

const CMD: CLICommandOptions = {
  command: "translate",
  inputPaths: ["script.txt"],
  outputDir: "out",
  sourceLanguage: "JA",
  targetLanguage: "ZH",
  resources: {
    promptPath: null,
    glossaryPath: null,
    preReplacementPath: null,
    postReplacementPath: null,
    textPreservePath: null,
  },
};

beforeEach(() => {
  mocks.events.length = 0;
  mocks.when_ready.mockReset().mockImplementation(async () => mocks.events.push("ready"));
  mocks.configure_proxy.mockReset().mockImplementation(async () => mocks.events.push("proxy"));
  mocks.dispose_services
    .mockReset()
    .mockImplementation(async () => mocks.events.push("dispose-services"));
  mocks.dispose_resources
    .mockReset()
    .mockImplementation(async () => mocks.events.push("dispose-resources"));
  mocks.run_cli_job.mockReset().mockImplementation(async () => mocks.events.push("job"));
  mocks.run_acp_host.mockReset().mockImplementation(async () => mocks.events.push("acp"));
  mocks.dispose_pdf.mockReset().mockImplementation(async () => mocks.events.push("dispose-pdf"));
  mocks.dispose_text.mockReset().mockImplementation(async () => mocks.events.push("dispose-text"));
  mocks.dispose_image
    .mockReset()
    .mockImplementation(async () => mocks.events.push("dispose-image"));
});

describe("run_cli_acp_command", () => {
  it("先启动 Electron 与代理，协议结束后逆序释放原生宿主", async () => {
    await expect(run_cli_acp_command("E:/App", { kind: "in_process" })).resolves.toBe(0);
    expect(mocks.events).toEqual([
      "ready",
      "proxy",
      "acp",
      "dispose-pdf",
      "dispose-text",
      "dispose-image",
    ]);
  });

  it("协议和三个原生宿主清理失败时保留全部原因", async () => {
    const errors = [
      new Error("acp failed"),
      new Error("pdf failed"),
      new Error("text failed"),
      new Error("image failed"),
    ];
    mocks.run_acp_host.mockRejectedValueOnce(errors[0]);
    mocks.dispose_pdf.mockRejectedValueOnce(errors[1]);
    mocks.dispose_text.mockRejectedValueOnce(errors[2]);
    mocks.dispose_image.mockRejectedValueOnce(errors[3]);
    const error = await run_cli_acp_command("E:/App", { kind: "in_process" }).catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual(errors);
  });
});

describe("run_cli_command", () => {
  it("按代理先于后端的顺序启动并逆序释放，代理失败阻断启动", async () => {
    await run_cli_command("E:/App", CMD, { kind: "in_process" });
    expect(mocks.events).toEqual([
      "ready",
      "proxy",
      "resources",
      "services",
      "job",
      "dispose-services",
      "dispose-resources",
    ]);

    mocks.events.length = 0;
    const proxy_err = new Error("LG_PROXY invalid");
    mocks.configure_proxy.mockRejectedValueOnce(proxy_err);
    await expect(run_cli_command("E:/App", CMD, { kind: "in_process" })).rejects.toBe(proxy_err);
    expect(mocks.events).toEqual(["ready"]);
  });

  it("job 与两层收尾同时失败时按发生顺序保留全部异常", async () => {
    const job_err = new Error("job failed");
    const svc_err = new Error("services failed");
    const res_err = new Error("resources failed");
    mocks.run_cli_job.mockRejectedValue(job_err);
    mocks.dispose_services.mockRejectedValue(svc_err);
    mocks.dispose_resources.mockRejectedValue(res_err);

    const error = await run_cli_command("E:/App", CMD, { kind: "in_process" }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([job_err, svc_err, res_err]);
  });
});
