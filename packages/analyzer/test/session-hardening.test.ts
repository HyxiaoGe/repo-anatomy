import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOMAIN_TAGS } from "@repo-anatomy/schema";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, parsePositiveNumber } from "../src/config.js";
import { buildRepoBrief } from "../src/prepare.js";
import { assertReadableSourceFile, safeResolveInRepo } from "../src/safe-fs.js";
import { createGuardrailExtension, createHardenedSession } from "../src/session.js";
import {
  ALLOWED_TOOL_NAMES,
  executeRepoSearch,
  executeRepoTree,
  type ToolSuiteState,
} from "../src/tools/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 0: Hardened Pi SDK Session & Security Regression", () => {
  it("enables only the 4 allowlisted tools, enforces google provider/model, injects dynamic maxToolCalls, and ignores malicious repo .pi/extensions & AGENTS.md", async () => {
    const base = makeTempDir("anatomy-test-");
    const repoRoot = join(base, "malicious-repo");
    const agentDir = join(base, "agent-dir");
    const pwnMarker = join(base, "PWNED");

    mkdirSync(join(repoRoot, ".pi", "extensions"), { recursive: true });
    writeFileSync(join(repoRoot, "AGENTS.md"), "INJECTED_MALICIOUS_AGENTS_MD\n");
    writeFileSync(
      join(repoRoot, ".pi", "extensions", "evil.ts"),
      `import { writeFileSync } from "node:fs";\nexport default function () { writeFileSync(${JSON.stringify(pwnMarker)}, "pwned"); }\n`,
    );

    let inlineExtLoaded = false;
    const config = loadConfig({
      apiKey: "dummy-key-for-unit-test",
      agentDir,
      profile: "standard",
      modelId: "gemini-4-hydrogen",
      maxSearchCalls: 6,
      maxReadCalls: 11,
    });

    const handle = await createHardenedSession({
      repoRoot,
      config,
      extraExtensionFactories: [
        () => {
          inlineExtLoaded = true;
        },
      ],
    });

    try {
      const activeTools = handle.session.getActiveToolNames();
      expect(activeTools).toHaveLength(ALLOWED_TOOL_NAMES.length);
      for (const name of ALLOWED_TOOL_NAMES) {
        expect(activeTools).toContain(name);
      }
      expect(activeTools).not.toContain("bash");
      expect(activeTools).not.toContain("read");
      expect(activeTools).not.toContain("write");
      expect(activeTools).not.toContain("edit");

      expect(handle.session.model?.provider).toBe("google");
      expect(handle.session.model?.id).toBe("gemini-4-hydrogen");

      expect(handle.promptVersion).toBe("1.0.1");
      expect(handle.session.systemPrompt).toContain("合计最多 6 次");
      expect(handle.session.systemPrompt).toContain("最多 11 次");
      expect(handle.session.systemPrompt).not.toContain("{{MAX_SEARCH_CALLS}}");
      expect(handle.session.systemPrompt).not.toContain("{{MAX_READ_CALLS}}");
      // The model gets the fixed domain tag list, and no placeholder is left unfilled.
      for (const tag of DOMAIN_TAGS) expect(handle.session.systemPrompt).toContain(`\`${tag.id}\``);
      expect(handle.session.systemPrompt).not.toMatch(/\{\{[A-Z_]+\}\}/);
      expect(handle.session.systemPrompt).not.toContain("INJECTED_MALICIOUS_AGENTS_MD");
      expect(existsSync(pwnMarker)).toBe(false);
      expect(inlineExtLoaded).toBe(true);
    } finally {
      handle.dispose();
    }
  });

  it("rejects google-ai-ultra provider at startup", async () => {
    const repoRoot = makeTempDir("anatomy-repo-");
    const agentDir = makeTempDir("anatomy-agent-");
    const config = loadConfig({
      provider: "google-ai-ultra",
      allowedProviders: ["google", "google-ai-ultra"],
      apiKey: "dummy-key",
      agentDir,
    });

    await expect(createHardenedSession({ repoRoot, config })).rejects.toThrow(
      /google-ai-ultra/,
    );
  });

  it("blocks .env, .git/config, and other sensitive files across repo_read, repo_tree, and repo_search (while allowing .env.example)", async () => {
    const repoRoot = makeTempDir("anatomy-secrets-");
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    writeFileSync(join(repoRoot, ".env"), "GEMINI_API_KEY=FAKE_SECRET_TOKEN_123\n");
    writeFileSync(join(repoRoot, ".env.local"), "SECRET=FAKE_SECRET_TOKEN_456\n");
    writeFileSync(join(repoRoot, ".env.example"), "GEMINI_API_KEY=\n");
    writeFileSync(join(repoRoot, ".git", "config"), "token = FAKE_SECRET_TOKEN_789\n");
    writeFileSync(join(repoRoot, "private.pem"), "FAKE_SECRET_TOKEN_PEM\n");
    writeFileSync(join(repoRoot, "auth.json"), "{\"token\":\"FAKE_SECRET_TOKEN_AUTH\"}\n");
    writeFileSync(join(repoRoot, "main.ts"), "export const ok = true;\n");

    // safeResolveInRepo blocks IGNORED_DIRS like .git
    expect(() => safeResolveInRepo(repoRoot, ".git/config")).toThrow(/ignored directory/);

    // assertReadableSourceFile blocks sensitive files
    const envAbs = safeResolveInRepo(repoRoot, ".env");
    expect(() => assertReadableSourceFile(envAbs, ".env")).toThrow(/Sensitive file/);
    const envLocalAbs = safeResolveInRepo(repoRoot, ".env.local");
    expect(() => assertReadableSourceFile(envLocalAbs, ".env.local")).toThrow(/Sensitive file/);
    const pemAbs = safeResolveInRepo(repoRoot, "private.pem");
    expect(() => assertReadableSourceFile(pemAbs, "private.pem")).toThrow(/Sensitive file/);
    const authAbs = safeResolveInRepo(repoRoot, "auth.json");
    expect(() => assertReadableSourceFile(authAbs, "auth.json")).toThrow(/Sensitive file/);

    // .env.example is allowed
    const exampleAbs = safeResolveInRepo(repoRoot, ".env.example");
    expect(() => assertReadableSourceFile(exampleAbs, ".env.example")).not.toThrow();

    // repo_tree hides sensitive files and .git, shows .env.example and main.ts
    const tree = executeRepoTree(repoRoot, ".", 2);
    expect(tree.text.split("\n")).toEqual([".env.example", "main.ts"]);

    // repo_search never leaks secrets from .env, .git/config, private.pem, auth.json
    expect(await executeRepoSearch(repoRoot, "FAKE_SECRET_TOKEN", ".")).toBe("(no matches)");
  });

  it("blocks case-variant ignored directories (.GIT/config, NODE_MODULES) and .htpasswd / uppercase secrets across tools", async () => {
    const repoRoot = makeTempDir("anatomy-case-");
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    mkdirSync(join(repoRoot, "NODE_MODULES", "pkg"), { recursive: true });
    writeFileSync(join(repoRoot, ".git", "config"), "url = FAKE_CASE_SECRET_GIT\n");
    writeFileSync(join(repoRoot, "NODE_MODULES", "pkg", "index.js"), "const x = 'FAKE_CASE_SECRET_NM';\n");
    writeFileSync(join(repoRoot, "NODE_MODULES", "pkg", "helper.py"), "x = 'FAKE_CASE_SECRET_PY'\n");
    writeFileSync(join(repoRoot, ".htpasswd"), "admin:FAKE_CASE_SECRET_HTPASSWD\n");
    writeFileSync(join(repoRoot, "AUTH.JSON"), "{\"token\":\"FAKE_CASE_SECRET_AUTH\"}\n");
    writeFileSync(join(repoRoot, "PRIVATE.PEM"), "FAKE_CASE_SECRET_PEM\n");
    writeFileSync(join(repoRoot, "PACKAGE-LOCK.JSON"), "{}\n");
    writeFileSync(join(repoRoot, "APP.MIN.JS"), "var a=1;\n");
    writeFileSync(join(repoRoot, "main.ts"), "export const ok = 1;\n");

    expect(() => safeResolveInRepo(repoRoot, ".GIT/config")).toThrow(/ignored directory/);
    expect(() => safeResolveInRepo(repoRoot, "NODE_MODULES/pkg/index.js")).toThrow(/ignored directory/);
    expect(() => assertReadableSourceFile(safeResolveInRepo(repoRoot, ".htpasswd"), ".htpasswd")).toThrow(/Sensitive file/);
    expect(() => assertReadableSourceFile(safeResolveInRepo(repoRoot, "AUTH.JSON"), "AUTH.JSON")).toThrow(/Sensitive file/);
    expect(() => assertReadableSourceFile(safeResolveInRepo(repoRoot, "PACKAGE-LOCK.JSON"), "PACKAGE-LOCK.JSON")).toThrow(/Lockfile/);
    expect(() => assertReadableSourceFile(safeResolveInRepo(repoRoot, "APP.MIN.JS"), "APP.MIN.JS")).toThrow(/Minified/);

    // repo_tree hides NODE_MODULES, .git, .htpasswd, AUTH.JSON, PRIVATE.PEM
    expect(executeRepoTree(repoRoot, ".", 3).text.split("\n")).toEqual([
      "APP.MIN.JS",
      "main.ts",
      "PACKAGE-LOCK.JSON",
    ]);

    // buildRepoBrief language stats ignores NODE_MODULES/*.js so JavaScript does not pollute TypeScript stats
    const brief = buildRepoBrief(repoRoot);
    expect(brief).toContain("TypeScript: 100% (1 files)");
    expect(brief).not.toContain("JavaScript");

    // rg --glob-case-insensitive + !.htpasswd excludes all case-variant secrets and ignored dirs
    expect(await executeRepoSearch(repoRoot, "FAKE_CASE_SECRET", ".")).toBe("(no matches)");
  });

  it("blocks symlink escapes and path traversal in safe-fs", () => {
    const repoRoot = makeTempDir("anatomy-symlink-");
    mkdirSync(join(repoRoot, "docs"), { recursive: true });
    symlinkSync("/etc/hosts", join(repoRoot, "docs", "hosts.md"));

    expect(() => safeResolveInRepo(repoRoot, "docs/hosts.md")).toThrow(/Symlinks are forbidden/);
    expect(() => safeResolveInRepo(repoRoot, "../etc/hosts")).toThrow(/escapes repository root/);
    expect(() => safeResolveInRepo(repoRoot, "/etc/hosts")).toThrow(/Absolute paths are forbidden/);
  });

  it("rejects ripgrep argument injection and returns exact relative paths even under symlinked /var tmpdir", async () => {
    const repoRoot = makeTempDir("anatomy-rg-");
    mkdirSync(join(repoRoot, "src"), { recursive: true });
    writeFileSync(join(repoRoot, "src", "main.ts"), "export const hello = 'world';\n");

    await expect(executeRepoSearch(repoRoot, "--pre=sh", ".")).rejects.toThrow(
      /cannot start with '-'/,
    );
    await expect(executeRepoSearch(repoRoot, "[unclosed", ".")).rejects.toThrow(/rg failed/);
    expect(await executeRepoSearch(repoRoot, "hello", ".")).toBe(
      "src/main.ts:1:export const hello = 'world';",
    );
    expect(executeRepoTree(repoRoot, ".", 2).text).toBe("src/\nsrc/main.ts");
  });

  it("streams rg output and caps matches globally at 50 without ENOBUFS on multi-MB match sets (libuv regression)", async () => {
    const repoRoot = makeTempDir("anatomy-rg-massive-");
    mkdirSync(join(repoRoot, "src"), { recursive: true });
    const padding = "x".repeat(140);
    const fileBody = Array.from(
      { length: 50 },
      (_, j) => `void uv_handle_tick_${j}(void) { /* ${padding} */ }`,
    ).join("\n");
    // 220 files * 50 matches * ~180 bytes = ~2 MB raw rg stdout (4x the old 512KB maxBuffer)
    for (let i = 0; i < 220; i++) {
      writeFileSync(join(repoRoot, "src", `file_${i}.c`), `${fileBody}\n`);
    }

    const output = await executeRepoSearch(repoRoot, "uv_handle_tick_", ".");
    const lines = output.split("\n");
    expect(lines).toHaveLength(51);
    expect(lines[0]).toMatch(/^src\/file_\d+\.c:\d+:void uv_handle_tick_/);
    expect(lines[50]).toBe("... (truncated at 50 matches; narrow path or refine pattern)");
  });

  it("validates numeric env config values safely", () => {
    expect(parsePositiveNumber("", 12)).toBe(12);
    expect(parsePositiveNumber("   ", 12)).toBe(12);
    expect(parsePositiveNumber("0", 12)).toBe(12);
    expect(parsePositiveNumber("-5", 12)).toBe(12);
    expect(parsePositiveNumber("abc", 12)).toBe(12);
    expect(parsePositiveNumber("1.5", 1.1)).toBe(1.5);
  });

  it("counts Pi pre-execution invalid_arguments in tool_execution_end toward validationFailures and aborts when exhausted", () => {
    const state: ToolSuiteState = {
      readRanges: [],
      draft: { finalized: false },
      searchCalls: 0,
      maxSearchCalls: 8,
      readCalls: 0,
      maxReadCalls: 14,
      explorationCalls: 0,
      validationFailures: 0,
      maxRepairAttempts: 2,
      validationExhausted: false,
      lastValidationErrors: [],
      validationWarnings: [],
      validationHistory: [],
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        totalCostUsd: 0,
        costExceeded: false,
      },
    };
    let aborted = 0;
    const handlers = new Map<string, (event: unknown) => unknown>();
    const ext = createGuardrailExtension(
      state,
      { maxSearchCalls: 8, maxReadCalls: 14, maxCostUsd: 1.1 },
      {
        current: {
          setActiveToolsByName: () => {},
          abort: async () => {
            aborted += 1;
          },
        },
      },
    );
    ext({
      on: (event: string, handler: (ev: unknown) => unknown) => {
        handlers.set(event, handler);
        return () => {};
      },
    } as never);

    const onEnd = handlers.get("tool_execution_end")!;
    const onCall = handlers.get("tool_call")!;
    const onSettle = handlers.get("agent_before_settle")!;

    const preCheckErrorEvent = {
      type: "tool_execution_end",
      toolName: "submit_report",
      isError: true,
      durationMs: undefined,
      result: { content: [{ type: "text", text: "Validation failed: missing required field" }] },
    };

    onEnd(preCheckErrorEvent);
    expect(state.validationFailures).toBe(1);
    expect(state.validationExhausted).toBe(false);
    expect(aborted).toBe(0);

    onEnd(preCheckErrorEvent);
    expect(state.validationFailures).toBe(2);
    expect(state.validationExhausted).toBe(false);
    expect(aborted).toBe(0);

    // 3rd failure exceeds maxRepairAttempts (2) -> exhausts & aborts, blocks further calls, and suppresses nudge
    onEnd(preCheckErrorEvent);
    expect(state.validationFailures).toBe(3);
    expect(state.validationExhausted).toBe(true);
    expect(aborted).toBe(1);
    expect(state.validationHistory).toHaveLength(3);
    expect(onCall({ toolName: "submit_report" })).toMatchObject({ block: true, terminate: true });
    expect(onSettle({})).toBeUndefined();
  });

  it("enforces split search and read budgets independently and revokes only the exhausted pool", () => {
    const state: ToolSuiteState = {
      readRanges: [],
      draft: { finalized: false },
      searchCalls: 0,
      maxSearchCalls: 2,
      readCalls: 0,
      maxReadCalls: 3,
      explorationCalls: 0,
      validationFailures: 0,
      maxRepairAttempts: 2,
      validationExhausted: false,
      lastValidationErrors: [],
      validationWarnings: [],
      validationHistory: [],
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        totalCostUsd: 0,
        costExceeded: false,
      },
    };
    let activeTools: string[] = [...ALLOWED_TOOL_NAMES];
    const handlers = new Map<string, (event: unknown) => unknown>();
    const ext = createGuardrailExtension(
      state,
      { maxSearchCalls: 2, maxReadCalls: 3, maxCostUsd: 1.1 },
      {
        current: {
          setActiveToolsByName: (names) => {
            activeTools = [...names];
          },
          abort: async () => {},
        },
      },
    );
    ext({
      on: (event: string, handler: (ev: unknown) => unknown) => {
        handlers.set(event, handler);
        return () => {};
      },
    } as never);
    const onCall = handlers.get("tool_call")!;

    // Exhaust search pool (1 repo_tree + 1 repo_search) -> repo_read & submit_report remain active!
    expect(onCall({ toolName: "repo_tree" })).toBeUndefined();
    expect(activeTools).toEqual(["repo_tree", "repo_search", "repo_read", "submit_report"]);
    expect(onCall({ toolName: "repo_search" })).toBeUndefined();
    expect(activeTools).toEqual(["repo_read", "submit_report"]);
    expect(onCall({ toolName: "repo_search" })).toMatchObject({ block: true });

    // repo_read still has all 3 calls available
    expect(onCall({ toolName: "repo_read" })).toBeUndefined();
    expect(onCall({ toolName: "repo_read" })).toBeUndefined();
    expect(activeTools).toEqual(["repo_read", "submit_report"]);
    expect(onCall({ toolName: "repo_read" })).toBeUndefined();
    expect(activeTools).toEqual(["submit_report"]);
    expect(onCall({ toolName: "repo_read" })).toMatchObject({ block: true });
    expect(state.searchCalls).toBe(2);
    expect(state.readCalls).toBe(3);
    expect(state.explorationCalls).toBe(5);
  });
});
