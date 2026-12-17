#!/usr/bin/env node
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { SECTION_IDS } from "@repo-anatomy/schema";
import { loadConfig } from "./config.js";
import { createHardenedSession } from "./session.js";
import type { ReportDraft } from "./tools/index.js";

const SECTION_TITLES: Record<(typeof SECTION_IDS)[number], string> = {
  positioning: "1. 一句话定位与走红背景",
  architecture: "2. 核心架构图",
  tour: "3. 源码阅读路线",
  gems: "4. 3 个值得借鉴的工程亮点",
  comparison: "5. 选型边界与同类对比",
  health: "6. 项目健康度",
};

function renderMarkdown(draft: ReportDraft, modelLabel: string): string {
  const lines: string[] = [];
  if (draft.meta) {
    lines.push(`# ${draft.meta.title}`, "");
    lines.push(`> ${draft.meta.oneLiner}`, "");
    lines.push(
      `- **主语言**：${draft.meta.primaryLanguage}`,
      `- **领域**：${draft.meta.domains.join(" / ")}`,
      `- **阅读难度**：${draft.meta.difficulty}`,
      `- **核心入口**：${draft.meta.coreEntrypoints.map((p) => `\`${p}\``).join(", ")}`,
      `- **生成模型**：${modelLabel}（Phase 0 未经 validator 校验草稿）`,
      "",
    );
  }
  for (const id of SECTION_IDS) {
    const sec = draft.sections[id];
    if (!sec) continue;
    lines.push(`## ${SECTION_TITLES[id]}`, "", sec.markdown.trim(), "");
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const [command, target] = args;

  if (!command || command === "--help" || command === "-h") {
    console.log(
      [
        "repo-anatomy (Phase 0 CLI)",
        "",
        "Usage:",
        "  anatomy check                                  Verify config & limits",
        "  anatomy analyze <local-repo-dir> [--out <dir>] Run Phase 0 analysis loop and save output",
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
    console.log("Max tool calls:", config.maxToolCalls);
    console.log("Max cost USD:", config.maxCostUsd);
    console.log("Daily cost USD:", config.dailyCostUsd);
    console.log("GEMINI_API_KEY configured:", Boolean(config.apiKey));
    return;
  }

  if (command === "analyze") {
    if (!target) {
      console.error("Error: please specify a local repository directory.");
      process.exitCode = 1;
      return;
    }
    const repoRoot = resolve(target);
    if (!existsSync(repoRoot)) {
      console.error(`Error: directory not found: ${repoRoot}`);
      process.exitCode = 1;
      return;
    }

    const outFlagIdx = args.indexOf("--out");
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const defaultOutDir = resolve(
      process.cwd(),
      ".anatomy-runs",
      `${timestamp}-${basename(repoRoot)}`,
    );
    const outDir =
      outFlagIdx !== -1 && args[outFlagIdx + 1]
        ? resolve(args[outFlagIdx + 1])
        : defaultOutDir;

    const config = loadConfig();
    const handle = await createHardenedSession({ repoRoot, config });
    const timer = setTimeout(() => {
      void handle.session.abort();
    }, config.timeoutMs);

    try {
      console.log(
        `[repo-anatomy] Starting analysis on ${handle.canonicalRepoRoot} with ${config.provider}/${config.modelId}...`,
      );
      await handle.session.prompt(
        "请开始分析当前目标仓库：先使用 repo_tree 查看顶层结构，精读核心入口文件，最后调用 submit_report 提交完整的中文深度源码导读报告（包含 meta 与 5 个必选板块，并设置 finalize: true）。",
      );

      const { usage, draft, explorationCalls } = handle.state;
      mkdirSync(outDir, { recursive: true });
      const draftPath = join(outDir, "draft.json");
      const reportPath = join(outDir, "report.md");

      writeFileSync(
        draftPath,
        JSON.stringify(
          {
            model: `${config.provider}/${config.modelId}`,
            promptVersion: config.promptVersion,
            explorationCalls,
            usage,
            readRanges: handle.state.readRanges,
            draft,
          },
          null,
          2,
        ),
      );
      writeFileSync(
        reportPath,
        renderMarkdown(draft, `${config.provider}/${config.modelId}`),
      );

      console.log(
        `[repo-anatomy] Done. Exploration calls: ${explorationCalls}/${config.maxToolCalls}, Finalized: ${draft.finalized}`,
      );
      console.log(
        `[repo-anatomy] Usage: totalTokens=${usage.totalTokens} (in=${usage.inputTokens}, cacheRead=${usage.cacheReadTokens}, out=${usage.outputTokens}), estimatedCost=$${usage.totalCostUsd.toFixed(4)} (cap=$${config.maxCostUsd})`,
      );
      console.log(`[repo-anatomy] Saved draft:  ${draftPath}`);
      console.log(`[repo-anatomy] Saved report: ${reportPath}`);

      if (draft.meta) {
        console.log("Title:", draft.meta.title);
        console.log("One-liner:", draft.meta.oneLiner);
      }

      if (usage.costExceeded) {
        console.error(
          `[repo-anatomy] Aborted: cost cap exceeded ($${usage.totalCostUsd.toFixed(4)} >= $${config.maxCostUsd})`,
        );
        process.exitCode = 1;
      } else if (!draft.finalized) {
        console.error("[repo-anatomy] Failed: agent ended without finalizing report.");
        process.exitCode = 1;
      }
    } finally {
      clearTimeout(timer);
      handle.dispose();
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
