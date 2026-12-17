import type { Evidence, ReportDraft } from "@repo-anatomy/schema";
import {
  codeSpan,
  escapeMarkdownText,
  findMarkdownSafetyIssues,
  isSafeRepoPath,
} from "./markdown-safety.js";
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
  generatedAt?: Date;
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

/**
 * Renders a validated draft into report.md.
 * Model-written markdown fields have passed validator.ts; every model-written plain-text field
 * (titles, one-liner, domains, ...) is escaped here, and paths/symbols are emitted as code spans,
 * so none of them can inject HTML, links or markdown structure into the report.
 */
export function renderReportMarkdown(draft: ReportDraft, ctx: RenderContext): string {
  const lines: string[] = [];
  const text = escapeMarkdownText;
  const rewrite = (md: string) => rewriteCitationsToPermalinks(md, ctx.ownerRepo, ctx.commitSha);
  const date = (ctx.generatedAt ?? new Date()).toISOString().slice(0, 10);

  if (draft.meta) {
    const meta = draft.meta;
    lines.push(`# ${text(meta.title)}`, "");
    lines.push(`> ${text(meta.oneLiner)}`, "");
    lines.push(
      `- **主语言**：${text(meta.primaryLanguage)}`,
      `- **领域**：${meta.domains.map(text).join(" / ")}`,
      `- **阅读难度**：${text(meta.difficulty)}`,
      `- **核心入口**：${meta.coreEntrypoints.map((p) => codeSpan(p)).join(", ")}`,
      ...(meta.competitors.length > 0
        ? [`- **同类竞品**：${meta.competitors.map((c) => codeSpan(c)).join(", ")}`]
        : []),
      `- **生成信息**：由 ${codeSpan(ctx.modelLabel)} 基于 commit ${codeSpan(ctx.commitSha.slice(0, 7))} 生成于 ${date}`,
      "",
    );
  }

  if (draft.positioning) {
    lines.push("## 1. 一句话定位与走红背景", "", rewrite(draft.positioning.markdown.trim()), "");
  }
  if (draft.architecture) {
    lines.push("## 2. 核心架构图", "", rewrite(draft.architecture.markdown.trim()), "");
  }
  if (draft.tour && draft.tour.length > 0) {
    lines.push("## 3. 源码阅读路线", "");
    for (const step of draft.tour) {
      lines.push(`### Step ${step.step}：${text(step.title)}`, "");
      lines.push(rewrite(step.summary.trim()), "");
      lines.push(
        `**源码定位**：${step.evidence.map((e) => formatEvidenceLink(e, ctx)).join("；")}`,
        "",
      );
    }
  }
  if (draft.gems && draft.gems.length > 0) {
    lines.push("## 4. 3 个值得借鉴的工程亮点", "");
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
  if (draft.comparison) {
    lines.push("## 5. 选型边界与同类对比", "", rewrite(draft.comparison.markdown.trim()), "");
  }
  if (draft.health) {
    lines.push("## 6. 项目健康度", "", rewrite(draft.health.markdown.trim()), "");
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
