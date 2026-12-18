import Prism from "./prism-init.ts";
import "prismjs/components/prism-markup.js";
import "prismjs/components/prism-css.js";
import "prismjs/components/prism-clike.js";
import "prismjs/components/prism-c.js";
import "prismjs/components/prism-cpp.js";
import "prismjs/components/prism-javascript.js";
import "prismjs/components/prism-typescript.js";
import "prismjs/components/prism-jsx.js";
import "prismjs/components/prism-tsx.js";
import "prismjs/components/prism-go.js";
import "prismjs/components/prism-python.js";
import "prismjs/components/prism-rust.js";
import "prismjs/components/prism-java.js";
import "prismjs/components/prism-dart.js";
import "prismjs/components/prism-bash.js";
import "prismjs/components/prism-json.js";
import "prismjs/components/prism-toml.js";
import "prismjs/components/prism-yaml.js";
import "prismjs/components/prism-markdown.js";

const EXT_TO_LANG: Record<string, string> = {
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  go: "go",
  py: "python",
  pyi: "python",
  rs: "rust",
  java: "java",
  dart: "dart",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  json: "json",
  jsonc: "json",
  toml: "toml",
  yml: "yaml",
  yaml: "yaml",
  md: "markdown",
  mdx: "markdown",
  html: "markup",
  htm: "markup",
  xml: "markup",
  svg: "markup",
  vue: "markup",
  svelte: "markup",
  astro: "markup",
  css: "css",
};

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function inferLanguageFromPath(filePath: string): string | null {
  const base = filePath.split("/").pop()?.toLowerCase() ?? "";
  if (base === "dockerfile" || base.startsWith("makefile")) return "bash";
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx === -1) return null;
  const ext = base.slice(dotIdx + 1);
  return EXT_TO_LANG[ext] ?? null;
}

/**
 * Splits multi-line Prism HTML output into per-line HTML strings while keeping open `<span class="token ...">`
 * tags balanced on every line (so multi-line comments and docstrings retain highlighting across lines).
 */
export function splitBalancedSpanLines(highlightedHtml: string): string[] {
  const rawLines = highlightedHtml.split("\n");
  const result: string[] = [];
  const openSpans: string[] = [];
  const tagRegex = /<\/?span\b[^>]*>/g;

  for (const rawLine of rawLines) {
    const prefix = openSpans.join("");
    let match: RegExpExecArray | null;
    tagRegex.lastIndex = 0;
    while ((match = tagRegex.exec(rawLine)) !== null) {
      const tag = match[0];
      if (tag.startsWith("</")) {
        openSpans.pop();
      } else if (!tag.endsWith("/>")) {
        openSpans.push(tag);
      }
    }
    const suffix = "</span>".repeat(openSpans.length);
    result.push(`${prefix}${rawLine}${suffix}`);
  }

  return result;
}

/**
 * Highlights an array of source lines according to `filePath`'s extension.
 * All raw source text is HTML-escaped (either by Prism or by escapeHtml fallback).
 */
export function highlightSourceLines(lines: readonly string[], filePath: string): string[] {
  if (lines.length === 0) return [];
  const lang = inferLanguageFromPath(filePath);
  const grammar = lang ? Prism.languages[lang] : undefined;
  if (!lang || !grammar) {
    return lines.map(escapeHtml);
  }
  const highlighted = Prism.highlight(lines.join("\n"), grammar, lang);
  return splitBalancedSpanLines(highlighted);
}
