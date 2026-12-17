import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CompetitorSchema,
  isValidOwnerRepo,
  SubmitReportArgsSchema,
  type ReportDraft,
} from "@repo-anatomy/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  codeSpan,
  escapeMarkdownText,
  findMarkdownSafetyIssues,
  isSafeRepoPath,
  parseMarkdown,
} from "../src/markdown-safety.js";
import { fetchGitHubContext, parseRepoTarget } from "../src/prepare.js";
import { findRenderedReportIssues, renderReportMarkdown } from "../src/render.js";
import { createAnatomyTools, type ToolSuiteState } from "../src/tools/index.js";
import {
  checkCompetitorOnGitHub,
  validateReportSubmission,
  type CompetitorCheckResult,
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

function newState(): ToolSuiteState {
  return {
    readRanges: [],
    draft: { finalized: false },
    explorationCalls: 0,
    maxToolCalls: 12,
    validationFailures: 0,
    maxRepairAttempts: 2,
    validationExhausted: false,
    lastValidationErrors: [],
    validationWarnings: [],
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
      totalCostUsd: 0,
      costExceeded: false,
    },
  };
}

type Tool = ReturnType<typeof createAnatomyTools>[number];
type ToolResult = Awaited<ReturnType<Tool["execute"]>>;

async function runTool(tools: Tool[], name: string, args: object): Promise<ToolResult> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`tool not found: ${name}`);
  return tool.execute("test-call", args as never, undefined, undefined, {} as never);
}

function resultText(result: ToolResult): string {
  return result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
}

/** 200-line file: line N reads "// line N", except line 150 which defines neverReadFn. */
function createBigFileRepo(): string {
  const repo = makeTempDir("anatomy-review-");
  mkdirSync(join(repo, "src"), { recursive: true });
  const lines = Array.from({ length: 200 }, (_, i) =>
    i === 149 ? "export function neverReadFn() {}" : `// line ${i + 1}`,
  );
  writeFileSync(join(repo, "src", "big.ts"), lines.join("\n"));
  writeFileSync(
    join(repo, "src", "engine.ts"),
    ["export function runEngine(): number {", "  return 42;", "}", ""].join("\n"),
  );
  return repo;
}

const ENGINE_EVIDENCE = [{ path: "src/engine.ts", startLine: 1, endLine: 3, symbol: "runEngine" }];

function fullValidPayload() {
  return {
    meta: {
      title: "Engine 源码导读",
      oneLiner: "一个用于回归测试的最小 TypeScript 引擎示例。",
      primaryLanguage: "TypeScript",
      domains: ["demo"],
      difficulty: "beginner",
      coreEntrypoints: ["src/engine.ts"],
      competitors: [],
    },
    positioning: { markdown: "这是一个用于回归测试的最小示例项目，暂无社区数据。" },
    architecture: {
      markdown: '整体结构如下：\n\n```mermaid\nflowchart TD\n  A["cli"] --> B["engine"]\n```\n',
    },
    tour: [
      { step: 1, title: "入口", summary: "从 `runEngine` 开始阅读整个流程。", evidence: ENGINE_EVIDENCE },
      { step: 2, title: "返回值", summary: "`runEngine` 直接返回常量 42。", evidence: ENGINE_EVIDENCE },
    ],
    gems: [1, 2, 3].map((i) => ({
      title: `亮点${i}`,
      summary: "函数足够短小，没有副作用，便于单元测试与阅读理解。",
      evidence: ENGINE_EVIDENCE,
    })),
    comparison: { markdown: "这是一个演示项目，没有可比较的同类项目。" },
    finalize: true,
  };
}

describe("P0: the runtime schema is the current source and submit_report works end to end", () => {
  it("loads the structured SubmitReportArgsSchema at runtime (not a stale dist build)", () => {
    expect(Object.keys(SubmitReportArgsSchema.shape)).toEqual(
      expect.arrayContaining(["meta", "positioning", "architecture", "tour", "gems", "comparison", "health"]),
    );
    expect(Object.keys(SubmitReportArgsSchema.shape)).not.toContain("sections");
  });

  it("declares the structured fields to the model and finalizes a complete valid report", async () => {
    const repo = createBigFileRepo();
    const state = newState();
    const tools = createAnatomyTools(repo, state, {});

    const submit = tools.find((t) => t.name === "submit_report");
    const declared = Object.keys(
      (submit?.parameters as { properties?: Record<string, unknown> }).properties ?? {},
    );
    expect(declared).toEqual(expect.arrayContaining(["meta", "tour", "gems", "finalize"]));

    await runTool(tools, "repo_read", { path: "src/engine.ts" });
    const result = await runTool(tools, "submit_report", fullValidPayload());

    expect(resultText(result)).toContain("全部板块校验通过");
    expect(state.draft.finalized).toBe(true);
    expect(state.validationFailures).toBe(0);
    expect(state.draft.gems).toHaveLength(3);
  });
});

describe("P1: markdown safety is checked on the parsed tree", () => {
  const hosts = new Set(["github.com", "docs.github.com", "example.dev"]);

  it.each([
    ["protocol-relative link", "官方镜像 [下载](//evil.com/x)"],
    ["GFM www autolink", "下载地址 www.evil.com/setup"],
    ["javascript: link", "[点击](javascript:alert(1))"],
    ["uppercase scheme", "[下载](HTTPS://EVIL.COM/x)"],
    ["reference definition", "[文档][1]\n\n[1]: https://evil.com/docs"],
    ["image from another host", "![logo](https://evil.com/p.png)"],
    ["angle-bracket autolink", "<https://evil.com>"],
    ["GFM email autolink", "联系 a@evil.com"],
    ["inline HTML", "说明 <img src=x onerror=alert(1)>"],
    ["multi-line HTML block", "<div\nonmouseover=alert(1)>hi</div>"],
    ["generic type outside code", "返回 Promise<T> 对象"],
  ])("rejects %s", (_label, markdown) => {
    expect(findMarkdownSafetyIssues(markdown, hosts).length).toBeGreaterThan(0);
  });

  it.each([
    ["github.com link", "源码见 https://github.com/org/repo 。"],
    ["homepage host link", "[文档](https://example.dev/docs)"],
    ["generic type inside code", "返回 `Promise<T>` 对象"],
    ["HTML inside a code block", "```html\n<img src=x onerror=alert(1)>\n```"],
    ["citation syntax", "详见 [[src/engine.ts#L1-L3]]"],
  ])("allows %s", (_label, markdown) => {
    expect(findMarkdownSafetyIssues(markdown, hosts)).toEqual([]);
  });

  it("treats <svg/onload=...> as plain text, exactly as the CommonMark renderer does", () => {
    const tree = JSON.stringify(parseMarkdown("<svg/onload=alert(1)>"));
    expect(tree).not.toContain('"type":"html"');
    expect(findMarkdownSafetyIssues("<svg/onload=alert(1)>", hosts)).toEqual([]);
  });
});

describe("P1: report.md rendering escapes every model-written plain-text field", () => {
  it("cannot inject HTML, markdown links or headings through titles, one-liner, domains, symbols or paths", () => {
    const evil = "<img src=x onerror=alert(1)> [点我](javascript:alert(1)) **粗体** <!-- 注释 -->";
    const evilSymbol = "x` <img src=x onerror=alert(1)> `";
    const evidence = [{ path: "src/engine.ts", startLine: 1, endLine: 3, symbol: evilSymbol }];
    const draft: ReportDraft = {
      meta: {
        title: evil,
        oneLiner: `一句话 ${evil}`,
        primaryLanguage: evil,
        domains: [evil, "## 伪造标题"],
        difficulty: "beginner",
        coreEntrypoints: ["src/engine.ts"],
        competitors: ["vercel/next.js"],
        lang: "zh-CN",
      },
      tour: [{ step: 1, title: evil, summary: "安全的摘要文字，长度足够。", evidence }],
      gems: [1, 2, 3].map(() => ({ title: evil, summary: "安全的摘要文字，长度足够。", evidence })),
      finalized: true,
    };

    const md = renderReportMarkdown(draft, {
      modelLabel: "google/gemini-4-hydrogen",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      ownerRepo: "org/repo",
      generatedAt: new Date("2026-12-17T00:00:00Z"),
    });

    const tree = parseMarkdown(md);
    const nodes: Array<{ type: string; url?: string; value?: string }> = [];
    const collect = (n: { type: string; url?: string; value?: string; children?: unknown[] }) => {
      nodes.push(n);
      (n.children as (typeof n)[] | undefined)?.forEach(collect);
    };
    collect(tree as never);

    expect(nodes.filter((n) => n.type === "html")).toEqual([]);
    const links = nodes.filter((n) => n.type === "link").map((n) => n.url ?? "");
    expect(links.length).toBeGreaterThan(0);
    for (const url of links) {
      expect(url.startsWith("https://github.com/org/repo/blob/0123456789abcdef")).toBe(true);
    }
    // 1 title + 2 section headings + 1 tour step + 3 gems; the escaped "## 伪造标题" domain must not add one.
    expect(nodes.filter((n) => n.type === "heading").length).toBe(7);
    expect(nodes.some((n) => n.type === "inlineCode" && n.value === evilSymbol)).toBe(true);
    expect(findRenderedReportIssues(md)).toEqual([]);
  });

  it("rejects URLs in plain-text fields, and the final gate catches any that reach report.md", async () => {
    const repo = createBigFileRepo();
    const meta = { ...fullValidPayload().meta, lang: "zh-CN" };
    for (const title of ["官网 https://evil.com", "下载 www.evil.com", "联系 a@evil.com"]) {
      const errors = await validateReportSubmission(
        { meta: { ...meta, title }, finalize: false } as never,
        { finalized: false },
        { repoRoot: repo, readRanges: [] },
      );
      expect(errors.map((e) => e.message).join("\n")).toContain("纯文本字段");
    }
    const ok = await validateReportSubmission(
      { meta: { ...meta, title: "Next.js 源码导读" }, finalize: false } as never,
      { finalized: false },
      { repoRoot: repo, readRanges: [] },
    );
    expect(ok).toEqual([]);

    const leaked = renderReportMarkdown(
      { meta: { ...meta, title: "下载 www.evil.com", difficulty: "beginner" }, finalized: true } as never,
      { modelLabel: "m", commitSha: "0123456789abcdef0123456789abcdef01234567", ownerRepo: "org/repo" },
    );
    expect(findRenderedReportIssues(leaked).join("\n")).toContain("www.evil.com");
  });

  it("escapes and code-spans text losslessly", () => {
    expect(escapeMarkdownText("a<b>\nc")).toBe("a\\<b\\> c");
    expect(codeSpan("plain")).toBe("`plain`");
    expect(codeSpan("a`b")).toBe("``a`b``");
    expect(codeSpan("`edge`")).toBe("`` `edge` ``");
  });

  it("only accepts repository paths that are safe inside links and code spans", () => {
    for (const ok of ["src/core/engine.rs", "packages/@scope/x.ts", "c++/a.cc", "文档/说明.md", ".github/workflows/ci.yml"]) {
      expect(isSafeRepoPath(ok)).toBe(true);
    }
    for (const bad of ["src/a b.ts", "src/`x`.ts", "src/<x>.ts", "src/(x).ts", "../x", "a/./b", ""]) {
      expect(isSafeRepoPath(bad)).toBe(false);
    }
  });
});

describe("P1: citations must point at lines that were actually read", () => {
  const readRanges = [{ path: "src/big.ts", startLine: 1, endLine: 10 }];
  const tourWith = (evidence: object[]) => ({
    tour: [1, 2].map((step) => ({ step, title: "步骤", summary: "这段摘要足够长，可以通过长度校验。", evidence })),
    finalize: false,
  });

  async function errorsFor(submission: object, ranges = readRanges): Promise<string> {
    const repo = createBigFileRepo();
    const errors = await validateReportSubmission(submission as never, { finalized: false }, {
      repoRoot: repo,
      readRanges: ranges,
    });
    return errors.map((e) => e.message).join("\n");
  }

  it("rejects an evidence range longer than 60 lines", async () => {
    const msg = await errorsFor(tourWith([{ path: "src/big.ts", startLine: 5, endLine: 200, symbol: "neverReadFn" }]));
    expect(msg).toContain("引用范围过长");
  });

  it("rejects evidence whose symbol sits on a line that was never read", async () => {
    const msg = await errorsFor(tourWith([{ path: "src/big.ts", startLine: 140, endLine: 160, symbol: "neverReadFn" }]));
    expect(msg).toContain("所在的第 150 行不在 repo_read 读过的范围内");
  });

  it("accepts evidence on a read line, comparing normalized paths", async () => {
    const msg = await errorsFor(
      tourWith([{ path: "./src/big.ts", startLine: 1, endLine: 3, symbol: "line 2" }]),
      [{ path: "./src//big.ts", startLine: 1, endLine: 10 }],
    );
    expect(msg).toBe("");
  });

  it("requires every line of an inline citation to have been read", async () => {
    const partly = await errorsFor({ positioning: { markdown: "详见 [[src/big.ts#L5-L20]] 的实现细节。" }, finalize: false });
    expect(partly).toContain("包含未用 repo_read 读过的行（第 11 行起）");
    const fully = await errorsFor({ positioning: { markdown: "详见 [[src/big.ts#L2-L8]] 的实现细节。" }, finalize: false });
    expect(fully).toBe("");
  });

  it("records canonical paths for repo_read so citations match", async () => {
    const repo = createBigFileRepo();
    const state = newState();
    const tools = createAnatomyTools(repo, state, {});
    await runTool(tools, "repo_read", { path: "./src//big.ts", startLine: 1, endLine: 5 });
    expect(state.readRanges).toEqual([{ path: "src/big.ts", startLine: 1, endLine: 5 }]);
  });
});

describe("P1: competitor checks distinguish missing repos from rate limiting", () => {
  const stubFetch = (response: Response | Error) =>
    vi.fn(async () => {
      if (response instanceof Error) throw response;
      return response;
    }) as unknown as typeof fetch;

  it("maps GitHub responses to exists / missing / unknown", async () => {
    expect((await checkCompetitorOnGitHub("a/b", undefined, stubFetch(new Response("{}", { status: 200 })))).status).toBe("exists");
    expect((await checkCompetitorOnGitHub("a/b", undefined, stubFetch(new Response("", { status: 404 })))).status).toBe("missing");

    const limited = await checkCompetitorOnGitHub(
      "a/b",
      undefined,
      stubFetch(new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } })),
    );
    expect(limited.status).toBe("unknown");
    expect(limited.detail).toContain("限流");

    expect((await checkCompetitorOnGitHub("a/b", undefined, stubFetch(new Response("", { status: 500 })))).status).toBe("unknown");
    expect((await checkCompetitorOnGitHub("a/b", undefined, stubFetch(new Error("ECONNRESET")))).status).toBe("unknown");
  });

  it("turns unconfirmed competitors into warnings and caches lookups across repairs", async () => {
    const repo = createBigFileRepo();
    const checker = vi.fn(async () => "unknown" as const);
    const cache = new Map<string, CompetitorCheckResult>();
    const warnings: string[] = [];
    const submission = { meta: { ...fullValidPayload().meta, lang: "zh-CN", competitors: ["vercel/next.js"] }, finalize: false };

    for (let attempt = 0; attempt < 2; attempt++) {
      const errors = await validateReportSubmission(submission as never, { finalized: false }, {
        repoRoot: repo,
        readRanges: [],
        competitorChecker: checker,
        competitorCache: cache,
        onWarning: (w) => warnings.push(w),
      });
      expect(errors).toEqual([]);
    }
    expect(checker).toHaveBeenCalledTimes(1);
    expect(warnings[0]).toContain("vercel/next.js");
  });

  it("rejects malformed owner/repo values such as ../..", () => {
    for (const bad of ["../..", "a/..", "a/.", "-x/y", "x-/y", "a/b/c", "a", "a/"]) {
      expect(isValidOwnerRepo(bad)).toBe(false);
      expect(CompetitorSchema.safeParse(bad).success).toBe(false);
    }
    for (const ok of ["vercel/next.js", "HyxiaoGe/git-keepers", "org/.github", "a/b"]) {
      expect(isValidOwnerRepo(ok)).toBe(true);
    }
    expect(() => parseRepoTarget("https://github.com/../..")).toThrow(/Invalid GitHub repository/);
    expect(parseRepoTarget("vercel/next.js").cloneUrl).toBe("https://github.com/vercel/next.js.git");
  });

  it("reports why GitHub metadata is missing instead of failing silently", async () => {
    const limited = await fetchGitHubContext(
      "a/b",
      undefined,
      vi.fn(async () => new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } })) as unknown as typeof fetch,
    );
    expect(limited.context).toBeUndefined();
    expect(limited.warning).toContain("限流");

    const failed = await fetchGitHubContext(
      "a/b",
      undefined,
      vi.fn(async () => {
        throw new Error("getaddrinfo ENOTFOUND api.github.com");
      }) as unknown as typeof fetch,
    );
    expect(failed.warning).toContain("ENOTFOUND");
  });
});
