import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PublishedReportDataSchema,
  renderReportMarkdown,
  type ReportDraft,
} from "@repo-anatomy/schema";
import { afterEach, describe, expect, it } from "vitest";
import { checkPublishedContent } from "../src/check-content.js";
import { publishRunToContent, sha256Hex } from "../src/publish.js";
import { rerenderPublishedContent } from "../src/rerender.js";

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

function sampleDualLayerDraft(): ReportDraft {
  return {
    finalized: true,
    meta: {
      oneLiner: "一个用于验证结构化落盘与零 Token 重渲染的示例项目。",
      bestFor: "适合需要快速验证双层导读管线与离线重渲染机制的开发者。",
      primaryLanguage: "Go",
      domains: ["networking"],
      difficulty: "intermediate",
      coreEntrypoints: ["cmd/server/main.go"],
      competitors: ["cloudflare/cloudflared"],
      lang: "zh-CN",
    },
    positioning: {
      markdown: "该项目提供轻量级反向代理能力，聚焦于内网服务暴露与连接复用场景。",
    },
    quickStart: {
      description: "通过最小配置文件声明监听端口即可启动服务端。",
      lang: "toml",
      source: {
        path: "conf/server.toml",
        startLine: 1,
        endLine: 3,
        symbol: "bindPort",
      },
      extractedCode: "bindPort = 7000",
    },
    howItWorks: {
      markdown:
        "连接建立与转发流程如下：\n\n```mermaid\nflowchart LR\n  Client --> Server --> Upstream\n```",
    },
    verdicts: {
      strengths: [
        {
          text: "重连交接在读写锁外等待旧会话退出，避免阻塞全局会话映射表。",
          basis: "source",
          evidence: [
            { path: "server/control.go", startLine: 10, endLine: 30, symbol: "ControlManager" },
          ],
          relatedTourStep: 1,
        },
        {
          text: "当 `vhostHTTPPort` 与 `bindPort` 配置一致时自动启用同端口多路分流。",
          basis: "source",
          evidence: [
            { path: "server/service.go", startLine: 40, endLine: 65, symbol: "httpMuxOn" },
          ],
        },
      ],
      limits: [
        {
          text: "对称型 NAT 下 UDP 打洞受限，失败后需回退中继模式。",
          basis: "source",
          evidence: [{ path: "pkg/nat/hole.go", startLine: 12, endLine: 28, symbol: "MakeHole" }],
        },
        {
          text: "高丢包弱网下单一 TCP 多路复用可能出现底层队头阻塞。",
          basis: "general",
        },
      ],
    },
    comparison: {
      markdown:
        "若无需自建公网节点可考虑 `cloudflare/cloudflared`；自托管多协议转发则适合本仓库。",
    },
    architecture: {
      markdown:
        "核心模块由 [[cmd/server/main.go#L1-L20]] 装配。\n\n```mermaid\nflowchart TD\n  Main --> Service --> Control\n```",
    },
    tour: [
      {
        title: "入口初始化与端口复用挂载",
        summary: "主函数解析配置并构建 `Service` 实例，挂载多协议分流器。",
        evidence: [{ path: "cmd/server/main.go", startLine: 1, endLine: 20, symbol: "main" }],
      },
      {
        title: "会话注册与旧连接交接",
        summary: "收到客户端注册帧后在 `ControlManager` 中完成原子替换。",
        evidence: [
          { path: "server/control.go", startLine: 10, endLine: 30, symbol: "ControlManager" },
        ],
      },
    ],
    gems: [
      {
        title: "锁外屏障交接",
        summary: "先释放读锁再等待旧连接退出信号，缩短临界区持有时长。",
        evidence: [
          { path: "server/control.go", startLine: 10, endLine: 30, symbol: "ControlManager" },
        ],
      },
      {
        title: "首字节协议嗅探",
        summary: "在不消费流数据的前提下按前缀将连接分派给不同子监听器。",
        evidence: [
          { path: "server/service.go", startLine: 40, endLine: 65, symbol: "httpMuxOn" },
        ],
      },
      {
        title: "端口池租约回收",
        summary: "为短暂断线的动态端口保留宽限期，降低重连端口漂移概率。",
        evidence: [{ path: "server/ports.go", startLine: 5, endLine: 25, symbol: "Acquire" }],
      },
    ],
  };
}

function writeDualLayerRun(runDir: string): { commitSha: string; ownerRepo: string } {
  mkdirSync(runDir, { recursive: true });
  const ownerRepo = "org/dual-demo";
  const commitSha = "1234567890abcdef1234567890abcdef12345678";
  const analyzedAt = "2026-12-19T06:00:00.000Z";
  const model = "google/gemini-4-hydrogen";
  const draft = sampleDualLayerDraft();
  const readRanges = [
    { path: "cmd/server/main.go", startLine: 1, endLine: 40 },
    { path: "server/control.go", startLine: 1, endLine: 60 },
  ];
  const reportMd = renderReportMarkdown(draft, {
    modelLabel: model,
    commitSha,
    ownerRepo,
    generatedAt: new Date(analyzedAt),
    readRanges,
  });

  writeFileSync(
    join(runDir, "draft.json"),
    JSON.stringify({
      ownerRepo,
      repoId: 987654,
      analyzedAt,
      commitSha,
      model,
      promptVersion: "1.0.2",
      usage: { totalCostUsd: 0.21 },
      readRanges,
      draft,
    }),
  );
  writeFileSync(join(runDir, "report.md"), reportMd);
  return { commitSha, ownerRepo };
}

describe("structured report.json persistence and content:rerender", () => {
  it("persists report.json alongside meta.json and report.md and passes content check", () => {
    const runDir = makeTempDir("pub-dual-run-");
    const contentRoot = makeTempDir("pub-dual-content-");
    writeDualLayerRun(runDir);

    const res = publishRunToContent({ runDir, contentRoot });
    expect(res.ok).toBe(true);
    const pubDir = join(contentRoot, "repos", "org__dual-demo");
    const reportJsonPath = join(pubDir, "report.json");
    const reportMdPath = join(pubDir, "report.md");
    expect(existsSync(reportJsonPath)).toBe(true);

    const reportData = PublishedReportDataSchema.parse(
      JSON.parse(readFileSync(reportJsonPath, "utf8")),
    );
    expect(reportData.readStats).toEqual({ files: 2, lines: 100 });
    expect(reportData.renderedMarkdownSha256).toBe(sha256Hex(readFileSync(reportMdPath, "utf8")));

    const audit = checkPublishedContent(contentRoot);
    expect(audit.ok).toBe(true);
    expect(audit.issues).toEqual([]);
  });

  it("re-renders report.md when report.json is edited and updates renderedMarkdownSha256", () => {
    const runDir = makeTempDir("pub-rerender-run-");
    const contentRoot = makeTempDir("pub-rerender-content-");
    writeDualLayerRun(runDir);
    publishRunToContent({ runDir, contentRoot });

    const pubDir = join(contentRoot, "repos", "org__dual-demo");
    const reportJsonPath = join(pubDir, "report.json");
    const reportMdPath = join(pubDir, "report.md");

    const reportData = JSON.parse(readFileSync(reportJsonPath, "utf8"));
    reportData.sections.positioning.markdown =
      "更新后的项目定位文案：专为内网穿透与多协议单端口复用场景设计。";
    writeFileSync(reportJsonPath, JSON.stringify(reportData, null, 2) + "\n");

    // Before rerender, checkPublishedContent catches that report.md is out of sync with report.json
    const staleAudit = checkPublishedContent(contentRoot);
    expect(staleAudit.ok).toBe(false);
    expect(staleAudit.issues[0]?.kind).toBe("sync");

    const rerendered = rerenderPublishedContent({ contentRoot });
    expect(rerendered.ok).toBe(true);
    expect(rerendered.updatedSlugs).toEqual(["org__dual-demo"]);
    expect(readFileSync(reportMdPath, "utf8")).toContain("更新后的项目定位文案");

    const freshAudit = checkPublishedContent(contentRoot);
    expect(freshAudit.ok).toBe(true);
  });

  it("protects direct hand-edits to report.md from silent overwrite unless force is true", () => {
    const runDir = makeTempDir("pub-conflict-run-");
    const contentRoot = makeTempDir("pub-conflict-content-");
    writeDualLayerRun(runDir);
    publishRunToContent({ runDir, contentRoot });

    const pubDir = join(contentRoot, "repos", "org__dual-demo");
    const reportMdPath = join(pubDir, "report.md");
    const handEdited = readFileSync(reportMdPath, "utf8") + "\n<!-- not allowed -->手改补充段落。\n";
    // Use plain safe prose without HTML comment so we specifically test sync conflict
    const safeHandEdited = readFileSync(reportMdPath, "utf8").replace(
      "该项目提供轻量级反向代理能力",
      "手工直接修改了 Markdown 的定位描述",
    );
    void handEdited;
    writeFileSync(reportMdPath, safeHandEdited);

    const blocked = rerenderPublishedContent({ contentRoot });
    expect(blocked.ok).toBe(false);
    expect(blocked.issues[0]?.kind).toBe("conflict");
    expect(readFileSync(reportMdPath, "utf8")).toContain("手工直接修改了 Markdown 的定位描述");

    const audit = checkPublishedContent(contentRoot);
    expect(audit.ok).toBe(false);
    expect(audit.issues[0]?.kind).toBe("sync");

    const forced = rerenderPublishedContent({ contentRoot, force: true });
    expect(forced.ok).toBe(true);
    expect(forced.updatedSlugs).toEqual(["org__dual-demo"]);
    expect(readFileSync(reportMdPath, "utf8")).toContain("该项目提供轻量级反向代理能力");
    expect(checkPublishedContent(contentRoot).ok).toBe(true);
  });

  it("blocks rerender if an unsafe link or leaked secret is edited into report.json", () => {
    const runDir = makeTempDir("pub-unsafe-rerender-run-");
    const contentRoot = makeTempDir("pub-unsafe-rerender-content-");
    writeDualLayerRun(runDir);
    publishRunToContent({ runDir, contentRoot });

    const pubDir = join(contentRoot, "repos", "org__dual-demo");
    const reportJsonPath = join(pubDir, "report.json");
    const originalMd = readFileSync(join(pubDir, "report.md"), "utf8");

    const reportData = JSON.parse(readFileSync(reportJsonPath, "utf8"));
    reportData.sections.positioning.markdown =
      "恶意注入了一个非白名单外链：[点此跳转](https://evil.example.com/payload)。";
    writeFileSync(reportJsonPath, JSON.stringify(reportData, null, 2) + "\n");

    const res = rerenderPublishedContent({ contentRoot });
    expect(res.ok).toBe(false);
    expect(res.issues[0]?.kind).toBe("safety");
    // Original report.md was NOT overwritten
    expect(readFileSync(join(pubDir, "report.md"), "utf8")).toBe(originalMd);
  });
});
