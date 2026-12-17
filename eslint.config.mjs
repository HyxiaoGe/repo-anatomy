import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["**/dist/**", "**/node_modules/**", "**/.astro/**", "content/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["packages/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@earendil-works/pi-coding-agent",
              importNames: ["createAgentSession"],
              message:
                "Direct import of createAgentSession is forbidden. Use createHardenedSession() from packages/analyzer/src/session.ts (Spec §3.3.A).",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/analyzer/src/session.ts"],
    rules: {
      "no-restricted-imports": "off",
    },
  },
);
