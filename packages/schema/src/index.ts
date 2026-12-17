import { z } from "zod";

export const SECTION_IDS = [
  "positioning",
  "architecture",
  "tour",
  "gems",
  "comparison",
  "health",
] as const;

export type SectionId = (typeof SECTION_IDS)[number];

export const REQUIRED_SECTION_IDS = [
  "positioning",
  "architecture",
  "tour",
  "gems",
  "comparison",
] as const;

export const EvidenceSchema = z
  .object({
    path: z.string().min(1).describe("Repository-relative file path"),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    symbol: z
      .string()
      .min(1)
      .regex(/^[^\r\n]+$/, "symbol must be a single line")
      .describe("Symbol or identifier verified within the line range"),
  })
  .refine((e) => e.endLine >= e.startLine, {
    message: "endLine must be >= startLine",
  });

export type Evidence = z.infer<typeof EvidenceSchema>;

// GitHub owner: alphanumeric or hyphen, no leading/trailing hyphen, max 39 chars.
const GITHUB_OWNER_REGEX = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
// GitHub repo: alphanumeric, ".", "_" or "-", max 100 chars, and never "." or "..".
const GITHUB_REPO_REGEX = /^[A-Za-z0-9._-]{1,100}$/;

/** True for a well-formed GitHub "owner/repo" (rejects "../..", "a/.", "-x/y", extra slashes). */
export function isValidOwnerRepo(value: string): boolean {
  const parts = value.split("/");
  if (parts.length !== 2) return false;
  const [owner, repo] = parts;
  return (
    GITHUB_OWNER_REGEX.test(owner) &&
    GITHUB_REPO_REGEX.test(repo) &&
    repo !== "." &&
    repo !== ".."
  );
}

export const CompetitorSchema = z
  .string()
  .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, "Competitor must be in owner/repo format")
  .refine(isValidOwnerRepo, "Competitor must be a GitHub repository in owner/repo format");

export const RepoMetaSchema = z.object({
  title: z.string().min(2).max(120),
  oneLiner: z.string().min(10).max(240),
  primaryLanguage: z.string().min(1),
  domains: z.array(z.string().min(1)).min(1).max(6),
  difficulty: z.enum(["beginner", "intermediate", "advanced"]),
  coreEntrypoints: z.array(z.string().min(1)).min(1).max(10),
  competitors: z.array(CompetitorSchema).max(6),
  lang: z.enum(["zh-CN", "en"]).default("zh-CN"),
});

export type RepoMeta = z.infer<typeof RepoMetaSchema>;

export const TourStepSchema = z.object({
  step: z.number().int().positive(),
  title: z.string().min(2).max(120),
  summary: z.string().min(20),
  evidence: z.array(EvidenceSchema).min(1),
});

export type TourStep = z.infer<typeof TourStepSchema>;

export const EngineeringGemSchema = z.object({
  title: z.string().min(2).max(120),
  summary: z.string().min(20),
  evidence: z.array(EvidenceSchema).min(1),
});

export type EngineeringGem = z.infer<typeof EngineeringGemSchema>;

export const MarkdownSectionSchema = z.object({
  markdown: z.string().min(20),
});

export type MarkdownSection = z.infer<typeof MarkdownSectionSchema>;

export const SubmitReportArgsSchema = z.object({
  meta: RepoMetaSchema.optional(),
  positioning: MarkdownSectionSchema.optional(),
  architecture: MarkdownSectionSchema.optional(),
  tour: z.array(TourStepSchema).min(2).max(8).optional(),
  gems: z.array(EngineeringGemSchema).length(3).optional(),
  comparison: MarkdownSectionSchema.optional(),
  health: MarkdownSectionSchema.optional(),
  finalize: z.boolean().default(false),
});

export type SubmitReportArgs = z.infer<typeof SubmitReportArgsSchema>;

export interface ReportDraft {
  meta?: RepoMeta;
  positioning?: MarkdownSection;
  architecture?: MarkdownSection;
  tour?: TourStep[];
  gems?: EngineeringGem[];
  comparison?: MarkdownSection;
  health?: MarkdownSection;
  finalized: boolean;
}
