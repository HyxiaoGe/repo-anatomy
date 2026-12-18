import {
  DIFFICULTY_LABELS,
  DOMAIN_LABELS,
  isValidOwnerRepo,
  type Evidence,
  type ReportDraft,
  type VerdictEntry,
} from "@repo-anatomy/schema";
import {
  codeSpan,
  escapeMarkdownPreservingCodeSpans,
  escapeMarkdownText,
  findMarkdownSafetyIssues,
  isSafeRepoPath,
} from "./markdown-safety.js";
import type { ReadRangeRecord } from "./tools/index.js";
import {
  buildAllowedHosts,
  canBuildPermalink,
  githubBlobUrl,
  normalizeRepoRelPath,
  rewriteCitationsToPermalinks,
} from "./validator.js";

export interface RenderContext {
  modelLabel: string;
  commitSha: string;
  ownerRepo?: string;
  /** Name used in the report title when there is no ownerRepo (local-repo runs). */
  repoLabel?: string;
  /** When the analysis ran; shown as the generation date. */
  generatedAt?: Date;
  /** Actual read ranges recorded during the session, used for programmatic stats on the code layer. */
  readRanges?: ReadRangeRecord[];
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

/** Collision-proof fenced code block: fence is always longer than any backtick run inside `code`. */
export function fencedCodeBlock(code: string, lang = ""): string {
  const longestRun = Math.max(2, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const safeLang = /^[A-Za-z0-9_+-]+$/.test(lang) ? lang : "";
  return `${fence}${safeLang}\n${code}\n${fence}`;
}

function computeReadStats(readRanges: ReadRangeRecord[] = []): { files: number; lines: number } {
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

/**
 * Renders a validated dual-layer draft into report.md.
 * Layer 1 (Overview): positioning (+ verbatim quickStart), howItWorks, structured verdicts, comparison (& optional health).
 * Layer 2 (Code Deep Dive): programmatic read stats + coreEntrypoints, architecture, tour, gems.
 */
export function renderReportMarkdown(draft: ReportDraft, ctx: RenderContext): string {
  const lines: string[] = [];
  const text = escapeMarkdownText;
  const rewrite = (md: string) => rewriteCitationsToPermalinks(md, ctx.ownerRepo, ctx.commitSha);
  const date = (ctx.generatedAt ?? new Date()).toISOString().slice(0, 10);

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
  if (draft.architecture || (draft.tour && draft.tour.length > 0) || (draft.gems && draft.gems.length > 0)) {
    lines.push("---", "");
    if (ctx.readRanges && ctx.readRanges.length > 0) {
      const stats = computeReadStats(ctx.readRanges);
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

/**
 * Final gate before report.md is written: re-parses the rendered document with the site's parser
 * and returns every raw-HTML node or link outside the allowlist. An empty list means safe to publish.
 */
export function findRenderedReportIssues(markdown: string, extraHosts: string[] = []): string[] {
  return findMarkdownSafetyIssues(markdown, buildAllowedHosts(extraHosts));
}
