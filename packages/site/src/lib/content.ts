import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  PublishedRepoMetaSchema,
  type PublishedRepoMeta,
} from "@repo-anatomy/schema";
import type { Element, Root as HastRoot } from "hast";
import type { Root } from "mdast";
import rehypeSanitize, { defaultSchema, type Options as SanitizeOptions } from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

export interface LoadedRepoEntry {
  meta: PublishedRepoMeta;
  markdown: string;
  html: string;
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

// Parser plugins must match the analyzer and publisher safety checks (markdown-safety.ts,
// safety-check.ts), so what they validate is what gets rendered here.
const markdownRenderer = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkCjkFriendly)
  .use(remarkDropReportHeader)
  .use(remarkRehype, { allowDangerousHtml: false })
  .use(rehypeSanitize, sanitizeSchema)
  .use(rehypeWrapTables)
  .use(rehypeStringify);

export async function renderSafeMarkdown(markdown: string): Promise<string> {
  const file = await markdownRenderer.process(markdown);
  return String(file);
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
        const html = await renderSafeMarkdown(markdown);
        entries.push({ meta, markdown, html });
      }

      return entries.sort((a, b) =>
        b.meta.generatedAt.localeCompare(a.meta.generatedAt) ||
        a.meta.ownerRepo.localeCompare(b.meta.ownerRepo),
      );
    })();
  }
  return cachedEntries;
}
