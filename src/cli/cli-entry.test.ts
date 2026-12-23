import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BackendWorkerExecution } from "../backend/worker/worker-execution";
import { build_cli_help } from "./cli-output";

const run_cli_command_mock = vi.hoisted(() => vi.fn());
const run_cli_agent_command_mock = vi.hoisted(() => vi.fn());
const run_cli_acp_command_mock = vi.hoisted(() => vi.fn());
vi.mock("./cli-runner", () => ({
  run_cli_command: run_cli_command_mock,
  run_cli_agent_command: run_cli_agent_command_mock,
  run_cli_acp_command: run_cli_acp_command_mock,
}));

import { needs_headless_switch, run_cli_entry, type CLIEntryHost } from "./cli-entry";

const EXEC: BackendWorkerExecution = { kind: "in_process" };
const TRANSLATE_ARGV = [
  "translate",
  "--input",
  "script.txt",
  "--output-dir",
  "out",
  "--source-language",
  "JA",
  "--target-language",
  "ZH",
];
const AGENT_ARGV = ["agent", "--input", "my manga", "--output-dir", "out"];

afterEach(() => {
  vi.restoreAllMocks();
  run_cli_command_mock.mockReset();
  run_cli_agent_command_mock.mockReset();
  run_cli_acp_command_mock.mockReset();
});

function capture(stream: NodeJS.WriteStream): string[] {
  const out: string[] = [];
  vi.spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => {
    out.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"));
    return true;
  });
  return out;
}

describe("run_cli_entry", () => {
  it("--help 与 --version 在代理无效时直接成功退出且不启动运行器", async () => {
    vi.stubEnv("LG_PROXY", "invalid-proxy");
    using temp_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-cli-entry-"));
    fs.writeFileSync(path.join(temp_root.path, "version.txt"), "1.2.3\n", "utf-8");
    const stdout = capture(process.stdout);

    expect(await run_cli_entry(["--help"], temp_root.path, EXEC)).toBe(0);
    stdout.length = 0;
    expect(await run_cli_entry(["--version"], temp_root.path, EXEC)).toBe(0);
    expect(stdout).toEqual(["1.2.3\n"]);
    expect(run_cli_command_mock).not.toHaveBeenCalled();
  });

  it("命令成功返回 0，参数错误返回 2 附帮助，运行失败返回 1 写 stderr", async () => {
    const stdout = capture(process.stdout);
    const stderr = capture(process.stderr);

    run_cli_command_mock.mockResolvedValueOnce(undefined);
    expect(await run_cli_entry(TRANSLATE_ARGV, "E:/App", EXEC)).toBe(0);
    expect(stdout).toEqual([]);

    expect(await run_cli_entry(["translate"], "E:/App", EXEC)).toBe(2);
    expect(stderr.join("")).toContain("--input");
    expect(stderr.join("")).toContain(build_cli_help());

    stderr.length = 0;
    run_cli_command_mock.mockRejectedValueOnce(new Error("job failed"));
    expect(await run_cli_entry(TRANSLATE_ARGV, "E:/App", EXEC)).toBe(1);
    expect(stderr).toEqual(["job failed\n"]);
  });

  it("Linux 无显示会话时 agent 命令不启动运行器，输出含 Ozone 参数的完整命令行并返回 1", async () => {
    // Chromium 会经 XDG_RUNTIME_DIR 发现 Wayland，仅空 DISPLAY 不足以判定无显示。
    const linux_headless = host("linux", {
      DISPLAY: "",
      WAYLAND_DISPLAY: "",
      XDG_RUNTIME_DIR: "/run/user/1000",
    });
    const stderr = capture(process.stderr);

    expect(await run_cli_entry(AGENT_ARGV, "E:/App", EXEC, linux_headless)).toBe(1);
    const text = stderr.join("");
    expect(text).toContain("LinguaGacha.AppImage --ozone-platform=headless --cli");
    expect(text).toContain('"my manga"'); // 含空格的参数加引号，命令行可直接复制执行
    expect(run_cli_agent_command_mock).not.toHaveBeenCalled();
    expect(run_cli_command_mock).not.toHaveBeenCalled();

    // 调用方已传 Ozone 参数时放行到运行器；该参数位于 --cli 之前，只在完整进程参数中可见。
    stderr.length = 0;
    run_cli_agent_command_mock.mockResolvedValueOnce(undefined);
    expect(
      await run_cli_entry(
        AGENT_ARGV,
        "E:/App",
        EXEC,
        host("linux", linux_headless.env, ["app", "--ozone-platform=headless", "--cli"]),
      ),
    ).toBe(0);
    expect(run_cli_agent_command_mock).toHaveBeenCalledOnce();
  });

  it("acp 与 agent 共用 Linux headless 门禁，放行后进入独立协议运行器", async () => {
    const linux_headless = host("linux", { DISPLAY: "", WAYLAND_DISPLAY: "", XDG_RUNTIME_DIR: "" });
    const stderr = capture(process.stderr);
    expect(await run_cli_entry(["acp"], "E:/App", EXEC, linux_headless)).toBe(1);
    expect(stderr.join("")).toContain("--ozone-platform=headless --cli acp");
    expect(run_cli_acp_command_mock).not.toHaveBeenCalled();

    run_cli_acp_command_mock.mockResolvedValueOnce(0);
    expect(
      await run_cli_entry(
        ["acp"],
        "E:/App",
        EXEC,
        host("linux", linux_headless.env, ["app", "--ozone-platform=headless", "--cli"]),
      ),
    ).toBe(0);
    expect(run_cli_acp_command_mock).toHaveBeenCalledExactlyOnceWith("E:/App", EXEC);
  });

  it("有显示会话或非 Linux 平台时 agent 命令直接进入运行器", async () => {
    run_cli_agent_command_mock.mockResolvedValue(undefined);
    expect(await run_cli_entry(AGENT_ARGV, "E:/App", EXEC, host("linux", { DISPLAY: ":0" }))).toBe(
      0,
    );
    expect(
      await run_cli_entry(
        AGENT_ARGV,
        "E:/App",
        EXEC,
        host("linux", {
          DISPLAY: "",
          WAYLAND_DISPLAY: "wayland-0",
          XDG_RUNTIME_DIR: "/run/user/1000",
        }),
      ),
    ).toBe(0);
    expect(await run_cli_entry(AGENT_ARGV, "E:/App", EXEC, host("win32", {}))).toBe(0);
    expect(run_cli_agent_command_mock).toHaveBeenCalledTimes(3);
  });
});

/** 构造入口读取的宿主事实；未给出的显示变量按缺失处理。 */
function host(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  process_argv: readonly string[] = ["app", "--cli"],
): CLIEntryHost {
  return { platform, env, process_argv };
}

describe("needs_headless_switch", () => {
  const no_display = { DISPLAY: "", WAYLAND_DISPLAY: "", XDG_RUNTIME_DIR: "" } as const;

  it("只在 Linux 且无任何显示会话来源、且未传 --ozone-platform 时为真", () => {
    expect(needs_headless_switch("linux", no_display, [])).toBe(true);
    expect(needs_headless_switch("linux", { ...no_display, DISPLAY: ":0" }, [])).toBe(false);
    // 运行目录存在但没有 WAYLAND_DISPLAY 时 Chromium 找不到 Wayland，仍须 Ozone headless。
    expect(
      needs_headless_switch("linux", { ...no_display, XDG_RUNTIME_DIR: "/run/user/1000" }, []),
    ).toBe(true);
    expect(
      needs_headless_switch(
        "linux",
        { ...no_display, XDG_RUNTIME_DIR: "/run/user/1000", WAYLAND_DISPLAY: "wayland-0" },
        [],
      ),
    ).toBe(false);
    expect(needs_headless_switch("linux", no_display, ["--ozone-platform=headless"])).toBe(false);
    expect(needs_headless_switch("linux", no_display, ["--ozone-platform", "headless"])).toBe(
      false,
    );
    expect(needs_headless_switch("win32", no_display, [])).toBe(false);
    expect(needs_headless_switch("darwin", no_display, [])).toBe(false);
  });
});
