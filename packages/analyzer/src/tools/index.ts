import { spawn } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  SubmitReportArgsSchema,
  type PatchableSectionId,
  type QuickStartDraft,
  type QuickStartSubmission,
  type ReportDraft,
} from "@repo-anatomy/schema";
import { z } from "zod";
import {
  assertReadableSourceFile,
  IGNORED_DIRS,
  isSensitiveFile,
  MAX_DISPLAY_LINE_CHARS,
  MAX_READ_LINES,
  MAX_READ_RESPONSE_BYTES,
  RG_EXCLUDE_GLOBS,
  safeResolveInRepo,
  splitSourceLines,
} from "../safe-fs.js";
import {
  validateReportSubmission,
  type CompetitorCheckResult,
  type ValidationOptions,
} from "../validator.js";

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

export interface UsageTracker {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  costExceeded: boolean;
}

/** One submit_report call, kept for draft.json so failed attempts can be diagnosed afterwards. */
export interface SubmitAttempt {
  attempt: number;
  /** accepted: partial draft saved; finalized: report done; rejected: validator errors (counts toward
   *  the repair limit); invalid_arguments: arguments failed schema validation before or inside execute
   *  (also counts toward the repair limit). */
  outcome: "accepted" | "finalized" | "rejected" | "invalid_arguments";
  submitted: string[];
  errors: string[];
}

export interface ToolSuiteState {
  readRanges: ReadRangeRecord[];
  draft: ReportDraft;
  searchCalls: number;
  maxSearchCalls: number;
  readCalls: number;
  maxReadCalls: number;
  explorationCalls: number;
  validationFailures: number;
  maxRepairAttempts: number;
  validationExhausted: boolean;
  lastValidationErrors: string[];
  /** Non-blocking findings for human review (e.g. competitors GitHub could not confirm). */
  validationWarnings: string[];
  validationHistory: SubmitAttempt[];
  usage: UsageTracker;
  /** When set (`anatomy patch`), only these sections may be submitted and all of them must be patched before `finalize: true`. */
  allowedSections?: ReadonlySet<PatchableSectionId>;
  patchedSections?: Set<PatchableSectionId>;
}

const SUBMIT_FIELDS = [
  "meta",
  "positioning",
  "quickStart",
  "howItWorks",
  "verdicts",
  "comparison",
  "health",
  "architecture",
  "tour",
  "gems",
  "finalize",
] as const;

const EXT_TO_CODE_LANG: Record<string, string> = {
  ".ts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".jsx": "jsx",
  ".mjs": "js",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".kt": "kotlin",
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".hpp": "cpp",
  ".cs": "csharp",
  ".rb": "ruby",
  ".php": "php",
  ".swift": "swift",
  ".dart": "dart",
  ".lua": "lua",
  ".sh": "bash",
  ".zsh": "bash",
  ".toml": "toml",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".json": "json",
  ".jsonc": "jsonc",
  ".ini": "ini",
  ".conf": "ini",
  ".sql": "sql",
  ".dockerfile": "dockerfile",
};

/**
 * Extracts the exact `[startLine, endLine]` slice verbatim from the cloned repository for `quickStart`.
 * Strips outer markdown code fences if the model cited a fenced block inside README.md, and dedents common leading spaces.
 */
export function extractQuickStartDraft(
  repoRoot: string,
  submission: QuickStartSubmission,
): QuickStartDraft {
  const canonicalRoot = realpathSync(repoRoot);
  const abs = safeResolveInRepo(canonicalRoot, submission.source.path);
  assertReadableSourceFile(abs, submission.source.path);
  const canonicalRel = relative(canonicalRoot, abs).split(sep).join("/");
  const allLines = splitSourceLines(readFileSync(abs, "utf8"));
  let slice = allLines.slice(submission.source.startLine - 1, submission.source.endLine);

  let fenceLang = "";
  if (slice.length >= 2) {
    const openMatch = slice[0].match(/^\s*(?:`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)\s*$/);
    if (openMatch) {
      fenceLang = openMatch[1] ?? "";
      slice = slice.slice(1);
    }
    if (slice.length >= 1 && /^\s*(?:`{3,}|~{3,})\s*$/.test(slice[slice.length - 1])) {
      slice = slice.slice(0, -1);
    }
  }
  if (slice.length === 0) {
    slice = allLines.slice(submission.source.startLine - 1, submission.source.endLine);
  }

  const nonEmpty = slice.filter((line) => line.trim().length > 0);
  const minIndent =
    nonEmpty.length > 0
      ? Math.min(...nonEmpty.map((line) => line.match(/^[ ]*/)?.[0].length ?? 0))
      : 0;
  const extractedCode = slice
    .map((line) => (minIndent > 0 ? line.slice(minIndent) : line).replace(/\s+$/, ""))
    .join("\n");

  const inferredLang =
    submission.lang?.trim() ||
    fenceLang ||
    EXT_TO_CODE_LANG[extname(canonicalRel).toLowerCase()] ||
    "";

  return {
    description: submission.description,
    ...(inferredLang ? { lang: inferredLang } : {}),
    source: {
      ...submission.source,
      path: canonicalRel,
    },
    extractedCode,
  };
}

function submittedFields(raw: unknown): string[] {
  if (!raw || typeof raw !== "object") return [];
  const obj = raw as Record<string, unknown>;
  return SUBMIT_FIELDS.filter((key) => obj[key] !== undefined && obj[key] !== false);
}

/** Records a submit_report call in the state's history. */
export function recordSubmitAttempt(
  state: ToolSuiteState,
  entry: Omit<SubmitAttempt, "attempt">,
): void {
  state.validationHistory.push({ attempt: state.validationHistory.length + 1, ...entry });
}

/**
 * Counts a failed submit_report attempt (either schema `invalid_arguments` or content `rejected`)
 * toward `maxRepairAttempts`, marking `validationExhausted` once all repair attempts are spent.
 */
export function recordValidationFailure(
  state: ToolSuiteState,
  outcome: "rejected" | "invalid_arguments",
  submitted: string[],
  errors: string[],
): { exhausted: boolean; remainingRepairs: number } {
  state.validationFailures += 1;
  state.lastValidationErrors = errors;
  recordSubmitAttempt(state, {
    outcome,
    submitted,
    errors,
  });
  const remainingRepairs = Math.max(0, state.maxRepairAttempts + 1 - state.validationFailures);
  if (state.validationFailures > state.maxRepairAttempts) {
    state.validationExhausted = true;
    return { exhausted: true, remainingRepairs: 0 };
  }
  return { exhausted: false, remainingRepairs };
}

function asPiParameters(schema: z.ZodType): ToolDefinition["parameters"] {
  return z.toJSONSchema(schema) as unknown as ToolDefinition["parameters"];
}

function appendBudgetNotice(text: string, state: ToolSuiteState, pool: "search" | "read"): string {
  const remainingSearch = Math.max(0, state.maxSearchCalls - state.searchCalls);
  const remainingRead = Math.max(0, state.maxReadCalls - state.readCalls);
  if (pool === "search" && remainingSearch <= 2) {
    return `${text}\n\n[预算提示] 剩余寻路次数（repo_tree / repo_search）：${remainingSearch}（剩余精读次数 repo_read：${remainingRead}），请尽快转向核心源码精读或准备提交。`;
  }
  if (pool === "read" && remainingRead <= 2) {
    return `${text}\n\n[预算提示] 剩余源码精读次数（repo_read）：${remainingRead}，请准备调用 submit_report 收尾。`;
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

const MAX_SEARCH_MATCHES = 50;
const SEARCH_TIMEOUT_MS = 5000;

export async function executeRepoSearch(
  repoRoot: string,
  pattern: string,
  relPath = ".",
): Promise<string> {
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

  return new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn(
      "rg",
      [
        "--no-config",
        "--glob-case-insensitive",
        "--line-number",
        "--no-heading",
        "--color",
        "never",
        "--max-count",
        String(MAX_SEARCH_MATCHES),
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
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const lines: string[] = [];
    const stdoutDecoder = new StringDecoder("utf8");
    let partial = "";
    let stderr = "";
    let reachedLimit = false;
    let timedOut = false;
    let settled = false;

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const pushLine = (raw: string): void => {
      const cleaned = raw.replace(/\r$/, "");
      if (!cleaned) return;
      lines.push(cleaned.replace(/^\.\//, ""));
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, SEARCH_TIMEOUT_MS);

    child.stdout.on("data", (chunk: Buffer) => {
      if (reachedLimit) return;
      partial += stdoutDecoder.write(chunk);
      const parts = partial.split("\n");
      partial = parts.pop() ?? "";
      for (const part of parts) {
        pushLine(part);
        if (lines.length >= MAX_SEARCH_MATCHES) {
          reachedLimit = true;
          child.stdout.destroy();
          child.stderr.destroy();
          child.kill("SIGTERM");
          break;
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 8192) {
        stderr += chunk.toString("utf8", 0, 8192 - stderr.length);
      }
    });

    child.on("error", (err) => {
      finish(() => rejectPromise(err));
    });

    child.on("close", (code) => {
      finish(() => {
        if (timedOut) {
          if (lines.length > 0) {
            resolvePromise(
              `${lines.slice(0, MAX_SEARCH_MATCHES).join("\n")}\n... (rg timed out after ${SEARCH_TIMEOUT_MS}ms; showing ${Math.min(lines.length, MAX_SEARCH_MATCHES)} partial matches)`,
            );
            return;
          }
          rejectPromise(new Error(`rg search timed out after ${SEARCH_TIMEOUT_MS}ms`));
          return;
        }
        if (reachedLimit) {
          resolvePromise(
            `${lines.slice(0, MAX_SEARCH_MATCHES).join("\n")}\n... (truncated at ${MAX_SEARCH_MATCHES} matches; narrow path or refine pattern)`,
          );
          return;
        }
        partial += stdoutDecoder.end();
        if (partial && lines.length < MAX_SEARCH_MATCHES) {
          pushLine(partial);
        }
        if (code !== 0 && code !== 1) {
          rejectPromise(new Error(`rg failed (exit ${code}): ${stderr.trim()}`));
          return;
        }
        resolvePromise(lines.length > 0 ? lines.join("\n") : "(no matches)");
      });
    });
  });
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
      if (item.isDirectory() && IGNORED_DIRS.has(item.name.toLowerCase())) continue;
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
  validationConfig: Omit<ValidationOptions, "repoRoot" | "readRanges"> = {},
): ToolDefinition[] {
  const canonicalRoot = realpathSync(repoRoot);
  const competitorCache = new Map<string, CompetitorCheckResult>();
  const recordWarning = (message: string): void => {
    if (!state.validationWarnings.includes(message)) state.validationWarnings.push(message);
  };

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
        content: [{ type: "text", text: appendBudgetNotice(text, state, "search") }],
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
      const text = await executeRepoSearch(canonicalRoot, pattern, relPath);
      return {
        content: [{ type: "text", text: appendBudgetNotice(text, state, "search") }],
        details: {},
      };
    },
  };

  const repoReadTool: ToolDefinition = {
    name: "repo_read",
    label: "repo_read",
    description:
      "Read lines from a source file (read-only, max 250 lines and 32KB per call, blocks >2MB/minified/lock/binary/sensitive/symlinks).",
    parameters: asPiParameters(RepoReadArgsSchema),
    async execute(_toolCallId, rawParams) {
      const { path: relPath, startLine, endLine } = RepoReadArgsSchema.parse(rawParams ?? {});
      const absPath = safeResolveInRepo(canonicalRoot, relPath);
      assertReadableSourceFile(absPath, relPath);
      // Record the canonical path ("./src//a.ts" -> "src/a.ts") so citations match what was read.
      const canonicalRel = relative(canonicalRoot, absPath).split(sep).join("/");

      const allLines = splitSourceLines(readFileSync(absPath, "utf8"));
      const effectiveStart = Math.min(startLine, Math.max(1, allLines.length));
      const requestedEnd = endLine ?? effectiveStart + MAX_READ_LINES - 1;
      const maxLineEnd = Math.min(
        allLines.length,
        effectiveStart + MAX_READ_LINES - 1,
        Math.max(effectiveStart, requestedEnd),
      );

      const formattedLines: string[] = [];
      let usedBytes = 0;
      let effectiveEnd = effectiveStart - 1;
      let cappedByBytes = false;

      for (let lineNo = effectiveStart; lineNo <= maxLineEnd; lineNo++) {
        const rawLine = allLines[lineNo - 1];
        const displayLine =
          rawLine.length > MAX_DISPLAY_LINE_CHARS
            ? `${rawLine.slice(0, MAX_DISPLAY_LINE_CHARS)} ... [line truncated at ${MAX_DISPLAY_LINE_CHARS} chars]`
            : rawLine;
        const formatted = `${lineNo}: ${displayLine}`;
        const lineBytes = Buffer.byteLength(formatted, "utf8") + (formattedLines.length > 0 ? 1 : 0);
        if (formattedLines.length > 0 && usedBytes + lineBytes > MAX_READ_RESPONSE_BYTES) {
          cappedByBytes = true;
          break;
        }
        formattedLines.push(formatted);
        usedBytes += lineBytes;
        effectiveEnd = lineNo;
      }

      state.readRanges.push({
        path: canonicalRel,
        startLine: effectiveStart,
        endLine: effectiveEnd,
      });

      const numbered = formattedLines.join("\n");
      const capSuffix = cappedByBytes
        ? `, capped at ${Math.round(MAX_READ_RESPONSE_BYTES / 1024)}KB`
        : "";
      const header = `# ${canonicalRel} (lines ${effectiveStart}-${effectiveEnd} of ${allLines.length}${capSuffix})\n`;
      return {
        content: [{ type: "text", text: appendBudgetNotice(header + numbered, state, "read") }],
        details: { path: canonicalRel, startLine: effectiveStart, endLine: effectiveEnd, cappedByBytes },
      };
    },
  };

  const submitReportTool: ToolDefinition = {
    name: "submit_report",
    label: "submit_report",
    description:
      "Submit or update dual-layer report sections (meta, positioning, quickStart, howItWorks, verdicts, comparison, health, architecture, tour, gems). Validates citations, Mermaid syntax, and output safety. Set finalize=true when complete.",
    parameters: asPiParameters(SubmitReportArgsSchema),
    async execute(_toolCallId, rawParams) {
      const parsedResult = SubmitReportArgsSchema.safeParse(rawParams ?? {});
      if (!parsedResult.success) {
        const schemaErrors = parsedResult.error.issues.map(
          (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
        );
        const { exhausted, remainingRepairs } = recordValidationFailure(
          state,
          "invalid_arguments",
          submittedFields(rawParams),
          schemaErrors,
        );
        if (exhausted) {
          return {
            content: [
              {
                type: "text",
                text: `参数校验失败且已达到最大修复次数上限（${state.maxRepairAttempts} 次），终止会话：\n${schemaErrors.join("\n")}`,
              },
            ],
            details: { ok: false, errors: schemaErrors, exhausted: true },
            isError: true,
            terminate: true,
          };
        }
        return {
          content: [
            {
              type: "text",
              text: `submit_report 参数格式未通过校验（剩余修复机会：${remainingRepairs} 次）：\n${schemaErrors.join("\n")}`,
            },
          ],
          details: { ok: false, errors: schemaErrors, remainingRepairs },
          isError: true,
        };
      }
      const parsed = parsedResult.data;
      const submitted = submittedFields(parsed);
      const submittedSectionIds = submitted.filter(
        (field): field is PatchableSectionId => field !== "finalize",
      );

      if (state.allowedSections) {
        const disallowed = submittedSectionIds.filter((sec) => !state.allowedSections!.has(sec));
        if (disallowed.length > 0) {
          const allowedList = [...state.allowedSections].join(", ");
          const errMsg = `[patch] 当前为局部更新模式，仅允许提交指定板块 [${allowedList}]，禁止修改未授权板块 [${disallowed.join(", ")}]；请移除未授权字段后重试。`;
          const { exhausted, remainingRepairs } = recordValidationFailure(
            state,
            "rejected",
            submitted,
            [errMsg],
          );
          if (exhausted) {
            return {
              content: [
                {
                  type: "text",
                  text: `校验失败且已达到最大修复次数上限（${state.maxRepairAttempts} 次），终止会话：\n${errMsg}`,
                },
              ],
              details: { ok: false, errors: [{ section: "patch", message: errMsg }], exhausted: true },
              isError: true,
              terminate: true,
            };
          }
          return {
            content: [
              {
                type: "text",
                text: `${errMsg}（剩余修复机会：${remainingRepairs} 次）`,
              },
            ],
            details: { ok: false, errors: [{ section: "patch", message: errMsg }], remainingRepairs },
            isError: true,
          };
        }
      }

      // Build candidate draft to check completeness without polluting accepted sections on failure
      const candidateQuickStart =
        parsed.quickStart === null
          ? undefined
          : parsed.quickStart
            ? { ...parsed.quickStart, extractedCode: "" }
            : state.draft.quickStart;
      const candidateHealth =
        parsed.health === null ? undefined : (parsed.health ?? state.draft.health);
      const candidateDraft: ReportDraft = {
        ...state.draft,
        quickStart: candidateQuickStart,
        health: candidateHealth,
        ...(parsed.meta ? { meta: parsed.meta } : {}),
        ...(parsed.positioning ? { positioning: parsed.positioning } : {}),
        ...(parsed.howItWorks ? { howItWorks: parsed.howItWorks } : {}),
        ...(parsed.verdicts ? { verdicts: parsed.verdicts } : {}),
        ...(parsed.architecture ? { architecture: parsed.architecture } : {}),
        ...(parsed.tour ? { tour: parsed.tour } : {}),
        ...(parsed.gems ? { gems: parsed.gems } : {}),
        ...(parsed.comparison ? { comparison: parsed.comparison } : {}),
      };

      const errors = await validateReportSubmission(parsed, candidateDraft, {
        competitorCache,
        onWarning: recordWarning,
        ...validationConfig,
        repoRoot: canonicalRoot,
        readRanges: state.readRanges,
      });

      // Persist sections that had zero errors
      const failedSections = new Set(errors.map((e) => e.section.split("[")[0]));
      if (parsed.meta && !failedSections.has("meta")) state.draft.meta = parsed.meta;
      if (parsed.positioning && !failedSections.has("positioning"))
        state.draft.positioning = parsed.positioning;
      if (parsed.quickStart === null) {
        delete state.draft.quickStart;
      } else if (parsed.quickStart && !failedSections.has("quickStart")) {
        state.draft.quickStart = extractQuickStartDraft(canonicalRoot, parsed.quickStart);
      }
      if (parsed.howItWorks && !failedSections.has("howItWorks"))
        state.draft.howItWorks = parsed.howItWorks;
      if (parsed.verdicts && !failedSections.has("verdicts"))
        state.draft.verdicts = parsed.verdicts;
      if (parsed.architecture && !failedSections.has("architecture"))
        state.draft.architecture = parsed.architecture;
      if (parsed.tour && !failedSections.has("tour")) state.draft.tour = parsed.tour;
      if (parsed.gems && !failedSections.has("gems")) state.draft.gems = parsed.gems;
      if (parsed.comparison && !failedSections.has("comparison"))
        state.draft.comparison = parsed.comparison;
      if (parsed.health === null) {
        delete state.draft.health;
      } else if (parsed.health && !failedSections.has("health")) {
        state.draft.health = parsed.health;
      }

      if (state.patchedSections) {
        for (const sec of submittedSectionIds) {
          if (!failedSections.has(sec)) {
            state.patchedSections.add(sec);
          }
        }
      }

      if (errors.length === 0 && parsed.finalize && state.allowedSections) {
        const unpatched = [...state.allowedSections].filter(
          (sec) => !state.patchedSections?.has(sec),
        );
        if (unpatched.length > 0) {
          errors.push({
            section: "patch",
            message: `局部更新尚未提交目标板块 [${unpatched.join(", ")}]，请先更新并提交这些板块后再设置 finalize: true`,
          });
        }
      }

      if (errors.length > 0) {
        const formattedErrors = errors.map((e) => `[${e.section}] ${e.message}`);
        const { exhausted, remainingRepairs } = recordValidationFailure(
          state,
          "rejected",
          submitted,
          formattedErrors,
        );

        if (exhausted) {
          return {
            content: [
              {
                type: "text",
                text: `校验失败且已达到最大修复次数上限（${state.maxRepairAttempts} 次），终止会话：\n${state.lastValidationErrors.join("\n")}`,
              },
            ],
            details: { ok: false, errors, exhausted: true },
            isError: true,
            terminate: true,
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `以下板块校验未通过（剩余修复机会：${remainingRepairs} 次；已通过的板块已保留，只需重交出错板块）：\n${state.lastValidationErrors.join("\n")}`,
            },
          ],
          details: { ok: false, errors, remainingRepairs },
          isError: true,
        };
      }

      if (parsed.finalize) {
        state.draft.finalized = true;
        recordSubmitAttempt(state, { outcome: "finalized", submitted, errors: [] });
        return {
          content: [{ type: "text", text: "全部板块校验通过，报告已定稿。" }],
          details: { ok: true, finalized: true },
          terminate: true,
        };
      }

      recordSubmitAttempt(state, { outcome: "accepted", submitted, errors: [] });
      return {
        content: [
          {
            type: "text",
            text: "本次提交的板块校验通过并已暂存。补齐其余必填板块后请带 finalize: true 提交。",
          },
        ],
        details: { ok: true },
      };
    },
  };

  return [repoTreeTool, repoSearchTool, repoReadTool, submitReportTool];
}
