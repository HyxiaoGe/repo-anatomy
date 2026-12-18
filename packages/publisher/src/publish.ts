import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  isValidOwnerRepo,
  ownerRepoToSlug,
  PublishedRepoMetaSchema,
  type PublishedRepoMeta,
  type RepoMeta,
} from "@repo-anatomy/schema";
import { createContentPr, type PrCreatorArgs, type PrCreatorResult } from "./git-pr.js";
import { checkMarkdownSafety, extractMermaidBlocks } from "./safety-check.js";
import { scanSources, unescapeMarkdown, type SecretFinding } from "./secret-scanner.js";

export interface RunDraftFile {
  ownerRepo?: string;
  /** GitHub's numeric repository id, recorded by the analyzer from the GitHub API. */
  repoId?: number;
  /** ISO timestamp of the analysis run; the report's generatedAt is its UTC date. */
  analyzedAt?: string;
  commitSha: string;
  model: string;
  promptVersion: string;
  /** Extra link hosts the analyzer allowed during validation (e.g. the project homepage). */
  allowedHosts?: string[];
  usage?: { totalCostUsd?: number };
  draft: {
    meta?: RepoMeta;
    finalized: boolean;
  };
}

export interface PublishOptions {
  runDir: string;
  /** content/ directory that receives the report when no pull request is requested. */
  contentRoot: string;
  extraAllowedHosts?: string[];
  createPr?: boolean;
  /** Git repository holding content/ (required with createPr). Its checkout is never modified. */
  repoRoot?: string;
  remote?: string;
  baseBranch?: string;
  prCreator?: (args: PrCreatorArgs) => PrCreatorResult;
  /** Clock for the PR branch name (tests). The report date comes from the run, not from this. */
  now?: Date;
}

export interface PublishResult {
  ok: boolean;
  quarantined?: boolean;
  secretFindings?: SecretFinding[];
  safetyIssues?: string[];
  publishedDir?: string;
  meta?: PublishedRepoMeta;
  prUrl?: string;
  branch?: string;
  error?: string;
}

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Hostnames recorded by the analyzer, kept only if they look like real hostnames. */
function recordedHosts(hosts: unknown): string[] {
  if (!Array.isArray(hosts)) return [];
  return hosts
    .filter((h): h is string => typeof h === "string")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => HOSTNAME.test(h));
}

export function publishRunToContent(options: PublishOptions): PublishResult {
  const runDir = resolve(options.runDir);
  const draftPath = join(runDir, "draft.json");
  const reportPath = join(runDir, "report.md");

  if (!existsSync(draftPath) || !existsSync(reportPath)) {
    return { ok: false, error: `Missing draft.json or report.md in ${runDir}` };
  }

  const runData = JSON.parse(readFileSync(draftPath, "utf8")) as RunDraftFile;
  if (!runData.draft?.finalized || !runData.draft?.meta) {
    return { ok: false, error: "Refusing to publish: draft is not finalized or missing meta." };
  }
  if (!runData.ownerRepo || !isValidOwnerRepo(runData.ownerRepo)) {
    return {
      ok: false,
      error:
        "Refusing to publish: only GitHub repositories (owner/repo) can be published; local-repo runs have no verifiable source links.",
    };
  }

  if (!Number.isInteger(runData.repoId) || (runData.repoId ?? 0) <= 0) {
    return {
      ok: false,
      error:
        "Refusing to publish: the run has no GitHub repoId (GitHub metadata was unavailable during analysis). Re-run the analysis with GITHUB_TOKEN set.",
    };
  }
  const analyzedAt = runData.analyzedAt ? new Date(runData.analyzedAt) : undefined;
  if (!analyzedAt || Number.isNaN(analyzedAt.getTime())) {
    return {
      ok: false,
      error: "Refusing to publish: the run has no valid analyzedAt. Re-run the analysis with the current analyzer.",
    };
  }

  const reportMd = readFileSync(reportPath, "utf8");

  // Gate 1: secret scan, quarantine on any hit. Besides report.md as written, scan it with markdown
  // escapes removed (the renderer escapes punctuation in titles) and the raw model-written draft.
  const secretFindings = scanSources([
    { name: "report.md", content: reportMd },
    { name: "report.md (unescaped)", content: unescapeMarkdown(reportMd) },
    { name: "draft.json", content: JSON.stringify(runData.draft) },
  ]);
  if (secretFindings.length > 0) {
    return {
      ok: false,
      quarantined: true,
      secretFindings,
      error: `Quarantined: detected ${secretFindings.length} potential secret(s)`,
    };
  }

  // Gate 2: independent AST-based Markdown safety recheck with the hosts the analyzer allowed.
  const allowedHosts = [...recordedHosts(runData.allowedHosts), ...(options.extraAllowedHosts ?? [])];
  const safetyIssues = checkMarkdownSafety(reportMd, allowedHosts);
  if (safetyIssues.length > 0) {
    return {
      ok: false,
      safetyIssues,
      error: `Output safety recheck failed (${safetyIssues.length} issue(s))`,
    };
  }

  const slug = ownerRepoToSlug(runData.ownerRepo);
  const hasMermaid = extractMermaidBlocks(reportMd).length > 0;
  const parsed = PublishedRepoMetaSchema.safeParse({
    ...runData.draft.meta,
    slug,
    ownerRepo: runData.ownerRepo,
    repoId: runData.repoId,
    repoUrl: `https://github.com/${runData.ownerRepo}`,
    commitSha: runData.commitSha,
    generatedAt: analyzedAt.toISOString().slice(0, 10),
    model: runData.model,
    promptVersion: runData.promptVersion,
    costUsd: Number((runData.usage?.totalCostUsd ?? 0).toFixed(4)),
    hasMermaid,
  });
  if (!parsed.success) {
    return {
      ok: false,
      error: `meta.json validation failed: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    };
  }
  const meta = parsed.data;
  const metaJson = JSON.stringify(meta, null, 2) + "\n";

  if (options.createPr) {
    if (!options.repoRoot) {
      return { ok: false, error: "createPr requires repoRoot (the git repository holding content/)" };
    }
    const pr = createContentPr({
      repoRoot: options.repoRoot,
      remote: options.remote ?? "origin",
      baseBranch: options.baseBranch ?? "main",
      slug,
      files: {
        [`content/repos/${slug}/meta.json`]: metaJson,
        [`content/repos/${slug}/report.md`]: reportMd,
      },
      commitMessage: `content: 添加 ${meta.ownerRepo} 源码导读`,
      title: `content: 添加 ${meta.ownerRepo} 源码导读`,
      body: [
        "自动生成的源码导读报告：",
        `- 仓库：${meta.ownerRepo}`,
        `- Commit：\`${meta.commitSha.slice(0, 7)}\``,
        `- 模型：\`${meta.model}\``,
        `- 预估花费：$${meta.costUsd}`,
      ].join("\n"),
      prCreator: options.prCreator,
      now: options.now,
    });
    if (!pr.ok) return { ok: false, meta, branch: pr.branch, error: pr.error };
    return { ok: true, meta, branch: pr.branch, prUrl: pr.prUrl };
  }

  const publishedDir = join(resolve(options.contentRoot), "repos", slug);
  mkdirSync(publishedDir, { recursive: true });
  writeFileSync(join(publishedDir, "meta.json"), metaJson);
  writeFileSync(join(publishedDir, "report.md"), reportMd);
  return { ok: true, publishedDir, meta };
}
