export {
  computeReadStats,
  draftFromPublishedReport,
  fencedCodeBlock,
  renderPublishedReportMarkdown,
  renderReportMarkdown,
  type ReadStats,
  type RenderContext,
} from "@repo-anatomy/schema";
import { findMarkdownSafetyIssues } from "./markdown-safety.js";
import { buildAllowedHosts } from "./validator.js";

/**
 * Final gate before report.md is written: re-parses the rendered document with the site's parser
 * and returns every raw-HTML node or link outside the allowlist. An empty list means safe to publish.
 */
export function findRenderedReportIssues(markdown: string, extraHosts: string[] = []): string[] {
  return findMarkdownSafetyIssues(markdown, buildAllowedHosts(extraHosts));
}
