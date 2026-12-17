import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  REQUIRED_SECTION_IDS,
  SubmitReportArgsSchema,
  type RepoMeta,
  type ReportSectionPayload,
  type SectionId,
} from "@repo-anatomy/schema";
import { z } from "zod";
import {
  assertReadableSourceFile,
  IGNORED_DIRS,
  isSensitiveFile,
  MAX_READ_LINES,
  RG_EXCLUDE_GLOBS,
  safeResolveInRepo,
} from "../safe-fs.js";

export const ALLOWED_TOOL_NAMES = [
  "repo_tree",
  "repo_search",
  "repo_read",
  "submit_report",
] as const;

export type AllowedToolName = (typeof ALLOWED_TOOL_NAMES)[number];

export interface ReadRangeRecord {
  path: string;
  startLine: number;
  endLine: number;
}

export interface ReportDraft {
  meta?: RepoMeta;
  sections: Partial<Record<SectionId, ReportSectionPayload>>;
  finalized: boolean;
}

export interface UsageTracker {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  costExceeded: boolean;
}

export interface ToolSuiteState {
  readRanges: ReadRangeRecord[];
  draft: ReportDraft;
  explorationCalls: number;
  maxToolCalls: number;
  usage: UsageTracker;
}

function asPiParameters(schema: z.ZodType): ToolDefinition["parameters"] {
  return z.toJSONSchema(schema) as unknown as ToolDefinition["parameters"];
}

function appendBudgetNotice(text: string, state: ToolSuiteState): string {
  const remaining = Math.max(0, state.maxToolCalls - state.explorationCalls);
  if (remaining <= 2) {
    return `${text}\n\n[预算提示] 剩余探索次数：${remaining}，请准备调用 submit_report 收尾。`;
  }
  return text;
}

const RepoTreeArgsSchema = z.object({
  path: z.string().default(".").describe("Repository-relative directory path"),
  maxDepth: z.number().int().min(1).max(4).default(2),
});

const RepoSearchArgsSchema = z.object({
  pattern: z.string().min(1).max(200).describe("Regex or literal search pattern"),
  path: z.string().default(".").describe("Repository-relative directory or file path"),
});

const RepoReadArgsSchema = z.object({
  path: z.string().min(1).describe("Repository-relative file path"),
  startLine: z.number().int().positive().default(1),
  endLine: z.number().int().positive().optional(),
});

export function executeRepoSearch(
  repoRoot: string,
  pattern: string,
  relPath = ".",
): string {
  if (pattern.startsWith("-")) {
    throw new Error("Search pattern cannot start with '-'");
  }
  const canonicalRoot = realpathSync(repoRoot);
  const targetAbs = safeResolveInRepo(canonicalRoot, relPath);
  const relTarget = relative(canonicalRoot, targetAbs) || ".";

  const globArgs: string[] = [];
  for (const glob of RG_EXCLUDE_GLOBS) {
    globArgs.push("--glob", glob);
  }

  const res = spawnSync(
    "rg",
    [
      "--no-config",
      "--line-number",
      "--no-heading",
      "--color",
      "never",
      "--max-count",
      "50",
      "--max-columns",
      "200",
      "--max-columns-preview",
      ...globArgs,
      "--regexp",
      pattern,
      "--",
      relTarget,
    ],
    {
      cwd: canonicalRoot,
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 512 * 1024,
    },
  );

  if (res.error) {
    throw res.error;
  }
  // rg exits 1 when no matches found
  if (res.status !== 0 && res.status !== 1) {
    throw new Error(`rg failed (exit ${res.status}): ${res.stderr.trim()}`);
  }
  const lines = res.stdout
    .split("\n")
    .filter(Boolean)
    .slice(0, 50)
    .map((line) => line.replace(/^\.\//, ""));

  return lines.length > 0 ? lines.join("\n") : "(no matches)";
}

export function executeRepoTree(
  repoRoot: string,
  relPath = ".",
  maxDepth = 2,
): { text: string; count: number } {
  const canonicalRoot = realpathSync(repoRoot);
  const startAbs = safeResolveInRepo(canonicalRoot, relPath);
  const entries: string[] = [];

  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth || entries.length >= 150) return;
    const items = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const item of items) {
      if (entries.length >= 150) break;
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory() && IGNORED_DIRS.has(item.name)) continue;
      if (!item.isDirectory() && isSensitiveFile(item.name)) continue;
      const full = join(dir, item.name);
      const rel = relative(canonicalRoot, full);
      entries.push(item.isDirectory() ? `${rel}/` : rel);
      if (item.isDirectory()) {
        walk(full, depth + 1);
      }
    }
  };

  walk(startAbs, 1);
  const text =
    entries.length > 0
      ? entries.join("\n") +
        (entries.length >= 150 ? "\n... (truncated at 150 entries)" : "")
      : "(empty directory)";
  return { text, count: entries.length };
}

export function createAnatomyTools(
  repoRoot: string,
  state: ToolSuiteState,
): ToolDefinition[] {
  const canonicalRoot = realpathSync(repoRoot);

  const repoTreeTool: ToolDefinition = {
    name: "repo_tree",
    label: "repo_tree",
    description:
      "List repository directory tree (read-only, ignores build/lock/vendor/sensitive files, max 150 entries).",
    parameters: asPiParameters(RepoTreeArgsSchema),
    async execute(_toolCallId, rawParams) {
      const { path: relPath, maxDepth } = RepoTreeArgsSchema.parse(rawParams ?? {});
      const { text, count } = executeRepoTree(canonicalRoot, relPath, maxDepth);
      return {
        content: [{ type: "text", text: appendBudgetNotice(text, state) }],
        details: { count },
      };
    },
  };

  const repoSearchTool: ToolDefinition = {
    name: "repo_search",
    label: "repo_search",
    description:
      "Search source code using ripgrep (read-only, max 50 matches, rejects patterns starting with '-').",
    parameters: asPiParameters(RepoSearchArgsSchema),
    async execute(_toolCallId, rawParams) {
      const { pattern, path: relPath } = RepoSearchArgsSchema.parse(rawParams ?? {});
      const text = executeRepoSearch(canonicalRoot, pattern, relPath);
      return {
        content: [{ type: "text", text: appendBudgetNotice(text, state) }],
        details: {},
      };
    },
  };

  const repoReadTool: ToolDefinition = {
    name: "repo_read",
    label: "repo_read",
    description:
      "Read lines from a source file (read-only, max 250 lines per call, blocks >100KB/lock/binary/sensitive/symlinks).",
    parameters: asPiParameters(RepoReadArgsSchema),
    async execute(_toolCallId, rawParams) {
      const { path: relPath, startLine, endLine } = RepoReadArgsSchema.parse(rawParams ?? {});
      const absPath = safeResolveInRepo(canonicalRoot, relPath);
      assertReadableSourceFile(absPath, relPath);

      const allLines = readFileSync(absPath, "utf8").split("\n");
      const effectiveStart = Math.min(startLine, Math.max(1, allLines.length));
      const requestedEnd = endLine ?? effectiveStart + MAX_READ_LINES - 1;
      const effectiveEnd = Math.min(
        allLines.length,
        effectiveStart + MAX_READ_LINES - 1,
        Math.max(effectiveStart, requestedEnd),
      );

      state.readRanges.push({
        path: relPath,
        startLine: effectiveStart,
        endLine: effectiveEnd,
      });

      const numbered = allLines
        .slice(effectiveStart - 1, effectiveEnd)
        .map((line, idx) => `${effectiveStart + idx}: ${line}`)
        .join("\n");

      const header = `# ${relPath} (lines ${effectiveStart}-${effectiveEnd} of ${allLines.length})\n`;
      return {
        content: [{ type: "text", text: appendBudgetNotice(header + numbered, state) }],
        details: { path: relPath, startLine: effectiveStart, endLine: effectiveEnd },
      };
    },
  };

  const submitReportTool: ToolDefinition = {
    name: "submit_report",
    label: "submit_report",
    description:
      "Submit or update report meta and sections. Set finalize=true once all required sections are complete.",
    parameters: asPiParameters(SubmitReportArgsSchema),
    async execute(_toolCallId, rawParams) {
      const parsed = SubmitReportArgsSchema.parse(rawParams ?? {});
      if (parsed.meta) {
        state.draft.meta = parsed.meta;
      }
      if (parsed.sections) {
        for (const sec of parsed.sections) {
          state.draft.sections[sec.sectionId] = sec;
        }
      }

      const missing: string[] = [];
      if (!state.draft.meta) missing.push("meta");
      for (const reqId of REQUIRED_SECTION_IDS) {
        if (!state.draft.sections[reqId]) missing.push(`section:${reqId}`);
      }

      if (parsed.finalize) {
        if (missing.length > 0) {
          return {
            content: [
              {
                type: "text",
                text: `Validation failed: missing required fields: ${missing.join(", ")}`,
              },
            ],
            details: { ok: false, missing },
            isError: true,
          };
        }
        state.draft.finalized = true;
        return {
          content: [{ type: "text", text: "Report accepted and finalized." }],
          details: { ok: true, finalized: true },
          terminate: true,
        };
      }

      return {
        content: [
          {
            type: "text",
            text:
              missing.length === 0
                ? "Draft updated. All required fields present; call with finalize=true to complete."
                : `Draft updated. Still missing: ${missing.join(", ")}`,
          },
        ],
        details: { ok: true, missing },
      };
    },
  };

  return [repoTreeTool, repoSearchTool, repoReadTool, submitReportTool];
}
