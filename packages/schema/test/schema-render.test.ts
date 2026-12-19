import assert from "node:assert/strict";
import { posix } from "node:path";
import { describe, it } from "node:test";
import {
  extractVerifiedRangesFromSections,
  normalizeRepoRelPath,
  PATCHABLE_SECTION_IDS,
  PublishedReportDataSchema,
} from "../dist/index.js";

describe("@repo-anatomy/schema", () => {
  it("normalizes repository paths identically to node:path posix.normalize", () => {
    const samples = [
      "src/index.ts",
      "./src//utils/./a.ts",
      "packages/core/../site/index.ts",
      "a\\b\\c.go",
      "../outside.txt",
      ".",
      "",
      "./",
      "/abs/path//file.rs",
      "app/(auth)/[id]/page.tsx",
    ];
    for (const sample of samples) {
      const expected = posix.normalize(sample.replace(/\\/g, "/")).replace(/^(\.\/)+/, "");
      assert.equal(normalizeRepoRelPath(sample), expected, `mismatch for "${sample}"`);
    }
  });

  it("exposes all patchable section IDs and extracts verified citation ranges", () => {
    assert.ok(PATCHABLE_SECTION_IDS.includes("meta"));
    assert.ok(PATCHABLE_SECTION_IDS.includes("verdicts"));
    assert.ok(PATCHABLE_SECTION_IDS.includes("gems"));

    const parsed = PublishedReportDataSchema.parse({
      schemaVersion: 1,
      renderedMarkdownSha256: "a".repeat(64),
      readStats: { files: 3, lines: 120 },
      sections: {
        positioning: { markdown: "这是一个用于测试结构化报告 Schema 的示例说明段落。" },
        quickStart: {
          description: "一行命令即可启动本地测试服务。",
          lang: "toml",
          source: { path: "./conf/demo.toml", startLine: 1, endLine: 5, symbol: "bindPort" },
          extractedCode: "bindPort = 7000",
        },
        howItWorks: {
          markdown: "核心数据流如下：\n\n```mermaid\nflowchart LR\n  A --> B\n```",
        },
        verdicts: {
          strengths: [
            {
              text: "连接切换具备锁外等待门控保护，避免重连风暴期间阻塞全局表。",
              basis: "source",
              evidence: [{ path: "src/ctrl.go", startLine: 10, endLine: 25, symbol: "Add" }],
              relatedTourStep: 1,
            },
            {
              text: "单端口多路复用在配置端口相同时自动启用首字节协议嗅探。",
              basis: "source",
              evidence: [{ path: "src/svc.go", startLine: 40, endLine: 60, symbol: "NewMux" }],
            },
          ],
          limits: [
            {
              text: "对称型 NAT 场景下点对点打洞无法直接穿透，需退回中继转发。",
              basis: "source",
              evidence: [{ path: "src/nat.go", startLine: 5, endLine: 18, symbol: "MakeHole" }],
            },
            {
              text: "在高丢包跨洋链路上单连接多路复用容易受底层 TCP 队头阻塞影响。",
              basis: "general",
            },
          ],
        },
        comparison: { markdown: "与同类项目相比，定位更偏向自托管反向代理场景。" },
        architecture: {
          markdown: "详见 [[src/arch.go#L12-L30]] 的入口装配逻辑。\n\n```mermaid\nflowchart TD\n  S --> C\n```",
        },
        tour: [
          {
            title: "服务端启动入口",
            summary: "初始化监听器并挂载路由分发器，参见 [[src/main.go#L8]]。",
            evidence: [{ path: "src/main.go", startLine: 1, endLine: 15, symbol: "main" }],
          },
          {
            title: "控制连接注册",
            summary: "完成客户端握手身份校验并将会话上下文安全登记至全局管理器。",
            evidence: [{ path: "src/ctrl.go", startLine: 10, endLine: 25, symbol: "Add" }],
          },
        ],
        gems: [
          {
            title: "无锁热路径读取",
            summary: "通过原子指针快照机制显著降低读多写少高并发场景下的锁竞争开销。",
            evidence: [{ path: "src/snap.go", startLine: 1, endLine: 20, symbol: "Load" }],
          },
          {
            title: "优雅交接门控",
            summary: "在旧连接未彻底退出清理前阻塞新连接接管同一会话槽位以防状态串扰。",
            evidence: [{ path: "src/ctrl.go", startLine: 10, endLine: 25, symbol: "Add" }],
          },
          {
            title: "端口池延迟回收",
            summary: "客户端短暂断线后保留动态分配端口租约以便快速闪断重连恢复原端口。",
            evidence: [{ path: "src/port.go", startLine: 30, endLine: 50, symbol: "Release" }],
          },
        ],
      },
    });

    const ranges = extractVerifiedRangesFromSections(parsed.sections);
    assert.ok(ranges.some((r) => r.path === "conf/demo.toml" && r.startLine === 1 && r.endLine === 5));
    assert.ok(ranges.some((r) => r.path === "src/arch.go" && r.startLine === 12 && r.endLine === 30));
    assert.ok(ranges.some((r) => r.path === "src/main.go" && r.startLine === 8 && r.endLine === 8));
  });
});
