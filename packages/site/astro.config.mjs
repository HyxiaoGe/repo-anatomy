import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "astro/config";

export default defineConfig({
  // Public URL of the deployed site (Cloudflare Workers); RSS and llms.txt build absolute links from it.
  site: "https://repo-anatomy.hyxiao97.workers.dev",
  output: "static",
  build: {
    format: "directory",
  },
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
