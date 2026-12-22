import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { expect, inject, it } from "vitest";
import { image_text_renderer_plugin } from "../../buildtools/vite/image-text-renderer-plugin";
import { bundle_electron_modules } from "../test/electron-fixture";

const exec_file = promisify(execFile);
const dev_electron = createRequire(import.meta.url)("electron") as string; // 开发版 Electron 可执行路径

type ProbeResult = { ok: true; width: number } | { ok: false; error: string };

/**
 * CLI `agent` 命令在无桌面 Linux 上的前提：切断全部显示 socket 后，
 * 只有以进程参数启动 `--ozone-platform=headless` 才能创建离屏窗口绘字。
 * 只取消 `DISPLAY` 不够，Chromium 会经 `XDG_RUNTIME_DIR` 自动发现 Wayland，因此须同时指向空目录。
 */
it("切断显示会话后离屏绘字仅在进程参数 Ozone headless 下可用", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lg-image-text-headless-"));
  const empty_runtime_dir = await fs.mkdtemp(path.join(directory, "empty-runtime-"));
  try {
    await bundle_electron_modules({
      entry: path.resolve("src/native/image-text-host.ts"),
      outDir: path.join(directory, "bundle"),
      fileName: "host.mjs",
      publicDir: false,
      plugins: [image_text_renderer_plugin()],
    });
    const entry = path.join(directory, "main.mjs");
    await fs.writeFile(
      entry,
      render_probe(pathToFileURL(path.join(directory, "bundle/host.mjs")).href),
    );
    const fonts_directory = inject("appResources").fontsDirectory;

    // 默认启动在 Ozone 平台初始化阶段直接退出，没有结果行。
    const plain = await run_probe(entry, fonts_directory, empty_runtime_dir, []);
    expect(plain.ok).toBe(false);

    const headless = await run_probe(entry, fonts_directory, empty_runtime_dir, [
      "--ozone-platform=headless",
    ]);
    expect(headless.ok, headless.ok ? "" : headless.error).toBe(true);
    expect(headless.ok && headless.width).toBeGreaterThan(0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

/** 在无显示会话下启动真实 Electron 主进程，返回探针的结构化结果或启动失败原因。 */
async function run_probe(
  entry: string,
  fonts_directory: string,
  empty_runtime_dir: string,
  extra_switches: readonly string[],
): Promise<ProbeResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: "", LG_FONTS_DIRECTORY: fonts_directory };
  delete env.ELECTRON_RUN_AS_NODE; // 以真实 Electron 主进程运行，而非内置 Node。
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  env.XDG_RUNTIME_DIR = empty_runtime_dir;
  try {
    const result = await exec_file(
      dev_electron,
      [`--user-data-dir=${path.join(path.dirname(entry), "profile")}`, ...extra_switches, entry],
      { env, timeout: 40_000, maxBuffer: 8 * 1024 * 1024 },
    );
    const line = result.stdout.split("\n").find((item) => item.startsWith("{"));
    return line === undefined
      ? { ok: false, error: `no result line\n${result.stderr}` }
      : (JSON.parse(line) as ProbeResult);
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    const line = failure.stdout?.split("\n").find((item) => item.startsWith("{"));
    return line === undefined
      ? { ok: false, error: failure.stderr ?? failure.message ?? String(error) }
      : (JSON.parse(line) as ProbeResult);
  }
}

/** 最小探针：渲染单个横向文字区域，输出 PNG 宽度；Ozone 平台由进程参数决定，脚本内不追加。 */
function render_probe(host_url: string): string {
  return `
    import { app, nativeImage } from 'electron';
    import { create_image_text_host } from ${JSON.stringify(host_url)};
    void (async () => {
      await app.whenReady();
      app.on('window-all-closed', () => {});
      const host = create_image_text_host({ fontsDirectory: process.env.LG_FONTS_DIRECTORY });
      const distance = Buffer.alloc(64 * 76 * 4);
      for (let y = 0; y < 76; y++) for (let x = 0; x < 64; x++) {
        distance.writeFloatLE(Math.min(x + 1, y + 1, 64 - x, 76 - y), (y * 64 + x) * 4);
      }
      try {
        const result = await host({
          kind: 'render_image_text',
          pages: [[{
            regionId: 'r1', kind: 'bubble', text: '中文「你好！」', direction: 'horizontal-tb',
            textColor: [0, 0, 0], size: [64, 76], distance: distance.toString('base64'),
          }]],
        });
        const paint = result.pages[0][0];
        if (paint.sheet === null) throw new Error('no raster');
        const width = nativeImage.createFromBuffer(Buffer.from(result.sheets[paint.sheet])).getSize().width;
        console.log(JSON.stringify({ ok: true, width }));
      } catch (error) {
        console.log(JSON.stringify({ ok: false, error: String(error && error.stack || error) }));
      } finally {
        await host.dispose();
        app.exit(0);
      }
    })();
  `;
}
