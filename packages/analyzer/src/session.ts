import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionFactory,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { DOMAIN_TAGS, type PatchableSectionId, type ReportDraft } from "@repo-anatomy/schema";
import type { AnalyzerConfig } from "./config.js";
import {
  ALLOWED_TOOL_NAMES,
  createAnatomyTools,
  recordValidationFailure,
  type AllowedToolName,
  type ReadRangeRecord,
  type ToolSuiteState,
} from "./tools/index.js";
import type { ValidationOptions } from "./validator.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SYSTEM_PROMPT_PATH = resolve(__dirname, "../prompts/system.md");

export interface HardenedSessionOptions {
  repoRoot: string;
  config: AnalyzerConfig;
  systemPrompt?: string;
  extraExtensionFactories?: InlineExtension[];
  validationConfig?: Omit<ValidationOptions, "repoRoot" | "readRanges">;
  /** Pre-populated draft for `anatomy patch` single-section updates (`finalized` is always reset to `false`). */
  initialDraft?: ReportDraft;
  /** Pre-verified read ranges from existing report citations for `anatomy patch`. */
  initialReadRanges?: ReadRangeRecord[];
  /** Restrict `submit_report` to only modify these sections (`anatomy patch --sections ...`). */
  allowedSections?: readonly PatchableSectionId[];
}

export interface HardenedSessionHandle {
  session: AgentSession;
  state: ToolSuiteState;
  emptyCwd: string;
  canonicalRepoRoot: string;
  /** Version declared in the system prompt header (`<!-- prompt-version: x.y.z -->`). */
  promptVersion: string;
  dispose: () => void;
}

function activeToolsForBudget(
  state: Pick<ToolSuiteState, "searchCalls" | "readCalls">,
  config: Pick<AnalyzerConfig, "maxSearchCalls" | "maxReadCalls">,
): AllowedToolName[] {
  const active: AllowedToolName[] = [];
  if (state.searchCalls < config.maxSearchCalls) {
    active.push("repo_tree", "repo_search");
  }
  if (state.readCalls < config.maxReadCalls) {
    active.push("repo_read");
  }
  active.push("submit_report");
  return active;
}

/**
 * Builds the runtime guardrail extension enforcing tool budgets, repair limits (including
 * Pi pre-execution schema failures), real-time USD cost caps, and single finalization nudge.
 */
export function createGuardrailExtension(
  state: ToolSuiteState,
  config: Pick<AnalyzerConfig, "maxSearchCalls" | "maxReadCalls" | "maxCostUsd">,
  sessionBox: { current?: Pick<AgentSession, "setActiveToolsByName" | "abort"> },
): ExtensionFactory {
  let nudgedOnce = false;

  return (pi) => {
    pi.on("tool_call", (event) => {
      if (state.validationExhausted) {
        return {
          block: true,
          terminate: true,
          reason: `已达到最大修复次数上限（${state.maxRepairAttempts} 次），会话已终止。`,
        };
      }
      if (event.toolName === "repo_tree" || event.toolName === "repo_search") {
        if (state.searchCalls >= config.maxSearchCalls) {
          sessionBox.current?.setActiveToolsByName(activeToolsForBudget(state, config));
          const readLeft = Math.max(0, config.maxReadCalls - state.readCalls);
          return {
            block: true,
            reason:
              readLeft > 0
                ? `寻路预算（repo_tree / repo_search）已用完（上限 ${config.maxSearchCalls} 次）；仍可使用 repo_read 精读源码（剩余 ${readLeft} 次），或调用 submit_report 提交报告。`
                : `寻路与精读预算均已用完，请立即调用 submit_report 提交报告。`,
          };
        }
        state.searchCalls += 1;
        state.explorationCalls += 1;
        if (state.searchCalls >= config.maxSearchCalls) {
          sessionBox.current?.setActiveToolsByName(activeToolsForBudget(state, config));
        }
      } else if (event.toolName === "repo_read") {
        if (state.readCalls >= config.maxReadCalls) {
          sessionBox.current?.setActiveToolsByName(activeToolsForBudget(state, config));
          return {
            block: true,
            reason: `源码精读预算（repo_read）已用完（上限 ${config.maxReadCalls} 次），请立即基于已读取源码调用 submit_report 提交报告。`,
          };
        }
        state.readCalls += 1;
        state.explorationCalls += 1;
        if (state.readCalls >= config.maxReadCalls) {
          sessionBox.current?.setActiveToolsByName(activeToolsForBudget(state, config));
        }
      }
      return undefined;
    });

    // submit_report calls rejected by Pi's own argument validation never reach execute();
    // they end without durationMs, so count them toward validationFailures and terminate when exhausted.
    pi.on("tool_execution_end", (event) => {
      if (event.toolName !== "submit_report") {
        return undefined;
      }
      if (event.isError && event.durationMs === undefined) {
        const content = (event.result as { content?: Array<{ type?: string; text?: string }> })
          ?.content;
        const text = Array.isArray(content)
          ? content.map((c) => c.text ?? "").join("\n")
          : String(event.result ?? "");
        recordValidationFailure(state, "invalid_arguments", [], [
          text.slice(0, 800) || "submit_report arguments failed validation",
        ]);
      }
      if (state.validationExhausted) {
        void sessionBox.current?.abort();
      }
      return undefined;
    });

    pi.on("message_end", (event) => {
      const msg = event.message as {
        role?: string;
        usage?: {
          input?: number;
          output?: number;
          cacheRead?: number;
          totalTokens?: number;
          cost?: { total?: number };
        };
      };
      if (msg.role === "assistant" && msg.usage) {
        state.usage.inputTokens += msg.usage.input ?? 0;
        state.usage.outputTokens += msg.usage.output ?? 0;
        state.usage.cacheReadTokens += msg.usage.cacheRead ?? 0;
        state.usage.totalTokens += msg.usage.totalTokens ?? 0;
        state.usage.totalCostUsd += msg.usage.cost?.total ?? 0;

        if (state.usage.totalCostUsd >= config.maxCostUsd) {
          state.usage.costExceeded = true;
          void sessionBox.current?.abort();
        }
      }
      return undefined;
    });

    pi.on("agent_before_settle", () => {
      if (
        !state.draft.finalized &&
        !state.usage.costExceeded &&
        !state.validationExhausted &&
        !nudgedOnce
      ) {
        nudgedOnce = true;
        return {
          continue: true,
          entries: [
            {
              type: "custom_message",
              customType: "anatomy-nudge",
              content: state.allowedSections
                ? `你尚未完成局部更新定稿。请立即调用 submit_report 提交目标板块 [${[...state.allowedSections].join(", ")}] 并设置 finalize: true。`
                : "你尚未调用 submit_report 完成提交。请立即基于已读取的源码调用 submit_report 提交完整报告并设置 finalize: true。",
              display: false,
            },
          ],
        };
      }
      return undefined;
    });
  };
}

/** Reads `<!-- prompt-version: x.y.z -->` from a prompt; falls back when the header is missing. */
export function readPromptVersion(prompt: string, fallback: string): string {
  return prompt.match(/<!--\s*prompt-version:\s*([0-9A-Za-z.+-]+)\s*-->/)?.[1] ?? fallback;
}

/**
 * Single authorized entry point for creating a Pi AgentSession in repo-anatomy.
 * Enforces every isolation requirement from Design Spec §3.3.A:
 * - Dedicated empty cwd (never the untrusted target repo)
 * - Dedicated agentDir (never ~/.pi/agent)
 * - Resource loader disables extensions/skills/prompts/themes/contextFiles
 * - Exact 4-tool allowlist (no built-in bash/read/write/edit)
 * - Explicit pinned model & API key provider assertion (rejects google-ai-ultra)
 * - Hard exploration call block & real-time USD cost cap
 */
export async function createHardenedSession(
  options: HardenedSessionOptions,
): Promise<HardenedSessionHandle> {
  const { config } = options;
  const canonicalRepoRoot = realpathSync(options.repoRoot);

  if (!config.allowedProviders.includes(config.provider)) {
    throw new Error(
      `Provider "${config.provider}" is not in allowedProviders (${config.allowedProviders.join(", ")})`,
    );
  }
  if (config.provider === "google-ai-ultra") {
    throw new Error("Analysis engine must never use google-ai-ultra OAuth provider");
  }
  if (!config.apiKey) {
    throw new Error("Missing API key (set GEMINI_API_KEY in .env)");
  }

  mkdirSync(config.agentDir, { recursive: true });
  const emptyCwd = mkdtempSync(join(tmpdir(), "anatomy-cwd-"));

  const modelRuntime = await ModelRuntime.create({
    authPath: join(config.agentDir, "auth.json"),
    modelsPath: join(config.agentDir, "models.json"),
  });
  await modelRuntime.setRuntimeApiKey(config.provider, config.apiKey);

  const model = modelRuntime.getModel(config.provider, config.modelId);
  if (!model) {
    rmSync(emptyCwd, { recursive: true, force: true });
    throw new Error(`Model not found: ${config.provider}/${config.modelId}`);
  }

  const state: ToolSuiteState = {
    readRanges: options.initialReadRanges ? [...options.initialReadRanges] : [],
    draft: options.initialDraft
      ? { ...structuredClone(options.initialDraft), finalized: false }
      : { finalized: false },
    searchCalls: 0,
    maxSearchCalls: config.maxSearchCalls,
    readCalls: 0,
    maxReadCalls: config.maxReadCalls,
    explorationCalls: 0,
    validationFailures: 0,
    maxRepairAttempts: 3,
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
    ...(options.allowedSections && options.allowedSections.length > 0
      ? {
          allowedSections: new Set(options.allowedSections),
          patchedSections: new Set<PatchableSectionId>(),
        }
      : {}),
  };

  const sessionBox: { current?: AgentSession } = {};
  const guardrailExtension = createGuardrailExtension(state, config, sessionBox);

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
  });

  const rawPrompt =
    options.systemPrompt ?? readFileSync(DEFAULT_SYSTEM_PROMPT_PATH, "utf8");
  const domainTagList = DOMAIN_TAGS.map((t) => `- \`${t.id}\`：${t.label}（${t.hint}）`).join("\n");
  const systemPrompt = rawPrompt
    .replaceAll("{{MAX_SEARCH_CALLS}}", String(config.maxSearchCalls))
    .replaceAll("{{MAX_READ_CALLS}}", String(config.maxReadCalls))
    .replaceAll("{{DOMAIN_TAGS}}", domainTagList);

  const resourceLoader = new DefaultResourceLoader({
    cwd: emptyCwd,
    agentDir: config.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt,
    extensionFactories: [
      guardrailExtension,
      ...(options.extraExtensionFactories ?? []),
    ],
  });
  await resourceLoader.reload();

  const customTools = createAnatomyTools(
    canonicalRepoRoot,
    state,
    options.validationConfig,
  );

  const { session } = await createAgentSession({
    cwd: emptyCwd,
    agentDir: config.agentDir,
    modelRuntime,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(emptyCwd),
    model,
    thinkingLevel: config.thinkingLevel,
    tools: [...ALLOWED_TOOL_NAMES],
    customTools,
  });

  sessionBox.current = session;

  // Startup security assertions (Spec §3.3.A)
  if (!session.model || !config.allowedProviders.includes(session.model.provider)) {
    session.dispose();
    rmSync(emptyCwd, { recursive: true, force: true });
    throw new Error(
      `Unexpected session provider: ${session.model?.provider ?? "none"}`,
    );
  }
  if (session.model.provider === "google-ai-ultra") {
    session.dispose();
    rmSync(emptyCwd, { recursive: true, force: true });
    throw new Error("google-ai-ultra provider is forbidden in analyzer");
  }

  const activeTools = session.getActiveToolNames();
  const hasOnlyAllowed =
    activeTools.length === ALLOWED_TOOL_NAMES.length &&
    ALLOWED_TOOL_NAMES.every((name) => activeTools.includes(name));
  if (!hasOnlyAllowed) {
    session.dispose();
    rmSync(emptyCwd, { recursive: true, force: true });
    throw new Error(`Unexpected active tools: ${activeTools.join(", ")}`);
  }

  return {
    session,
    state,
    emptyCwd,
    canonicalRepoRoot,
    promptVersion: readPromptVersion(rawPrompt, config.promptVersion),
    dispose: () => {
      session.dispose();
      rmSync(emptyCwd, { recursive: true, force: true });
    },
  };
}
