import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  PublishedRepoMetaSchema,
  type PublishedRepoMeta,
} from "@repo-anatomy/schema";
import rehypeSanitize, { defaultSchema, type Options as SanitizeOptions } from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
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

const markdownRenderer = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkRehype, { allowDangerousHtml: false })
  .use(rehypeSanitize, sanitizeSchema)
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
        a.meta.title.localeCompare(b.meta.title),
      );
    })();
  }
  return cachedEntries;
}
