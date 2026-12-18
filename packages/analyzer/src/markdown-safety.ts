import { extractMermaidCodeNodes, type MdastLikeNode, type MermaidCodeNode } from "@repo-anatomy/schema";
import type { Root } from "mdast";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

/**
 * Markdown safety checks built on the same parser stack the Astro site renders with
 * (remark-parse + remark-gfm + remark-cjk-friendly). Checking the parsed tree, instead of guessing
 * with regexes, means "what we validate" and "what gets rendered" cannot drift apart.
 * remark-cjk-friendly lets `**` work next to CJK punctuation, e.g. 采用**“X”**的.
 */

const markdownParser = unified().use(remarkParse).use(remarkGfm).use(remarkCjkFriendly);

export function parseMarkdown(markdown: string): Root {
  return markdownParser.parse(markdown);
}

/** Extracts all Mermaid code blocks from markdown using the shared mdast parser. */
export function extractMermaidNodes(markdown: string): MermaidCodeNode[] {
  return extractMermaidCodeNodes(parseMarkdown(markdown) as unknown as MdastLikeNode);
}

export function extractMermaidBlocks(markdown: string): string[] {
  return extractMermaidNodes(markdown).map((node) => node.code);
}

interface MdNode {
  type: string;
  value?: string;
  url?: string;
  position?: { start: { line: number } };
  children?: MdNode[];
}

function walk(node: MdNode, visit: (n: MdNode) => void): void {
  visit(node);
  for (const child of node.children ?? []) {
    walk(child, visit);
  }
}

/** Returns an error message for a disallowed URL, or null when the URL is allowed. */
export function checkUrl(url: string, allowedHosts: ReadonlySet<string>): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `链接必须是完整的 https:// 地址（不支持相对链接或省略协议的 //host 写法）: ${url}`;
  }
  if (parsed.protocol !== "https:") {
    return `不允许的链接协议 ${parsed.protocol}（仅允许 https://）: ${url}`;
  }
  const host = parsed.hostname.toLowerCase();
  if (!allowedHosts.has(host)) {
    return `外链域名不在白名单内: ${host} (${url})`;
  }
  return null;
}

/**
 * Finds raw HTML and disallowed links in model-written markdown.
 * Covers inline links, images, autolinks, GFM bare-URL/www/email autolinks and reference definitions.
 * Code blocks and inline code are not rendered as HTML or links, so they are not inspected here.
 */
export function findMarkdownSafetyIssues(
  markdown: string,
  allowedHosts: ReadonlySet<string>,
): string[] {
  const issues: string[] = [];
  walk(parseMarkdown(markdown) as unknown as MdNode, (node) => {
    const where = node.position ? `第 ${node.position.start.line} 行` : "";
    if (node.type === "html") {
      const snippet = (node.value ?? "").replace(/\s+/g, " ").slice(0, 60);
      issues.push(
        `代码块外禁止原始 HTML 标签（${where}）: ${snippet}。代码中的尖括号（如 Promise<T>）请放进反引号`,
      );
      return;
    }
    if (node.type === "image" || node.type === "imageReference") {
      issues.push(`禁止在报告中嵌入外部或 Markdown 图片（${where}）: ${node.url ?? ""}`);
      return;
    }
    if (
      (node.type === "link" || node.type === "definition") &&
      typeof node.url === "string"
    ) {
      const problem = checkUrl(node.url, allowedHosts);
      if (problem) {
        issues.push(`${problem}（${where}）`);
      }
    }
  });
  return issues;
}

/** Inline code values and link/image/definition URLs in a markdown document, in document order. */
export function collectInlineCodeAndLinks(markdown: string): { inlineCode: string[]; urls: string[] } {
  const inlineCode: string[] = [];
  const urls: string[] = [];
  walk(parseMarkdown(markdown) as unknown as MdNode, (node) => {
    if (node.type === "inlineCode" && typeof node.value === "string") {
      inlineCode.push(node.value.trim());
    } else if (
      (node.type === "link" || node.type === "image" || node.type === "definition") &&
      typeof node.url === "string"
    ) {
      urls.push(node.url);
    }
  });
  return { inlineCode, urls };
}

const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/g;

/**
 * Renders arbitrary plain text as literal markdown text: newlines become spaces and every
 * ASCII punctuation character is backslash-escaped (CommonMark allows escaping all of them),
 * so the text cannot turn into HTML, markdown links, emphasis or headings.
 *
 * Escaping does NOT stop GFM bare-URL/www/email autolinks: remark-gfm finds those in text
 * nodes after escapes are resolved. Use findLinksInPlainText() to reject such values.
 */
export function escapeMarkdownText(text: string): string {
  return text
    .replace(/\s*[\r\n]+\s*/g, " ")
    .replace(ASCII_PUNCTUATION, (ch) => `\\${ch}`);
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

/** URLs that a plain-text value would still turn into once escaped and rendered (GFM autolinks). */
export function findLinksInPlainText(text: string): string[] {
  const urls: string[] = [];
  walk(parseMarkdown(escapeMarkdownText(text)) as unknown as MdNode, (node) => {
    if ((node.type === "link" || node.type === "image") && typeof node.url === "string") {
      urls.push(node.url);
    }
  });
  return urls;
}

/** URLs that an inline-code-preserving plain-text value would turn into outside code spans. */
export function findLinksInCodePreservingText(text: string): string[] {
  const urls: string[] = [];
  walk(parseMarkdown(escapeMarkdownPreservingCodeSpans(text)) as unknown as MdNode, (node) => {
    if ((node.type === "link" || node.type === "image") && typeof node.url === "string") {
      urls.push(node.url);
    }
  });
  return urls;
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

const SAFE_PATH_SEGMENT = /^(?!.*(?:\[\[|\]\]))[\p{L}\p{M}\p{N}._@+\-[\]()$]+$/u;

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
