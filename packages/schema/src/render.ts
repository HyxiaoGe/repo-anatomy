import {
  DIFFICULTY_LABELS,
  DOMAIN_LABELS,
  isValidOwnerRepo,
  type Evidence,
  type PublishedRepoMeta,
  type PublishedReportData,
  type PublishedReportSections,
  type ReportDraft,
  type VerdictEntry,
} from "./index.js";

export interface ReadRangeLike {
  path: string;
  startLine: number;
  endLine: number;
}

export interface ReadStats {
  files: number;
  lines: number;
}

export interface RenderContext {
  modelLabel: string;
  commitSha: string;
  ownerRepo?: string;
  /** Name used in the report title when there is no ownerRepo (local-repo runs). */
  repoLabel?: string;
  /** When the analysis ran (`Date` or `YYYY-MM-DD`); shown as the generation date. */
  generatedAt?: Date | string;
  /** Actual read ranges recorded during the session, used for programmatic stats on the code layer. */
  readRanges?: ReadRangeLike[];
  /** Precomputed read stats (from `report.json`), used when raw `readRanges` are not passed. */
  readStats?: ReadStats;
}

export const INLINE_CITATION_REGEX = /\[\[((?:(?!\[\[|\]\])[^\s#`<>])+)#L(\d+)(?:-L(\d+))?\]\]/g;
const CODE_SPAN_CITATION_REGEX = /(?<!`)`(\[\[(?:(?!\[\[|\]\])[^\s#`<>])+#L\d+(?:-L\d+)?\]\])`(?!`)/g;
const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/g;
const SAFE_PATH_SEGMENT = /^(?!.*(?:\[\[|\]\]))[\p{L}\p{M}\p{N}._@+\-[\]()$]+$/u;

/**
 * Renders arbitrary plain text as literal markdown text: newlines become spaces and every
 * ASCII punctuation character is backslash-escaped (CommonMark allows escaping all of them),
 * so the text cannot turn into HTML, markdown links, emphasis or headings.
 */
export function escapeMarkdownText(text: string): string {
  return text
    .replace(/\s*[\r\n]+\s*/g, " ")
    .replace(ASCII_PUNCTUATION, (ch) => `\\${ch}`);
}

/**
 * Renders arbitrary text as one inline code span. The fence is longer than any backtick run
 * inside the text, so backticks in file names or symbols cannot close the span early.
 */
export function codeSpan(text: string): string {
  const flat = text.replace(/[\r\n]+/g, " ");
  const longestRun = Math.max(0, ...(flat.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const pad = /^[`\s]|[`\s]$/.test(flat) ? " " : "";
  return `${fence}${pad}${flat}${pad}${fence}`;
}

/**
 * Escapes arbitrary plain text like escapeMarkdownText(), except matched backtick code spans
 * (`foo` or ``foo ` bar``) are preserved as safe inline code spans via codeSpan().
 * Unmatched backticks and empty backtick runs are escaped as literal backticks, while
 * everything outside code spans remains fully escaped (no links, emphasis, headings, or HTML).
 */
export function escapeMarkdownPreservingCodeSpans(text: string): string {
  const flat = text.replace(/\s*[\r\n]+\s*/g, " ");
  let out = "";
  let cursor = 0;

  while (cursor < flat.length) {
    const tickStart = flat.indexOf("`", cursor);
    if (tickStart === -1) {
      out += escapeMarkdownText(flat.slice(cursor));
      break;
    }

    if (tickStart > cursor) {
      out += escapeMarkdownText(flat.slice(cursor, tickStart));
    }

    let tickEnd = tickStart;
    while (tickEnd < flat.length && flat[tickEnd] === "`") {
      tickEnd += 1;
    }
    const tickLen = tickEnd - tickStart;

    let searchPos = tickEnd;
    let closeStart = -1;
    while (searchPos < flat.length) {
      const nextTick = flat.indexOf("`", searchPos);
      if (nextTick === -1) break;
      let nextEnd = nextTick;
      while (nextEnd < flat.length && flat[nextEnd] === "`") {
        nextEnd += 1;
      }
      if (nextEnd - nextTick === tickLen) {
        closeStart = nextTick;
        break;
      }
      searchPos = nextEnd;
    }

    if (closeStart === -1) {
      out += escapeMarkdownText(flat.slice(tickStart, tickEnd));
      cursor = tickEnd;
      continue;
    }

    const inner = flat.slice(tickEnd, closeStart);
    if (inner.trim().length === 0) {
      out += escapeMarkdownText(flat.slice(tickStart, closeStart + tickLen));
    } else {
      const trimmed =
        inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ")
          ? inner.slice(1, -1)
          : inner;
      out += codeSpan(trimmed);
    }
    cursor = closeStart + tickLen;
  }

  return out;
}

/** Collision-proof fenced code block: fence is always longer than any backtick run inside `code`. */
export function fencedCodeBlock(code: string, lang = ""): string {
  const longestRun = Math.max(2, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const safeLang = /^[A-Za-z0-9_+-]+$/.test(lang) ? lang : "";
  return `${fence}${safeLang}\n${code}\n${fence}`;
}

/**
 * Repository paths that may appear in citations and permalinks: Unicode letters/marks, digits and
 * `._@+-[]()$` per segment (for framework routes such as `app/(auth)/[id]/page.tsx`, `[...slug]`, `$id.tsx`),
 * `/` between segments, no `.`/`..` segments, and no `[[`/`]]` citation delimiters.
 * Still excludes spaces, backticks, angle brackets (`<>`), backslashes, and control/newline chars.
 */
export function isSafeRepoPath(path: string): boolean {
  if (!path || path.length > 300) return false;
  return path
    .split("/")
    .every((segment) => SAFE_PATH_SEGMENT.test(segment) && segment !== "." && segment !== "..");
}

/** Normalizes a repository-relative path for comparison ("./src//a.ts" -> "src/a.ts") without node:path. */
export function normalizeRepoRelPath(rawPath: string): string {
  const slashed = rawPath.replace(/\\/g, "/");
  if (slashed.length === 0) return ".";
  const isAbsolute = slashed.startsWith("/");
  const trailingSlash = slashed.endsWith("/");
  const segments: string[] = [];
  for (const part of slashed.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (!isAbsolute) {
        segments.push("..");
      }
    } else {
      segments.push(part);
    }
  }
  let out = segments.join("/");
  if (!out && !isAbsolute) {
    out = ".";
  }
  if (out && trailingSlash) {
    out += "/";
  }
  if (isAbsolute) {
    out = "/" + out;
  }
  return out.replace(/^(\.\/)+/, "");
}

function encodeRepoPathSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/\(/g, "%28").replace(/\)/g, "%29");
}

/** Commit-pinned GitHub blob URL with each path segment percent-encoded (including `(` and `)`). */
export function githubBlobUrl(
  ownerRepo: string,
  commitSha: string,
  relPath: string,
  anchor: string,
): string {
  const encodedPath = relPath.split("/").map(encodeRepoPathSegment).join("/");
  return `https://github.com/${ownerRepo}/blob/${commitSha}/${encodedPath}#${anchor}`;
}

export function canBuildPermalink(ownerRepo?: string, commitSha?: string): boolean {
  return Boolean(
    ownerRepo && commitSha && isValidOwnerRepo(ownerRepo) && /^[0-9a-f]{7,40}$/i.test(commitSha),
  );
}

/** Removes the backticks around citations that are the whole content of a code span. */
export function unwrapCodeSpanCitations(markdown: string): string {
  return markdown.replace(CODE_SPAN_CITATION_REGEX, "$1");
}

/**
 * Rewrites `[[path/to/file#L10-L42]]` into commit-pinned GitHub permalinks when ownerRepo & commitSha are available.
 * Citations whose path is not in the safe character set are left untouched (the validator rejects them).
 */
export function rewriteCitationsToPermalinks(
  markdown: string,
  ownerRepo?: string,
  commitSha?: string,
): string {
  if (!ownerRepo || !commitSha || !canBuildPermalink(ownerRepo, commitSha)) return markdown;
  return unwrapCodeSpanCitations(markdown).replace(
    INLINE_CITATION_REGEX,
    (full, relPath: string, start: string, end?: string) => {
      const clean = normalizeRepoRelPath(relPath);
      if (!isSafeRepoPath(clean)) return full;
      const anchor = end ? `L${start}-L${end}` : `L${start}`;
      return `[${codeSpan(`${clean}#${anchor}`)}](${githubBlobUrl(ownerRepo, commitSha, clean, anchor)})`;
    },
  );
}

export function computeReadStats(readRanges: ReadRangeLike[] = []): ReadStats {
  const byFile = new Map<string, Set<number>>();
  for (const r of readRanges) {
    const norm = normalizeRepoRelPath(r.path);
    let set = byFile.get(norm);
    if (!set) {
      set = new Set<number>();
      byFile.set(norm, set);
    }
    for (let n = r.startLine; n <= r.endLine; n++) {
      set.add(n);
    }
  }
  let lines = 0;
  for (const set of byFile.values()) lines += set.size;
  return { files: byFile.size, lines };
}

function formatEvidenceLink(ev: Evidence, ctx: RenderContext): string {
  const path = normalizeRepoRelPath(ev.path);
  const anchor = `L${ev.startLine}-L${ev.endLine}`;
  const label = codeSpan(`${path}#${anchor}`);
  const symbol = codeSpan(ev.symbol);
  if (ctx.ownerRepo && canBuildPermalink(ctx.ownerRepo, ctx.commitSha) && isSafeRepoPath(path)) {
    return `[${label}](${githubBlobUrl(ctx.ownerRepo, ctx.commitSha, path, anchor)})（${symbol}）`;
  }
  return `${label}（${symbol}）`;
}

function formatVerdictEntry(entry: VerdictEntry, ctx: RenderContext): string {
  const text = escapeMarkdownPreservingCodeSpans(entry.text);
  const badges: string[] = [];

  if (entry.basis === "general") {
    badges.push("依据：经验判断");
  } else {
    const basisLabel = entry.basis === "source" ? "源码依据" : "文档依据";
    const evLinks = (entry.evidence ?? []).map((e) => formatEvidenceLink(e, ctx)).join("；");
    if (evLinks) badges.push(`${basisLabel}：${evLinks}`);
  }

  if (entry.relatedTourStep !== undefined) {
    badges.push(`→ 源码 Step ${entry.relatedTourStep}`);
  }
  if (entry.relatedGem !== undefined) {
    badges.push(`→ 亮点 ${entry.relatedGem}`);
  }

  return `- ${text}\n  *${badges.join(" · ")}*`;
}

function resolveRenderDate(generatedAt?: Date | string): string {
  if (typeof generatedAt === "string") {
    if (/^\d{4}-\d{2}-\d{2}$/.test(generatedAt)) return generatedAt;
    const parsed = new Date(generatedAt);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  } else if (generatedAt instanceof Date && !Number.isNaN(generatedAt.getTime())) {
    return generatedAt.toISOString().slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

/**
 * Renders a validated dual-layer draft into report.md.
 * Layer 1 (Overview): positioning (+ verbatim quickStart), howItWorks, structured verdicts, comparison (& optional health).
 * Layer 2 (Code Deep Dive): programmatic read stats + coreEntrypoints, architecture, tour, gems.
 */
export function renderReportMarkdown(draft: ReportDraft, ctx: RenderContext): string {
  const lines: string[] = [];
  const text = escapeMarkdownText;
  const rewrite = (md: string) => rewriteCitationsToPermalinks(md, ctx.ownerRepo, ctx.commitSha);
  const date = resolveRenderDate(ctx.generatedAt);

  if (draft.meta) {
    const meta = draft.meta;
    const repoTitle =
      ctx.ownerRepo && isValidOwnerRepo(ctx.ownerRepo)
        ? ctx.ownerRepo
        : text(ctx.repoLabel ?? "未命名仓库");
    lines.push(`# ${repoTitle} 项目透视与源码解读`, "");
    lines.push(`> ${text(meta.oneLiner)}`, "");
    lines.push(
      `- **主语言**：${text(meta.primaryLanguage)}`,
      `- **领域**：${meta.domains.map((d) => text(DOMAIN_LABELS[d] ?? d)).join(" / ")}`,
      ...(meta.bestFor ? [`- **适用场景**：${text(meta.bestFor)}`] : []),
      `- **源码阅读难度**：${text(DIFFICULTY_LABELS[meta.difficulty] ?? meta.difficulty)}`,
      `- **核心入口**：${meta.coreEntrypoints.map((p) => codeSpan(p)).join(", ")}`,
      ...(meta.competitors.length > 0
        ? [`- **同类竞品**：${meta.competitors.map((c) => codeSpan(c)).join(", ")}`]
        : []),
      `- **生成信息**：由 ${codeSpan(ctx.modelLabel)} 基于 commit ${codeSpan(ctx.commitSha.slice(0, 7))} 生成于 ${date}`,
      "",
    );
  }

  // ==================== LAYER 1: 快速了解 ====================
  if (draft.positioning) {
    lines.push("## 1. 它是干嘛的与走红背景", "", draft.positioning.markdown.trim(), "");
    if (draft.quickStart && draft.quickStart.extractedCode.trim()) {
      lines.push(
        "### 上手体感",
        "",
        escapeMarkdownPreservingCodeSpans(draft.quickStart.description),
        "",
        fencedCodeBlock(draft.quickStart.extractedCode, draft.quickStart.lang ?? ""),
        "",
        `*原样摘自：${formatEvidenceLink(draft.quickStart.source, ctx)}*`,
        "",
      );
    }
  }

  if (draft.howItWorks) {
    lines.push("## 2. 核心工作原理", "", draft.howItWorks.markdown.trim(), "");
  }

  if (draft.verdicts) {
    lines.push("## 3. 真本事与适用边界", "");
    lines.push("### 真本事", "");
    for (const s of draft.verdicts.strengths) {
      lines.push(formatVerdictEntry(s, ctx));
    }
    lines.push("", "### 局限与不适用边界", "");
    for (const l of draft.verdicts.limits) {
      lines.push(formatVerdictEntry(l, ctx));
    }
    lines.push("");
  }

  if (draft.comparison) {
    lines.push("## 4. 同类项目怎么选", "", rewrite(draft.comparison.markdown.trim()), "");
  }

  if (draft.health) {
    lines.push("## 5. 项目健康度", "", rewrite(draft.health.markdown.trim()), "");
  }

  // ==================== LAYER 2: 源码深度解读 ====================
  if (
    draft.architecture ||
    (draft.tour && draft.tour.length > 0) ||
    (draft.gems && draft.gems.length > 0)
  ) {
    lines.push("---", "");
    const stats =
      ctx.readStats ??
      (ctx.readRanges && ctx.readRanges.length > 0 ? computeReadStats(ctx.readRanges) : undefined);
    if (stats && stats.files > 0) {
      lines.push(
        `> **以下为源码深度解读部分**：基于本次实际精读 **${stats.files} 个仓库文件（共 ${stats.lines} 行内容）** 生成，所有源码定位均锁定于 commit ${codeSpan(ctx.commitSha.slice(0, 7))}。`,
        "",
      );
    }
  }

  if (draft.architecture) {
    lines.push("## 6. 源码级架构与模块映射", "", rewrite(draft.architecture.markdown.trim()), "");
  }

  if (draft.tour && draft.tour.length > 0) {
    lines.push("## 7. 源码阅读路线", "");
    for (let i = 0; i < draft.tour.length; i++) {
      const step = draft.tour[i];
      lines.push(`### Step ${i + 1}：${text(step.title)}`, "");
      lines.push(rewrite(step.summary.trim()), "");
      lines.push(
        `**源码定位**：${step.evidence.map((e) => formatEvidenceLink(e, ctx)).join("；")}`,
        "",
      );
    }
  }

  if (draft.gems && draft.gems.length > 0) {
    lines.push("## 8. 3 个值得借鉴的工程亮点", "");
    for (let i = 0; i < draft.gems.length; i++) {
      const gem = draft.gems[i];
      lines.push(`### 亮点 ${i + 1}：${text(gem.title)}`, "");
      lines.push(rewrite(gem.summary.trim()), "");
      lines.push(
        `**源码定位**：${gem.evidence.map((e) => formatEvidenceLink(e, ctx)).join("；")}`,
        "",
      );
    }
  }

  return lines.join("\n");
}

/** Reconstructs a ReportDraft from published `meta.json` + `report.json` (`finalized` defaults to `true`). */
export function draftFromPublishedReport(
  meta: PublishedRepoMeta,
  reportData: Pick<PublishedReportData, "sections">,
  finalized = true,
): ReportDraft {
  return {
    meta: {
      oneLiner: meta.oneLiner,
      ...(meta.bestFor ? { bestFor: meta.bestFor } : {}),
      primaryLanguage: meta.primaryLanguage,
      domains: meta.domains,
      difficulty: meta.difficulty,
      coreEntrypoints: meta.coreEntrypoints,
      competitors: meta.competitors,
      lang: meta.lang,
    },
    ...reportData.sections,
    finalized,
  };
}

/** Pure deterministic renderer turning `(meta.json, report.json)` into `report.md`. */
export function renderPublishedReportMarkdown(
  meta: PublishedRepoMeta,
  reportData: Pick<PublishedReportData, "sections" | "readStats">,
): string {
  const draft = draftFromPublishedReport(meta, reportData, true);
  return renderReportMarkdown(draft, {
    modelLabel: meta.model,
    commitSha: meta.commitSha,
    ownerRepo: meta.ownerRepo,
    generatedAt: meta.generatedAt,
    readStats: reportData.readStats,
  });
}

/**
 * Extracts all already-verified file/line ranges cited inside a published report's sections.
 * Used when starting a section-level patch run at the same commitSha so unchanged citations in
 * partially-edited sections (e.g. keeping 3 verdicts while editing 1) remain valid without
 * excusing any newly added citations from calling `repo_read`.
 */
export function extractVerifiedRangesFromSections(
  sections: Partial<PublishedReportSections>,
): ReadRangeLike[] {
  const ranges: ReadRangeLike[] = [];
  const pushEvidence = (ev?: Evidence) => {
    if (!ev) return;
    ranges.push({
      path: normalizeRepoRelPath(ev.path),
      startLine: ev.startLine,
      endLine: ev.endLine,
    });
  };
  const scanInline = (md?: string) => {
    if (!md) return;
    for (const match of unwrapCodeSpanCitations(md).matchAll(INLINE_CITATION_REGEX)) {
      const startLine = Number(match[2]);
      const endLine = match[3] ? Number(match[3]) : startLine;
      if (Number.isSafeInteger(startLine) && Number.isSafeInteger(endLine) && endLine >= startLine) {
        ranges.push({
          path: normalizeRepoRelPath(match[1]),
          startLine,
          endLine,
        });
      }
    }
  };

  if (sections.quickStart) {
    pushEvidence(sections.quickStart.source);
  }
  if (sections.verdicts) {
    for (const entry of [...sections.verdicts.strengths, ...sections.verdicts.limits]) {
      for (const ev of entry.evidence ?? []) pushEvidence(ev);
    }
  }
  if (sections.tour) {
    for (const step of sections.tour) {
      for (const ev of step.evidence) pushEvidence(ev);
      scanInline(step.summary);
    }
  }
  if (sections.gems) {
    for (const gem of sections.gems) {
      for (const ev of gem.evidence) pushEvidence(ev);
      scanInline(gem.summary);
    }
  }
  scanInline(sections.comparison?.markdown);
  scanInline(sections.health?.markdown);
  scanInline(sections.architecture?.markdown);

  return ranges;
}
