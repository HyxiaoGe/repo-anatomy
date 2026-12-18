import {
  extractMermaidCodeNodes,
  findUnsafeMermaidDirectives,
  type MdastLikeNode,
} from "@repo-anatomy/schema";
import type { Root } from "mdast";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

// Same parser stack as the site (packages/site/src/lib/content.ts), so the check sees what gets rendered.
const markdownParser = unified().use(remarkParse).use(remarkGfm).use(remarkCjkFriendly);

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

export function extractMermaidBlocks(markdown: string): string[] {
  const tree = markdownParser.parse(markdown) as Root as unknown as MdastLikeNode;
  return extractMermaidCodeNodes(tree).map((n) => n.code);
}

export function checkMarkdownSafety(
  markdown: string,
  extraAllowedHosts: string[] = [],
): string[] {
  const allowedHosts = new Set([
    "github.com",
    "docs.github.com",
    ...extraAllowedHosts.map((h) => h.toLowerCase()),
  ]);
  const issues: string[] = [];
  const tree = markdownParser.parse(markdown) as Root as unknown as MdNode;

  for (const node of extractMermaidCodeNodes(tree as unknown as MdastLikeNode)) {
    const where = node.line ? `line ${node.line}` : "unknown line";
    if (node.lang !== "mermaid") {
      issues.push(`Uppercase Mermaid fence disallowed (${where}): ${node.lang}`);
    }
    for (const unsafe of findUnsafeMermaidDirectives(node.code)) {
      issues.push(`Unsafe Mermaid directive (${where}): ${unsafe}`);
    }
  }

  walk(tree, (node) => {
    const where = node.position ? `line ${node.position.start.line}` : "unknown line";
    if (node.type === "html") {
      issues.push(
        `Raw HTML disallowed (${where}): ${(node.value ?? "").replace(/\s+/g, " ").slice(0, 60)}`,
      );
      return;
    }
    if (node.type === "image" || node.type === "imageReference") {
      issues.push(`Markdown images disallowed (${where}): ${node.url ?? ""}`);
      return;
    }
    if ((node.type === "link" || node.type === "definition") && typeof node.url === "string") {
      let parsed: URL;
      try {
        parsed = new URL(node.url);
      } catch {
        issues.push(`Disallowed relative/malformed URL (${where}): ${node.url}`);
        return;
      }
      if (parsed.protocol !== "https:") {
        issues.push(`Disallowed URL protocol (${where}): ${parsed.protocol}`);
        return;
      }
      const host = parsed.hostname.toLowerCase();
      if (!allowedHosts.has(host)) {
        issues.push(`Disallowed external host (${where}): ${host}`);
      }
    }
  });

  return issues;
}
