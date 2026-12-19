#!/usr/bin/env node
import { join, resolve } from "node:path";
import { checkPublishedContent } from "./check-content.js";
import { gitTopLevel, invocationDir } from "./paths.js";
import { publishRunToContent } from "./publish.js";
import { rerenderPublishedContent } from "./rerender.js";

function optionValue(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx !== -1 ? args[idx + 1] : undefined;
}

function collectAllowedHosts(args: string[]): string[] {
  const hosts: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--allow-host" && args[i + 1]) hosts.push(args[i + 1]);
  }
  return hosts;
}

const FLAGS_WITH_VALUE = new Set(["--content", "--allow-host", "--remote", "--base"]);

function collectPositionals(args: string[]): string[] {
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (FLAGS_WITH_VALUE.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("--") || arg === "-h") continue;
    positionals.push(arg);
  }
  return positionals;
}

function main(): void {
  const args = process.argv.slice(2);
  const firstArg = args[0];

  if (!firstArg || firstArg === "--help" || firstArg === "-h") {
    console.log(
      [
        "repo-anatomy publisher CLI",
        "",
        "Usage:",
        "  anatomy-publish <run-dir> [--content <content-root>] [--allow-host <host>]...",
        "                  [--create-pr [--remote origin] [--base main]]",
        "  anatomy-publish --check [--content <content-root>] [--allow-host <host>]...",
        "  anatomy-publish --rerender [owner/repo | slug]... [--force] [--dry-run] [--content <content-root>]",
        "",
        "Without --create-pr the report is written to <repo>/content/repos/<owner>__<repo>/ for local preview.",
        "With --create-pr it is committed on a new branch from <remote>/<base> in a temporary worktree,",
        "pushed, and opened as a pull request; your current checkout is not modified.",
        "With --check every published report under <content-root>/repos/ is re-checked for secrets, safety, sync, and schema.",
        "With --rerender report.md is regenerated from (meta.json + report.json) without calling any LLM.",
      ].join("\n"),
    );
    return;
  }

  const cwd = invocationDir();
  const repoRoot = gitTopLevel(cwd);
  const contentArg = optionValue(args, "--content");
  const contentRoot = contentArg ? resolve(cwd, contentArg) : join(repoRoot ?? cwd, "content");
  const extraAllowedHosts = collectAllowedHosts(args);

  if (args.includes("--rerender")) {
    const targets = collectPositionals(args);
    const force = args.includes("--force");
    const dryRun = args.includes("--dry-run");
    const result = rerenderPublishedContent({
      contentRoot,
      targets: targets.length > 0 ? targets : undefined,
      force,
      dryRun,
      extraAllowedHosts,
    });
    if (!result.ok) {
      console.error(
        `[publisher] Rerender failed (${result.issues.length} issue(s)):`,
      );
      for (const issue of result.issues) {
        console.error(`  [${issue.slug}] (${issue.kind}) ${issue.message}`);
        if (issue.secretFindings?.length) {
          console.error(`    Secrets: ${JSON.stringify(issue.secretFindings)}`);
        }
        if (issue.safetyIssues?.length) {
          console.error(`    Safety:\n      - ${issue.safetyIssues.join("\n      - ")}`);
        }
      }
      process.exitCode = 1;
      return;
    }
    const modePrefix = dryRun ? "[dry-run] " : "";
    console.log(
      `[publisher] ${modePrefix}Rerender complete: updated=${result.updatedSlugs.length}, unchanged=${result.unchangedSlugs.length}, skippedLegacy=${result.skippedLegacySlugs.length}.`,
    );
    if (result.updatedSlugs.length > 0) {
      console.log(`  Updated: ${result.updatedSlugs.join(", ")}`);
    }
    return;
  }

  if (args.includes("--check")) {
    const audit = checkPublishedContent(contentRoot, extraAllowedHosts);
    if (!audit.ok) {
      console.error(
        `[publisher] Content check failed (${audit.issues.length} issue(s) across ${audit.checkedRepos} repo(s)):`,
      );
      for (const issue of audit.issues) {
        console.error(`  [${issue.slug}] (${issue.kind}) ${issue.message}`);
        if (issue.secretFindings?.length) {
          console.error(`    Secrets: ${JSON.stringify(issue.secretFindings)}`);
        }
        if (issue.safetyIssues?.length) {
          console.error(`    Safety:\n      - ${issue.safetyIssues.join("\n      - ")}`);
        }
      }
      process.exitCode = 1;
      return;
    }
    console.log(`[publisher] Content check passed (${audit.checkedRepos} repo(s) verified).`);
    return;
  }

  const runDir = resolve(cwd, firstArg);

  const createPr = args.includes("--create-pr");
  if (createPr && !repoRoot) {
    console.error("[publisher] Failed: --create-pr must be run inside the git repository that holds content/");
    process.exitCode = 1;
    return;
  }

  const result = publishRunToContent({
    runDir,
    contentRoot,
    extraAllowedHosts,
    createPr,
    repoRoot,
    remote: optionValue(args, "--remote"),
    baseBranch: optionValue(args, "--base"),
  });

  if (!result.ok) {
    console.error(`[publisher] Failed: ${result.error}`);
    if (result.secretFindings?.length) {
      console.error("  Secret findings (redacted):", JSON.stringify(result.secretFindings, null, 2));
    }
    if (result.safetyIssues?.length) {
      console.error("  Safety issues:\n  -", result.safetyIssues.join("\n  - "));
    }
    if (result.branch) console.error(`  Branch: ${result.branch}`);
    process.exitCode = 1;
    return;
  }

  if (result.publishedDir) console.log(`[publisher] Published to: ${result.publishedDir}`);
  if (result.prUrl) console.log(`[publisher] PR created:   ${result.prUrl} (branch ${result.branch})`);
}

main();
