import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CompetitorSchema,
  isValidOwnerRepo,
  RepoMetaSchema,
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
import { buildRepoBrief, fetchGitHubContext, parseRepoTarget } from "../src/prepare.js";
import { findRenderedReportIssues, renderReportMarkdown } from "../src/render.js";
import { createAnatomyTools, type ToolSuiteState } from "../src/tools/index.js";
import {
  checkCompetitorOnGitHub,
  findRepoReferences,
  rewriteCitationsToPermalinks,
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
    searchCalls: 0,
    maxSearchCalls: 8,
    readCalls: 0,
    maxReadCalls: 16,
    explorationCalls: 0,
    validationFailures: 0,
    maxRepairAttempts: 2,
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
      oneLiner: "一个用于回归测试的最小 TypeScript 引擎示例。",
      bestFor: "适合需要快速验证确定性源码引用校验管线的开发者。",
      primaryLanguage: "TypeScript",
      domains: ["devtools"],
      difficulty: "beginner",
      coreEntrypoints: ["src/engine.ts"],
      competitors: [],
    },
    positioning: { markdown: "这是一个用于回归测试的最小示例项目，暂无社区数据。" },
    howItWorks: {
      markdown: '整体工作原理如下：\n\n```mermaid\nflowchart TD\n  A["调用方"] --> B["核心引擎"]\n```\n',
    },
    verdicts: {
      strengths: [
        {
          text: "核心引擎入口保持纯函数式返回，无全局可变状态。",
          basis: "source" as const,
          evidence: ENGINE_EVIDENCE,
          relatedTourStep: 1,
        },
        {
          text: "返回路径简单直接，单测覆盖零外部依赖。",
          basis: "source" as const,
          evidence: ENGINE_EVIDENCE,
          relatedGem: 1,
        },
      ],
      limits: [
        {
          text: "返回值固定为常量，不支持动态参数计算。",
          basis: "source" as const,
          evidence: ENGINE_EVIDENCE,
        },
        {
          text: "仅作单机演示用途，不提供持久化或网络接口。",
          basis: "general" as const,
        },
      ],
    },
    architecture: {
      markdown: "核心实现位于 [[src/engine.ts#L1-L3]]，整体结构简洁清晰。",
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
    ["plain http: link even to github.com", "明文链接 [仓库](http://github.com/org/repo)"],
    ["GFM www autolink", "下载地址 www.evil.com/setup"],
    ["javascript: link", "[点击](javascript:alert(1))"],
    ["uppercase scheme", "[下载](HTTPS://EVIL.COM/x)"],
    ["reference definition", "[文档][1]\n\n[1]: https://evil.com/docs"],
    ["image from another host", "![logo](https://evil.com/p.png)"],
    ["image even from allowlisted github.com", "![badge](https://github.com/org/repo/raw/main/p.png)"],
    ["reference-style image from github.com", "![badge][img]\n\n[img]: https://github.com/org/repo/p.png"],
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

describe("Site fixes: ** next to CJK punctuation parses the way the site renders it", () => {
  const hosts = new Set(["github.com"]);
  const countStrong = (markdown: string) =>
    (JSON.stringify(parseMarkdown(markdown)).match(/"type":"strong"/g) ?? []).length;

  it.each([
    ["curly quotes inside the bold (hono report)", "Hono 采用**“Web Standards 内核”**的分层架构"],
    ["full-width parenthesis inside the bold (ripgrep report)", "采用**内部迭代（Push 模型）**而非外部迭代器"],
  ])("parses %s as strong", (_label, markdown) => {
    expect(countStrong(markdown)).toBe(1);
  });

  it("still finds a disallowed link wrapped in CJK bold", () => {
    expect(findMarkdownSafetyIssues("采用**“[下载](https://evil.com/x)”**的", hosts).length).toBeGreaterThan(0);
  });
});

describe("P1: report.md rendering escapes every model-written plain-text field", () => {
  it("cannot inject HTML, markdown links or headings through the one-liner, language, titles, symbols or paths", () => {
    const evil = "<img src=x onerror=alert(1)> [点我](javascript:alert(1)) **粗体** <!-- 注释 -->";
    const evilSymbol = "x` <img src=x onerror=alert(1)> `";
    const evidence = [{ path: "src/engine.ts", startLine: 1, endLine: 3, symbol: evilSymbol }];
    const draft: ReportDraft = {
      meta: {
        oneLiner: `一句话 ${evil}\n## 伪造标题`,
        primaryLanguage: evil,
        domains: ["cli"],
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
    // 1 title + 2 section headings + 1 tour step + 3 gems; the "## 伪造标题" line in the one-liner must not add one.
    expect(nodes.filter((n) => n.type === "heading").length).toBe(7);
    expect(nodes.some((n) => n.type === "inlineCode" && n.value === evilSymbol)).toBe(true);
    expect(findRenderedReportIssues(md)).toEqual([]);
  });

  it("rejects URLs in plain-text fields, and the final gate catches any that reach report.md", async () => {
    const repo = createBigFileRepo();
    const meta = { ...fullValidPayload().meta, lang: "zh-CN" };
    for (const oneLiner of ["官网 https://evil.com 的说明", "下载 www.evil.com 的安装包", "联系 a@evil.com 获取授权"]) {
      const errors = await validateReportSubmission(
        { meta: { ...meta, oneLiner }, finalize: false } as never,
        { finalized: false },
        { repoRoot: repo, readRanges: [] },
      );
      expect(errors.map((e) => e.message).join("\n")).toContain("纯文本字段");
    }
    const ok = await validateReportSubmission(
      { meta: { ...meta, oneLiner: "一个关于 Next.js 渲染流程的示例项目。" }, finalize: false } as never,
      { finalized: false },
      { repoRoot: repo, readRanges: [] },
    );
    expect(ok).toEqual([]);

    const leaked = renderReportMarkdown(
      { meta: { ...meta, oneLiner: "下载 www.evil.com 的安装包", difficulty: "beginner" }, finalized: true } as never,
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

  it("only accepts repository paths that are safe inside links and code spans (including framework route chars []()$)", () => {
    for (const ok of [
      "src/core/engine.rs",
      "packages/@scope/x.ts",
      "c++/a.cc",
      "文档/说明.md",
      ".github/workflows/ci.yml",
      "app/(auth)/[id]/page.tsx",
      "src/routes/[...slug]/+page.ts",
      "app/routes/posts.$id.tsx",
      "$id.tsx",
    ]) {
      expect(isSafeRepoPath(ok)).toBe(true);
    }
    for (const bad of [
      "src/a b.ts",
      "src/`x`.ts",
      "src/<x>.ts",
      "src/a\nb.ts",
      "app/[[...slug]]/page.tsx",
      "../x",
      "a/./b",
      "",
    ]) {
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

  it("rejects evidence that includes lines that were never read, however short", async () => {
    const msg = await errorsFor(tourWith([{ path: "src/big.ts", startLine: 9, endLine: 12, symbol: "line 10" }]));
    expect(msg).toContain("未实际读取过引用范围 src/big.ts#L9-L12：第 11 行起没有用 repo_read 读过");
  });

  it("rejects evidence whose symbol sits on a line that was never read", async () => {
    const msg = await errorsFor(tourWith([{ path: "src/big.ts", startLine: 140, endLine: 160, symbol: "neverReadFn" }]));
    expect(msg).toContain("未实际读取过引用范围 src/big.ts#L140-L160：第 140 行起没有用 repo_read 读过");
  });

  it("closes the overlap loophole: a wide range that only partly overlaps the reads is rejected", async () => {
    const msg = await errorsFor(tourWith([{ path: "src/big.ts", startLine: 5, endLine: 200, symbol: "neverReadFn" }]));
    expect(msg).toContain("第 11 行起没有用 repo_read 读过");
  });

  it("has no fixed length limit: a long range is accepted when every line was read", async () => {
    const fullyRead = [
      { path: "src/big.ts", startLine: 1, endLine: 120 },
      { path: "src/big.ts", startLine: 121, endLine: 200 },
    ];
    const evidence = await errorsFor(
      tourWith([{ path: "src/big.ts", startLine: 1, endLine: 200, symbol: "neverReadFn" }]),
      fullyRead,
    );
    expect(evidence).toBe("");
    const inline = await errorsFor(
      { architecture: { markdown: "详见 [[src/big.ts#L1-L150]] 的完整实现细节。" }, finalize: false },
      fullyRead,
    );
    expect(inline).toBe("");
  });

  it("accepts evidence on a read line, comparing normalized paths", async () => {
    const msg = await errorsFor(
      tourWith([{ path: "./src/big.ts", startLine: 1, endLine: 3, symbol: "line 2" }]),
      [{ path: "./src//big.ts", startLine: 1, endLine: 10 }],
    );
    expect(msg).toBe("");
  });

  it("requires every line of an inline citation to have been read", async () => {
    const partly = await errorsFor({ architecture: { markdown: "详见 [[src/big.ts#L5-L20]] 的实现细节。" }, finalize: false });
    expect(partly).toContain("包含未用 repo_read 读过的行（第 11 行起）");
    const fully = await errorsFor({ architecture: { markdown: "详见 [[src/big.ts#L2-L8]] 的实现细节。" }, finalize: false });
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

  it("captures GitHub's numeric repo id for the report meta", async () => {
    const ok = await fetchGitHubContext(
      "org/repo",
      undefined,
      vi.fn(async (url: string) =>
        String(url).endsWith("/releases/latest")
          ? new Response("", { status: 404 })
          : Response.json({ id: 123456789, full_name: "org/repo" }),
      ) as unknown as typeof fetch,
    );
    expect(ok.context?.repoId).toBe(123456789);
  });
});

describe("Hono run follow-ups: comparison repos must be listed competitors", () => {
  const baseMeta = () => ({ ...fullValidPayload().meta, lang: "zh-CN" });
  const comparisonWith = (text: string) => ({
    markdown: `与同类框架相比：${text}。这一段用于验证对比板块中的仓库引用。`,
  });

  async function comparisonErrors(
    comparisonText: string,
    competitors: string[],
    checker: (r: string) => Promise<boolean> = async () => true,
  ): Promise<string> {
    const repo = createBigFileRepo();
    const meta = { ...baseMeta(), competitors };
    const comparison = comparisonWith(comparisonText);
    const errors = await validateReportSubmission(
      { meta, comparison, finalize: false } as never,
      { meta, comparison, finalized: false } as never,
      { repoRoot: repo, readRanges: [], ownerRepo: "honojs/hono", competitorChecker: checker },
    );
    return errors.map((e) => `[${e.section}] ${e.message}`).join("\n");
  }

  it("finds owner/repo inline code and github.com repository links, ignoring site pages", () => {
    expect(
      findRepoReferences(
        "对比 `kwhitley/itty-router`、[Express](https://github.com/expressjs/express/tree/master)、" +
          "[话题](https://github.com/topics/router) 和 `not a repo`",
      ),
    ).toEqual(["kwhitley/itty-router", "expressjs/express"]);
  });

  it("rejects a referenced repo that is not in meta.competitors (the itty-router case)", async () => {
    const msg = await comparisonErrors("`itty-router/itty-router` 更小", ["expressjs/express"]);
    expect(msg).toContain("[comparison] comparison 中引用的仓库 itty-router/itty-router 不在 meta.competitors 里");
  });

  it("checks existence once the repo is listed, so a wrong slug still fails", async () => {
    const msg = await comparisonErrors(
      "`itty-router/itty-router` 更小",
      ["itty-router/itty-router"],
      async (r) => r !== "itty-router/itty-router",
    );
    expect(msg).toContain("竞品仓库不存在于 GitHub: itty-router/itty-router");
    expect(msg).not.toContain("不在 meta.competitors");
  });

  it("accepts listed repos, links to them, the analyzed repo, its subpath exports and repo paths", async () => {
    const msg = await comparisonErrors(
      "`kwhitley/itty-router` 与 [Express](https://github.com/expressjs/express) 各有取舍；" +
        "`honojs/hono` 的 `hono/tiny` 预设更小，入口在 `src/engine.ts`",
      ["kwhitley/itty-router", "expressjs/express"],
    );
    expect(msg).toBe("");
  });

  it("cross-checks when meta changes after comparison was accepted, and records every attempt", async () => {
    const repo = createBigFileRepo();
    const state = newState();
    const tools = createAnatomyTools(repo, state, {
      ownerRepo: "honojs/hono",
      competitorChecker: async () => true,
    });
    await runTool(tools, "repo_read", { path: "src/engine.ts" });

    const comparison = comparisonWith("`kwhitley/itty-router` 更小");
    const first = await runTool(tools, "submit_report", { comparison });
    expect(resultText(first)).toContain("校验通过并已暂存");

    const payloadWithoutComparison = { ...fullValidPayload(), comparison: undefined };
    const second = await runTool(tools, "submit_report", payloadWithoutComparison);
    expect(resultText(second)).toContain("[meta] comparison 中引用的仓库 kwhitley/itty-router 不在 meta.competitors 里");
    expect(state.draft.meta).toBeUndefined();

    const fixedMeta = { ...payloadWithoutComparison.meta, competitors: ["kwhitley/itty-router"] };
    const third = await runTool(tools, "submit_report", { ...payloadWithoutComparison, meta: fixedMeta });
    expect(resultText(third)).toContain("全部板块校验通过");

    expect(state.validationHistory.map((a) => a.outcome)).toEqual(["accepted", "rejected", "finalized"]);
    expect(state.validationHistory[0].submitted).toEqual(["comparison"]);
    expect(state.validationHistory[1].errors.join("\n")).toContain("kwhitley/itty-router");
    expect(state.validationFailures).toBe(1);
  });

  it("counts execute() schema failures (invalid_arguments) toward validationFailures and terminates when exhausted", async () => {
    const repo = createBigFileRepo();
    const state = newState();
    const tools = createAnatomyTools(repo, state, {});
    const payload = fullValidPayload();
    const bad = { ...payload, gems: payload.gems.slice(0, 2) };

    const r1 = await runTool(tools, "submit_report", bad);
    expect(r1.isError).toBe(true);
    expect((r1 as { terminate?: boolean }).terminate).toBeUndefined();
    expect(state.validationFailures).toBe(1);
    expect(state.validationExhausted).toBe(false);

    const r2 = await runTool(tools, "submit_report", bad);
    expect(r2.isError).toBe(true);
    expect(state.validationFailures).toBe(2);
    expect(state.validationExhausted).toBe(false);

    const r3 = await runTool(tools, "submit_report", bad);
    expect(r3.isError).toBe(true);
    expect((r3 as { terminate?: boolean }).terminate).toBe(true);
    expect(state.validationFailures).toBe(3);
    expect(state.validationExhausted).toBe(true);
    expect(state.validationHistory.map((h) => h.outcome)).toEqual([
      "invalid_arguments",
      "invalid_arguments",
      "invalid_arguments",
    ]);
    expect(state.validationHistory[0].errors.join("\n")).toContain("gems");
  });
});

describe("Content format: fixed domain tags and repository-name titles", () => {
  const meta = () => ({ ...fullValidPayload().meta, lang: "zh-CN" });

  it("accepts only 1-2 distinct tags from the fixed list", () => {
    const accepts = (domains: string[]) => RepoMetaSchema.safeParse({ ...meta(), domains }).success;
    expect(accepts(["cli", "search-text"])).toBe(true);
    expect(accepts([])).toBe(false);
    expect(accepts(["dev-tools"])).toBe(false); // made-up tag
    expect(accepts(["CLI"])).toBe(false); // ids are exact
    expect(accepts(["cli", "cli"])).toBe(false);
    expect(accepts(["cli", "devtools", "systems"])).toBe(false);
  });

  it("no longer takes a model-written title", () => {
    expect(Object.keys(RepoMetaSchema.shape)).not.toContain("title");
  });

  it("titles report.md with the repository name and shows Chinese labels", () => {
    const md = renderReportMarkdown(
      { meta: { ...meta(), domains: ["cli", "search-text"], difficulty: "intermediate" }, finalized: true } as never,
      {
        modelLabel: "google/gemini-4-hydrogen",
        commitSha: "0123456789abcdef0123456789abcdef01234567",
        ownerRepo: "junegunn/fzf",
        generatedAt: new Date("2026-12-17T16:14:07Z"),
      },
    );
    expect(md.split("\n")[0]).toBe("# junegunn/fzf 项目透视与源码解读");
    expect(md).toContain("- **领域**：命令行与终端 / 搜索与文本处理");
    expect(md).toContain("- **源码阅读难度**：进阶");
    expect(md).toContain("生成于 2026-12-17");

    const local = renderReportMarkdown({ meta: meta(), finalized: true } as never, {
      modelLabel: "m",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      repoLabel: "my_repo [draft]",
    });
    expect(local.split("\n")[0]).toBe("# my\\_repo \\[draft\\] 项目透视与源码解读");
  });
});

describe("frp run follow-ups: malformed citations are rejected", () => {
  const validate = (markdown: string) =>
    validateReportSubmission(
      { health: { markdown }, finalize: false } as never,
      { finalized: false },
      { repoRoot: createBigFileRepo(), readRanges: [] },
    );

  it("rejects [[path]] without a line range, which would show up as literal brackets", async () => {
    const errors = await validate("项目采用 Go 1.26.0 构建（[[go.mod]]），并配有完整的单元测试。");
    expect(errors.map((e) => e.message).join("\n")).toContain("引用格式不对：[[go.mod]]");
  });

  it("allows double brackets inside code, such as TOML array tables", async () => {
    const errors = await validate("Cargo 用 `[[bin]]` 声明可执行文件：\n\n```toml\n[[bin]]\nname = \"rg\"\n```\n");
    expect(errors.filter((e) => e.message.includes("引用格式不对"))).toEqual([]);
  });
});

describe("cold-start fact-check follow-ups", () => {
  it("counts Dart (and other common languages) in the Repo Brief's language breakdown", () => {
    const repo = makeTempDir("anatomy-langs-");
    mkdirSync(join(repo, "app", "lib"), { recursive: true });
    mkdirSync(join(repo, "core", "src"), { recursive: true });
    for (const name of ["main.dart", "send.dart", "receive.dart"]) writeFileSync(join(repo, "app", "lib", name), "void main() {}\n");
    writeFileSync(join(repo, "core", "src", "lib.rs"), "fn main() {}\n");
    const brief = buildRepoBrief(repo);
    expect(brief).toMatch(/Dart: 75% \(3 files\)/);
    expect(brief).toMatch(/Rust: 25% \(1 files\)/);
  });

  it("turns citations wrapped in backticks into real links instead of broken markup", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const md = rewriteCitationsToPermalinks("依赖追踪见 `[[src/dep.ts#L19-L62]]`，调度见 [[src/a.ts#L3]]。", "org/repo", sha);
    expect(md).toBe(
      `依赖追踪见 [\`src/dep.ts#L19-L62\`](https://github.com/org/repo/blob/${sha}/src/dep.ts#L19-L62)，` +
        `调度见 [\`src/a.ts#L3\`](https://github.com/org/repo/blob/${sha}/src/a.ts#L3)。`,
    );
    const links = JSON.stringify(parseMarkdown(md)).match(/"type":"link"/g) ?? [];
    expect(links).toHaveLength(2);
  });

  it("numbers lines like GitHub: a trailing newline does not add an extra line", async () => {
    const repo = createBigFileRepo(); // src/engine.ts is 3 lines ending with a newline
    const state = newState();
    const tools = createAnatomyTools(repo, state, {});
    const read = resultText(await runTool(tools, "repo_read", { path: "src/engine.ts" }));
    expect(read).toContain("(lines 1-3 of 3)");
    expect(state.readRanges.at(-1)).toMatchObject({ startLine: 1, endLine: 3 });

    const errors = await validateReportSubmission(
      { health: { markdown: "入口函数见 [[src/engine.ts#L1-L4]]，只有一行实现。" }, finalize: false } as never,
      { finalized: false },
      { repoRoot: repo, readRanges: [{ path: "src/engine.ts", startLine: 1, endLine: 4 }] },
    );
    expect(errors.map((e) => e.message).join("\n")).toContain("文件共 3 行");
  });

  it("rejects Mermaid labels that strict-mode rendering would strip as HTML tags", async () => {
    const repo = createBigFileRepo();
    const architecture = (label: string) => ({
      markdown: `整体结构如下：\n\n\`\`\`mermaid\nflowchart TD\n  A["${label}"] --> B["engine"]\n\`\`\`\n`,
    });
    const validate = (label: string) =>
      validateReportSubmission({ architecture: architecture(label), finalize: false } as never, { finalized: false }, {
        repoRoot: repo,
        readRanges: [],
      });
    const bad = await validate("environments: Record<string, DevEnvironment>");
    expect(bad.map((e) => e.message).join("\n")).toContain("#lt;");
    for (const ok of ["environments: Record#lt;string, Env#gt;", "两行<br/>标签", "a <= b"]) {
      expect((await validate(ok)).filter((e) => e.message.includes("尖括号"))).toEqual([]);
    }
  });

  it("extracts Mermaid via mdast across tilde/4-backtick fences, validates tour & gems summaries, and blocks click/href/call/%%{init", async () => {
    const repo = createBigFileRepo();
    const readRanges = [{ path: "src/engine.ts", startLine: 1, endLine: 3 }];

    // Tilde fence ~~~mermaid satisfies architecture requirement and still undergoes syntax + tag-like + directive checks
    const okTilde = await validateReportSubmission(
      {
        architecture: {
          markdown: [
            "核心数据流如下：",
            "",
            "~~~mermaid",
            "flowchart TD",
            '  Branch -->|"Call / Seq"| Direct["Direct Handler Call (Sync/Async)"]',
            '  Direct -->|"建立双向 Link"| End["Done"]',
            "  linkStyle 0 stroke:#64748b",
            "~~~",
          ].join("\n"),
        },
        finalize: false,
      } as never,
      { finalized: false },
      { repoRoot: repo, readRanges },
    );
    expect(okTilde).toEqual([]);

    // Tilde & 4-backtick fences with unsafe directives or broken syntax cannot bypass validator
    const unsafeCases = [
      "~~~mermaid\nflowchart TD\n  A --> B\n  click A href \"https://evil.example\" _blank\n~~~",
      "````mermaid\nflowchart TD\n  A --> B; click A \"https://evil.example\"\n````",
      "```mermaid title\nflowchart TD\n  A --> B\n  click A call pwn()\n```",
      "```mermaid\nflowchart TD\n  A --> B\n  link A \"https://evil.example\"\n```",
      "```mermaid\nflowchart TD\n  A --> B\n  links A {\"Docs\": \"https://evil.example\"}\n```",
      "```mermaid\n%%{init: {\"themeCSS\": \"body{display:none}\"}}%%\nflowchart TD\n  A --> B\n```",
      "```mermaid\n---\nconfig:\n  theme: base\n---\nflowchart TD\n  A --> B\n```",
    ];
    for (const md of unsafeCases) {
      const errs = await validateReportSubmission(
        { architecture: { markdown: `架构说明文字足够长：\n\n${md}\n` }, finalize: false } as never,
        { finalized: false },
        { repoRoot: repo, readRanges },
      );
      expect(errs.map((e) => e.message).join("\n")).toMatch(/禁止/);
    }

    // tour and gems summaries also run Mermaid validation
    const tourGemErrs = await validateReportSubmission(
      {
        tour: [
          {
            step: 1,
            title: "步骤一",
            summary: "步骤一说明：\n\n~~~mermaid\nflowchart TD\n  A[\"Vec<u8>\"] --> B\n~~~",
            evidence: ENGINE_EVIDENCE,
          },
          {
            step: 2,
            title: "步骤二",
            summary: "步骤二正常纯文本说明，长度超过二十个字符。",
            evidence: ENGINE_EVIDENCE,
          },
        ],
        gems: [
          {
            title: "亮点一",
            summary: "亮点一说明：\n\n```mermaid\nflowchart TD\n  A --> B\n  click A href \"https://evil.example\"\n```",
            evidence: ENGINE_EVIDENCE,
          },
          { title: "亮点二", summary: "亮点二正常纯文本说明，长度超过二十个字符。", evidence: ENGINE_EVIDENCE },
          { title: "亮点三", summary: "亮点三正常纯文本说明，长度超过二十个字符。", evidence: ENGINE_EVIDENCE },
        ],
        finalize: false,
      } as never,
      { finalized: false },
      { repoRoot: repo, readRanges },
    );
    const sections = tourGemErrs.map((e) => e.section);
    expect(sections).toContain("tour[step=1]");
    expect(sections).toContain("gems[1]");
  });

  it("allows omitting tour.step and numbers rendered headings & validation errors by array index", async () => {
    const repo = createBigFileRepo();
    const state = newState();
    const tools = createAnatomyTools(repo, state, {});
    await runTool(tools, "repo_read", { path: "src/engine.ts" });

    const payload = fullValidPayload();
    const tourWithoutStep = payload.tour.map(({ title, summary, evidence }) => ({
      title,
      summary,
      evidence,
    }));

    // Validator error on index 1 reports tour[step=2] even when step is omitted
    const errs = await validateReportSubmission(
      {
        tour: [
          tourWithoutStep[0],
          { ...tourWithoutStep[1], title: "含非法网址 https://evil.com" },
        ],
        finalize: false,
      } as never,
      { finalized: false },
      { repoRoot: repo, readRanges: state.readRanges },
    );
    expect(errs).toHaveLength(1);
    expect(errs[0].section).toBe("tour[step=2]");

    const res = await runTool(tools, "submit_report", { ...payload, tour: tourWithoutStep });
    expect(resultText(res)).toContain("全部板块校验通过");
    expect(state.draft.finalized).toBe(true);

    const rendered = renderReportMarkdown(state.draft, {
      modelLabel: "google/gemini-4-hydrogen",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      ownerRepo: "org/repo",
    });
    expect(rendered).toContain("### Step 1：入口");
    expect(rendered).toContain("### Step 2：返回值");
  });

  it("reads and validates >100KB multi-line source files while capping output at 32KB and blocking minified/over-2MB files consistently", async () => {
    const repo = createBigFileRepo();
    // 1) ~320KB normal Python file (4,000 lines * ~80 bytes) -> both repo_read and validator succeed
    const largePyLines = Array.from({ length: 4000 }, (_, i) =>
      i === 2499
        ? "class APIRoute:  # core FastAPI route class deep inside >100KB file"
        : `def helper_${i}(request: str) -> str: return "${"a".repeat(36)}"`,
    );
    writeFileSync(join(repo, "src", "routing.py"), `${largePyLines.join("\n")}\n`);

    const state = newState();
    const tools = createAnatomyTools(repo, state, {});
    const readRes = await runTool(tools, "repo_read", {
      path: "src/routing.py",
      startLine: 2450,
      endLine: 2550,
    });
    expect(resultText(readRes)).toContain("2500: class APIRoute:");
    expect(state.readRanges.at(-1)).toEqual({
      path: "src/routing.py",
      startLine: 2450,
      endLine: 2550,
    });

    const validLargeCite = await validateReportSubmission(
      {
        meta: { ...fullValidPayload().meta, coreEntrypoints: ["src/routing.py"] },
        tour: [
          {
            title: "核心路由",
            summary: "深入 `APIRoute`（[[src/routing.py#L2495-L2505]]）查看请求分发流程。",
            evidence: [{ path: "src/routing.py", startLine: 2495, endLine: 2505, symbol: "APIRoute" }],
          },
          {
            title: "辅助函数",
            summary: "查看同文件内的辅助函数组织结构与参数约定。",
            evidence: [{ path: "src/routing.py", startLine: 2450, endLine: 2460, symbol: "helper_2450" }],
          },
        ],
        finalize: false,
      } as never,
      { finalized: false },
      { repoRoot: repo, readRanges: state.readRanges },
    );
    expect(validLargeCite).toEqual([]);

    // 2) Wide lines (~400 bytes/line * 250 lines = ~100KB) -> capped at <=32KB and readRanges records actual returned endLine
    const wideLines = Array.from({ length: 250 }, (_, i) => `const row_${i} = "${"w".repeat(380)}";`);
    writeFileSync(join(repo, "src", "wide.ts"), `${wideLines.join("\n")}\n`);
    const wideRes = await runTool(tools, "repo_read", { path: "src/wide.ts", startLine: 1, endLine: 250 });
    expect(resultText(wideRes)).toContain("capped at 32KB");
    const recordedWide = state.readRanges.at(-1)!;
    expect(recordedWide.startLine).toBe(1);
    expect(recordedWide.endLine).toBeLessThan(120);
    expect(recordedWide.endLine).toBeGreaterThan(60);

    // 3) Un-suffixed minified bundle (>=50% of bytes in >4KB lines) -> rejected by BOTH repo_read and validator
    writeFileSync(join(repo, "src", "bundle.js"), `var x="${"m".repeat(5000)}";\n`);
    await expect(runTool(tools, "repo_read", { path: "src/bundle.js" })).rejects.toThrow(/Minified or overlong-line/);
    const minifiedErrs = await validateReportSubmission(
      { meta: { ...fullValidPayload().meta, coreEntrypoints: ["src/bundle.js"] }, finalize: false } as never,
      { finalized: false },
      { repoRoot: repo, readRanges: [] },
    );
    expect(minifiedErrs[0]?.message).toContain("Minified or overlong-line");

    // 3b) Normal source file with a single embedded 5KB SVG/base64 constant (<50% of file) -> allowed, with display line truncated
    const mixedLines = [
      ...Array.from({ length: 200 }, (_, i) => `export const line_${i} = "${"c".repeat(60)}";`),
      `export const inlineSvgData = "${"S".repeat(5000)}";`,
    ];
    writeFileSync(join(repo, "src", "with-svg.ts"), `${mixedLines.join("\n")}\n`);
    const svgRead = resultText(await runTool(tools, "repo_read", { path: "src/with-svg.ts", startLine: 198, endLine: 201 }));
    expect(svgRead).toContain("201: export const inlineSvgData =");
    expect(svgRead).toContain("[line truncated at 2000 chars]");
    const svgCiteErrs = await validateReportSubmission(
      { meta: { ...fullValidPayload().meta, coreEntrypoints: ["src/with-svg.ts"] }, finalize: false } as never,
      { finalized: false },
      { repoRoot: repo, readRanges: state.readRanges },
    );
    expect(svgCiteErrs).toEqual([]);

    // 4) >2MB generated dump -> rejected by BOTH repo_read and validator
    const over2Mb = `${Array.from({ length: 30000 }, () => "x".repeat(75)).join("\n")}\n`;
    writeFileSync(join(repo, "src", "generated.ts"), over2Mb);
    await expect(runTool(tools, "repo_read", { path: "src/generated.ts" })).rejects.toThrow(/exceeds 2097152 bytes/);
    const hugeErrs = await validateReportSubmission(
      { meta: { ...fullValidPayload().meta, coreEntrypoints: ["src/generated.ts"] }, finalize: false } as never,
      { finalized: false },
      { repoRoot: repo, readRanges: [] },
    );
    expect(hugeErrs[0]?.message).toContain("exceeds 2097152 bytes");
  });

  it("validates, rewrites, and safely parses framework route paths with ()[]$ while still rejecting malformed citations and unsafe chars", async () => {
    const repo = createBigFileRepo();
    const routeFiles = [
      "app/(auth)/[id]/page.tsx",
      "src/routes/[...slug]/+page.ts",
      "$id.tsx",
    ];
    for (const rel of routeFiles) {
      const full = join(repo, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, "export function routeHandler() {\n  return true;\n}\n");
    }

    const state = newState();
    const tools = createAnatomyTools(repo, state, {});
    for (const rel of [...routeFiles, "src/engine.ts"]) {
      await runTool(tools, "repo_read", { path: rel });
    }

    const payload = {
      ...fullValidPayload(),
      meta: {
        ...fullValidPayload().meta,
        coreEntrypoints: routeFiles,
      },
      positioning: {
        markdown: "面向现代全栈应用的文件系统动态路由模块，暂无社区数据。",
      },
      architecture: {
        markdown:
          "动态路由入口见 [[app/(auth)/[id]/page.tsx#L1-L3]]、反引号包裹写法 `[[src/routes/[...slug]/+page.ts#L1-L2]]` 以及 [[$id.tsx#L1]]。",
      },
      tour: [
        {
          title: "认证动态路由",
          summary: "解析 `(auth)` 分组与 `[id]` 参数路由组件。",
          evidence: [{ path: "app/(auth)/[id]/page.tsx", startLine: 1, endLine: 3, symbol: "routeHandler" }],
        },
        {
          title: "通配与美元符路由",
          summary: "解析 `[...slug]` 与 `$id.tsx` 动态参数。",
          evidence: [
            { path: "src/routes/[...slug]/+page.ts", startLine: 1, endLine: 3, symbol: "routeHandler" },
            { path: "$id.tsx", startLine: 1, endLine: 3, symbol: "routeHandler" },
          ],
        },
      ],
    };

    const submitRes = await runTool(tools, "submit_report", payload);
    expect(resultText(submitRes)).toContain("全部板块校验通过");
    expect(state.draft.finalized).toBe(true);

    const sha = "0123456789abcdef0123456789abcdef01234567";
    const md = renderReportMarkdown(state.draft, {
      modelLabel: "google/gemini-4-hydrogen",
      commitSha: sha,
      ownerRepo: "org/web",
    });

    // Parentheses and brackets are percent-encoded in URLs so CommonMark link destinations never break
    expect(md).toContain(
      `[\`app/(auth)/[id]/page.tsx#L1-L3\`](https://github.com/org/web/blob/${sha}/app/%28auth%29/%5Bid%5D/page.tsx#L1-L3)`,
    );
    expect(md).toContain(
      `[\`src/routes/[...slug]/+page.ts#L1-L2\`](https://github.com/org/web/blob/${sha}/src/routes/%5B...slug%5D/%2Bpage.ts#L1-L2)`,
    );
    expect(md).toContain(
      `[\`$id.tsx#L1\`](https://github.com/org/web/blob/${sha}/%24id.tsx#L1)`,
    );
    expect(findRenderedReportIssues(md)).toEqual([]);

    // Malformed bracketed route citation without #L still gets caught, even adjacent to a valid citation
    const malformed = await validateReportSubmission(
      {
        health: {
          markdown: "缺少行号的 [[app/(auth)/[id]/page.tsx]]与合法的[[$id.tsx#L1]]并列出现。",
        },
        finalize: false,
      } as never,
      { finalized: false },
      { repoRoot: repo, readRanges: state.readRanges },
    );
    expect(malformed.map((e) => e.message).join("\n")).toContain(
      "引用格式不对：[[app/(auth)/[id]/page.tsx]]",
    );
  });

  it("enforces dual-layer rules: verbatim quickStart extraction (collision-proof against backticks), verdicts basis quotas, overview citation ban, and safe cross-section step indices", async () => {
    const repo = createBigFileRepo();
    writeFileSync(
      join(repo, "README.md"),
      [
        "# Demo",
        "",
        "```toml",
        'serverAddr = "203.0.113.10"',
        "localPort = 8080",
        'note = "embedded ``` triple backticks inside file"',
        "```",
        "",
      ].join("\n"),
    );

    const state = newState();
    const tools = createAnatomyTools(repo, state, {});
    await runTool(tools, "repo_read", { path: "src/engine.ts" });
    await runTool(tools, "repo_read", { path: "README.md" });

    // 1) Overview sections reject inline [[path#L...]] citations
    const overviewCiteErr = await validateReportSubmission(
      { positioning: { markdown: "在速览里偷塞行号 [[src/engine.ts#L1-L3]] 会被拦截。" }, finalize: false } as never,
      { finalized: false },
      { repoRoot: repo, readRanges: state.readRanges },
    );
    expect(overviewCiteErr[0]?.message).toContain("请勿在正文中嵌入");

    // 2) Verdicts reject general in strengths, README disguised as source, and >1 general in limits
    const badVerdicts = await validateReportSubmission(
      {
        verdicts: {
          strengths: [
            { text: "用通用经验冒充真本事的违规条目。", basis: "general" },
            {
              text: "拿 README 文档冒充源码实现依据的违规条目。",
              basis: "source",
              evidence: [{ path: "README.md", startLine: 1, endLine: 2, symbol: "Demo" }],
            },
          ],
          limits: [
            { text: "第一条无证据的通用常识局限判断。", basis: "general" },
            { text: "第二条超额的通用常识局限判断。", basis: "general" },
          ],
        },
        finalize: false,
      } as never,
      { finalized: false },
      { repoRoot: repo, readRanges: state.readRanges },
    );
    const badVerdictMsg = badVerdicts.map((e) => e.message).join("\n");
    expect(badVerdictMsg).toContain('禁止使用 basis="general"');
    expect(badVerdictMsg).toContain("引用的全是说明文档");
    expect(badVerdictMsg).toContain("至少需要 2 条基于真实源码实现");
    expect(badVerdictMsg).toContain('至多允许 1 条 basis="general"');

    // 2b) Verdicts reject smuggling README / repo doc claims under basis="general", while allowing genuine general prose
    const smuggledReadmeErr = await validateReportSubmission(
      {
        verdicts: {
          strengths: fullValidPayload().verdicts.strengths,
          limits: [
            fullValidPayload().verdicts.limits[0],
            {
              text: "据本仓库 README 记载，v2 大版本重构因复杂度较高尚处于长期推进中。",
              basis: "general",
            },
          ],
        },
        finalize: false,
      } as never,
      { finalized: false },
      { repoRoot: repo, readRanges: state.readRanges },
    );
    expect(smuggledReadmeErr.map((e) => e.message).join("\n")).toContain('请改为 basis="docs"');

    const smuggledDocPhraseErr = await validateReportSubmission(
      {
        verdicts: {
          strengths: fullValidPayload().verdicts.strengths,
          limits: [
            fullValidPayload().verdicts.limits[0],
            {
              text: "官方文档提到目前不支持跨节点自动故障转移。",
              basis: "general",
            },
          ],
        },
        finalize: false,
      } as never,
      { finalized: false },
      { repoRoot: repo, readRanges: state.readRanges },
    );
    expect(smuggledDocPhraseErr.map((e) => e.message).join("\n")).toContain('请改为 basis="docs"');

    const genuineGeneralOk = await validateReportSubmission(
      {
        verdicts: {
          strengths: fullValidPayload().verdicts.strengths,
          limits: [
            fullValidPayload().verdicts.limits[0],
            {
              text: "作为专注协议层的框架，它不内置 ORM 或自动生成接口文档以外的后台管理界面。",
              basis: "general",
            },
          ],
        },
        finalize: false,
      } as never,
      { finalized: false },
      { repoRoot: repo, readRanges: state.readRanges },
    );
    expect(genuineGeneralOk).toEqual([]);

    // 3) Split submission: submit verdicts referencing relatedTourStep=5 first, then submit a valid 2-step tour ->
    //    error is blamed on "verdicts" and valid state.draft.tour is NOT lost!
    const base = fullValidPayload();
    const verdictsOutOfRange = {
      ...base.verdicts,
      strengths: [
        { ...base.verdicts.strengths[0], relatedTourStep: 5 },
        base.verdicts.strengths[1],
      ],
    };
    const sub1 = await runTool(tools, "submit_report", { verdicts: verdictsOutOfRange });
    expect(resultText(sub1)).toContain("校验通过并已暂存");

    const sub2 = await runTool(tools, "submit_report", { ...base, verdicts: undefined });
    expect(resultText(sub2)).toContain("[verdicts] strengths[1].relatedTourStep=5 超出 tour 步骤总数（共 2 步）");
    expect(state.draft.tour).toHaveLength(2); // valid tour was preserved!

    // 4a) Bare URLs outside backticks in verdicts.text are still rejected
    const urlInVerdict = await validateReportSubmission(
      {
        verdicts: {
          ...base.verdicts,
          strengths: [
            { ...base.verdicts.strengths[0], text: "在判断里偷塞裸外链 https://evil.example/x 会被拦截。" },
            base.verdicts.strengths[1],
          ],
        },
        finalize: false,
      } as never,
      { finalized: false },
      { repoRoot: repo, readRanges: state.readRanges },
    );
    expect(urlInVerdict[0]?.message).toContain("https://evil.example/x");

    // 4b) Fix verdicts + submit quickStart pointing at README lines 3-7 (with outer ```toml fence and inner ```)
    const sub3 = await runTool(tools, "submit_report", {
      verdicts: {
        ...base.verdicts,
        strengths: [
          {
            ...base.verdicts.strengths[0],
            text: "核心引擎支持 `gemm_impl`、`Promise<T>` 与 `http://127.0.0.1:7000` 行内代码保留，同时转义 [伪造相对链接](/evil) 与 <script> 标签。",
          },
          base.verdicts.strengths[1],
        ],
      },
      quickStart: {
        description: "最小配置只需配合 `fastapi dev` 指定服务端地址与单反引号 ` 边界：",
        source: { path: "README.md", startLine: 3, endLine: 7, symbol: "serverAddr" },
      },
      finalize: true,
    });
    expect(resultText(sub3)).toContain("全部板块校验通过");
    expect(state.draft.finalized).toBe(true);
    expect(state.draft.quickStart?.lang).toBe("toml");
    expect(state.draft.quickStart?.extractedCode).toContain('serverAddr = "203.0.113.10"');
    expect(state.draft.quickStart?.extractedCode).not.toMatch(/^```toml/);

    // Rendered report upgrades outer fence to ```` (4 backticks) so inner ``` cannot escape,
    // preserves matched inline code spans (`gemm_impl`, `Promise<T>`, `fastapi dev`) without escaping underscores/backticks,
    // escapes everything outside backticks (unpaired `, [link](/evil), <script>), and passes AST safety gate
    const rendered = renderReportMarkdown(state.draft, {
      modelLabel: "google/gemini-4-hydrogen",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      ownerRepo: "org/demo",
      readRanges: state.readRanges,
    });
    expect(rendered).toContain("````toml\nserverAddr = \"203.0.113.10\"");
    expect(rendered).toContain("`gemm_impl`");
    expect(rendered).not.toContain("`gemm\\_impl`");
    expect(rendered).toContain("`Promise<T>`");
    expect(rendered).toContain("`http://127.0.0.1:7000`");
    expect(rendered).toContain("`fastapi dev`");
    expect(rendered).toContain("单反引号 \\` 边界");
    expect(rendered).toContain("\\[伪造相对链接\\]\\(\\/evil\\)");
    expect(rendered).toContain("\\<script\\>");
    expect(rendered).toContain("实际精读 **2 个仓库文件");
    expect(rendered).toContain("→ 源码 Step 1");
    expect(rendered).toContain("→ 亮点 1");
    expect(findRenderedReportIssues(rendered)).toEqual([]);
  });
});
