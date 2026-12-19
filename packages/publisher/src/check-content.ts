import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  PublishedRepoMetaSchema,
  PublishedReportDataSchema,
  renderPublishedReportMarkdown,
} from "@repo-anatomy/schema";
import { sha256Hex } from "./publish.js";
import { checkMarkdownSafety } from "./safety-check.js";
import { scanSources, unescapeMarkdown, type SecretFinding } from "./secret-scanner.js";

export interface ContentRepoIssue {
  slug: string;
  kind: "structure" | "meta" | "report" | "sync" | "secret" | "safety";
  message: string;
  secretFindings?: SecretFinding[];
  safetyIssues?: string[];
}

export interface ContentAuditResult {
  ok: boolean;
  checkedRepos: number;
  issues: ContentRepoIssue[];
}

function isDualLayerPromptVersion(promptVersion: string): boolean {
  const major = Number.parseInt(promptVersion.split(".")[0] ?? "0", 10);
  return Number.isFinite(major) && major >= 1;
}

/**
 * Re-validates every published report under `<contentRoot>/repos/<slug>/`:
 * 1. Directory structure (`meta.json` + `report.md`, plus `report.json` on v1+ dual-layer reports)
 * 2. `PublishedRepoMetaSchema` and directory-name === `meta.slug`
 * 3. `PublishedReportDataSchema` and lossless sync between `(meta.json + report.json)` and `report.md`
 * 4. Secret scan across `report.md`, unescaped `report.md`, `meta.json`, and `report.json`
 * 5. AST-based Markdown safety check (`checkMarkdownSafety`)
 */
export function checkPublishedContent(
  contentRoot: string,
  extraAllowedHosts: string[] = [],
): ContentAuditResult {
  const reposDir = join(resolve(contentRoot), "repos");
  if (!existsSync(reposDir)) {
    return {
      ok: false,
      checkedRepos: 0,
      issues: [
        {
          slug: "<root>",
          kind: "structure",
          message: `Missing content repos directory: ${reposDir}`,
        },
      ],
    };
  }

  const entries = readdirSync(reposDir, { withFileTypes: true }).filter(
    (entry) => entry.name !== ".DS_Store",
  );
  const issues: ContentRepoIssue[] = [];
  let checkedRepos = 0;

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      issues.push({
        slug: entry.name,
        kind: "structure",
        message: `Unexpected non-directory entry under content/repos: ${entry.name}`,
      });
      continue;
    }

    const slug = entry.name;
    checkedRepos += 1;
    const dir = join(reposDir, slug);
    const metaPath = join(dir, "meta.json");
    const reportPath = join(dir, "report.md");
    const reportJsonPath = join(dir, "report.json");

    if (!existsSync(metaPath) || !existsSync(reportPath)) {
      issues.push({
        slug,
        kind: "structure",
        message: `Missing required ${!existsSync(metaPath) ? "meta.json" : "report.md"}`,
      });
      continue;
    }

    const metaRaw = readFileSync(metaPath, "utf8");
    const reportMd = readFileSync(reportPath, "utf8");
    const hasReportJson = existsSync(reportJsonPath);
    const reportJsonRaw = hasReportJson ? readFileSync(reportJsonPath, "utf8") : undefined;

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(metaRaw);
    } catch (err) {
      issues.push({
        slug,
        kind: "meta",
        message: `Invalid JSON in meta.json: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const metaParsed = PublishedRepoMetaSchema.safeParse(parsedJson);
    if (!metaParsed.success) {
      const detail = metaParsed.error.issues
        .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("; ");
      issues.push({
        slug,
        kind: "meta",
        message: `meta.json schema validation failed: ${detail}`,
      });
    } else if (metaParsed.data.slug !== slug) {
      issues.push({
        slug,
        kind: "meta",
        message: `Directory slug "${slug}" does not match meta.slug "${metaParsed.data.slug}"`,
      });
    }

    if (metaParsed.success && isDualLayerPromptVersion(metaParsed.data.promptVersion) && !hasReportJson) {
      issues.push({
        slug,
        kind: "structure",
        message: `Missing required report.json for v1+ dual-layer report (promptVersion=${metaParsed.data.promptVersion})`,
      });
    }

    if (hasReportJson && reportJsonRaw !== undefined) {
      let parsedReportJson: unknown;
      try {
        parsedReportJson = JSON.parse(reportJsonRaw);
      } catch (err) {
        issues.push({
          slug,
          kind: "report",
          message: `Invalid JSON in report.json: ${err instanceof Error ? err.message : String(err)}`,
        });
      }

      if (parsedReportJson !== undefined) {
        const reportParsed = PublishedReportDataSchema.safeParse(parsedReportJson);
        if (!reportParsed.success) {
          const detail = reportParsed.error.issues
            .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
            .join("; ");
          issues.push({
            slug,
            kind: "report",
            message: `report.json schema validation failed: ${detail}`,
          });
        } else if (metaParsed.success) {
          const actualSha = sha256Hex(reportMd);
          const expectedMd = renderPublishedReportMarkdown(metaParsed.data, reportParsed.data);
          if (actualSha !== reportParsed.data.renderedMarkdownSha256) {
            issues.push({
              slug,
              kind: "sync",
              message:
                "report.md was edited directly outside report.json (sha256 mismatch). Sync edits into report.json and run 'pnpm content:rerender'.",
            });
          } else if (expectedMd !== reportMd) {
            issues.push({
              slug,
              kind: "sync",
              message:
                "report.md is out of sync with report.json / meta.json (run 'pnpm content:rerender' to update report.md).",
            });
          }
        }
      }
    }

    const secretSources = [
      { name: `${slug}/report.md`, content: reportMd },
      { name: `${slug}/report.md (unescaped)`, content: unescapeMarkdown(reportMd) },
      { name: `${slug}/meta.json`, content: metaRaw },
      ...(reportJsonRaw !== undefined
        ? [{ name: `${slug}/report.json`, content: reportJsonRaw }]
        : []),
    ];
    const secretFindings = scanSources(secretSources);
    if (secretFindings.length > 0) {
      issues.push({
        slug,
        kind: "secret",
        message: `Detected ${secretFindings.length} potential secret(s)`,
        secretFindings,
      });
    }

    const safetyIssues = checkMarkdownSafety(reportMd, extraAllowedHosts);
    if (safetyIssues.length > 0) {
      issues.push({
        slug,
        kind: "safety",
        message: `Markdown safety check failed (${safetyIssues.length} issue(s))`,
        safetyIssues,
      });
    }
  }

  return {
    ok: issues.length === 0,
    checkedRepos,
    issues,
  };
}
