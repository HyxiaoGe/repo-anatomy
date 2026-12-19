#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { computeReadStats, type PatchableSectionId, type ReadStats } from "@repo-anatomy/schema";
import { checkDailyBudget, spentOnDate } from "./budget.js";
import type { AnalyzerConfig } from "./config.js";
import { loadConfig } from "./config.js";
import {
  buildPatchUserPrompt,
  loadPublishedReportForPatch,
  parsePatchSections,
  resolveDefaultContentRoot,
} from "./patch.js";
import { prepareRepo, type PreparedRepo } from "./prepare.js";
import { findRenderedReportIssues, renderReportMarkdown } from "./render.js";
import { createHardenedSession, type HardenedSessionHandle } from "./session.js";

/** Where runs are recorded; the daily budget is computed from the runs saved here. */
const RUNS_ROOT = () => resolve(process.cwd(), ".anatomy-runs");

function optionValues(args: string[], name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1] && !args[i + 1].startsWith("--")) {
      values.push(args[i + 1]);
      i += 1;
    } else if (args[i].startsWith(`${name}=`)) {
      values.push(args[i].slice(name.length + 1));
    }
  }
  return values;
}

function singleOptionValue(args: string[], name: string): string | undefined {
  const vals = optionValues(args, name);
  return vals.length > 0 ? vals[vals.length - 1] : undefined;
}

interface SaveSessionRunOptions {
  handle: HardenedSessionHandle;
  prepared: PreparedRepo;
  config: AnalyzerConfig;
  outDir: string;
  repoLabel: string;
  analyzedAt: Date;
  allowedHosts: string[];
  fallbackRepoId?: number;
  patchMode?: {
    sections: readonly PatchableSectionId[];
    seededRangeCount: number;
    previousReadStats?: ReadStats;
  };
}

function saveAndReportSessionRun(opts: SaveSessionRunOptions): void {
  const { handle, prepared, config, outDir, repoLabel, analyzedAt, allowedHosts } = opts;
  const {
    usage,
    draft,
    searchCalls,
    readCalls,
    explorationCalls,
    validationFailures,
    validationWarnings,
    validationHistory,
  } = handle.state;

  const warnings = [...prepared.warnings, ...validationWarnings];
  mkdirSync(outDir, { recursive: true });
  // Full conversation (repo content, model output, tool results; no credentials) for diagnosing runs.
  const messages = handle.session.messages as unknown as Array<{
    role?: string;
    stopReason?: string;
    errorMessage?: string;
  }>;
  writeFileSync(join(outDir, "transcript.json"), JSON.stringify(messages, null, 2));
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  const endReason = {
    stopReason: lastAssistant?.stopReason,
    errorMessage: lastAssistant?.errorMessage,
    messageCount: messages.length,
  };

  let effectiveReadStats: ReadStats | undefined;
  let recordedReadRanges = handle.state.readRanges;
  if (opts.patchMode) {
    recordedReadRanges = handle.state.readRanges.slice(opts.patchMode.seededRangeCount);
    const sessionStats = computeReadStats(recordedReadRanges);
    const prev = opts.patchMode.previousReadStats ?? { files: 0, lines: 0 };
    const merged = {
      files: Math.max(prev.files, sessionStats.files),
      lines: Math.max(prev.lines, sessionStats.lines),
    };
    if (merged.files > 0) {
      effectiveReadStats = merged;
    }
  }

  const repoId = prepared.repoId ?? opts.fallbackRepoId;
  const draftPath = join(outDir, "draft.json");
  const reportPath = join(outDir, "report.md");

  writeFileSync(
    draftPath,
    JSON.stringify(
      {
        ownerRepo: prepared.ownerRepo,
        repoId,
        analyzedAt: analyzedAt.toISOString(),
        allowedHosts,
        commitSha: prepared.commitSha,
        model: `${config.provider}/${config.modelId}`,
        promptVersion: handle.promptVersion,
        ...(opts.patchMode ? { patchedSections: [...opts.patchMode.sections] } : {}),
        searchCalls,
        maxSearchCalls: config.maxSearchCalls,
        readCalls,
        maxReadCalls: config.maxReadCalls,
        explorationCalls,
        validationFailures,
        usage,
        warnings,
        validationHistory,
        endReason,
        readRanges: recordedReadRanges,
        ...(effectiveReadStats ? { readStats: effectiveReadStats } : {}),
        draft,
      },
      null,
      2,
    ),
  );

  const reportMd = renderReportMarkdown(draft, {
    modelLabel: `${config.provider}/${config.modelId}`,
    commitSha: prepared.commitSha,
    ownerRepo: prepared.ownerRepo,
    repoLabel,
    generatedAt: analyzedAt,
    readRanges: recordedReadRanges,
    ...(effectiveReadStats ? { readStats: effectiveReadStats } : {}),
  });
  const renderIssues = findRenderedReportIssues(reportMd, allowedHosts);
  if (renderIssues.length === 0) {
    writeFileSync(reportPath, reportMd);
  }

  console.log(
    `[repo-anatomy] Done. Search: ${searchCalls}/${config.maxSearchCalls}, Read: ${readCalls}/${config.maxReadCalls} (total=${explorationCalls}), Validation failures: ${validationFailures}, Finalized: ${draft.finalized}`,
  );
  console.log(
    `[repo-anatomy] Usage: totalTokens=${usage.totalTokens} (in=${usage.inputTokens}, cacheRead=${usage.cacheReadTokens}, out=${usage.outputTokens}), estimatedCost=$${usage.totalCostUsd.toFixed(4)} (cap=$${config.maxCostUsd})`,
  );
  for (const attempt of validationHistory) {
    if (attempt.outcome !== "rejected" && attempt.outcome !== "invalid_arguments") continue;
    const shown = attempt.errors
      .slice(0, 3)
      .map((e) => `\n    - ${e.slice(0, 200)}`)
      .join("");
    const more =
      attempt.errors.length > 3 ? `\n    ... ${attempt.errors.length - 3} more in draft.json` : "";
    console.warn(
      `[repo-anatomy] submit_report attempt ${attempt.attempt} ${attempt.outcome} (${attempt.errors.length} errors):${shown}${more}`,
    );
  }
  for (const warning of validationWarnings) {
    console.warn(`[repo-anatomy] Warning: ${warning}`);
  }
  console.log(`[repo-anatomy] Saved draft:  ${draftPath}`);
  if (renderIssues.length === 0) {
    console.log(`[repo-anatomy] Saved report: ${reportPath}`);
  } else {
    console.error(
      `[repo-anatomy] Refused to write report.md: rendered output failed the safety check:\n  ${renderIssues.join("\n  ")}`,
    );
    process.exitCode = 1;
  }

  if (draft.meta) {
    console.log("One-liner:", draft.meta.oneLiner);
    console.log("Domains:", draft.meta.domains.join(", "));
  }
  if (prepared.ownerRepo && repoId === undefined) {
    console.warn(
      "[repo-anatomy] Warning: GitHub repo id unavailable (metadata fetch failed); publisher will refuse this run. Re-run with GITHUB_TOKEN set.",
    );
  }

  if (usage.costExceeded) {
    console.error(
      `[repo-anatomy] Aborted: cost cap exceeded ($${usage.totalCostUsd.toFixed(4)} >= $${config.maxCostUsd})`,
    );
    process.exitCode = 1;
  } else if (!draft.finalized) {
    console.error(
      `[repo-anatomy] Last model response: stopReason=${endReason.stopReason ?? "unknown"}${endReason.errorMessage ? `, error=${endReason.errorMessage.slice(0, 300)}` : ""} (${endReason.messageCount} messages, see transcript.json)`,
    );
    console.error(
      `[repo-anatomy] Failed: report not finalized. Last errors: ${handle.state.lastValidationErrors.join("; ")}`,
    );
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const [command, target] = args;

  if (!command || command === "--help" || command === "-h") {
    console.log(
      [
        "repo-anatomy CLI",
        "",
        "Usage:",
        "  anatomy check                                            Verify config & limits",
        "  anatomy analyze <owner/repo | github-url | local-git-dir> [--out <dir>]",
        "  anatomy patch <owner/repo | slug> --sections <s1,s2,...> [--content <dir>] [--out <dir>]",
      ].join("\n"),
    );
    return;
  }

  if (command === "check") {
    const config = loadConfig();
    console.log("Provider:", config.provider);
    console.log("Profile:", config.profile);
    console.log("Model:", config.modelId);
    console.log("Thinking level:", config.thinkingLevel);
    console.log("Max search calls (tree/search):", config.maxSearchCalls);
    console.log("Max read calls (repo_read):", config.maxReadCalls);
    console.log("Max cost USD:", config.maxCostUsd);
    console.log("Daily cost USD:", config.dailyCostUsd);
    console.log(
      "Spent today (UTC):",
      `$${spentOnDate(RUNS_ROOT(), new Date().toISOString().slice(0, 10)).toFixed(4)}`,
    );
    console.log("GEMINI_API_KEY configured:", Boolean(config.apiKey));
    console.log(
      "GITHUB_TOKEN configured:",
      Boolean(process.env.GITHUB_TOKEN?.trim()),
      "(optional; raises GitHub API limit from 60 to 5000 requests/hour)",
    );
    return;
  }

  if (command === "analyze") {
    if (!target || target.startsWith("--")) {
      console.error("Error: please specify a repository (owner/repo, GitHub URL, or local git dir).");
      process.exitCode = 1;
      return;
    }

    const config = loadConfig();
    const budget = checkDailyBudget(RUNS_ROOT(), new Date(), config.maxCostUsd, config.dailyCostUsd);
    if (!budget.ok) {
      console.error(`[repo-anatomy] ${budget.message}`);
      process.exitCode = 2;
      return;
    }
    console.log(`[repo-anatomy] Preparing repository (safe shallow clone): ${target}...`);
    const prepared = await prepareRepo(target);
    for (const warning of prepared.warnings) {
      console.warn(`[repo-anatomy] Warning: ${warning}`);
    }

    const allowedHosts: string[] = [];
    const outFlag = singleOptionValue(args, "--out");
    const analyzedAt = new Date();
    const timestamp = analyzedAt.toISOString().replace(/[:.]/g, "-");
    const repoLabel = prepared.ownerRepo ?? basename(resolve(target));
    const slug = prepared.ownerRepo ? prepared.ownerRepo.replace("/", "__") : repoLabel;
    const outDir = outFlag ? resolve(outFlag) : resolve(RUNS_ROOT(), `${timestamp}-${slug}`);

    const handle = await createHardenedSession({
      repoRoot: prepared.repoDir,
      config,
      validationConfig: {
        allowedHosts,
        checkCompetitorsOnline: Boolean(prepared.ownerRepo),
        ownerRepo: prepared.ownerRepo,
        githubToken: process.env.GITHUB_TOKEN?.trim() || undefined,
      },
    });

    const timer = setTimeout(() => {
      void handle.session.abort();
    }, config.timeoutMs);

    try {
      console.log(
        `[repo-anatomy] Analyzing commit ${prepared.commitSha.slice(0, 7)} with ${config.provider}/${config.modelId}...`,
      );
      await handle.session.prompt(
        [
          "请基于以下 Repo Brief 开始深度分析目标仓库，并通过只读工具精读核心源码后调用 `submit_report` 提交全部板块并设置 `finalize: true`。",
          "",
          prepared.repoBrief,
        ].join("\n"),
      );

      saveAndReportSessionRun({
        handle,
        prepared,
        config,
        outDir,
        repoLabel,
        analyzedAt,
        allowedHosts,
      });
    } finally {
      clearTimeout(timer);
      handle.dispose();
      prepared.cleanup();
    }
    return;
  }

  if (command === "patch") {
    if (!target || target.startsWith("--")) {
      console.error(
        "Error: please specify a published repository (e.g. 'anatomy patch fatedier/frp --sections howItWorks').",
      );
      process.exitCode = 1;
      return;
    }

    let sections: PatchableSectionId[];
    try {
      sections = parsePatchSections(optionValues(args, "--sections"));
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }

    const contentOpt = singleOptionValue(args, "--content");
    const contentRoot = contentOpt ? resolve(contentOpt) : resolveDefaultContentRoot();

    let loaded;
    try {
      loaded = loadPublishedReportForPatch(contentRoot, target);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }

    const config = loadConfig();
    const budget = checkDailyBudget(RUNS_ROOT(), new Date(), config.maxCostUsd, config.dailyCostUsd);
    if (!budget.ok) {
      console.error(`[repo-anatomy] ${budget.message}`);
      process.exitCode = 2;
      return;
    }

    console.log(
      `[repo-anatomy] Preparing ${loaded.meta.ownerRepo} pinned at commit ${loaded.meta.commitSha.slice(0, 7)} (sections: ${sections.join(", ")})...`,
    );
    const prepared = await prepareRepo(loaded.meta.ownerRepo, {
      commitSha: loaded.meta.commitSha,
    });
    for (const warning of prepared.warnings) {
      console.warn(`[repo-anatomy] Warning: ${warning}`);
    }

    const allowedHosts: string[] = [];
    const outFlag = singleOptionValue(args, "--out");
    const analyzedAt = new Date();
    const timestamp = analyzedAt.toISOString().replace(/[:.]/g, "-");
    const outDir = outFlag
      ? resolve(outFlag)
      : resolve(RUNS_ROOT(), `${timestamp}-patch-${loaded.slug}`);

    const handle = await createHardenedSession({
      repoRoot: prepared.repoDir,
      config,
      initialDraft: loaded.initialDraft,
      initialReadRanges: loaded.initialReadRanges,
      allowedSections: sections,
      validationConfig: {
        allowedHosts,
        checkCompetitorsOnline: true,
        ownerRepo: loaded.meta.ownerRepo,
        githubToken: process.env.GITHUB_TOKEN?.trim() || undefined,
      },
    });

    const timer = setTimeout(() => {
      void handle.session.abort();
    }, config.timeoutMs);

    try {
      console.log(
        `[repo-anatomy] Patching [${sections.join(", ")}] on ${loaded.meta.ownerRepo}@${prepared.commitSha.slice(0, 7)} with ${config.provider}/${config.modelId}...`,
      );
      await handle.session.prompt(
        buildPatchUserPrompt({
          meta: loaded.meta,
          reportData: loaded.reportData,
          sections,
          repoBrief: prepared.repoBrief,
        }),
      );

      saveAndReportSessionRun({
        handle,
        prepared,
        config,
        outDir,
        repoLabel: loaded.meta.ownerRepo,
        analyzedAt,
        allowedHosts,
        fallbackRepoId: loaded.meta.repoId,
        patchMode: {
          sections,
          seededRangeCount: loaded.initialReadRanges.length,
          previousReadStats: loaded.reportData.readStats,
        },
      });
    } finally {
      clearTimeout(timer);
      handle.dispose();
      prepared.cleanup();
    }
    return;
  }

  console.error(`Unknown command: ${command}`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
