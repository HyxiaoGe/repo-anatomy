import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "astro/config";

function resolveContentDir() {
  return resolve(
    fileURLToPath(new URL(".", import.meta.url)),
    process.env.ANATOMY_CONTENT_DIR ?? "../../content/repos",
  );
}

function readPublishedRepoMetas(contentDir) {
  if (!existsSync(contentDir)) return [];
  const entries = readdirSync(contentDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  const metas = [];
  for (const entry of entries) {
    const metaPath = join(contentDir, entry.name, "meta.json");
    if (!existsSync(metaPath)) continue;
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    if (
      typeof meta.ownerRepo === "string" &&
      typeof meta.slug === "string" &&
      typeof meta.commitSha === "string"
    ) {
      metas.push(meta);
    }
  }
  return metas;
}

/**
 * Generates `packages/site/worker/allowlist.generated.ts` so `/api/code` only proxies
 * exact `(owner/repo, commitSha)` pairs published on this site (preventing open-proxy abuse).
 */
function writeWorkerAllowlist(metas) {
  const outPath = fileURLToPath(new URL("./worker/allowlist.generated.ts", import.meta.url));
  const rows = metas.map(
    (m) =>
      `  ${JSON.stringify(m.ownerRepo.toLowerCase())}: { ownerRepo: ${JSON.stringify(m.ownerRepo)}, sha: ${JSON.stringify(m.commitSha)} },`,
  );
  const source = [
    "// Auto-generated from content/repos/*/meta.json during site build. Do not edit by hand.",
    "export const ALLOWED_REPO_COMMITS = {",
    ...rows,
    "} as const;",
    "",
  ].join("\n");

  if (!existsSync(outPath) || readFileSync(outPath, "utf8") !== source) {
    writeFileSync(outPath, source, "utf8");
  }
}

// Generates `dist/_redirects` for Cloudflare Workers Static Assets and keeps the Worker
// commit allowlist synced with `content/repos/<slug>/meta.json`.
function cloudflareRedirectsIntegration() {
  return {
    name: "repo-anatomy-cloudflare-redirects",
    hooks: {
      "astro:config:setup": () => {
        writeWorkerAllowlist(readPublishedRepoMetas(resolveContentDir()));
      },
      "astro:build:done": async ({ dir }) => {
        const metas = readPublishedRepoMetas(resolveContentDir());
        writeWorkerAllowlist(metas);

        const lines = [
          "# Auto-generated 301 redirects for /repos/ root and legacy /repos/<owner>__<repo>/ slugs",
          "/repos / 301",
          "/repos/ / 301",
        ];

        const seenSources = new Set();
        for (const meta of metas) {
          const [owner, repo] = meta.ownerRepo.split("/");
          if (!owner || !repo) continue;
          const target = `/repos/${owner.toLowerCase()}/${repo.toLowerCase()}/`;

          for (const slugVariant of [meta.slug, meta.slug.toLowerCase()]) {
            for (const source of [`/repos/${slugVariant}`, `/repos/${slugVariant}/`]) {
              if (seenSources.has(source)) continue;
              seenSources.add(source);
              lines.push(`${source} ${target} 301`);
            }
          }
        }

        writeFileSync(new URL("_redirects", dir), lines.join("\n") + "\n", "utf8");
      },
    },
  };
}

export default defineConfig({
  // Public URL of the deployed site (Cloudflare Workers); RSS and llms.txt build absolute links from it.
  site: "https://repo-anatomy.hyxiao97.workers.dev",
  output: "static",
  build: {
    format: "directory",
  },
  integrations: [cloudflareRedirectsIntegration()],
  vite: {
    resolve: {
      // Build from the shared schema's source so the site never reads a stale packages/schema/dist.
      // tsconfig.json has the matching `paths` entry for `astro check`.
      alias: [
        {
          find: /^@repo-anatomy\/schema$/,
          replacement: fileURLToPath(new URL("../schema/src/index.ts", import.meta.url)),
        },
      ],
    },
  },
});
