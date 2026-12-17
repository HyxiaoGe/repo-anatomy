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

export const EvidenceSchema = z.object({
  path: z.string().min(1).describe("Repository-relative file path"),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  symbol: z.string().min(1).describe("Symbol or identifier verified within the line range"),
});

export type Evidence = z.infer<typeof EvidenceSchema>;

export const CompetitorSchema = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Competitor must be in owner/repo format");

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

export const ReportSectionPayloadSchema = z.object({
  sectionId: z.enum(SECTION_IDS),
  markdown: z.string().min(20),
  evidence: z.array(EvidenceSchema).default([]),
});

export type ReportSectionPayload = z.infer<typeof ReportSectionPayloadSchema>;

export const SubmitReportArgsSchema = z.object({
  meta: RepoMetaSchema.optional(),
  sections: z.array(ReportSectionPayloadSchema).min(1).optional(),
  finalize: z.boolean().default(false),
});

export type SubmitReportArgs = z.infer<typeof SubmitReportArgsSchema>;
