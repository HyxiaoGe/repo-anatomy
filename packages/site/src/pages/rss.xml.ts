import { repoPath } from "@repo-anatomy/schema";
import type { APIRoute } from "astro";
import { loadAllRepos } from "../lib/content";

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export const GET: APIRoute = async ({ site }) => {
  // One source of truth for the domain: astro.config.mjs `site`.
  if (!site) throw new Error("Set `site` in astro.config.mjs; feeds need absolute URLs");
  const baseUrl = site.toString().replace(/\/$/, "");
  const repos = await loadAllRepos();

  const items = repos
    .map(({ meta }) => {
      const link = `${baseUrl}${repoPath(meta.ownerRepo)}`;
      return [
        "    <item>",
        `      <title>${escapeXml(`${meta.ownerRepo} 源码导读`)}</title>`,
        `      <link>${escapeXml(link)}</link>`,
        `      <guid>${escapeXml(link)}</guid>`,
        `      <pubDate>${new Date(meta.generatedAt).toUTCString()}</pubDate>`,
        `      <description>${escapeXml(meta.oneLiner)}</description>`,
        "    </item>",
      ].join("\n");
    })
    .join("\n");

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    "  <channel>",
    "    <title>repo-anatomy — 热门开源项目源码导读</title>",
    `    <link>${escapeXml(baseUrl)}</link>`,
    "    <description>持续自动更新的中文开源项目深度源码解剖图鉴</description>",
    "    <language>zh-CN</language>",
    items,
    "  </channel>",
    "</rss>",
  ].join("\n");

  return new Response(xml, {
    headers: { "Content-Type": "application/xml; charset=utf-8" },
  });
};
