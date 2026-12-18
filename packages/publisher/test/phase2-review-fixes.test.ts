import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PublishedRepoMetaSchema } from "@repo-anatomy/schema";
import { afterEach, describe, expect, it } from "vitest";
import type { PrCreatorArgs } from "../src/git-pr.js";
import { invocationDir } from "../src/paths.js";
import { publishRunToContent } from "../src/publish.js";
import { unescapeMarkdown } from "../src/secret-scanner.js";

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

const SHA = "abcdef1234567890abcdef1234567890abcdef12";
const META = {
  oneLiner: "一个用于测试发布门禁的极简示例项目。",
  primaryLanguage: "TypeScript",
  domains: ["devtools"],
  difficulty: "beginner",
  coreEntrypoints: ["src/index.ts"],
  competitors: [],
  lang: "zh-CN",
};

function writeRun(
  reportMd: string,
  overrides: {
    ownerRepo?: string | null;
    allowedHosts?: unknown;
    draft?: object;
    repoId?: number | null;
    analyzedAt?: string | null;
  } = {},
): string {
  const runDir = makeTempDir("pub-run-");
  const ownerRepo = overrides.ownerRepo === null ? undefined : (overrides.ownerRepo ?? "org/demo");
  writeFileSync(
    join(runDir, "draft.json"),
    JSON.stringify({
      ownerRepo,
      repoId: overrides.repoId === null ? undefined : (overrides.repoId ?? 123456789),
      analyzedAt: overrides.analyzedAt === null ? undefined : (overrides.analyzedAt ?? "2026-12-17T16:14:07.280Z"),
      allowedHosts: overrides.allowedHosts,
      commitSha: SHA,
      model: "google/gemini-4-hydrogen",
      promptVersion: "0.5.0",
      usage: { totalCostUsd: 0.17 },
      draft: { finalized: true, meta: META, ...overrides.draft },
    }),
  );
  writeFileSync(join(runDir, "report.md"), reportMd);
  return runDir;
}

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

/** A bare "origin" plus a developer clone with an unpushed commit and a staged file. */
function createRepoWithRemote(): { remote: string; dev: string; baseSha: string } {
  const remote = join(makeTempDir("pub-remote-"), "origin.git");
  git(tmpdir(), ["init", "--bare", "-b", "main", remote]);
  const dev = join(makeTempDir("pub-dev-"), "dev");
  git(tmpdir(), ["clone", "-q", remote, dev]);
  git(dev, ["config", "user.name", "Test"]);
  git(dev, ["config", "user.email", "test@example.com"]);
  git(dev, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  writeFileSync(join(dev, "README.md"), "# content repo\n");
  git(dev, ["add", "README.md"]);
  git(dev, ["commit", "-q", "-m", "init"]);
  git(dev, ["push", "-q", "-u", "origin", "main"]);
  const baseSha = git(dev, ["rev-parse", "HEAD"]);

  writeFileSync(join(dev, "code.ts"), "export const unpushed = true;\n");
  git(dev, ["add", "code.ts"]);
  git(dev, ["commit", "-q", "-m", "local work, not pushed"]);
  writeFileSync(join(dev, "staged.txt"), "staged but not committed\n");
  git(dev, ["add", "staged.txt"]);
  return { remote, dev, baseSha };
}

const CLEAN_REPORT = "# demo 源码导读\n\n详见 [GitHub](https://github.com/org/demo)。\n";

describe("secret scan sees through markdown escaping", () => {
  it("quarantines a key that the renderer escaped inside a gem title", () => {
    const fakeKey = "AIza" + "SyD-FAKE_KEY_FOR_TEST_0123456789abc";
    const escapedTitle = fakeKey.replace(/[-_]/g, (c) => `\\${c}`);
    const runDir = writeRun(`# demo\n\n### 亮点 1：配置 ${escapedTitle}\n`, {
      draft: { gems: [{ title: `配置 ${fakeKey}`, summary: "x", evidence: [] }] },
    });
    const contentRoot = makeTempDir("pub-content-");

    const res = publishRunToContent({ runDir, contentRoot });
    expect(res.quarantined).toBe(true);
    expect(res.secretFindings?.map((f) => f.source)).toEqual(
      expect.arrayContaining(["report.md (unescaped)"]),
    );
    expect(existsSync(join(contentRoot, "repos", "org__demo"))).toBe(false);
  });

  it("also scans model-written fields that never reach report.md verbatim", () => {
    const fakePat = "github_" + "pat_11FAKEFAKE_0123456789abcdefghijklmnopqrstuvwxyz";
    const runDir = writeRun(CLEAN_REPORT, { draft: { tour: [{ title: fakePat }] } });
    const res = publishRunToContent({ runDir, contentRoot: makeTempDir("pub-content-") });
    expect(res.quarantined).toBe(true);
    expect(res.secretFindings?.[0].source).toBe("draft.json");
  });

  it("unescapes CommonMark backslash escapes only", () => {
    expect(unescapeMarkdown("AIza\\-x\\_y \\\\ \\a")).toBe("AIza-x_y \\ \\a");
  });
});

describe("what can be published", () => {
  it("refuses local-repo runs that have no GitHub owner/repo", () => {
    const res = publishRunToContent({
      runDir: writeRun(CLEAN_REPORT, { ownerRepo: null }),
      contentRoot: makeTempDir("pub-content-"),
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("only GitHub repositories");
  });

  it("honors the hosts the analyzer allowed and ignores malformed ones", () => {
    const report = "# demo\n\n[文档](https://hono.dev/docs)\n";
    const withHost = publishRunToContent({
      runDir: writeRun(report, { allowedHosts: ["hono.dev", "evil.com/x", 42] }),
      contentRoot: makeTempDir("pub-content-"),
    });
    expect(withHost.ok).toBe(true);

    const withoutHost = publishRunToContent({
      runDir: writeRun(report),
      contentRoot: makeTempDir("pub-content-"),
    });
    expect(withoutHost.safetyIssues?.join("\n")).toContain("hono.dev");

    const malformedOnly = publishRunToContent({
      runDir: writeRun("# demo\n\n[x](https://evil.com/x)\n", { allowedHosts: ["evil.com/x"] }),
      contentRoot: makeTempDir("pub-content-"),
    });
    expect(malformedOnly.ok).toBe(false);
  });

  it("rejects unsafe repoUrl values and slugs that do not match ownerRepo", () => {
    const valid = {
      ...META,
      slug: "org__demo",
      ownerRepo: "org/demo",
      repoId: 123456789,
      repoUrl: "https://github.com/org/demo",
      commitSha: SHA,
      generatedAt: "2026-12-18",
      model: "m",
      promptVersion: "0.5.0",
      costUsd: 0,
    };
    expect(PublishedRepoMetaSchema.safeParse(valid).success).toBe(true);
    for (const repoUrl of ["javascript:alert(1)", "data:text/html,x", "https://evil.com/org/demo", "https://github.com/other/repo"]) {
      expect(PublishedRepoMetaSchema.safeParse({ ...valid, repoUrl }).success).toBe(false);
    }
    for (const slug of ["..", "org__other", "org/demo"]) {
      expect(PublishedRepoMetaSchema.safeParse({ ...valid, slug }).success).toBe(false);
    }
  });

  it("refuses runs without GitHub's repo id or a valid analysis time", () => {
    const cases = [{ repoId: null }, { repoId: 0 }, { analyzedAt: null }, { analyzedAt: "not a date" }];
    for (const overrides of cases) {
      const res = publishRunToContent({
        runDir: writeRun(CLEAN_REPORT, overrides),
        contentRoot: makeTempDir("pub-content-"),
      });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/repoId|analyzedAt/);
    }
  });

  it("dates the report by when it was analyzed, not when it was published", () => {
    const res = publishRunToContent({
      runDir: writeRun(CLEAN_REPORT, { analyzedAt: "2026-12-17T23:59:00.000Z" }),
      contentRoot: makeTempDir("pub-content-"),
      now: new Date("2027-01-05T08:00:00Z"),
    });
    expect(res.ok).toBe(true);
    expect(res.meta).toMatchObject({ generatedAt: "2026-12-17", repoId: 123456789 });
  });

  it("rejects runs whose meta uses made-up domain tags", () => {
    const res = publishRunToContent({
      runDir: writeRun(CLEAN_REPORT, { draft: { meta: { ...META, domains: ["dev-tools"] } } }),
      contentRoot: makeTempDir("pub-content-"),
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("domains");
  });
});

describe("--create-pr works in an isolated worktree", () => {
  it("branches from origin/main, commits only the report, and leaves the developer checkout alone", () => {
    const { remote, dev, baseSha } = createRepoWithRemote();
    const prCalls: PrCreatorArgs[] = [];

    const res = publishRunToContent({
      runDir: writeRun(CLEAN_REPORT),
      contentRoot: join(dev, "content"),
      createPr: true,
      repoRoot: dev,
      now: new Date("2026-12-18T01:02:03Z"),
      prCreator: (args) => {
        prCalls.push(args);
        return { ok: true, url: "https://github.com/org/content/pull/1" };
      },
    });

    expect(res.ok).toBe(true);
    expect(res.branch).toBe("content/org__demo-20261218-010203");
    expect(res.prUrl).toBe("https://github.com/org/content/pull/1");
    expect(prCalls[0]).toMatchObject({ base: "main", branch: res.branch, title: "content: 添加 org/demo 源码导读" });

    // The pushed branch is origin/main plus exactly one commit with the two content files.
    const branch = res.branch as string;
    expect(git(remote, ["rev-parse", `${branch}~1`])).toBe(baseSha);
    expect(git(remote, ["show", "--name-only", "--format=", branch]).split("\n").sort()).toEqual([
      "content/repos/org__demo/meta.json",
      "content/repos/org__demo/report.md",
    ]);
    expect(git(remote, ["show", `${branch}:content/repos/org__demo/report.md`])).toBe(CLEAN_REPORT.trim());

    // Developer checkout: same branch, staged file still staged, nothing written, no extra worktree.
    expect(git(dev, ["branch", "--show-current"])).toBe("main");
    expect(git(dev, ["diff", "--cached", "--name-only"])).toBe("staged.txt");
    expect(existsSync(join(dev, "content"))).toBe(false);
    expect(git(dev, ["worktree", "list"]).split("\n")).toHaveLength(1);
    expect(readFileSync(join(dev, "code.ts"), "utf8")).toContain("unpushed");
    // The pushed branch lives on the remote only; no local content/* branch piles up.
    expect(git(dev, ["branch", "--list", "content/*"])).toBe("");
  });

  it("cleans up the worktree and the unpushed branch when it fails before pushing", () => {
    const { dev } = createRepoWithRemote();
    const res = publishRunToContent({
      runDir: writeRun(CLEAN_REPORT),
      contentRoot: join(dev, "content"),
      createPr: true,
      repoRoot: dev,
      baseBranch: "does-not-exist",
      prCreator: () => ({ ok: true, url: "unused" }),
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("git fetch origin does-not-exist failed");
    expect(git(dev, ["worktree", "list"]).split("\n")).toHaveLength(1);
    expect(git(dev, ["branch", "--list", "content/*"])).toBe("");
  });
});

describe("CLI paths", () => {
  it("resolves relative paths against the directory pnpm was invoked from", () => {
    expect(invocationDir({ INIT_CWD: "/repo" }, "/repo/packages/publisher")).toBe("/repo");
    expect(invocationDir({}, "/repo/packages/publisher")).toBe("/repo/packages/publisher");
  });
});
