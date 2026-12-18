import { resolve } from "node:path";
import dotenv from "dotenv";

export type ModelProfile = "fast" | "standard" | "deep";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface AnalyzerConfig {
  provider: string;
  allowedProviders: readonly string[];
  apiKey: string;
  profile: ModelProfile;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  agentDir: string;
  maxSearchCalls: number;
  maxReadCalls: number;
  maxCostUsd: number;
  dailyCostUsd: number;
  timeoutMs: number;
  promptVersion: string;
}

const DEFAULT_MODELS: Record<ModelProfile, string> = {
  fast: "gemini-3.5-flash-lite",
  standard: "gemini-4-hydrogen",
  deep: "gemini-4-carbon",
};

export function parsePositiveNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

let warnedDeprecatedMaxToolCalls = false;

export function loadConfig(overrides: Partial<AnalyzerConfig> = {}): AnalyzerConfig {
  dotenv.config({ path: resolve(process.cwd(), ".env") });
  // Also attempt monorepo root .env when invoked from packages/analyzer
  dotenv.config({ path: resolve(process.cwd(), "../../.env") });

  if (
    !warnedDeprecatedMaxToolCalls &&
    process.env.ANATOMY_MAX_TOOL_CALLS?.trim() &&
    !process.env.ANATOMY_MAX_SEARCH_CALLS?.trim() &&
    !process.env.ANATOMY_MAX_READ_CALLS?.trim()
  ) {
    warnedDeprecatedMaxToolCalls = true;
    console.warn(
      "[repo-anatomy] Warning: ANATOMY_MAX_TOOL_CALLS is deprecated and ignored; set ANATOMY_MAX_SEARCH_CALLS and ANATOMY_MAX_READ_CALLS instead.",
    );
  }

  const rawProfile = process.env.ANATOMY_MODEL_PROFILE?.trim();
  const profile: ModelProfile =
    overrides.profile ??
    (rawProfile === "fast" || rawProfile === "standard" || rawProfile === "deep"
      ? rawProfile
      : "standard");

  const envModelByProfile: Record<ModelProfile, string | undefined> = {
    fast: process.env.ANATOMY_FAST_MODEL?.trim() || undefined,
    standard: process.env.ANATOMY_STANDARD_MODEL?.trim() || undefined,
    deep: process.env.ANATOMY_DEEP_MODEL?.trim() || undefined,
  };

  const modelId = overrides.modelId ?? envModelByProfile[profile] ?? DEFAULT_MODELS[profile];
  const provider = overrides.provider ?? "google";
  const allowedProviders = overrides.allowedProviders ?? ["google"];

  const rawThinking = process.env.ANATOMY_THINKING_LEVEL?.trim();
  const thinkingLevel: ThinkingLevel =
    overrides.thinkingLevel ??
    (rawThinking === "off" ||
    rawThinking === "minimal" ||
    rawThinking === "low" ||
    rawThinking === "medium" ||
    rawThinking === "high" ||
    rawThinking === "xhigh"
      ? rawThinking
      : "medium");

  return {
    provider,
    allowedProviders,
    apiKey: overrides.apiKey ?? process.env.GEMINI_API_KEY?.trim() ?? "",
    profile,
    modelId,
    thinkingLevel,
    agentDir:
      overrides.agentDir ??
      (process.env.ANATOMY_AGENT_DIR?.trim() || "/tmp/repo-anatomy-agent"),
    maxSearchCalls:
      overrides.maxSearchCalls ??
      Math.floor(parsePositiveNumber(process.env.ANATOMY_MAX_SEARCH_CALLS, 8)),
    maxReadCalls:
      overrides.maxReadCalls ??
      Math.floor(parsePositiveNumber(process.env.ANATOMY_MAX_READ_CALLS, 14)),
    maxCostUsd:
      overrides.maxCostUsd ?? parsePositiveNumber(process.env.ANATOMY_MAX_COST_USD, 1.1),
    dailyCostUsd:
      overrides.dailyCostUsd ?? parsePositiveNumber(process.env.ANATOMY_DAILY_COST_USD, 4.0),
    timeoutMs:
      overrides.timeoutMs ??
      Math.floor(parsePositiveNumber(process.env.ANATOMY_TIMEOUT_MS, 600_000)),
    promptVersion: overrides.promptVersion ?? "0.9.0",
  };
}
