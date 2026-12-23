import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, writeFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { createPackageWithOptions } from "@electron/asar";
import { loadConfigFromFile, MainConfigFactory } from "electron-vite";
import { build } from "vite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackendWorkerExecution } from "./backend/worker/worker-execution";
import { run_electron_app, run_electron_node } from "./test/electron-fixture";

const dev_electron = createRequire(import.meta.url)("electron") as string;

const original_argv = process.argv;
const original_exit_code = process.exitCode;
const original_exec_path = Object.getOwnPropertyDescriptor(process, "execPath");
let exit_codes: Array<string | number | null | undefined> = [];

beforeEach(() => {
  vi.resetModules();
  exit_codes = [];
  vi.spyOn(process, "exit").mockImplementation((code) => {
    exit_codes.push(code);
    return undefined as never;
  });
});

afterEach(() => {
  process.argv = original_argv;
  process.exitCode = original_exit_code;
  if (original_exec_path !== undefined)
    Object.defineProperty(process, "execPath", original_exec_path);
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("产品统一入口", () => {
  it("区分发布/开发态 --cli 与 GUI 分发，且语言配置先于入口加载", async () => {
    const run_case = async (execPath: string, argv: string[]) => {
      vi.resetModules();
      exit_codes = [];
      const calls = {
        cli: [] as Array<{
          argv: string[];
          appRoot: string;
          workerExecution: BackendWorkerExecution;
        }>,
        gui: [] as Array<{ desktopBundleDir: string; backendRuntimeWorkerEntryUrl: URL }>,
        startup: [] as string[],
      };
      vi.doMock("./native/app-locale", () => ({
        configure_app_locale: () => calls.startup.push("locale"),
      }));
      vi.doMock("./cli/cli-entry", () => {
        calls.startup.push("cli:load");
        return {
          run_cli_entry: async (
            args: string[],
            appRoot: string,
            workerExecution: BackendWorkerExecution,
          ) => {
            calls.cli.push({ argv: args, appRoot, workerExecution });
            return 0;
          },
        };
      });
      vi.doMock("./gui/gui-entry", () => {
        calls.startup.push("gui:load");
        return {
          run_gui_entry: (opts: {
            desktopBundleDir: string;
            backendRuntimeWorkerEntryUrl: URL;
          }) => {
            calls.gui.push(opts);
          },
        };
      });
      Object.defineProperty(process, "execPath", { configurable: true, value: execPath });
      process.argv = argv;
      await import("./index");
      await vi.waitFor(() => expect(calls.cli.length + calls.gui.length).toBe(1));
      return calls;
    };

    using temp_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "linguagacha-entry-"));
    const app_exe = path.join(temp_root.path, "app.exe");
    fs.writeFileSync(path.join(temp_root.path, "version.txt"), "1.2.3", "utf-8");
    const prod_cli = await run_case(app_exe, [app_exe, "--cli", "translate", "--help"]);
    expect(prod_cli.cli[0]).toMatchObject({
      argv: ["translate", "--help"],
      appRoot: temp_root.path,
      workerExecution: { kind: "worker_threads" },
    });
    expect(prod_cli.startup).toEqual(["locale", "cli:load"]);
    expect(exit_codes).toEqual([0]);

    const dev_exe = path.join(process.cwd(), "node_modules", "electron.exe");
    const dev_cli = await run_case(dev_exe, [dev_exe, process.cwd(), "--cli", "analyze", "--help"]);
    expect(dev_cli.cli[0]).toMatchObject({ argv: ["analyze", "--help"], appRoot: process.cwd() });

    const gui_exe = path.join(process.cwd(), "cli.exe");
    const gui = await run_case(gui_exe, [gui_exe]);
    expect(gui.cli).toEqual([]);
    expect(String(gui.gui[0]?.backendRuntimeWorkerEntryUrl)).toMatch(
      /\/backend-runtime-worker-entry\.js$/u,
    );
    expect(gui.startup).toEqual(["locale", "gui:load"]);
    expect(exit_codes).toEqual([]);
  });
});

it("主进程 ESM 分包均可编译，仓库外 ASAR 可启动 CLI、读取 SDK 响应并读写 Excel 规则", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lg-release-dependencies-"));
  try {
    const loaded = await loadConfigFromFile(
      { command: "build", mode: "production" },
      "buildtools/vite/electron.vite.config.ts",
    );
    const main = loaded.config.main;
    const source = path.join(root, "应用 # 空格");
    const bundle = path.join(source, "build/dist-electron");
    const config = await new MainConfigFactory(
      {
        ...main,
        build: {
          ...main?.build,
          outDir: bundle,
          rolldownOptions: {
            ...main?.build?.rolldownOptions,
            input: {
              ...(main?.build?.rolldownOptions?.input as Record<string, string>),
              "release-probe": path.resolve("src/test/entry-build-probe.ts"),
            },
          },
        },
      },
      { logLevel: "silent" },
      {},
    ).build();
    await build(config);
    await writeFile(path.join(source, "package.json"), JSON.stringify({ type: "module" }));
    const archive = path.join(root, "app.asar");
    await createPackageWithOptions(source, archive, {});
    const packaged_bundle = path.join(archive, "build/dist-electron");
    const cli = await run_electron_app(
      path.join(packaged_bundle, "index.js"),
      ["--cli", "--help"],
      { cwd: root, timeout: 20_000 },
    );
    assert.match(cli.stdout, /--help/);
    // agent / acp 命令的帮助在检测显示会话之前输出，不需要 Ozone 参数即可证明分包可启动。
    const agent_help = await run_electron_app(
      path.join(packaged_bundle, "index.js"),
      ["--cli", "agent", "--help"],
      { cwd: root, timeout: 20_000 },
    );
    assert.match(agent_help.stdout, /agent --input/);
    assert.match(agent_help.stdout, /--ozone-platform=headless/);
    const acp_help = await run_electron_app(
      path.join(packaged_bundle, "index.js"),
      ["--cli", "acp", "--help"],
      { cwd: root, timeout: 20_000 },
    );
    assert.match(acp_help.stdout, /acp/);
    assert.match(acp_help.stdout, /--ozone-platform=headless/);

    // 真实打包分包在无头环境下启动 `--cli acp`：校验 Linux 无显示门禁与纯净 NDJSON stdio 握手。
    await verify_packaged_acp_stdio(path.join(packaged_bundle, "index.js"), root);

    const provider = "builtin/providers/custom.json";
    await cp(path.resolve(provider), path.join(root, provider));
    await run_electron_node(
      ["--experimental-vm-modules", path.join(packaged_bundle, "release-probe.js")],
      { cwd: root, timeout: 20_000, allowDeployed: false },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

/** 仓库外 ASAR 入口实测 `--cli acp`：确认无头门禁与纯净 JSON-RPC 2.0 握手生命周期。 */
async function verify_packaged_acp_stdio(entry: string, root: string): Promise<void> {
  const session_cwd = await mkdtemp(path.join(root, "acp-cwd-"));
  const empty_runtime_dir = await mkdtemp(path.join(root, "acp-rt-"));
  const profile_dir = await mkdtemp(path.join(root, "acp-profile-"));
  await cp(path.resolve("builtin"), path.join(root, "builtin"), { recursive: true });
  await cp(path.resolve("version.txt"), path.join(root, "version.txt"));

  const headless_env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_OPTIONS: "",
    XDG_RUNTIME_DIR: empty_runtime_dir,
  };
  delete headless_env.DISPLAY;
  delete headless_env.WAYLAND_DISPLAY;
  delete headless_env.ELECTRON_RUN_AS_NODE;

  if (process.platform === "linux") {
    const missing_flag = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(
          dev_electron,
          [`--user-data-dir=${profile_dir}`, "--disable-gpu", entry, "--cli", "acp"],
          { cwd: root, env: headless_env, stdio: ["pipe", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
        child.on("error", reject);
        child.on("exit", (code) => resolve({ code, stdout, stderr }));
      },
    );
    assert.equal(missing_flag.code, 1);
    assert.equal(missing_flag.stdout, "");
    assert.match(missing_flag.stderr, /--ozone-platform=headless --cli acp/u);
  }

  const switches = [
    `--user-data-dir=${profile_dir}`,
    "--disable-gpu",
    ...(process.platform === "linux" ? ["--ozone-platform=headless"] : []),
  ];
  const expected_version = fs.readFileSync(path.join(root, "version.txt"), "utf8").trim();
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(dev_electron, [...switches, entry, "--cli", "acp"], {
        cwd: root,
        env: headless_env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let closed_sent = false;
      const send = (frame: unknown) => child.stdin.write(`${JSON.stringify(frame)}\n`);
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
        const lines = stdout.split("\n").filter(Boolean);
        if (!closed_sent && lines.length >= 3) {
          closed_sent = true;
          const created = JSON.parse(lines[2]!) as { result?: { sessionId?: string } };
          send({
            jsonrpc: "2.0",
            id: 4,
            method: "session/close",
            params: { sessionId: created.result?.sessionId },
          });
        } else if (closed_sent && lines.length >= 4) {
          child.stdin.end();
        }
      });
      child.on("error", reject);
      child.on("exit", (code) => resolve({ code, stdout, stderr }));
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: {} },
      });
      send({ jsonrpc: "2.0", id: 2, method: "session/options", params: { cwd: session_cwd } });
      send({
        jsonrpc: "2.0",
        id: 3,
        method: "session/new",
        params: { cwd: session_cwd, mcpServers: [] },
      });
    },
  );
  assert.equal(result.code, 0, result.stderr);
  const frames = result.stdout
    .split("\n")
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as { jsonrpc: string; id: number; result?: Record<string, unknown> },
    );
  assert.equal(frames.length, 4);
  assert.ok(frames.every((frame) => frame.jsonrpc === "2.0"));
  assert.deepEqual(
    (frames[0]?.result as { agentInfo?: { name: string; version: string } })?.agentInfo?.version,
    expected_version,
  );
}
