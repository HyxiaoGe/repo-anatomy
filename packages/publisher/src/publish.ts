import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  computeReadStats,
  isValidOwnerRepo,
  ownerRepoToSlug,
  PublishedRepoMetaSchema,
  PublishedReportDataSchema,
  SECTION_IDS,
  type PublishedRepoMeta,
  type PublishedReportData,
  type ReadRangeLike,
  type ReadStats,
  type ReportDraft,
} from "@repo-anatomy/schema";
import { createContentPr, type PrCreatorArgs, type PrCreatorResult } from "./git-pr.js";
import { checkMarkdownSafety, extractMermaidBlocks } from "./safety-check.js";
import { scanSources, unescapeMarkdown, type SecretFinding } from "./secret-scanner.js";

export function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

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
  readRanges?: ReadRangeLike[];
  readStats?: ReadStats;
  draft: Partial<ReportDraft> & {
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
  reportData?: PublishedReportData;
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

function buildStructuredReportData(
  runData: RunDraftFile,
  reportMd: string,
): { ok: true; data?: PublishedReportData } | { ok: false; error: string } {
  const hasAnySection = SECTION_IDS.some((id) => runData.draft[id] !== undefined);
  if (!hasAnySection) {
    return { ok: true, data: undefined };
  }

  const computedStats =
    runData.readStats ??
    (runData.readRanges && runData.readRanges.length > 0
      ? computeReadStats(runData.readRanges)
      : undefined);

  const candidate = {
    schemaVersion: 1 as const,
    renderedMarkdownSha256: sha256Hex(reportMd),
    ...(computedStats && computedStats.files > 0 ? { readStats: computedStats } : {}),
    sections: {
      positioning: runData.draft.positioning,
      ...(runData.draft.quickStart ? { quickStart: runData.draft.quickStart } : {}),
      howItWorks: runData.draft.howItWorks,
      verdicts: runData.draft.verdicts,
      comparison: runData.draft.comparison,
      ...(runData.draft.health ? { health: runData.draft.health } : {}),
      architecture: runData.draft.architecture,
      tour: runData.draft.tour,
      gems: runData.draft.gems,
    },
  };

  const parsed = PublishedReportDataSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      error: `report.json validation failed: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    };
  }
  return { ok: true, data: parsed.data };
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

  const structuredRes = buildStructuredReportData(runData, reportMd);
  if (!structuredRes.ok) {
    return { ok: false, error: structuredRes.error };
  }

  const meta = parsed.data;
  const reportData = structuredRes.data;
  const metaJson = JSON.stringify(meta, null, 2) + "\n";
  const reportJson = reportData ? JSON.stringify(reportData, null, 2) + "\n" : undefined;

  if (options.createPr) {
    if (!options.repoRoot) {
      return { ok: false, error: "createPr requires repoRoot (the git repository holding content/)" };
    }
    const files: Record<string, string> = {
      [`content/repos/${slug}/meta.json`]: metaJson,
      [`content/repos/${slug}/report.md`]: reportMd,
      ...(reportJson ? { [`content/repos/${slug}/report.json`]: reportJson } : {}),
    };
    const pr = createContentPr({
      repoRoot: options.repoRoot,
      remote: options.remote ?? "origin",
      baseBranch: options.baseBranch ?? "main",
      slug,
      files,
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
    if (!pr.ok) return { ok: false, meta, reportData, branch: pr.branch, error: pr.error };
    return { ok: true, meta, reportData, branch: pr.branch, prUrl: pr.prUrl };
  }

  const publishedDir = join(resolve(options.contentRoot), "repos", slug);
  mkdirSync(publishedDir, { recursive: true });
  writeFileSync(join(publishedDir, "meta.json"), metaJson);
  writeFileSync(join(publishedDir, "report.md"), reportMd);
  if (reportJson) {
    writeFileSync(join(publishedDir, "report.json"), reportJson);
  }
  return { ok: true, publishedDir, meta, reportData };
}
