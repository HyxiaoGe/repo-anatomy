import { readFileSync, realpathSync } from "node:fs";
import { posix, relative, sep } from "node:path";
import {
  findUnsafeMermaidDirectives,
  isValidOwnerRepo,
  type Evidence,
  type ReportDraft,
  type SubmitReportArgs,
  type VerdictEntry,
} from "@repo-anatomy/schema";
import { JSDOM } from "jsdom";
import {
  codeSpan,
  collectInlineCodeAndLinks,
  extractMermaidBlocks,
  extractMermaidNodes,
  findLinksInCodePreservingText,
  findLinksInPlainText,
  findMarkdownSafetyIssues,
  isSafeRepoPath,
  parseMarkdown,
} from "./markdown-safety.js";
import { assertReadableSourceFile, safeResolveInRepo, splitSourceLines } from "./safe-fs.js";
import type { ReadRangeRecord } from "./tools/index.js";

export interface ValidationErrorItem {
  section: string;
  message: string;
}

/** "unknown" means existence could not be confirmed (rate limit, network error): warn, never fail. */
export type CompetitorStatus = "exists" | "missing" | "unknown";

export interface CompetitorCheckResult {
  status: CompetitorStatus;
  detail?: string;
}

export interface ValidationOptions {
  repoRoot: string;
  readRanges: ReadRangeRecord[];
  /** The analyzed repository ("owner/repo"), so self-references in comparison are not treated as competitors. */
  ownerRepo?: string;
  allowedHosts?: string[];
  checkCompetitorsOnline?: boolean;
  githubToken?: string;
  /** Test/injection hook. `true`/`false` are accepted as exists/missing for backward compatibility. */
  competitorChecker?: (ownerRepo: string) => Promise<boolean | CompetitorStatus>;
  /** Per-run cache so repair attempts do not re-query GitHub for the same competitor. */
  competitorCache?: Map<string, CompetitorCheckResult>;
  /** Receives non-blocking findings (e.g. competitors that could not be confirmed). */
  onWarning?: (message: string) => void;
}

const CITATION_REGEX = /\[\[((?:(?!\[\[|\]\])[^\s#`<>])+)#L(\d+)(?:-L(\d+))?\]\]/g;
// `<` followed by a letter or "/" reads as an HTML tag. Strict-mode Mermaid sanitizes labels with
// DOMPurify, so "Record<string, Env>" renders as "Record". Line breaks (<br>, <br/>) are allowed.
const MERMAID_TAG_LIKE = /<(?!br\s*\/?>)[A-Za-z/!]/gi;

/** Snippets in mermaid blocks that strict-mode rendering would strip as HTML tags. */
export function findMermaidTagLikeText(markdown: string): string[] {
  const found: string[] = [];
  for (const code of extractMermaidBlocks(markdown)) {
    for (const line of code.split("\n")) {
      for (const m of line.matchAll(MERMAID_TAG_LIKE)) {
        const index = m.index ?? 0;
        found.push(line.slice(Math.max(0, index - 20), index + 25).trim());
      }
    }
  }
  return found;
}

// The model sometimes wraps a citation in a code span: `[[path#L1-L9]]`. Rewritten as-is, the
// backticks split the link markup into two code spans and the raw URL shows up on the page.
const CODE_SPAN_CITATION_REGEX = /(?<!`)`(\[\[(?:(?!\[\[|\]\])[^\s#`<>])+#L\d+(?:-L\d+)?\]\])`(?!`)/g;

/** Removes the backticks around citations that are the whole content of a code span. */
export function unwrapCodeSpanCitations(markdown: string): string {
  return markdown.replace(CODE_SPAN_CITATION_REGEX, "$1");
}

const CITATION_EXACT = /^\[\[((?:(?!\[\[|\]\])[^\s#`<>])+)#L(\d+)(?:-L(\d+))?\]\]$/;
const DOUBLE_BRACKETS = /\[\[(?:(?!\[\[|\]\])[^\r\n])*\]\]/g;

interface TextNode {
  type: string;
  value?: string;
  children?: TextNode[];
}

/**
 * `[[...]]` in prose that is not a valid citation (e.g. `[[go.mod]]` without lines) is never turned
 * into a link and shows up on the page as literal brackets. Code spans and code blocks are skipped,
 * so things like TOML's `[[bin]]` stay allowed there.
 */
function findMalformedCitations(markdown: string): string[] {
  const found: string[] = [];
  const visit = (node: TextNode) => {
    if (node.type === "text" && node.value) {
      for (const m of node.value.matchAll(DOUBLE_BRACKETS)) {
        if (!CITATION_EXACT.test(m[0])) found.push(m[0]);
      }
    }
    node.children?.forEach(visit);
  };
  visit(parseMarkdown(markdown) as unknown as TextNode);
  return found;
}

let mermaidInitPromise: Promise<{ parse: (code: string) => Promise<unknown> }> | null = null;

async function getMermaidParser(): Promise<{ parse: (code: string) => Promise<unknown> }> {
  if (!mermaidInitPromise) {
    mermaidInitPromise = (async () => {
      const dom = new JSDOM("<!doctype html><html><body></body></html>", {
        pretendToBeVisual: true,
      });
      const win = dom.window as unknown as Record<string, unknown>;
      for (const k of [
        "window",
        "document",
        "navigator",
        "Element",
        "HTMLElement",
        "SVGElement",
        "DOMParser",
        "Node",
      ]) {
        if (!(k in globalThis)) {
          Object.defineProperty(globalThis, k, { value: win[k], configurable: true });
        }
      }
      const mod = await import("mermaid");
      const mermaid = mod.default;
      mermaid.initialize({ startOnLoad: false, securityLevel: "strict" });
      return mermaid;
    })();
  }
  return mermaidInitPromise;
}

/** Normalizes a repository-relative path for comparison ("./src//a.ts" -> "src/a.ts"). */
export function normalizeRepoRelPath(path: string): string {
  return posix.normalize(path.replace(/\\/g, "/")).replace(/^(\.\/)+/, "");
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Resolves a cited path through safe-fs and returns its canonical repository-relative form.
 * Paths with characters that could break markdown links or code spans are rejected.
 */
function resolveCitedFile(
  repoRoot: string,
  rawPath: string,
): { abs: string; rel: string } | { error: string } {
  try {
    const canonicalRoot = realpathSync(repoRoot);
    const abs = safeResolveInRepo(canonicalRoot, rawPath);
    assertReadableSourceFile(abs, rawPath);
    const rel = relative(canonicalRoot, abs).split(sep).join("/");
    if (!isSafeRepoPath(rel)) {
      return {
        error: `路径包含不支持的字符（每段允许字母、数字和 ._@+-[]()$，禁止空格、反引号、尖括号或连续双括号）: ${rawPath}，请改为引用其他文件`,
      };
    }
    return { abs, rel };
  } catch (err) {
    return { error: errorText(err) };
  }
}

function isLineRead(readRanges: ReadRangeRecord[], rel: string, line: number): boolean {
  return readRanges.some(
    (r) => normalizeRepoRelPath(r.path) === rel && r.startLine <= line && line <= r.endLine,
  );
}

/**
 * First line in [startLine, endLine] that repo_read never returned, or null when every line was read.
 * This is the rule for all citations: a citation may be as long as the code that was actually read,
 * so no separate length limit is needed (each repo_read returns at most 250 lines and costs budget).
 */
function firstUnreadLine(
  readRanges: ReadRangeRecord[],
  rel: string,
  startLine: number,
  endLine: number,
): number | null {
  for (let n = startLine; n <= endLine; n++) {
    if (!isLineRead(readRanges, rel, n)) return n;
  }
  return null;
}

function validateEvidenceItem(
  section: string,
  ev: Evidence,
  repoRoot: string,
  readRanges: ReadRangeRecord[],
  errors: ValidationErrorItem[],
): void {
  const ref = `${ev.path}#L${ev.startLine}-L${ev.endLine}`;
  const resolved = resolveCitedFile(repoRoot, ev.path);
  if ("error" in resolved) {
    errors.push({ section, message: `引用路径无效 (${ev.path}): ${resolved.error}` });
    return;
  }

  const lines = splitSourceLines(readFileSync(resolved.abs, "utf8"));
  if (ev.startLine < 1 || ev.endLine > lines.length || ev.endLine < ev.startLine) {
    errors.push({
      section,
      message: `引用行号越界 (${ref}，文件共 ${lines.length} 行)`,
    });
    return;
  }

  const symbolFound = lines
    .slice(ev.startLine - 1, ev.endLine)
    .some((line) => line.includes(ev.symbol));
  if (!symbolFound) {
    errors.push({
      section,
      message: `引用符号 "${ev.symbol}" 未出现在 ${ref}`,
    });
    return;
  }

  const unread = firstUnreadLine(readRanges, resolved.rel, ev.startLine, ev.endLine);
  if (unread !== null) {
    errors.push({
      section,
      message: `未实际读取过引用范围 ${ref}：第 ${unread} 行起没有用 repo_read 读过。引用范围内的每一行都必须读过，请先读取或缩小引用范围`,
    });
  }
}

function validateInlineCitations(
  section: string,
  markdown: string,
  repoRoot: string,
  readRanges: ReadRangeRecord[],
  errors: ValidationErrorItem[],
): void {
  for (const bad of findMalformedCitations(markdown)) {
    errors.push({
      section,
      message: `引用格式不对：${bad}。源码引用必须写成 [[路径#L起始行-L结束行]] 或 [[路径#L行号]]；只提文件不引用具体行时，直接用反引号写路径`,
    });
  }
  for (const match of markdown.matchAll(CITATION_REGEX)) {
    const rawPath = match[1];
    const startLine = Number(match[2]);
    const endLine = match[3] ? Number(match[3]) : startLine;
    const citation = `[[${rawPath}#L${startLine}${match[3] ? `-L${endLine}` : ""}]]`;

    const resolved = resolveCitedFile(repoRoot, rawPath);
    if ("error" in resolved) {
      errors.push({ section, message: `正文引用路径无效 (${citation}): ${resolved.error}` });
      continue;
    }

    const lines = splitSourceLines(readFileSync(resolved.abs, "utf8"));
    if (startLine < 1 || endLine > lines.length || endLine < startLine) {
      errors.push({
        section,
        message: `正文引用行号越界 (${citation}，文件共 ${lines.length} 行)`,
      });
      continue;
    }

    const unread = firstUnreadLine(readRanges, resolved.rel, startLine, endLine);
    if (unread !== null) {
      errors.push({
        section,
        message: `正文引用 ${citation} 包含未用 repo_read 读过的行（第 ${unread} 行起），引用范围内的每一行都必须读过`,
      });
    }
  }
}

function validateOutputSafety(
  section: string,
  markdown: string,
  allowedHosts: ReadonlySet<string>,
  errors: ValidationErrorItem[],
): void {
  for (const issue of findMarkdownSafetyIssues(markdown, allowedHosts)) {
    errors.push({ section, message: issue });
  }
}

async function validateMermaidBlocks(
  section: string,
  markdown: string,
  errors: ValidationErrorItem[],
): Promise<void> {
  const nodes = extractMermaidNodes(markdown);
  if (nodes.length === 0) return;

  for (const node of nodes) {
    if (node.lang !== "mermaid") {
      errors.push({
        section,
        message: `Mermaid 代码块语言标识必须写小写 \`mermaid\`（当前为 \`${node.lang}\`）`,
      });
    }
    for (const unsafe of findUnsafeMermaidDirectives(node.code)) {
      errors.push({ section, message: unsafe });
    }
  }

  for (const snippet of findMermaidTagLikeText(markdown)) {
    errors.push({
      section,
      message: `Mermaid 图里的尖括号会被当成 HTML 标签清理掉（站点以 strict 模式渲染）：${snippet}。请改用 #lt; 和 #gt;，例如 Record#lt;string, Env#gt;；换行用 <br/>`,
    });
  }

  const mermaid = await getMermaidParser();
  for (let i = 0; i < nodes.length; i++) {
    try {
      await mermaid.parse(nodes[i].code);
    } catch (err) {
      const firstLine = errorText(err).split("\n")[0].slice(0, 140);
      errors.push({
        section,
        message: `Mermaid 图表 #${i + 1} 语法错误: ${firstLine}`,
      });
    }
  }
}

/** Hosts that model-written links may point to: GitHub plus any configured extras (e.g. the project homepage). */
export function buildAllowedHosts(extraHosts: string[] = []): Set<string> {
  return new Set(["github.com", "docs.github.com", ...extraHosts.map((h) => h.toLowerCase())]);
}

/**
 * Plain-text fields (one-liner, language, step and gem titles, ...) are rendered escaped, but GFM still turns
 * bare URLs, www. addresses and e-mail addresses in them into links, so they must not contain any.
 */
function validatePlainText(
  section: string,
  field: string,
  value: string,
  errors: ValidationErrorItem[],
): void {
  const urls = findLinksInPlainText(value);
  if (urls.length > 0) {
    errors.push({
      section,
      message: `${field} 是纯文本字段，不能包含网址或邮箱地址（渲染时会被自动转成链接）: ${urls.join(", ")}`,
    });
  }
}

function validateInlineCodePlainText(
  section: string,
  field: string,
  value: string,
  errors: ValidationErrorItem[],
): void {
  const urls = findLinksInCodePreservingText(value);
  if (urls.length > 0) {
    errors.push({
      section,
      message: `${field} 除反引号行内代码外是纯文本字段，正文中不能包含裸网址或邮箱地址: ${urls.join(", ")}`,
    });
  }
}

// First path segments on github.com that are site pages, not repository owners.
const GITHUB_RESERVED_OWNERS = new Set([
  "about", "apps", "codespaces", "collections", "contact", "enterprise", "events", "explore",
  "features", "issues", "login", "marketplace", "new", "notifications", "orgs", "pricing",
  "pulls", "readme", "search", "security", "settings", "site", "sponsors", "topics",
  "trending", "users",
]);

function repoFromGitHubUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname.toLowerCase() !== "github.com") return null;
  const [owner, repo] = parsed.pathname.split("/").filter(Boolean);
  if (!owner || !repo || GITHUB_RESERVED_OWNERS.has(owner.toLowerCase())) return null;
  const candidate = `${owner}/${repo.replace(/\.git$/i, "")}`;
  return isValidOwnerRepo(candidate) ? candidate : null;
}

/** GitHub repositories a markdown text points to: `owner/repo` inline code and github.com/owner/repo links. */
export function findRepoReferences(markdown: string): string[] {
  const { inlineCode, urls } = collectInlineCodeAndLinks(markdown);
  const refs = [
    ...inlineCode.filter(isValidOwnerRepo),
    ...urls.map(repoFromGitHubUrl).filter((r): r is string => r !== null),
  ];
  return [...new Map(refs.map((r) => [r.toLowerCase(), r])).values()];
}

function pathExistsInRepo(repoRoot: string, relPath: string): boolean {
  try {
    safeResolveInRepo(repoRoot, relPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Every repository the comparison section refers to must be listed in meta.competitors, where its
 * existence is checked. Skips the analyzed repo itself, the project's own subpath exports
 * (e.g. `hono/tiny` when analyzing honojs/hono) and values that are paths inside the repository.
 */
function validateComparisonRepoReferences(
  section: string,
  comparisonMarkdown: string,
  competitors: string[],
  options: ValidationOptions,
  errors: ValidationErrorItem[],
): void {
  const listed = new Set(competitors.map((c) => c.toLowerCase()));
  const own = options.ownerRepo?.toLowerCase();
  const ownRepoName = own?.split("/")[1];

  for (const ref of findRepoReferences(comparisonMarkdown)) {
    const lower = ref.toLowerCase();
    if (lower === own) continue;
    if (ownRepoName && lower.split("/")[0] === ownRepoName) continue;
    if (pathExistsInRepo(options.repoRoot, ref)) continue;
    if (listed.has(lower)) continue;
    errors.push({
      section,
      message: `comparison 中引用的仓库 ${ref} 不在 meta.competitors 里。如果它是竞品，请把它加进 meta.competitors（会校验仓库是否存在）；如果它不是 GitHub 仓库（比如 npm 包的子路径或文件路径），请改成普通文字，不要写成 owner/repo 代码格式`,
    });
  }
}

/**
 * Checks whether a GitHub repository exists. Only HTTP 404 counts as "missing";
 * rate limiting, other HTTP errors and network failures are "unknown".
 */
export async function checkCompetitorOnGitHub(
  ownerRepo: string,
  githubToken?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CompetitorCheckResult> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "repo-anatomy",
  };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${ownerRepo}`, {
      headers,
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) return { status: "exists" };
    if (res.status === 404) return { status: "missing" };
    const rateLimited =
      res.status === 429 ||
      (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0");
    return {
      status: "unknown",
      detail: rateLimited
        ? `GitHub API 限流（HTTP ${res.status}），配置 GITHUB_TOKEN 后每小时 5000 次`
        : `GitHub API 返回 HTTP ${res.status}`,
    };
  } catch (err) {
    return { status: "unknown", detail: `GitHub API 请求失败: ${errorText(err)}` };
  }
}

async function resolveCompetitorStatus(
  ownerRepo: string,
  options: ValidationOptions,
): Promise<CompetitorCheckResult> {
  const cached = options.competitorCache?.get(ownerRepo);
  if (cached) return cached;

  let result: CompetitorCheckResult;
  if (options.competitorChecker) {
    const raw = await options.competitorChecker(ownerRepo);
    result = { status: raw === true ? "exists" : raw === false ? "missing" : raw };
  } else {
    result = await checkCompetitorOnGitHub(ownerRepo, options.githubToken);
  }
  options.competitorCache?.set(ownerRepo, result);
  return result;
}

function containsInlineCitation(markdown: string): boolean {
  CITATION_REGEX.lastIndex = 0;
  return CITATION_REGEX.test(markdown);
}

/** True for prose documentation files (README, docs/*, *.md/*.rst/*.txt) as opposed to source/config implementation files. */
export function isProseDocPath(relPath: string): boolean {
  const norm = normalizeRepoRelPath(relPath).toLowerCase();
  const base = posix.basename(norm);
  if (
    base.startsWith("readme") ||
    base.startsWith("license") ||
    base.startsWith("changelog") ||
    base.startsWith("contributing") ||
    norm.endsWith(".md") ||
    norm.endsWith(".mdx") ||
    norm.endsWith(".rst") ||
    norm.endsWith(".txt") ||
    norm.endsWith(".adoc")
  ) {
    return true;
  }
  const segs = norm.split("/");
  return segs[0] === "docs" || segs[0] === "doc";
}

const GENERAL_VERDICT_REPO_REF_PATTERNS: RegExp[] = [
  /\b(?:readme|changelog|contributing|roadmap)(?:\.[a-z0-9]+)?\b/i,
  /(?:本仓库|该仓库|仓库内|官方文档|项目文档|说明文档)/,
  /(?:文档|注释|源码|代码|配置文件?)(?:中|里|内)?\s*(?:记载|提到|提及|指出|写明|注明|声明|显示|表明|说明)/,
  /(?:据|根据|按照?)\s*(?:本仓库|仓库|官方|项目|作者)?\s*(?:文档|说明|注释|源码|代码)/,
];

function findDocOrRepoClaimInGeneralVerdict(text: string): string | null {
  for (const pattern of GENERAL_VERDICT_REPO_REF_PATTERNS) {
    const match = pattern.exec(text);
    if (match) return match[0];
  }
  return null;
}

function validateVerdictEntries(
  kind: "strengths" | "limits",
  entries: VerdictEntry[],
  options: ValidationOptions,
  errors: ValidationErrorItem[],
): void {
  const section = "verdicts";
  let sourceCount = 0;
  let generalCount = 0;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const label = `${kind}[${i + 1}]`;
    validateInlineCodePlainText(section, `${label}.text`, entry.text, errors);
    if (containsInlineCitation(entry.text) || findMalformedCitations(entry.text).length > 0) {
      errors.push({
        section,
        message: `${label}.text 是面向速览读者的白话结论，请勿在正文中写 [[path#L...]] 引用；证据请填在 ${label}.evidence 字段`,
      });
    }

    if (entry.basis === "general") {
      generalCount += 1;
      if (kind === "strengths") {
        errors.push({
          section,
          message: `${label}（真本事）禁止使用 basis="general" 经验判断，必须提供源码（source）或仓库文档/配置（docs）行级证据`,
        });
      }
      if (entry.evidence && entry.evidence.length > 0) {
        errors.push({
          section,
          message: `${label} 标记为 basis="general"（经验判断）时不应附带 evidence；若有源码或文档依据请改为 "source" 或 "docs"`,
        });
      }
      const smuggledClaim = findDocOrRepoClaimInGeneralVerdict(entry.text);
      if (smuggledClaim) {
        errors.push({
          section,
          message: `${label} 标记为 basis="general"（通用经验判断），但正文中引述了仓库文档或代码说法（"${smuggledClaim}"）；请改为 basis="docs"（或 "source"）并附上对应的行号 evidence`,
        });
      }
      continue;
    }

    const evList = entry.evidence ?? [];
    if (evList.length === 0) {
      errors.push({
        section,
        message: `${label} 标记为 basis="${entry.basis}" 时必须提供至少 1 条行级 evidence`,
      });
      continue;
    }

    for (const ev of evList) {
      validateEvidenceItem(section, ev, options.repoRoot, options.readRanges, errors);
    }

    if (entry.basis === "source") {
      sourceCount += 1;
      const hasNonDocFile = evList.some((ev) => !isProseDocPath(ev.path));
      if (!hasNonDocFile) {
        errors.push({
          section,
          message: `${label} 标记为 basis="source"，但引用的全是说明文档（${evList.map((e) => e.path).join(", ")}）；请引用真实源码文件，或将 basis 改为 "docs"`,
        });
      }
    }
  }

  if (kind === "strengths" && sourceCount < 2) {
    errors.push({
      section,
      message: `verdicts.strengths 至少需要 2 条基于真实源码实现的判断（basis="source"，当前为 ${sourceCount} 条）`,
    });
  }
  if (kind === "limits" && generalCount > 1) {
    errors.push({
      section,
      message: `verdicts.limits 至多允许 1 条 basis="general" 通用经验判断（当前为 ${generalCount} 条），其余局限必须提供源码或文档依据`,
    });
  }
}

function validateVerdictCrossLinks(
  verdicts: NonNullable<ReportDraft["verdicts"]>,
  draft: ReportDraft,
  isFinalizing: boolean,
  errors: ValidationErrorItem[],
): void {
  const all: Array<{ label: string; entry: VerdictEntry }> = [
    ...verdicts.strengths.map((entry, i) => ({ label: `strengths[${i + 1}]`, entry })),
    ...verdicts.limits.map((entry, i) => ({ label: `limits[${i + 1}]`, entry })),
  ];

  for (const { label, entry } of all) {
    if (entry.relatedTourStep !== undefined) {
      if (draft.tour) {
        if (entry.relatedTourStep > draft.tour.length) {
          errors.push({
            section: "verdicts",
            message: `${label}.relatedTourStep=${entry.relatedTourStep} 超出 tour 步骤总数（共 ${draft.tour.length} 步）`,
          });
        }
      } else if (isFinalizing) {
        errors.push({
          section: "verdicts",
          message: `${label} 引用了 relatedTourStep=${entry.relatedTourStep}，但 tour 板块尚未提交`,
        });
      }
    }

    if (entry.relatedGem !== undefined) {
      const maxGems = draft.gems ? draft.gems.length : 3;
      if (entry.relatedGem > maxGems) {
        errors.push({
          section: "verdicts",
          message: `${label}.relatedGem=${entry.relatedGem} 超出 gems 数量上限（共 ${maxGems} 项）`,
        });
      } else if (!draft.gems && isFinalizing) {
        errors.push({
          section: "verdicts",
          message: `${label} 引用了 relatedGem=${entry.relatedGem}，但 gems 板块尚未提交`,
        });
      }
    }
  }
}

/**
 * Validates newly submitted sections (and full completeness when finalize=true).
 * Returns exact per-section error items so the agent only fixes failing sections.
 */
export async function validateReportSubmission(
  submission: SubmitReportArgs,
  draft: ReportDraft,
  options: ValidationOptions,
): Promise<ValidationErrorItem[]> {
  const errors: ValidationErrorItem[] = [];
  const allowedHosts = buildAllowedHosts(options.allowedHosts);

  if (submission.meta) {
    const meta = submission.meta;
    // domains are fixed tag ids (schema enum), so only the free-text fields need checking.
    validatePlainText("meta", "oneLiner", meta.oneLiner, errors);
    validatePlainText("meta", "primaryLanguage", meta.primaryLanguage, errors);
    if (!meta.bestFor || meta.bestFor.trim().length < 10) {
      errors.push({
        section: "meta",
        message: "meta.bestFor 必填（至少 10 个字符，一句话说明最适合谁或什么场景使用）",
      });
    } else {
      validatePlainText("meta", "bestFor", meta.bestFor, errors);
    }

    for (const ep of submission.meta.coreEntrypoints) {
      const resolved = resolveCitedFile(options.repoRoot, ep);
      if ("error" in resolved) {
        errors.push({
          section: "meta",
          message: `coreEntrypoints 路径无效 (${ep}): ${resolved.error}`,
        });
      }
    }

    for (const comp of submission.meta.competitors) {
      if (!isValidOwnerRepo(comp)) {
        errors.push({ section: "meta", message: `竞品格式无效（应为 GitHub 的 owner/repo）: ${comp}` });
      }
    }

    if (options.checkCompetitorsOnline || options.competitorChecker) {
      for (const comp of submission.meta.competitors.filter(isValidOwnerRepo)) {
        const { status, detail } = await resolveCompetitorStatus(comp, options);
        if (status === "missing") {
          errors.push({
            section: "meta",
            message: `竞品仓库不存在于 GitHub: ${comp}`,
          });
        } else if (status === "unknown") {
          options.onWarning?.(
            `竞品 ${comp} 未能确认是否存在${detail ? `（${detail}）` : ""}，已保留，请人工复核`,
          );
        }
      }
    }
  }

  const overviewPlainSections: Array<[string, string | undefined]> = [
    ["positioning", submission.positioning?.markdown],
    ["howItWorks", submission.howItWorks?.markdown],
  ];

  for (const [secName, md] of overviewPlainSections) {
    if (!md) continue;
    for (const bad of findMalformedCitations(md)) {
      errors.push({
        section: secName,
        message: `速览板块（${secName}）请勿使用 [[...]] 引用语法：${bad}`,
      });
    }
    if (containsInlineCitation(md)) {
      errors.push({
        section: secName,
        message: `速览板块（${secName}）面向快速了解项目的读者，请勿在正文中嵌入 [[path#L...]] 源码行号引用；源码证据请放进 verdicts.evidence 或源码解读板块（architecture / tour / gems）`,
      });
    }
    validateOutputSafety(secName, md, allowedHosts, errors);
    await validateMermaidBlocks(secName, md, errors);
  }

  if (submission.howItWorks) {
    const hasMermaid = extractMermaidNodes(submission.howItWorks.markdown).some(
      (n) => n.lang === "mermaid",
    );
    if (!hasMermaid) {
      errors.push({
        section: "howItWorks",
        message: "howItWorks 板块必须包含至少 1 张概念级 ```mermaid 工作原理图",
      });
    }
  }

  if (submission.quickStart) {
    const qs = submission.quickStart;
    validateInlineCodePlainText("quickStart", "description", qs.description, errors);
    if (containsInlineCitation(qs.description) || findMalformedCitations(qs.description).length > 0) {
      errors.push({
        section: "quickStart",
        message: "quickStart.description 是白话说明，请勿包含 [[...]] 引用（行号已在 quickStart.source 中指定）",
      });
    }
    validateEvidenceItem("quickStart", qs.source, options.repoRoot, options.readRanges, errors);
  }

  if (submission.verdicts) {
    validateVerdictEntries("strengths", submission.verdicts.strengths, options, errors);
    validateVerdictEntries("limits", submission.verdicts.limits, options, errors);
  }

  const codeAndComparisonSections: Array<[string, string | undefined]> = [
    ["architecture", submission.architecture?.markdown],
    ["comparison", submission.comparison?.markdown],
    ["health", submission.health?.markdown],
  ];

  for (const [secName, md] of codeAndComparisonSections) {
    if (!md) continue;
    validateInlineCitations(secName, md, options.repoRoot, options.readRanges, errors);
    validateOutputSafety(secName, md, allowedHosts, errors);
    await validateMermaidBlocks(secName, md, errors);
  }

  if (submission.tour) {
    for (let i = 0; i < submission.tour.length; i++) {
      const step = submission.tour[i];
      const sec = `tour[step=${i + 1}]`;
      validatePlainText(sec, "title", step.title, errors);
      for (const ev of step.evidence) {
        validateEvidenceItem(sec, ev, options.repoRoot, options.readRanges, errors);
      }
      validateInlineCitations(sec, step.summary, options.repoRoot, options.readRanges, errors);
      validateOutputSafety(sec, step.summary, allowedHosts, errors);
      await validateMermaidBlocks(sec, step.summary, errors);
    }
  }

  if (submission.gems) {
    for (let i = 0; i < submission.gems.length; i++) {
      const gem = submission.gems[i];
      const sec = `gems[${i + 1}]`;
      validatePlainText(sec, "title", gem.title, errors);
      for (const ev of gem.evidence) {
        validateEvidenceItem(sec, ev, options.repoRoot, options.readRanges, errors);
      }
      validateInlineCitations(sec, gem.summary, options.repoRoot, options.readRanges, errors);
      validateOutputSafety(sec, gem.summary, allowedHosts, errors);
      await validateMermaidBlocks(sec, gem.summary, errors);
    }
  }

  // Cross-check comparison against meta.competitors whenever either changes, and again at finalize.
  // `draft` already contains this submission merged over the accepted sections.
  if (
    draft.meta &&
    draft.comparison &&
    (submission.comparison || submission.meta || submission.finalize)
  ) {
    const section = submission.comparison ? "comparison" : submission.meta ? "meta" : "comparison";
    validateComparisonRepoReferences(
      section,
      draft.comparison.markdown,
      draft.meta.competitors,
      options,
      errors,
    );
  }

  // Cross-check verdicts.relatedTourStep / relatedGem against merged draft; always blame "verdicts"
  // so valid tour/gems submissions in the same batch are never rolled back.
  if (
    draft.verdicts &&
    (submission.verdicts || submission.tour || submission.gems || submission.finalize)
  ) {
    validateVerdictCrossLinks(draft.verdicts, draft, Boolean(submission.finalize), errors);
  }

  if (submission.finalize) {
    if (!draft.meta) {
      errors.push({ section: "meta", message: "缺少 meta 元数据" });
    } else if (!draft.meta.bestFor || draft.meta.bestFor.trim().length < 10) {
      errors.push({ section: "meta", message: "缺少 meta.bestFor 适用场景说明" });
    }
    if (!draft.positioning) errors.push({ section: "positioning", message: "缺少 positioning 板块" });
    if (!draft.howItWorks) errors.push({ section: "howItWorks", message: "缺少 howItWorks 工作原理板块" });
    if (!draft.verdicts) errors.push({ section: "verdicts", message: "缺少 verdicts 真本事与局限判断板块" });
    if (!draft.comparison) errors.push({ section: "comparison", message: "缺少 comparison 同类对比板块" });
    if (!draft.architecture) errors.push({ section: "architecture", message: "缺少 architecture 源码架构映射板块" });
    if (!draft.tour) errors.push({ section: "tour", message: "缺少 tour 源码阅读路线板块" });
    if (!draft.gems) errors.push({ section: "gems", message: "缺少 gems 工程亮点板块（需正好 3 项）" });
  }

  return errors;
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
    CITATION_REGEX,
    (full, relPath: string, start: string, end?: string) => {
      const clean = normalizeRepoRelPath(relPath);
      if (!isSafeRepoPath(clean)) return full;
      const anchor = end ? `L${start}-L${end}` : `L${start}`;
      return `[${codeSpan(`${clean}#${anchor}`)}](${githubBlobUrl(ownerRepo, commitSha, clean, anchor)})`;
    },
  );
}
