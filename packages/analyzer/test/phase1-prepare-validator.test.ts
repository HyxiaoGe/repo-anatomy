import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReportDraft, SubmitReportArgs } from "@repo-anatomy/schema";
import { afterEach, describe, expect, it } from "vitest";
import { prepareRepo } from "../src/prepare.js";
import {
  rewriteCitationsToPermalinks,
  validateReportSubmission,
} from "../src/validator.js";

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

function createSampleGitRepo(): string {
  const repoDir = makeTempDir("anatomy-malicious-git-");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  mkdirSync(join(repoDir, "docs"), { recursive: true });

  writeFileSync(join(repoDir, ".gitignore"), ".env\n");
  writeFileSync(join(repoDir, ".env"), "GEMINI_API_KEY=DO_NOT_CLONE_ME\n");
  writeFileSync(join(repoDir, "README.md"), "# Sample Repo\n\nA tiny demo repo.\n");
  writeFileSync(
    join(repoDir, "src", "engine.ts"),
    [
      "export function startEngine(name: string): string {",
      "  return `running:${name}`;",
      "}",
      "",
      "export class Scheduler {",
      "  run(): boolean {",
      "    return true;",
      "  }",
      "}",
    ].join("\n"),
  );
  symlinkSync("/etc/hosts", join(repoDir, "docs", "leak.md"));

  const git = (args: string[]) => {
    const res = spawnSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
    if (res.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    }
  };

  git(["init"]);
  git(["add", ".gitignore", "README.md", "src/engine.ts", "docs/leak.md"]);
  git(["commit", "-m", "init"]);
  return repoDir;
}

describe("Phase 1: prepareRepo() & validator.ts", () => {
  it("clones local git repos with core.symlinks=false, excludes untracked .env, and generates Repo Brief", async () => {
    const srcRepo = createSampleGitRepo();
    const workRoot = makeTempDir("anatomy-workroot-");
    const prepared = await prepareRepo(srcRepo, {
      workRoot,
      fetchExternalContext: false,
    });

    try {
      expect(prepared.commitSha).toMatch(/^[0-9a-f]{40}$/);
      // Untracked .env must not exist in cloned workspace
      expect(existsSync(join(prepared.repoDir, ".env"))).toBe(false);

      // Tracked symlink must be checked out as a regular file containing the link target, NOT a symlink
      const leakPath = join(prepared.repoDir, "docs", "leak.md");
      expect(lstatSync(leakPath).isSymbolicLink()).toBe(false);
      expect(readFileSync(leakPath, "utf8").trim()).toBe("/etc/hosts");

      // Repo Brief must mark untrusted data and include tree/README/language stats
      expect(prepared.repoBrief).toContain("UNTRUSTED REPOSITORY DATA START");
      expect(prepared.repoBrief).toContain("TypeScript");
      expect(prepared.repoBrief).toContain("src/engine.ts");
      expect(prepared.repoBrief).toContain("# Sample Repo");
    } finally {
      prepared.cleanup();
    }
    expect(existsSync(prepared.workDir)).toBe(false);
  });

  it("validates structured citations, Mermaid syntax, output safety, and competitors accurately", async () => {
    const repoDir = createSampleGitRepo();
    const readRanges = [{ path: "src/engine.ts", startLine: 1, endLine: 9 }];

    const validSubmission: SubmitReportArgs = {
      meta: {
        oneLiner: "一个用于演示受控源码导读与校验机制的极简 TypeScript 引擎。",
        bestFor: "适合需要验证确定性源码引用校验与双层报告结构的开发者。",
        primaryLanguage: "TypeScript",
        domains: ["devtools"],
        difficulty: "beginner",
        coreEntrypoints: ["src/engine.ts"],
        competitors: ["org/valid-comp"],
        lang: "zh-CN",
      },
      positioning: {
        markdown: "本项目展示最小化的任务启动与调度模型，暂无社区数据。",
      },
      howItWorks: {
        markdown: [
          "核心启动流程如下：",
          "",
          "```mermaid",
          "flowchart TD",
          '  A["启动入口"] --> B["核心调度器"]',
          "```",
        ].join("\n"),
      },
      verdicts: {
        strengths: [
          {
            text: "启动入口与调度器职责划分清晰，便于独立测试。",
            basis: "source",
            evidence: [{ path: "src/engine.ts", startLine: 1, endLine: 3, symbol: "startEngine" }],
            relatedTourStep: 1,
          },
          {
            text: "调度器运行循环保持无副作用的布尔状态返回。",
            basis: "source",
            evidence: [{ path: "src/engine.ts", startLine: 5, endLine: 9, symbol: "Scheduler" }],
            relatedGem: 1,
          },
        ],
        limits: [
          {
            text: "当前调度器仅返回固定布尔值，未实现真实队列优先级。",
            basis: "source",
            evidence: [{ path: "src/engine.ts", startLine: 5, endLine: 9, symbol: "Scheduler" }],
          },
          {
            text: "单进程内存示例不适用于跨节点分布式调度场景。",
            basis: "general",
          },
        ],
      },
      architecture: {
        markdown: "核心源码实现在 [[src/engine.ts#L1-L9]] 中。",
      },
      tour: [
        {
          step: 1,
          title: "启动入口",
          summary: "从 [[src/engine.ts#L1-L3]] 的 `startEngine` 开始初始化引擎实例。",
          evidence: [{ path: "src/engine.ts", startLine: 1, endLine: 3, symbol: "startEngine" }],
        },
        {
          step: 2,
          title: "调度器核心",
          summary: "核心调度逻辑位于 [[src/engine.ts#L5-L9]] 的 `Scheduler` 类中。",
          evidence: [{ path: "src/engine.ts", startLine: 5, endLine: 9, symbol: "Scheduler" }],
        },
      ],
      gems: [
        {
          title: "亮点一",
          summary: "简洁的纯函数启动入口，无全局副作用，易于单元测试。",
          evidence: [{ path: "src/engine.ts", startLine: 1, endLine: 3, symbol: "startEngine" }],
        },
        {
          title: "亮点二",
          summary: "调度器职责单一，返回明确的布尔状态便于上层编排。",
          evidence: [{ path: "src/engine.ts", startLine: 5, endLine: 9, symbol: "Scheduler" }],
        },
        {
          title: "亮点三",
          summary: "通过清晰的 TypeScript 类型签名约束调用边界。",
          evidence: [{ path: "src/engine.ts", startLine: 6, endLine: 8, symbol: "run" }],
        },
      ],
      comparison: {
        markdown: "相比 https://github.com/org/valid-comp ，本项目更轻量，仅适合教学与验证。",
      },
      finalize: true,
    };

    const draft: ReportDraft = {
      meta: validSubmission.meta,
      positioning: validSubmission.positioning,
      howItWorks: validSubmission.howItWorks,
      verdicts: validSubmission.verdicts,
      architecture: validSubmission.architecture,
      tour: validSubmission.tour,
      gems: validSubmission.gems,
      comparison: validSubmission.comparison,
      finalized: false,
    };

    const okErrors = await validateReportSubmission(validSubmission, draft, {
      repoRoot: repoDir,
      readRanges,
      competitorChecker: async (c) => c === "org/valid-comp",
    });
    expect(okErrors).toEqual([]);

    // Now test failure cases: unread citation, wrong symbol, broken mermaid, raw HTML, evil link, missing competitor
    const badSubmission: SubmitReportArgs = {
      ...validSubmission,
      meta: {
        ...validSubmission.meta!,
        competitors: ["org/does-not-exist"],
      },
      positioning: {
        markdown: "包含原始脚本 <script>alert(1)</script> 和钓鱼链接 https://evil.example.com/x 。",
      },
      architecture: {
        markdown: '```mermaid\nflowchart TD\n  A["ok"] --> B(("unclosed"\n```',
      },
      tour: [
        {
          step: 1,
          title: "虚构符号",
          summary: "引用了不存在的符号与未读范围。",
          evidence: [{ path: "src/engine.ts", startLine: 1, endLine: 3, symbol: "NonExistentFn" }],
        },
        {
          step: 2,
          title: "未读文件",
          summary: "引用了没读过的 README。",
          evidence: [{ path: "README.md", startLine: 1, endLine: 1, symbol: "Sample" }],
        },
      ],
    };

    const badErrors = await validateReportSubmission(badSubmission, draft, {
      repoRoot: repoDir,
      readRanges,
      competitorChecker: async () => false,
    });
    const combined = badErrors.map((e) => `[${e.section}] ${e.message}`).join("\n");
    expect(combined).toContain("竞品仓库不存在");
    expect(combined).toContain("禁止原始 HTML 标签");
    expect(combined).toContain("外链域名不在白名单内");
    expect(combined).toContain("Mermaid 图表 #1 语法错误");
    expect(combined).toContain("NonExistentFn");
    expect(combined).toContain("未实际读取过引用范围 README.md#L1-L1");
  });

  it("rewrites inline citations to commit-pinned GitHub permalinks", () => {
    const out = rewriteCitationsToPermalinks(
      "详见 [[src/engine.ts#L1-L3]] 与 [[README.md#L1]]。",
      "HyxiaoGe/repo-anatomy",
      "abc1234567890",
    );
    expect(out).toBe(
      "详见 [`src/engine.ts#L1-L3`](https://github.com/HyxiaoGe/repo-anatomy/blob/abc1234567890/src/engine.ts#L1-L3) 与 [`README.md#L1`](https://github.com/HyxiaoGe/repo-anatomy/blob/abc1234567890/README.md#L1)。",
    );
  });
});
