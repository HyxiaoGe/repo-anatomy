import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { publishRunToContent } from "../src/publish.js";
import { scanForSecrets } from "../src/secret-scanner.js";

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

function writeSampleRun(runDir: string, reportMd: string): void {
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, "draft.json"),
    JSON.stringify({
      ownerRepo: "org/demo",
      repoId: 123456789,
      analyzedAt: "2026-12-17T16:14:07.280Z",
      commitSha: "abcdef1234567890abcdef1234567890abcdef12",
      model: "google/gemini-4-hydrogen",
      promptVersion: "0.5.0",
      usage: { totalCostUsd: 0.42 },
      draft: {
        finalized: true,
        meta: {
          oneLiner: "一个用于测试发布门禁的极简示例项目。",
          primaryLanguage: "TypeScript",
          domains: ["devtools"],
          difficulty: "beginner",
          coreEntrypoints: ["src/index.ts"],
          competitors: [],
          lang: "zh-CN",
        },
      },
    }),
  );
  writeFileSync(join(runDir, "report.md"), reportMd);
}

describe("packages/publisher", () => {
  it("quarantines reports containing leaked API keys or tokens", () => {
    const runDir = makeTempDir("pub-secret-");
    const contentRoot = makeTempDir("pub-content-");
    writeSampleRun(
      runDir,
      "# Demo\n\nLeaked key: AIza" + "SyD1234567890abcdefghijklmnopqrstuvwx\n",
    );

    const res = publishRunToContent({ runDir, contentRoot });
    expect(res.ok).toBe(false);
    expect(res.quarantined).toBe(true);
    expect(res.secretFindings?.length).toBeGreaterThan(0);
    expect(existsSync(join(contentRoot, "repos", "org__demo"))).toBe(false);
  });

  it("rejects reports with raw HTML or disallowed external links", () => {
    const runDir = makeTempDir("pub-safety-");
    const contentRoot = makeTempDir("pub-content-");
    writeSampleRun(
      runDir,
      "# Demo\n\n<script>alert(1)</script>\n\n[phish](https://evil.example.com)\n",
    );

    const res = publishRunToContent({ runDir, contentRoot });
    expect(res.ok).toBe(false);
    expect(res.safetyIssues?.length).toBe(2);
  });

  it("publishes clean finalized runs with validated meta.json and report.md", () => {
    const runDir = makeTempDir("pub-ok-");
    const contentRoot = makeTempDir("pub-content-");
    const cleanMd = [
      "# demo 源码导读",
      "",
      "```mermaid",
      "flowchart TD",
      '  A["Start"] --> B["End"]',
      "```",
      "",
      "详见 [GitHub](https://github.com/org/demo)。",
    ].join("\n");
    writeSampleRun(runDir, cleanMd);

    const res = publishRunToContent({ runDir, contentRoot });
    expect(res.ok).toBe(true);
    expect(res.meta?.slug).toBe("org__demo");
    expect(res.meta?.hasMermaid).toBe(true);
    expect(existsSync(join(contentRoot, "repos", "org__demo", "meta.json"))).toBe(true);
    expect(readFileSync(join(contentRoot, "repos", "org__demo", "report.md"), "utf8")).toBe(
      cleanMd,
    );
  });

  it("detects GitHub PAT and private keys in scanForSecrets", () => {
    const findings = scanForSecrets(
      "token=gh" + "p_1234567890abcdefghij1234567890\n-----BEGIN RSA " + "PRIVATE KEY-----",
    );
    expect(findings.map((f) => f.rule)).toEqual([
      "github-classic-token",
      "private-key-block",
    ]);
  });

  it("detects tilde-fenced Mermaid for hasMermaid and blocks Mermaid click/init directives", () => {
    const tildeDir = makeTempDir("pub-tilde-mermaid-");
    const contentRoot = makeTempDir("pub-content-");
    writeSampleRun(
      tildeDir,
      "# demo 源码导读\n\n~~~mermaid\nflowchart TD\n  A --> B\n~~~\n",
    );
    const ok = publishRunToContent({ runDir: tildeDir, contentRoot });
    expect(ok.ok).toBe(true);
    expect(ok.meta?.hasMermaid).toBe(true);

    const evilDir = makeTempDir("pub-evil-mermaid-");
    writeSampleRun(
      evilDir,
      '# demo 源码导读\n\n~~~mermaid\nflowchart TD\n  A --> B\n  click A href "https://evil.example" _blank\n~~~\n',
    );
    const blocked = publishRunToContent({ runDir: evilDir, contentRoot: makeTempDir("pub-c2-") });
    expect(blocked.ok).toBe(false);
    expect(blocked.safetyIssues?.join("\n")).toContain("Unsafe Mermaid directive");
  });

  it("rejects http: links and Markdown images even when pointing to github.com", () => {
    const httpDir = makeTempDir("pub-http-");
    writeSampleRun(httpDir, "# demo\n\n[plain](http://github.com/org/demo)\n");
    const httpRes = publishRunToContent({ runDir: httpDir, contentRoot: makeTempDir("pub-c3-") });
    expect(httpRes.ok).toBe(false);
    expect(httpRes.safetyIssues?.join("\n")).toContain("http:");

    const imgDir = makeTempDir("pub-img-");
    writeSampleRun(imgDir, "# demo\n\n![pixel](https://github.com/org/demo/raw/main/a.png)\n");
    const imgRes = publishRunToContent({ runDir: imgDir, contentRoot: makeTempDir("pub-c4-") });
    expect(imgRes.ok).toBe(false);
    expect(imgRes.safetyIssues?.join("\n")).toContain("Markdown images disallowed");
  });
});
