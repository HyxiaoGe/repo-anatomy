import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "astro/config";

/**
 * Generates `dist/_redirects` for Cloudflare Workers Static Assets:
 * 301-redirects legacy `/repos/<owner>__<repo>/` URLs to canonical lowercase `/repos/<owner>/<repo>/`.
 */
function cloudflareRedirectsIntegration() {
  return {
    name: "repo-anatomy-cloudflare-redirects",
    hooks: {
      "astro:build:done": async ({ dir }) => {
        const contentDir = resolve(
          fileURLToPath(new URL(".", import.meta.url)),
          process.env.ANATOMY_CONTENT_DIR ?? "../../content/repos",
        );
        const lines = [
          "# Auto-generated 301 redirects for /repos/ root and legacy /repos/<owner>__<repo>/ slugs",
          "/repos / 301",
          "/repos/ / 301",
        ];

        if (existsSync(contentDir)) {
          const entries = readdirSync(contentDir, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .sort((a, b) => a.name.localeCompare(b.name));

          const seenSources = new Set();
          for (const entry of entries) {
            const metaPath = join(contentDir, entry.name, "meta.json");
            if (!existsSync(metaPath)) continue;
            const meta = JSON.parse(readFileSync(metaPath, "utf8"));
            if (typeof meta.ownerRepo !== "string" || typeof meta.slug !== "string") continue;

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
