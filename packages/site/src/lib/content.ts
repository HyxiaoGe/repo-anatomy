import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  PublishedRepoMetaSchema,
  type PublishedRepoMeta,
} from "@repo-anatomy/schema";
import type { Element, ElementContent, Root as HastRoot } from "hast";
import type { Root } from "mdast";
import rehypeSanitize, { defaultSchema, type Options as SanitizeOptions } from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

export interface TocEntry {
  id: string;
  depth: 2 | 3;
  /** Section number ("01") for h2, prefix ("Step 1", "亮点 2") for h3 when the heading has one. */
  label?: string;
  text: string;
}

export interface LoadedRepoEntry {
  meta: PublishedRepoMeta;
  markdown: string;
  html: string;
  toc: TocEntry[];
  /** Source links pinned to the analyzed commit. */
  citations: number;
  readingMinutes: number;
}

const CONTENT_REPOS_DIR = resolve(process.cwd(), "../../content/repos");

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

function textOf(node: ElementContent): string {
  if (node.type === "text") return node.value;
  if (node.type === "element") return node.children.map(textOf).join("");
  return "";
}

function span(className: string, text: string): Element {
  return { type: "element", tagName: "span", properties: { className: [className] }, children: [{ type: "text", value: text }] };
}

// report.md section headings are "## 1. 标题"; tour and gem headings are "### Step 1：…" / "### 亮点 1：…".
const H2_NUMBER = /^(\d+)\.\s*/;
const H3_PREFIX = /^((?:Step|亮点)\s*\d+)[：:]\s*/;

interface Outline {
  toc: TocEntry[];
  citations: number;
}

/**
 * Gives h2/h3 stable ids (sec-1, sec-1-2) for the outline sidebar, splits the section number or
 * Step/亮点 prefix into its own span for styling, and marks commit-pinned source links as citations.
 * Runs after rehype-sanitize, so the ids and classes come from us and not from report content.
 */
function rehypeOutline(outline: Outline) {
  return (tree: HastRoot) => {
    let h2 = 0;
    let h3 = 0;
    const visit = (parent: HastRoot | Element) => {
      for (const child of parent.children) {
        if (child.type !== "element") continue;
        if (child.tagName === "h2" || child.tagName === "h3") {
          const depth = child.tagName === "h2" ? 2 : 3;
          if (depth === 2) {
            h2 += 1;
            h3 = 0;
          } else {
            h3 += 1;
          }
          const id = depth === 2 ? `sec-${h2}` : `sec-${h2}-${h3}`;
          child.properties = { ...child.properties, id };

          const first = child.children[0];
          const pattern = depth === 2 ? H2_NUMBER : H3_PREFIX;
          const match = first?.type === "text" ? pattern.exec(first.value) : null;
          let label: string | undefined;
          if (first?.type === "text" && match) {
            label = depth === 2 ? match[1].padStart(2, "0") : match[1];
            first.value = first.value.slice(match[0].length);
            child.children.unshift(span(depth === 2 ? "h-num" : "h-badge", label));
          }
          const text = child.children.slice(label ? 1 : 0).map(textOf).join("").trim();
          outline.toc.push({ id, depth, label, text });
          continue;
        }
        if (child.tagName === "a") {
          const href = String(child.properties?.href ?? "");
          const onlyCode = child.children.length === 1 && child.children[0].type === "element" && child.children[0].tagName === "code";
          if (href.startsWith("https://github.com/") && href.includes("/blob/") && onlyCode) {
            outline.citations += 1;
            child.properties = { ...child.properties, className: ["cite"] };
          }
          continue;
        }
        visit(child);
      }
    };
    visit(tree);
  };
}

interface RenderedReport {
  html: string;
  toc: TocEntry[];
  citations: number;
}

// Parser plugins must match the analyzer and publisher safety checks (markdown-safety.ts,
// safety-check.ts), so what they validate is what gets rendered here.
export async function renderSafeMarkdown(markdown: string): Promise<RenderedReport> {
  const outline: Outline = { toc: [], citations: 0 };
  const file = await unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkCjkFriendly)
    .use(remarkDropReportHeader)
    .use(remarkRehype, { allowDangerousHtml: false })
    .use(rehypeSanitize, sanitizeSchema)
    .use(rehypeWrapTables)
    .use(rehypeOutline, outline)
    .use(rehypeStringify)
    .process(markdown);
  return { html: String(file), ...outline };
}

/** Rough reading time: about 400 Chinese characters or 200 other words a minute. */
function readingMinutes(markdown: string): number {
  const cjk = (markdown.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const words = (markdown.replace(/[\u4e00-\u9fff]/g, " ").match(/[A-Za-z0-9_]+/g) ?? []).length;
  return Math.max(1, Math.round(cjk / 400 + words / 200));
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
      const entries: LoadedRepoEntry[] = [];

      for (const dir of dirs) {
        const base = join(CONTENT_REPOS_DIR, dir.name);
        const metaPath = join(base, "meta.json");
        const reportPath = join(base, "report.md");
        if (!existsSync(metaPath) || !existsSync(reportPath)) continue;

        const rawMeta = JSON.parse(readFileSync(metaPath, "utf8")) as unknown;
        const meta = PublishedRepoMetaSchema.parse(rawMeta);
        const markdown = readFileSync(reportPath, "utf8");
        const rendered = await renderSafeMarkdown(markdown);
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
