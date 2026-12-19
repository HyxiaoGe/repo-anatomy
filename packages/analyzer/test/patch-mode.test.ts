import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ReportDraft } from "@repo-anatomy/schema";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildPatchUserPrompt,
  loadPublishedReportForPatch,
  parsePatchSections,
} from "../src/patch.js";
import { prepareRepo } from "../src/prepare.js";
import { createAnatomyTools, type ToolSuiteState } from "../src/tools/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function gitMust(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function makeSeededDraft(): ReportDraft {
  return {
    finalized: false,
    meta: {
      oneLiner: "用于局部更新单测的本地示例仓库。",
      bestFor: "适合测试单板块 patch 权限隔离与行号锁定逻辑。",
      primaryLanguage: "TypeScript",
      domains: ["devtools"],
      difficulty: "beginner",
      coreEntrypoints: ["src/core.ts"],
      competitors: ["vitejs/vite"],
      lang: "zh-CN",
    },
    positioning: { markdown: "初始定位文案：这是已经人工审核通过、不应被改动的板块。" },
    howItWorks: {
      markdown: "初始原理说明：\n\n```mermaid\nflowchart LR\n  A --> B\n```",
    },
    verdicts: {
      strengths: [
        {
          text: "保留不变的第一条真本事判断，直接复用原报告已验证行号范围。",
          basis: "source",
          evidence: [{ path: "src/core.ts", startLine: 1, endLine: 4, symbol: "runCore" }],
          relatedTourStep: 1,
        },
        {
          text: "保留不变的第二条真本事判断，同样引用核心模块实现。",
          basis: "source",
          evidence: [{ path: "src/core.ts", startLine: 1, endLine: 4, symbol: "runCore" }],
        },
      ],
      limits: [
        {
          text: "初始第一条局限判断，引用固定上限常量定义。",
          basis: "source",
          evidence: [{ path: "src/core.ts", startLine: 1, endLine: 4, symbol: "MAX_BATCH" }],
        },
        {
          text: "单进程内存队列不适合跨机器分布式高可用部署场景。",
          basis: "general",
        },
      ],
    },
    comparison: { markdown: "与 `vitejs/vite` 相比，本示例只演示最小核心逻辑。" },
    architecture: {
      markdown: "核心入口在 [[src/core.ts#L1-L4]]。\n\n```mermaid\nflowchart TD\n  Entry --> Core\n```",
    },
    tour: [
      {
        title: "核心执行函数",
        summary: "入口函数校验批大小上限并返回处理结果。",
        evidence: [{ path: "src/core.ts", startLine: 1, endLine: 4, symbol: "runCore" }],
      },
      {
        title: "辅助工具函数",
        summary: "格式化输出摘要文本供调用方展示。",
        evidence: [{ path: "src/extra.ts", startLine: 1, endLine: 4, symbol: "formatExtra" }],
      },
    ],
    gems: [
      {
        title: "常量硬上限保护",
        summary: "在入口处直接通过常量限制单批处理规模。",
        evidence: [{ path: "src/core.ts", startLine: 1, endLine: 4, symbol: "MAX_BATCH" }],
      },
      {
        title: "零依赖纯函数拆分",
        summary: "格式化模块保持无状态纯函数便于独立复用。",
        evidence: [{ path: "src/extra.ts", startLine: 1, endLine: 4, symbol: "formatExtra" }],
      },
      {
        title: "显式返回结构",
        summary: "所有结果字段固定，避免隐式动态属性。",
        evidence: [{ path: "src/core.ts", startLine: 1, endLine: 4, symbol: "runCore" }],
      },
    ],
  };
}

describe("anatomy patch mode", () => {
  it("parses --sections flags, deduplicates, and rejects invalid section names", () => {
    expect(parsePatchSections(["howItWorks,verdicts", "verdicts", "gems"])).toEqual([
      "howItWorks",
      "verdicts",
      "gems",
    ]);
    expect(() => parsePatchSections([""])).toThrow(/At least one section/);
    expect(() => parsePatchSections(["howItWorks,unknownSec"])).toThrow(/Unknown section/);
  });

  it("loads backfilled v1 published reports for patching and rejects legacy v0 reports", () => {
    const workspaceContent = resolve(__dirname, "../../../content");
    const loaded = loadPublishedReportForPatch(workspaceContent, "fatedier/frp");
    expect(loaded.slug).toBe("fatedier__frp");
    expect(loaded.initialDraft.finalized).toBe(false);
    expect(loaded.initialDraft.verdicts?.strengths.length).toBeGreaterThanOrEqual(2);
    expect(loaded.initialReadRanges.length).toBeGreaterThan(0);

    const prompt = buildPatchUserPrompt({
      meta: loaded.meta,
      reportData: loaded.reportData,
      sections: ["howItWorks"],
      repoBrief: "<!-- UNTRUSTED REPOSITORY DATA START -->\nbrief\n<!-- UNTRUSTED REPOSITORY DATA END -->",
    });
    expect(prompt).toContain("[howItWorks]");
    expect(prompt).toContain(loaded.meta.commitSha);

    expect(() => loadPublishedReportForPatch(workspaceContent, "google/leveldb")).toThrow(
      /legacy v0 report/,
    );
  });

  it("checks out an exact historical commitSha in prepareRepo so line anchors do not drift", async () => {
    const originRepo = makeTempDir("patch-git-origin-");
    const workRoot = makeTempDir("patch-work-root-");
    gitMust(originRepo, ["init"]);
    gitMust(originRepo, ["config", "user.email", "test@example.com"]);
    gitMust(originRepo, ["config", "user.name", "Test"]);

    mkdirSync(join(originRepo, "src"), { recursive: true });
    writeFileSync(join(originRepo, "src/a.ts"), "export const V = 1;\n");
    gitMust(originRepo, ["add", "."]);
    gitMust(originRepo, ["commit", "-m", "commit 1"]);
    const sha1 = gitMust(originRepo, ["rev-parse", "HEAD"]);

    writeFileSync(join(originRepo, "src/a.ts"), "// shifted lines\n\nexport const V = 2;\n");
    gitMust(originRepo, ["add", "."]);
    gitMust(originRepo, ["commit", "-m", "commit 2"]);
    const sha2 = gitMust(originRepo, ["rev-parse", "HEAD"]);
    expect(sha1).not.toBe(sha2);

    const prepared = await prepareRepo(originRepo, { workRoot, commitSha: sha1 });
    try {
      expect(prepared.commitSha).toBe(sha1);
      expect(readFileSync(join(prepared.repoDir, "src/a.ts"), "utf8")).toBe("export const V = 1;\n");
    } finally {
      prepared.cleanup();
    }

    await expect(
      prepareRepo(originRepo, { workRoot, commitSha: "--upload-pack=evil" }),
    ).rejects.toThrow(/Invalid pinned commitSha/);
  });

  it("enforces allowedSections, blocks premature finalize, and requires repo_read for new citations", async () => {
    const repoDir = makeTempDir("patch-tool-repo-");
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(
      join(repoDir, "src/core.ts"),
      [
        "export const MAX_BATCH = 64;",
        "export function runCore(n: number): boolean {",
        "  return n <= MAX_BATCH;",
        "}",
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(repoDir, "src/extra.ts"),
      [
        "export const EXTRA_TIMEOUT_MS = 5000;",
        "export function formatExtra(label: string): string {",
        "  return `[extra:${EXTRA_TIMEOUT_MS}] ${label}`;",
        "}",
      ].join("\n") + "\n",
    );

    const state: ToolSuiteState = {
      // Only src/core.ts L1-4 was cited in verdicts/architecture; src/extra.ts L1-4 was cited in tour/gems,
      // NOT src/new-limit.ts which we add below to verify new citations must still be read via repo_read!
      readRanges: [
        { path: "src/core.ts", startLine: 1, endLine: 4 },
        { path: "src/extra.ts", startLine: 1, endLine: 4 },
      ],
      draft: makeSeededDraft(),
      searchCalls: 0,
      maxSearchCalls: 8,
      readCalls: 0,
      maxReadCalls: 14,
      explorationCalls: 0,
      validationFailures: 0,
      maxRepairAttempts: 3,
      validationExhausted: false,
      lastValidationErrors: [],
      validationWarnings: [],
      validationHistory: [],
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        totalCostUsd: 0,
        costExceeded: false,
      },
      allowedSections: new Set(["howItWorks", "verdicts"]),
      patchedSections: new Set(),
    };

    writeFileSync(
      join(repoDir, "src/new-limit.ts"),
      ["export const HARD_QUEUE_LIMIT = 128;", "export function isFull(n: number) {", "  return n >= HARD_QUEUE_LIMIT;", "}"].join("\n") + "\n",
    );

    const tools = createAnatomyTools(repoDir, state, {
      checkCompetitorsOnline: false,
      ownerRepo: "org/patch-demo",
    });
    const repoRead = tools.find((t) => t.name === "repo_read")!;
    const submitReport = tools.find((t) => t.name === "submit_report")!;

    // 1. Submitting an unauthorized section ("positioning") is rejected and does NOT mutate positioning
    const unauthorizedRes = await submitReport.execute(
      "call-1",
      {
        positioning: { markdown: "试图越权篡改已经人工审过的项目定位板块。" },
      },
      undefined as never,
      undefined,
      undefined as never,
    );
    expect(unauthorizedRes.isError).toBe(true);
    expect(state.draft.positioning?.markdown).toContain("不应被改动的板块");
    expect(state.validationFailures).toBe(1);

    // 2. Submitting only 1 of the 2 requested sections with finalize=true blocks premature finalization
    const prematureRes = await submitReport.execute(
      "call-2",
      {
        howItWorks: {
          markdown: "更新后的工作原理说明：\n\n```mermaid\nflowchart LR\n  In --> Core --> Out\n```",
        },
        finalize: true,
      },
      undefined as never,
      undefined,
      undefined as never,
    );
    expect(prematureRes.isError).toBe(true);
    expect(state.draft.finalized).toBe(false);
    // Notice howItWorks itself was valid so it WAS persisted into draft, waiting for verdicts!
    expect(state.draft.howItWorks?.markdown).toContain("更新后的工作原理说明");
    expect(state.patchedSections?.has("howItWorks")).toBe(true);

    // 3. Submitting verdicts with a brand-new unread file (src/new-limit.ts) is rejected until repo_read reads it
    const unreadVerdicts = structuredClone(state.draft.verdicts!);
    unreadVerdicts.limits[0] = {
      text: "队列长度达到硬上限 `HARD_QUEUE_LIMIT`（128）后会直接拒绝新任务入队。",
      basis: "source",
      evidence: [
        { path: "src/new-limit.ts", startLine: 1, endLine: 4, symbol: "HARD_QUEUE_LIMIT" },
      ],
    };
    const unreadRes = await submitReport.execute(
      "call-3",
      { verdicts: unreadVerdicts, finalize: true },
      undefined as never,
      undefined,
      undefined as never,
    );
    expect(unreadRes.isError).toBe(true);
    expect(state.lastValidationErrors.join("\n")).toContain("没有用 repo_read 读过");

    // 4. After calling repo_read on src/new-limit.ts, kept verdicts (src/core.ts) + new verdict (src/new-limit.ts) finalize cleanly!
    await repoRead.execute(
      "read-1",
      { path: "src/new-limit.ts", startLine: 1, endLine: 4 },
      undefined as never,
      undefined,
      undefined as never,
    );
    const okRes = await submitReport.execute(
      "call-4",
      { verdicts: unreadVerdicts, finalize: true },
      undefined as never,
      undefined,
      undefined as never,
    );
    expect(okRes.isError).toBeFalsy();
    expect(state.draft.finalized).toBe(true);
    expect(state.draft.positioning?.markdown).toContain("不应被改动的板块");
    expect(state.draft.verdicts?.limits[0]?.text).toContain("HARD_QUEUE_LIMIT");
  });
});
