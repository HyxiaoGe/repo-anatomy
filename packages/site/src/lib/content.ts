import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  isValidOwnerRepo,
  PublishedRepoMetaSchema,
  repoPath,
  type PublishedRepoMeta,
} from "@repo-anatomy/schema";
import type { Element, ElementContent, Root as HastRoot, RootContent, Text } from "hast";
import type { Root } from "mdast";
import rehypeSanitize, { defaultSchema, type Options as SanitizeOptions } from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

export type ReportLayer = "overview" | "code";

export interface TocEntry {
  id: string;
  depth: 2 | 3;
  /** Section number ("01") for h2, prefix ("Step 1", "亮点 2") for h3 when the heading has one. */
  label?: string;
  text: string;
  /** Set on dual-layer reports so the outline sidebar filters to the active tab. */
  layer?: ReportLayer;
}

export interface DualLayerContent {
  overviewHtml: string;
  codeHtml: string;
  overviewMinutes: number;
  codeMinutes: number;
  overviewCitations: number;
  codeCitations: number;
  tourStepCount: number;
  gemCount: number;
}

export interface LoadedRepoEntry {
  meta: PublishedRepoMeta;
  markdown: string;
  html: string;
  toc: TocEntry[];
  /** Source links pinned to the analyzed commit. */
  citations: number;
  readingMinutes: number;
  /** Present on dual-layer (v1.0+) reports; undefined on legacy single-layer reports. */
  dualLayer?: DualLayerContent;
}

const CONTENT_REPOS_DIR = resolve(
  process.cwd(),
  process.env.ANATOMY_CONTENT_DIR ?? "../../content/repos",
);

// Preserve class="language-*" on <code> so client-side Mermaid can find mermaid blocks
const sanitizeSchema: SanitizeOptions = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    code: [
      ...(defaultSchema.attributes?.code ?? []),
      ["className", /^language-[a-zA-Z0-9_-]+$/],
    ],
  },
};

/**
 * report.md opens with the title, the one-liner and a facts list, so the file reads well on its own
 * (e.g. on GitHub). The report page renders those from meta.json in its header, so the body starts
 * at the first section heading instead of showing them twice.
 */
function remarkDropReportHeader() {
  return (tree: Root) => {
    const firstSection = tree.children.findIndex(
      (node) => node.type === "heading" && node.depth === 2,
    );
    if (firstSection > 0) tree.children.splice(0, firstSection);
  };
}

function columnCount(table: Element): number {
  let max = 0;
  const visit = (node: Element) => {
    if (node.tagName === "tr") {
      const cells = node.children.filter(
        (c) => c.type === "element" && (c.tagName === "th" || c.tagName === "td"),
      );
      max = Math.max(max, cells.length);
      return;
    }
    for (const child of node.children) if (child.type === "element") visit(child);
  };
  visit(table);
  return max;
}

/**
 * Wraps every table in a box that scrolls sideways, so a wide comparison table scrolls inside the
 * article instead of widening the whole page on phones. Tables with 3+ columns also get a minimum
 * width (about 7em per column, see global.css), so narrow screens scroll them instead of squeezing
 * each column to a few characters. Runs after rehype-sanitize: these classes come from us.
 */
function rehypeWrapTables() {
  const wrap = (parent: HastRoot | Element) => {
    parent.children.forEach((child, index) => {
      if (child.type !== "element") return;
      if (child.tagName !== "table") {
        wrap(child);
        return;
      }
      const columns = columnCount(child);
      if (columns >= 3) {
        child.properties = { ...child.properties, className: [`table-cols-${Math.min(columns, 8)}`] };
      }
      parent.children[index] = {
        type: "element",
        tagName: "div",
        properties: { className: ["table-scroll"] },
        children: [child],
      };
    });
  };
  return (tree: HastRoot) => wrap(tree);
}

function textOf(node: RootContent | ElementContent): string {
  if (node.type === "text") return node.value;
  if (node.type === "element") return node.children.map(textOf).join("");
  return "";
}

function span(className: string, text: string): Element {
  return {
    type: "element",
    tagName: "span",
    properties: { className: [className] },
    children: [{ type: "text", value: text }],
  };
}

// report.md section headings are "## 1. 标题"; tour and gem headings are "### Step 1：…" / "### 亮点 1：…".
const H2_NUMBER = /^(\d+)\.\s*/;
const H3_PREFIX = /^((?:Step|亮点)\s*\d+)[：:]\s*/;

interface Outline {
  toc: TocEntry[];
  citations: number;
  dualLayer?: DualLayerContent;
}

const htmlSerializer = unified().use(rehypeStringify);

function serializeHastChildren(children: RootContent[]): string {
  return String(htmlSerializer.stringify({ type: "root", children }));
}

/** Rough reading time: about 400 Chinese characters or 200 other words a minute. */
export function readingMinutes(text: string): number {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const words = (text.replace(/[\u4e00-\u9fff]/g, " ").match(/[A-Za-z0-9_]+/g) ?? []).length;
  return Math.max(1, Math.round(cjk / 400 + words / 200));
}

/**
 * Finds the top-level `<hr>` that separates Layer 1 (overview) from Layer 2 (code deep dive)
 * in dual-layer reports. Returns -1 for legacy single-layer reports.
 */
function findDualLayerSplitIndex(children: RootContent[]): number {
  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (node.type !== "element" || node.tagName !== "hr") continue;

    const hasOverviewH2 = children
      .slice(0, i)
      .some((n) => n.type === "element" && n.tagName === "h2");
    if (!hasOverviewH2) continue;

    const after = children.slice(i + 1).filter((n) => !(n.type === "text" && !n.value.trim()));
    const firstAfter = after[0];
    const firstAfterIsBanner =
      firstAfter?.type === "element" &&
      firstAfter.tagName === "blockquote" &&
      textOf(firstAfter).trim().startsWith("以下为源码深度解读部分");
    const firstCodeH2 = after.find(
      (n): n is Element => n.type === "element" && n.tagName === "h2",
    );
    const hasCodeLayerH2 =
      firstCodeH2 !== undefined &&
      (textOf(firstCodeH2).includes("源码级架构") || textOf(firstCodeH2).includes("源码阅读路线"));

    if (firstAfterIsBanner || hasCodeLayerH2) {
      return i;
    }
  }
  return -1;
}

function mergeAdjacentTextNodes(nodes: ElementContent[]): ElementContent[] {
  const merged: ElementContent[] = [];
  for (const node of nodes) {
    const prev = merged[merged.length - 1];
    if (node.type === "text" && prev?.type === "text") {
      prev.value += node.value;
    } else {
      merged.push(node.type === "text" ? { ...node } : node);
    }
  }
  return merged;
}

/** Splits top-level children of verdict `<em>` on `" · "` without touching text inside `<code>`/`<a>`. */
function splitVerdictBadgeSegments(children: ElementContent[]): ElementContent[][] {
  const normalized = mergeAdjacentTextNodes(children);
  const segments: ElementContent[][] = [[]];

  for (const child of normalized) {
    if (child.type !== "text" || !child.value.includes(" · ")) {
      segments[segments.length - 1].push(child);
      continue;
    }
    const parts = child.value.split(" · ");
    parts.forEach((part, idx) => {
      if (idx > 0) segments.push([]);
      if (part.length > 0) {
        segments[segments.length - 1].push({ type: "text", value: part });
      }
    });
  }

  return segments.filter((seg) => seg.some((n) => textOf(n).trim().length > 0));
}

function trimEdgeWhitespace(nodes: ElementContent[]): ElementContent[] {
  const copy = nodes.map((n) => (n.type === "text" ? ({ ...n } as Text) : n));
  while (copy.length > 0 && copy[0].type === "text") {
    copy[0].value = copy[0].value.replace(/^\s+/, "");
    if (copy[0].value.length === 0) copy.shift();
    else break;
  }
  while (copy.length > 0 && copy[copy.length - 1].type === "text") {
    const last = copy[copy.length - 1] as Text;
    last.value = last.value.replace(/\s+$/, "");
    if (last.value.length === 0) copy.pop();
    else break;
  }
  return copy;
}

function buildVerdictMetaElement(
  em: Element,
  stepHeadingIds: ReadonlyMap<number, string>,
  gemHeadingIds: ReadonlyMap<number, string>,
): Element | null {
  const rawText = textOf(em).trim();
  if (
    !rawText.startsWith("源码依据：") &&
    !rawText.startsWith("文档依据：") &&
    !rawText.startsWith("依据：经验判断")
  ) {
    return null;
  }

  const segments = splitVerdictBadgeSegments(em.children);
  if (segments.length === 0) return null;

  const metaChildren: ElementContent[] = [];
  const firstSeg = trimEdgeWhitespace(segments[0]);
  const firstLead = firstSeg[0]?.type === "text" ? firstSeg[0].value : "";

  if (firstLead.startsWith("源码依据：") || firstLead.startsWith("文档依据：")) {
    const isSource = firstLead.startsWith("源码依据：");
    const prefix = isSource ? "源码依据：" : "文档依据：";
    const badgeLabel = isSource ? "源码依据" : "文档依据";
    const rest: ElementContent[] = [...firstSeg];
    const firstText = { ...(rest[0] as Text), value: firstLead.slice(prefix.length) };
    if (firstText.value.length > 0) rest[0] = firstText;
    else rest.shift();

    metaChildren.push({
      type: "element",
      tagName: "details",
      properties: { className: ["verdict-evidence"] },
      children: [
        {
          type: "element",
          tagName: "summary",
          properties: {
            className: [
              "verdict-badge",
              isSource ? "verdict-badge-source" : "verdict-badge-docs",
            ],
          },
          children: [{ type: "text", value: badgeLabel }],
        },
        {
          type: "element",
          tagName: "div",
          properties: { className: ["verdict-cites"] },
          children: trimEdgeWhitespace(rest),
        },
      ],
    });
  } else if (textOf({ type: "element", tagName: "span", properties: {}, children: firstSeg }).trim() === "依据：经验判断") {
    metaChildren.push({
      type: "element",
      tagName: "span",
      properties: { className: ["verdict-badge", "verdict-badge-general"] },
      children: [{ type: "text", value: "经验判断" }],
    });
  } else {
    return null;
  }

  for (const seg of segments.slice(1)) {
    const segText = seg.map(textOf).join("").trim();
    const stepMatch = /^→\s*源码\s*Step\s*(\d+)$/i.exec(segText);
    const gemMatch = /^→\s*亮点\s*(\d+)$/.exec(segText);
    const targetId = stepMatch
      ? stepHeadingIds.get(Number(stepMatch[1]))
      : gemMatch
        ? gemHeadingIds.get(Number(gemMatch[1]))
        : undefined;

    if (targetId) {
      metaChildren.push({
        type: "element",
        tagName: "a",
        properties: {
          href: `#${targetId}`,
          className: ["verdict-jump"],
          "data-jump-layer": "code",
        },
        children: [{ type: "text", value: segText }],
      });
    } else if (segText) {
      metaChildren.push({
        type: "element",
        tagName: "span",
        properties: { className: ["verdict-jump"] },
        children: [{ type: "text", value: segText }],
      });
    }
  }

  return {
    type: "element",
    tagName: "div",
    properties: { className: ["verdict-meta"] },
    children: metaChildren,
  };
}

function enhanceVerdictLists(
  nodes: RootContent[],
  stepHeadingIds: ReadonlyMap<number, string>,
  gemHeadingIds: ReadonlyMap<number, string>,
): void {
  const findLastElementIndex = (arr: ElementContent[]): number => {
    for (let i = arr.length - 1; i >= 0; i--) {
      const n = arr[i];
      if (n.type === "text" && !n.value.trim()) continue;
      return n.type === "element" ? i : -1;
    }
    return -1;
  };

  const stripTrailingWhitespace = (arr: ElementContent[]) => {
    while (arr.length > 0 && arr[arr.length - 1].type === "text") {
      const t = arr[arr.length - 1] as Text;
      t.value = t.value.replace(/\s+$/, "");
      if (!t.value) arr.pop();
      else break;
    }
  };

  const visit = (node: RootContent | ElementContent) => {
    if (node.type !== "element") return;
    if (node.tagName === "li") {
      const lastIdx = findLastElementIndex(node.children);
      const lastChild = lastIdx >= 0 ? (node.children[lastIdx] as Element) : undefined;

      if (lastChild?.tagName === "em") {
        const metaEl = buildVerdictMetaElement(lastChild, stepHeadingIds, gemHeadingIds);
        if (metaEl) {
          node.children.splice(lastIdx, 1);
          stripTrailingWhitespace(node.children);
          node.children.push(metaEl);
          return;
        }
      } else if (lastChild?.tagName === "p") {
        const pLastIdx = findLastElementIndex(lastChild.children);
        const pLast = pLastIdx >= 0 ? (lastChild.children[pLastIdx] as Element) : undefined;
        if (pLast?.tagName === "em") {
          const metaEl = buildVerdictMetaElement(pLast, stepHeadingIds, gemHeadingIds);
          if (metaEl) {
            lastChild.children.splice(pLastIdx, 1);
            stripTrailingWhitespace(lastChild.children);
            node.children.push(metaEl);
            return;
          }
        }
      }
    }
    for (const child of node.children) visit(child);
  };

  for (const n of nodes) visit(n);
}

export interface RenderMarkdownOptions {
  /** Canonical owner/repo of the report being rendered (e.g. "deepseek-ai/DeepSeek-V3"). */
  ownRepo?: string;
  /** GitHub-verified competitor owner/repo list from meta.competitors. */
  competitors?: readonly string[];
  /** Lowercase owner/repo set (or map) of all published reports on this site. */
  publishedRepos?: ReadonlySet<string>;
}

const NON_LINKABLE_PARENTS = new Set(["pre", "h1", "h2", "h3", "h4", "h5", "h6", "summary"]);

/**
 * Wraps inline `owner/repo` code spans that match the report's verified `ownRepo` or `competitors`
 * allowlist in external GitHub links (`a.repo-ref`), and appends a compact internal guide link
 * (`a.repo-guide-pill`) when a competitor is also published on repo-anatomy.
 * Never touches 2-segment repo paths (such as `packages/core` or `server/control.go`) outside the allowlist.
 */
function linkVerifiedRepoMentions(
  nodes: RootContent[],
  options: RenderMarkdownOptions | undefined,
): void {
  if (!options) return;
  const repoLookup = new Map<string, string>();
  if (options.ownRepo && isValidOwnerRepo(options.ownRepo)) {
    repoLookup.set(options.ownRepo.toLowerCase(), options.ownRepo);
  }
  for (const comp of options.competitors ?? []) {
    if (isValidOwnerRepo(comp)) {
      repoLookup.set(comp.toLowerCase(), comp);
    }
  }
  if (repoLookup.size === 0) return;

  const ownLower = options.ownRepo?.toLowerCase();
  const publishedRepos = options.publishedRepos;

  const makeGuidePill = (canonical: string): Element => ({
    type: "element",
    tagName: "a",
    properties: {
      href: repoPath(canonical),
      className: ["repo-guide-pill"],
      title: `查看本站 ${canonical} 导读`,
    },
    children: [{ type: "text", value: "本站导读 →" }],
  });

  const visitChildren = (
    children: Array<RootContent | ElementContent>,
    insideNoLink: boolean,
  ) => {
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child.type !== "element") continue;

      if (child.tagName === "a") {
        const href = String(child.properties?.href ?? "");
        const repoUrlMatch = /^https:\/\/github\.com\/([^/?#]+\/[^/?#]+)\/?$/.exec(href);
        const onlyCode =
          child.children.length === 1 &&
          child.children[0].type === "element" &&
          child.children[0].tagName === "code";
        if (!insideNoLink && repoUrlMatch && onlyCode) {
          const lower = repoUrlMatch[1].toLowerCase();
          const canonical = repoLookup.get(lower);
          if (canonical) {
            child.properties = {
              ...child.properties,
              className: ["repo-ref"],
              target: "_blank",
              rel: ["noopener", "noreferrer"],
            };
            const isPublished = lower !== ownLower && Boolean(publishedRepos?.has(lower));
            if (isPublished) {
              children.splice(i + 1, 0, makeGuidePill(canonical));
              i += 1;
            }
          }
        }
        continue;
      }

      const skipHere = insideNoLink || NON_LINKABLE_PARENTS.has(child.tagName);
      if (!skipHere && child.tagName === "code") {
        const classNames = Array.isArray(child.properties?.className)
          ? child.properties.className.map(String)
          : [];
        const isPlainInlineCode =
          !classNames.some((c) => c.startsWith("language-")) &&
          child.children.length === 1 &&
          child.children[0].type === "text";

        if (isPlainInlineCode) {
          const raw = (child.children[0] as Text).value.trim();
          const lower = raw.toLowerCase();
          const canonical = repoLookup.get(lower);
          if (canonical) {
            const repoLink: Element = {
              type: "element",
              tagName: "a",
              properties: {
                href: `https://github.com/${canonical}`,
                className: ["repo-ref"],
                target: "_blank",
                rel: ["noopener", "noreferrer"],
              },
              children: [child],
            };
            const isPublished = lower !== ownLower && Boolean(publishedRepos?.has(lower));
            if (isPublished) {
              children.splice(i, 1, repoLink, makeGuidePill(canonical));
              i += 1;
            } else {
              children[i] = repoLink;
            }
            continue;
          }
        }
      }

      visitChildren(child.children, skipHere);
    }
  };

  visitChildren(nodes, false);
}

/**
 * Attaches `data-symbol` to commit-pinned `<a class="cite">` links that are immediately followed
 * by `（<code>symbol</code>）` in rendered evidence lists, so the inline Code Peek viewer can
 * highlight the exact cited identifier line.
 */
function annotateCitationSymbols(nodes: RootContent[]): void {
  const visitChildren = (children: Array<RootContent | ElementContent>) => {
    for (let i = 0; i < children.length; i++) {
      const node = children[i];
      if (node.type !== "element") continue;

      const classes = Array.isArray(node.properties?.className)
        ? node.properties.className.map(String)
        : [];
      if (node.tagName === "a" && classes.includes("cite")) {
        const c1 = children[i + 1];
        const c2 = children[i + 2];
        const c3 = children[i + 3];
        if (
          c1?.type === "text" &&
          /^\s*[（(]$/.test(c1.value) &&
          c2?.type === "element" &&
          c2.tagName === "code" &&
          c2.children.length === 1 &&
          c2.children[0].type === "text" &&
          c3?.type === "text" &&
          /^[）)]/.test(c3.value)
        ) {
          const sym = c2.children[0].value.trim();
          if (sym.length > 0) {
            node.properties = { ...node.properties, "data-symbol": sym };
          }
        }
        continue;
      }

      visitChildren(node.children);
    }
  };

  visitChildren(nodes);
}

/**
 * Gives h2/h3 stable ids (sec-1, sec-1-2) for the outline sidebar, splits the section number or
 * Step/亮点 prefix into its own span for styling, marks commit-pinned source links as citations,
 * links verified competitor `owner/repo` mentions, and splits dual-layer reports into Overview + Code tabs.
 * Runs after rehype-sanitize, so all ids, classes, <details>, and anchor links come strictly from us.
 */
function rehypeOutline(outline: Outline, options?: RenderMarkdownOptions) {
  return (tree: HastRoot) => {
    const splitIdx = findDualLayerSplitIndex(tree.children);
    const isDual = splitIdx !== -1;

    let h2 = 0;
    let h3 = 0;
    let overviewCitations = 0;
    let codeCitations = 0;
    const stepHeadingIds = new Map<number, string>();
    const gemHeadingIds = new Map<number, string>();

    const visitNode = (node: RootContent | ElementContent, layer?: ReportLayer) => {
      if (node.type !== "element") return;
      if (node.tagName === "h2" || node.tagName === "h3") {
        const depth = node.tagName === "h2" ? 2 : 3;
        if (depth === 2) {
          h2 += 1;
          h3 = 0;
        } else {
          h3 += 1;
        }
        const id = depth === 2 ? `sec-${h2}` : `sec-${h2}-${h3}`;
        node.properties = { ...node.properties, id };

        const first = node.children[0];
        const pattern = depth === 2 ? H2_NUMBER : H3_PREFIX;
        const match = first?.type === "text" ? pattern.exec(first.value) : null;
        let label: string | undefined;
        if (first?.type === "text" && match) {
          label = depth === 2 ? match[1].padStart(2, "0") : match[1];
          first.value = first.value.slice(match[0].length);
          node.children.unshift(span(depth === 2 ? "h-num" : "h-badge", label));

          if (layer === "code" && depth === 3) {
            const stepMatch = /^Step\s*(\d+)$/i.exec(label);
            const gemMatch = /^亮点\s*(\d+)$/.exec(label);
            if (stepMatch) stepHeadingIds.set(Number(stepMatch[1]), id);
            if (gemMatch) gemHeadingIds.set(Number(gemMatch[1]), id);
          }
        }
        const text = node.children.slice(label ? 1 : 0).map(textOf).join("").trim();
        outline.toc.push({ id, depth, label, text, ...(layer ? { layer } : {}) });
        return;
      }
      if (node.tagName === "a") {
        const href = String(node.properties?.href ?? "");
        const onlyCode =
          node.children.length === 1 &&
          node.children[0].type === "element" &&
          node.children[0].tagName === "code";
        if (href.startsWith("https://github.com/") && href.includes("/blob/") && onlyCode) {
          outline.citations += 1;
          if (layer === "overview") overviewCitations += 1;
          else if (layer === "code") codeCitations += 1;
          node.properties = { ...node.properties, className: ["cite"] };
        }
        return;
      }
      for (const child of node.children) visitNode(child, layer);
    };

    tree.children.forEach((child, idx) => {
      if (isDual && idx === splitIdx) return;
      const layer: ReportLayer | undefined = isDual
        ? idx < splitIdx
          ? "overview"
          : "code"
        : undefined;
      visitNode(child, layer);
    });

    annotateCitationSymbols(tree.children);
    linkVerifiedRepoMentions(tree.children, options);

    if (isDual) {
      const overviewNodes = tree.children.slice(0, splitIdx);
      const codeNodes = tree.children.slice(splitIdx + 1);
      enhanceVerdictLists(overviewNodes, stepHeadingIds, gemHeadingIds);

      outline.dualLayer = {
        overviewHtml: serializeHastChildren(overviewNodes),
        codeHtml: serializeHastChildren(codeNodes),
        overviewMinutes: readingMinutes(overviewNodes.map(textOf).join(" ")),
        codeMinutes: readingMinutes(codeNodes.map(textOf).join(" ")),
        overviewCitations,
        codeCitations,
        tourStepCount: stepHeadingIds.size,
        gemCount: gemHeadingIds.size,
      };
    }
  };
}

export interface RenderedReport {
  html: string;
  toc: TocEntry[];
  citations: number;
  dualLayer?: DualLayerContent;
}

// Parser plugins must match the analyzer and publisher safety checks (markdown-safety.ts,
// safety-check.ts), so what they validate is what gets rendered here.
export async function renderSafeMarkdown(
  markdown: string,
  options?: RenderMarkdownOptions,
): Promise<RenderedReport> {
  const outline: Outline = { toc: [], citations: 0 };
  const file = await unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkCjkFriendly)
    .use(remarkDropReportHeader)
    .use(remarkRehype, { allowDangerousHtml: false })
    .use(rehypeSanitize, sanitizeSchema)
    .use(rehypeWrapTables)
    .use(rehypeOutline, outline, options)
    .use(rehypeStringify)
    .process(markdown);
  return { html: String(file), ...outline };
}

let cachedEntries: Promise<LoadedRepoEntry[]> | null = null;

export function loadAllRepos(): Promise<LoadedRepoEntry[]> {
  if (!cachedEntries) {
    cachedEntries = (async () => {
      if (!existsSync(CONTENT_REPOS_DIR)) {
        return [];
      }
      const dirs = readdirSync(CONTENT_REPOS_DIR, { withFileTypes: true }).filter((d) =>
        d.isDirectory(),
      );
      const rawItems: Array<{ meta: PublishedRepoMeta; markdown: string }> = [];

      for (const dir of dirs) {
        const base = join(CONTENT_REPOS_DIR, dir.name);
        const metaPath = join(base, "meta.json");
        const reportPath = join(base, "report.md");
        if (!existsSync(metaPath) || !existsSync(reportPath)) continue;

        const rawMeta = JSON.parse(readFileSync(metaPath, "utf8")) as unknown;
        const meta = PublishedRepoMetaSchema.parse(rawMeta);
        const markdown = readFileSync(reportPath, "utf8");
        rawItems.push({ meta, markdown });
      }

      const publishedRepos = new Set<string>(
        rawItems.map(({ meta }) => meta.ownerRepo.toLowerCase()),
      );

      const entries: LoadedRepoEntry[] = [];
      for (const { meta, markdown } of rawItems) {
        const rendered = await renderSafeMarkdown(markdown, {
          ownRepo: meta.ownerRepo,
          competitors: meta.competitors,
          publishedRepos,
        });
        entries.push({ meta, markdown, ...rendered, readingMinutes: readingMinutes(markdown) });
      }

      return entries.sort((a, b) =>
        b.meta.generatedAt.localeCompare(a.meta.generatedAt) ||
        a.meta.ownerRepo.localeCompare(b.meta.ownerRepo),
      );
    })();
  }
  return cachedEntries;
}
