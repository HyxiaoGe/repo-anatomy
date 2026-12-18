import type { APIRoute } from "astro";
import { loadAllRepos } from "../lib/content";

export const GET: APIRoute = async ({ site }) => {
  const baseUrl = (site?.toString() ?? "https://repo-anatomy.pages.dev").replace(/\/$/, "");
  const repos = await loadAllRepos();

  const lines: string[] = [
    "# repo-anatomy — 热门开源项目源码导读",
    "",
    "> 持续自动更新的中文开源项目深度源码解剖图鉴。每条源码引用均可追溯至对应 commit。",
    "",
    "## Published Anatomies",
    "",
  ];

  for (const { meta } of repos) {
    lines.push(
      `- [${meta.ownerRepo} 源码导读](${baseUrl}/repos/${meta.slug}/): ${meta.oneLiner} (${meta.primaryLanguage}, commit ${meta.commitSha.slice(0, 7)})`,
    );
  }

  return new Response(lines.join("\n") + "\n", {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
};
