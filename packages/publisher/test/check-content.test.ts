import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkPublishedContent } from "../src/check-content.js";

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

const VALID_META = {
  slug: "org__demo",
  ownerRepo: "org/demo",
  repoId: 123456,
  repoUrl: "https://github.com/org/demo",
  commitSha: "abcdef1234567890abcdef1234567890abcdef12",
  generatedAt: "2026-12-18",
  model: "google/gemini-4-hydrogen",
  promptVersion: "0.7.1",
  costUsd: 0.16,
  hasMermaid: true,
  oneLiner: "一个干净的测试导读项目。",
  primaryLanguage: "TypeScript",
  domains: ["devtools"],
  difficulty: "intermediate",
  coreEntrypoints: ["src/index.ts"],
  competitors: [],
  lang: "zh-CN",
};

function writePublishedRepo(
  contentRoot: string,
  slug: string,
  meta: unknown,
  reportMd: string,
): void {
  const dir = join(contentRoot, "repos", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  writeFileSync(join(dir, "report.md"), reportMd);
}

describe("checkPublishedContent", () => {
  it("passes on all published reports in workspace content/", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const workspaceContent = resolve(here, "../../../content");
    const res = checkPublishedContent(workspaceContent);
    expect(res.issues).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.checkedRepos).toBeGreaterThanOrEqual(21);
  });

  it("flags leaked secrets (including backslash-escaped) in published content", () => {
    const contentRoot = makeTempDir("audit-secret-");
    const escapedKey = ("AIza" + "SyD-FAKE_KEY_FOR_AUDIT_0123456789abc").replace(
      /[-_]/g,
      (c) => `\\${c}`,
    );
    writePublishedRepo(
      contentRoot,
      "org__demo",
      VALID_META,
      `# Demo\n\n### 亮点 1：${escapedKey}\n`,
    );

    const res = checkPublishedContent(contentRoot);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.kind === "secret" && i.slug === "org__demo")).toBe(true);
  });

  it("flags raw HTML and disallowed external links in published reports", () => {
    const contentRoot = makeTempDir("audit-safety-");
    writePublishedRepo(
      contentRoot,
      "org__demo",
      VALID_META,
      "# Demo\n\n<img src=x onerror=alert(1)>\n\n[bad](https://evil.example/payload)\n",
    );

    const res = checkPublishedContent(contentRoot);
    expect(res.ok).toBe(false);
    const safety = res.issues.find((i) => i.kind === "safety");
    expect(safety?.safetyIssues?.length).toBe(2);
  });

  it("flags mismatched directory slugs, invalid meta.json, and missing files", () => {
    const contentRoot = makeTempDir("audit-meta-");
    writePublishedRepo(contentRoot, "wrong__slug", VALID_META, "# Demo\n");
    mkdirSync(join(contentRoot, "repos", "incomplete__repo"), { recursive: true });
    writeFileSync(join(contentRoot, "repos", "incomplete__repo", "meta.json"), "{}\n");

    const res = checkPublishedContent(contentRoot);
    expect(res.ok).toBe(false);
    expect(res.issues.map((i) => `${i.slug}:${i.kind}`).sort()).toEqual([
      "incomplete__repo:structure",
      "wrong__slug:meta",
    ]);
  });
});
