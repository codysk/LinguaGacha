import { describe, expect, it } from "vitest";
import { CLIUsageError, parse_cli_args } from "./cli-parser";

const INPUT_ARGV = ["translate", "--input", "script-a.txt", "--output-dir", "out"] as const;
const VALID_ARGV = [...INPUT_ARGV, "--target-language", "zh-hant"] as const;

describe("parse_cli_args", () => {
  it("帮助无需必填参数，省略源语言时关闭预过滤", () => {
    expect(parse_cli_args([])).toEqual({ kind: "help" });
    expect(parse_cli_args(["translate", "--help"])).toEqual({ kind: "help", command: "translate" });
    expect(parse_cli_args([...VALID_ARGV])).toMatchObject({ command: { sourceLanguage: "ALL" } });
  });

  it("保留输入顺序与外部资源路径，归一化显式语言码", () => {
    expect(
      parse_cli_args([
        ...VALID_ARGV,
        "--source-language",
        "ja",
        "--input",
        "script-b.txt",
        "--prompt",
        "prompt.txt",
        "--glossary",
        "glossary.json",
        "--pre-replacement",
        "pre.xlsx",
        "--post-replacement",
        "post.json",
        "--text-preserve",
        "preserve.xlsx",
      ]),
    ).toEqual({
      kind: "command",
      command: {
        command: "translate",
        inputPaths: ["script-a.txt", "script-b.txt"],
        outputDir: "out",
        sourceLanguage: "JA",
        targetLanguage: "ZH-HANT",
        resources: {
          promptPath: "prompt.txt",
          glossaryPath: "glossary.json",
          preReplacementPath: "pre.xlsx",
          postReplacementPath: "post.json",
          textPreservePath: "preserve.xlsx",
        },
      },
    });
  });

  it.each([
    ["缺少必填参数", ["translate"]],
    ["非法目标语言", [...INPUT_ARGV, "--target-language", "ALL"]],
    ["非法源语言", [...VALID_ARGV, "--source-language", "ZH-HANT"]],
    ["选项缺少值", ["translate", "--input", "--output-dir"]],
    ["未知选项", [...VALID_ARGV, "--bad", "x"]],
    ["错误提示词格式", [...VALID_ARGV, "--prompt", "prompt.md"]],
    ["错误规则格式", [...VALID_ARGV, "--text-preserve", "rules.csv"]],
    ["未知命令", ["create"]],
  ] as const)("拒绝%s并返回 usage 退出码 2", (_name, argv) => {
    expect(() => parse_cli_args([...argv])).toThrowError(
      expect.objectContaining({ exitCode: 2 }) as CLIUsageError,
    );
  });
});

describe("acp 命令", () => {
  it("不接受业务参数并提供独立帮助", () => {
    expect(parse_cli_args(["acp"])).toEqual({ kind: "command", command: { command: "acp" } });
    expect(parse_cli_args(["acp", "--help"])).toEqual({ kind: "help", command: "acp" });
    expect(() => parse_cli_args(["acp", "--input", "book"])).toThrowError(
      expect.objectContaining({ exitCode: 2 }) as CLIUsageError,
    );
  });
});

describe("agent 命令", () => {
  const INPUT_ARGV = ["agent", "--input", "book", "--output-dir", "out"] as const;

  it("语言与指令可选，省略时沿用 GUI 新建工程的默认语言", () => {
    expect(parse_cli_args([...INPUT_ARGV])).toEqual({
      kind: "command",
      command: {
        command: "agent",
        inputPaths: ["book"],
        outputDir: "out",
        sourceLanguage: "ALL",
        targetLanguage: "ZH",
        promptPath: null,
      },
    });
    expect(parse_cli_args(["agent", "--help"])).toEqual({ kind: "help", command: "agent" });
  });

  it("保留多个本机路径的顺序，归一化显式语言码并接受 .txt 指令", () => {
    expect(
      parse_cli_args([
        ...INPUT_ARGV,
        "--input",
        "extra.image",
        "--source-language",
        "ja",
        "--target-language",
        "en",
        "--prompt",
        "request.txt",
      ]),
    ).toEqual({
      kind: "command",
      command: {
        command: "agent",
        inputPaths: ["book", "extra.image"],
        outputDir: "out",
        sourceLanguage: "JA",
        targetLanguage: "EN",
        promptPath: "request.txt",
      },
    });
  });

  it.each([
    ["缺少输入", ["agent", "--output-dir", "out"]],
    ["缺少输出目录", ["agent", "--input", "book"]],
    ["非法目标语言", [...INPUT_ARGV, "--target-language", "ALL"]],
    ["非法源语言", [...INPUT_ARGV, "--source-language", "QQ"]],
    ["错误指令格式", [...INPUT_ARGV, "--prompt", "request.md"]],
    ["不接受翻译任务专属规则", [...INPUT_ARGV, "--glossary", "g.json"]],
    ["未知选项", [...INPUT_ARGV, "--bad", "x"]],
  ] as const)("拒绝%s并返回 usage 退出码 2", (_name, argv) => {
    expect(() => parse_cli_args([...argv])).toThrowError(
      expect.objectContaining({ exitCode: 2 }) as CLIUsageError,
    );
  });
});
