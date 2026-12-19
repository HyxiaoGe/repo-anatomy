import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  isValidOwnerRepo,
  ownerRepoToSlug,
  PublishedRepoMetaSchema,
  PublishedReportDataSchema,
  renderPublishedReportMarkdown,
} from "@repo-anatomy/schema";
import { sha256Hex } from "./publish.js";
import { checkMarkdownSafety, extractMermaidBlocks } from "./safety-check.js";
import { scanSources, unescapeMarkdown, type SecretFinding } from "./secret-scanner.js";

export interface RerenderOptions {
  contentRoot: string;
  /** Optional list of slugs (`fatedier__frp`) or `owner/repo` names; defaults to all repos with `report.json`. */
  targets?: string[];
  /** Overwrite `report.md` even if it was hand-edited directly outside `report.json`. */
  force?: boolean;
  /** Verify and compute changes without writing files to disk. */
  dryRun?: boolean;
  extraAllowedHosts?: string[];
}

export interface RerenderIssue {
  slug: string;
  kind: "not-found" | "legacy" | "schema" | "conflict" | "secret" | "safety";
  message: string;
  secretFindings?: SecretFinding[];
  safetyIssues?: string[];
}

export interface RerenderResult {
  ok: boolean;
  updatedSlugs: string[];
  unchangedSlugs: string[];
  skippedLegacySlugs: string[];
  issues: RerenderIssue[];
}

function normalizeTargetToSlug(target: string): string {
  const trimmed = target.trim();
  return isValidOwnerRepo(trimmed) ? ownerRepoToSlug(trimmed) : trimmed;
}

/**
 * Re-renders `report.md` deterministically from `(meta.json + report.json)` without calling any LLM.
 * Protects manual edits by checking `sha256(existing report.md) === report.json.renderedMarkdownSha256`
 * unless `force: true` is passed.
 */
export function rerenderPublishedContent(options: RerenderOptions): RerenderResult {
  const reposDir = join(resolve(options.contentRoot), "repos");
  if (!existsSync(reposDir)) {
    return {
      ok: false,
      updatedSlugs: [],
      unchangedSlugs: [],
      skippedLegacySlugs: [],
      issues: [
        {
          slug: "<root>",
          kind: "not-found",
          message: `Missing content repos directory: ${reposDir}`,
        },
      ],
    };
  }

  const requestedSlugs =
    options.targets && options.targets.length > 0
      ? options.targets.map(normalizeTargetToSlug)
      : null;

  const candidateSlugs = requestedSlugs
    ? requestedSlugs
    : readdirSync(reposDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && e.name !== ".DS_Store")
        .map((e) => e.name)
        .sort();

  const updatedSlugs: string[] = [];
  const unchangedSlugs: string[] = [];
  const skippedLegacySlugs: string[] = [];
  const issues: RerenderIssue[] = [];

  for (const slug of candidateSlugs) {
    const dir = join(reposDir, slug);
    if (!existsSync(dir)) {
      issues.push({
        slug,
        kind: "not-found",
        message: `Published repository directory not found: ${dir}`,
      });
      continue;
    }

    const metaPath = join(dir, "meta.json");
    const reportJsonPath = join(dir, "report.json");
    const reportMdPath = join(dir, "report.md");

    if (!existsSync(reportJsonPath)) {
      if (requestedSlugs) {
        issues.push({
          slug,
          kind: "legacy",
          message: `Missing report.json in ${slug} (legacy v0 report; run 'anatomy analyze' once to upgrade to v1)`,
        });
      } else {
        skippedLegacySlugs.push(slug);
      }
      continue;
    }

    if (!existsSync(metaPath)) {
      issues.push({
        slug,
        kind: "schema",
        message: `Missing meta.json in ${slug}`,
      });
      continue;
    }

    let metaRawJson: unknown;
    let reportRawJson: unknown;
    const metaText = readFileSync(metaPath, "utf8");
    const reportJsonText = readFileSync(reportJsonPath, "utf8");
    try {
      metaRawJson = JSON.parse(metaText);
      reportRawJson = JSON.parse(reportJsonText);
    } catch (err) {
      issues.push({
        slug,
        kind: "schema",
        message: `Invalid JSON in meta.json or report.json: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const metaParsed = PublishedRepoMetaSchema.safeParse(metaRawJson);
    if (!metaParsed.success) {
      issues.push({
        slug,
        kind: "schema",
        message: `meta.json schema validation failed: ${metaParsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      });
      continue;
    }

    const reportParsed = PublishedReportDataSchema.safeParse(reportRawJson);
    if (!reportParsed.success) {
      issues.push({
        slug,
        kind: "schema",
        message: `report.json schema validation failed: ${reportParsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      });
      continue;
    }

    const existingMd = existsSync(reportMdPath) ? readFileSync(reportMdPath, "utf8") : undefined;
    if (existingMd !== undefined && !options.force) {
      const currentSha = sha256Hex(existingMd);
      if (currentSha !== reportParsed.data.renderedMarkdownSha256) {
        issues.push({
          slug,
          kind: "conflict",
          message:
            "Refusing to overwrite report.md: report.md was modified directly outside report.json. Sync your edits into report.json first, or pass --force to overwrite report.md from report.json.",
        });
        continue;
      }
    }

    const nextMd = renderPublishedReportMarkdown(metaParsed.data, reportParsed.data);

    const secretFindings = scanSources([
      { name: `${slug}/report.md`, content: nextMd },
      { name: `${slug}/report.md (unescaped)`, content: unescapeMarkdown(nextMd) },
      { name: `${slug}/report.json`, content: reportJsonText },
      { name: `${slug}/meta.json`, content: metaText },
    ]);
    if (secretFindings.length > 0) {
      issues.push({
        slug,
        kind: "secret",
        message: `Detected ${secretFindings.length} potential secret(s) in re-rendered report`,
        secretFindings,
      });
      continue;
    }

    const safetyIssues = checkMarkdownSafety(nextMd, options.extraAllowedHosts ?? []);
    if (safetyIssues.length > 0) {
      issues.push({
        slug,
        kind: "safety",
        message: `Re-rendered Markdown failed safety check (${safetyIssues.length} issue(s))`,
        safetyIssues,
      });
      continue;
    }

    const nextSha = sha256Hex(nextMd);
    const nextHasMermaid = extractMermaidBlocks(nextMd).length > 0;
    const mdChanged = existingMd !== nextMd;
    const shaChanged = reportParsed.data.renderedMarkdownSha256 !== nextSha;
    const mermaidChanged = metaParsed.data.hasMermaid !== nextHasMermaid;

    if (!mdChanged && !shaChanged && !mermaidChanged) {
      unchangedSlugs.push(slug);
      continue;
    }

    if (!options.dryRun) {
      writeFileSync(reportMdPath, nextMd);
      if (shaChanged) {
        const updatedReportData = {
          ...reportParsed.data,
          renderedMarkdownSha256: nextSha,
        };
        writeFileSync(reportJsonPath, JSON.stringify(updatedReportData, null, 2) + "\n");
      }
      if (mermaidChanged) {
        const updatedMeta = {
          ...metaParsed.data,
          hasMermaid: nextHasMermaid,
        };
        writeFileSync(metaPath, JSON.stringify(updatedMeta, null, 2) + "\n");
      }
    }
    updatedSlugs.push(slug);
  }

  return {
    ok: issues.length === 0,
    updatedSlugs,
    unchangedSlugs,
    skippedLegacySlugs,
    issues,
  };
}
