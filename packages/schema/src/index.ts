import { z } from "zod";

export const SECTION_IDS = [
  "positioning",
  "quickStart",
  "howItWorks",
  "verdicts",
  "comparison",
  "health",
  "architecture",
  "tour",
  "gems",
] as const;

export type SectionId = (typeof SECTION_IDS)[number];

export const PATCHABLE_SECTION_IDS = ["meta", ...SECTION_IDS] as const;

export type PatchableSectionId = (typeof PATCHABLE_SECTION_IDS)[number];

export const REQUIRED_SECTION_IDS = [
  "positioning",
  "howItWorks",
  "verdicts",
  "comparison",
  "architecture",
  "tour",
  "gems",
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

/**
 * Fixed domain tags. meta.json stores the id; the site shows the label; the hint tells the model
 * what belongs under the tag. Each report picks 1-2. When a new kind of project shows up, add a tag
 * here instead of letting the model invent one.
 */
export const DOMAIN_TAGS = [
  { id: "web-framework", label: "Web 框架", hint: "HTTP 服务端框架、路由与中间件" },
  { id: "frontend", label: "前端与 UI", hint: "前端框架、组件库、浏览器端渲染与状态管理" },
  { id: "cli", label: "命令行与终端", hint: "命令行工具、终端 UI、Shell 相关工具" },
  { id: "devtools", label: "开发工具", hint: "编辑器与 IDE、代码检查与格式化、调试与测试工具" },
  { id: "build-tools", label: "构建与包管理", hint: "打包器、构建系统、包管理器、Monorepo 工具" },
  { id: "language-runtime", label: "语言、编译器与运行时", hint: "编程语言实现、编译器、解释器、JS 运行时、WebAssembly" },
  { id: "database", label: "数据库与存储", hint: "数据库、存储引擎、缓存、ORM" },
  { id: "data-processing", label: "数据处理与分析", hint: "数据管道、流处理、数据框架、分析工具" },
  { id: "ai-ml", label: "AI 与机器学习", hint: "模型训练与推理框架、机器学习库" },
  { id: "llm-agent", label: "大模型应用与 Agent", hint: "Agent 框架、RAG、大模型工具链与应用" },
  { id: "networking", label: "网络与协议", hint: "代理、HTTP 与 RPC 实现、网络库、协议实现" },
  { id: "infrastructure", label: "云原生与基础设施", hint: "容器、Kubernetes、基础设施即代码、CI/CD、部署" },
  { id: "observability", label: "监控与可观测性", hint: "日志、指标、链路追踪、告警" },
  { id: "security", label: "安全", hint: "加密、认证授权、漏洞扫描、沙箱" },
  { id: "systems", label: "操作系统与底层", hint: "内核、文件系统、并发运行时、嵌入式、底层库" },
  { id: "search-text", label: "搜索与文本处理", hint: "全文检索、模糊匹配、正则、文本解析" },
  { id: "desktop-mobile", label: "桌面与移动应用", hint: "跨平台应用框架、桌面或移动端应用" },
  { id: "graphics-media", label: "图形、音视频与游戏", hint: "渲染、图像与音视频处理、游戏引擎" },
  { id: "self-hosted", label: "自托管应用", hint: "可以自己部署的完整应用，如笔记、相册、协作工具" },
] as const;

export type DomainTag = (typeof DOMAIN_TAGS)[number]["id"];

export const DomainTagSchema = z.enum(
  DOMAIN_TAGS.map((t) => t.id) as unknown as [DomainTag, ...DomainTag[]],
);

export const DOMAIN_LABELS = Object.fromEntries(
  DOMAIN_TAGS.map((t) => [t.id, t.label]),
) as Record<DomainTag, string>;

export const DIFFICULTY_LABELS = {
  beginner: "入门",
  intermediate: "进阶",
  advanced: "深入",
} as const;

/**
 * What the model submits about the repository. There is no title field: pages are titled with the
 * repository name (owner/repo), so titles are consistent across reports.
 */
export const RepoMetaSchema = z.object({
  oneLiner: z.string().min(10).max(240),
  /** Plain-language summary of who/what scenario this project fits best (required on v2 submissions, optional on legacy v1 published meta). */
  bestFor: z.string().min(10).max(200).optional(),
  primaryLanguage: z.string().min(1),
  domains: z
    .array(DomainTagSchema)
    .min(1)
    .max(2)
    .refine((tags) => new Set(tags).size === tags.length, "domains must not repeat a tag"),
  difficulty: z.enum(["beginner", "intermediate", "advanced"]),
  coreEntrypoints: z.array(z.string().min(1)).min(1).max(10),
  competitors: z.array(CompetitorSchema).max(6),
  lang: z.enum(["zh-CN", "en"]).default("zh-CN"),
});

export type RepoMeta = z.infer<typeof RepoMetaSchema>;

export const TourStepSchema = z.object({
  step: z.number().int().positive().optional(),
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

export const MAX_QUICK_START_LINES = 35;

/**
 * Model submits only a 1-sentence description and an Evidence pointer; the engine extracts
 * the exact lines verbatim from the repository so the model cannot hallucinate outdated syntax.
 */
export const QuickStartSubmissionSchema = z.object({
  description: z.string().min(10).max(300),
  lang: z
    .string()
    .max(24)
    .regex(/^[A-Za-z0-9_+-]*$/, "lang must be an alphanumeric language identifier")
    .optional(),
  source: EvidenceSchema.refine((e) => e.endLine - e.startLine + 1 <= MAX_QUICK_START_LINES, {
    message: `quickStart 引用行数不能超过 ${MAX_QUICK_START_LINES} 行`,
  }),
});

export type QuickStartSubmission = z.infer<typeof QuickStartSubmissionSchema>;

export const QuickStartDraftSchema = QuickStartSubmissionSchema.extend({
  /** Exact source/config lines extracted verbatim from the cloned repository. */
  extractedCode: z.string().min(1),
});

export type QuickStartDraft = z.infer<typeof QuickStartDraftSchema>;

export const VERDICT_BASES = ["source", "docs", "general"] as const;
export type VerdictBasis = (typeof VERDICT_BASES)[number];

export const VerdictEntrySchema = z.object({
  text: z.string().min(12).max(400),
  basis: z.enum(VERDICT_BASES),
  evidence: z.array(EvidenceSchema).optional(),
  relatedTourStep: z.number().int().positive().optional(),
  relatedGem: z.number().int().positive().optional(),
});

export type VerdictEntry = z.infer<typeof VerdictEntrySchema>;

export const VerdictsSectionSchema = z.object({
  strengths: z.array(VerdictEntrySchema).min(2).max(4),
  limits: z.array(VerdictEntrySchema).min(2).max(4),
});

export type VerdictsSection = z.infer<typeof VerdictsSectionSchema>;

export const SubmitReportArgsSchema = z.object({
  meta: RepoMetaSchema.optional(),
  positioning: MarkdownSectionSchema.optional(),
  quickStart: QuickStartSubmissionSchema.nullable().optional(),
  howItWorks: MarkdownSectionSchema.optional(),
  verdicts: VerdictsSectionSchema.optional(),
  comparison: MarkdownSectionSchema.optional(),
  health: MarkdownSectionSchema.nullable().optional(),
  architecture: MarkdownSectionSchema.optional(),
  tour: z.array(TourStepSchema).min(2).max(8).optional(),
  gems: z.array(EngineeringGemSchema).length(3).optional(),
  finalize: z.boolean().default(false),
});

export type SubmitReportArgs = z.infer<typeof SubmitReportArgsSchema>;

export interface ReportDraft {
  meta?: RepoMeta;
  positioning?: MarkdownSection;
  quickStart?: QuickStartDraft;
  howItWorks?: MarkdownSection;
  verdicts?: VerdictsSection;
  comparison?: MarkdownSection;
  health?: MarkdownSection;
  architecture?: MarkdownSection;
  tour?: TourStep[];
  gems?: EngineeringGem[];
  finalized: boolean;
}

/** Content filesystem directory name for a repository: "owner/repo" -> "owner__repo". For site URLs use repoPath(). */
export function ownerRepoToSlug(ownerRepo: string): string {
  return ownerRepo.replace("/", "__");
}

/** Canonical lowercase route parameters for a GitHub "owner/repo". */
export function repoRouteParams(ownerRepo: string): { owner: string; repo: string } {
  if (!isValidOwnerRepo(ownerRepo)) {
    throw new Error(`Invalid GitHub owner/repo: ${ownerRepo}`);
  }
  const [owner, repo] = ownerRepo.split("/");
  return { owner: owner.toLowerCase(), repo: repo.toLowerCase() };
}

/** Canonical lowercase URL path for a repository report page: "/repos/<owner>/<repo>/". */
export function repoPath(ownerRepo: string): string {
  const { owner, repo } = repoRouteParams(ownerRepo);
  return `/repos/${owner}/${repo}/`;
}

/** Canonical lowercase URL path for an owner's indexed repositories page: "/repos/<owner>/". */
export function repoOwnerPath(ownerOrOwnerRepo: string): string {
  const owner = ownerOrOwnerRepo.includes("/")
    ? repoRouteParams(ownerOrOwnerRepo).owner
    : ownerOrOwnerRepo.trim().toLowerCase();
  if (!GITHUB_OWNER_REGEX.test(owner)) {
    throw new Error(`Invalid GitHub owner: ${ownerOrOwnerRepo}`);
  }
  return `/repos/${owner}/`;
}

/** Homepage URL pre-filtered to a domain category tag: "/?domain=<id>". */
export function domainFilterPath(domain: DomainTag): string {
  return `/?domain=${encodeURIComponent(domain)}`;
}

/** Exactly https://github.com/<owner>/<repo>, nothing else (no other scheme, host, port or path). */
function isGitHubRepoUrl(value: string): boolean {
  const match = /^https:\/\/github\.com\/([^/?#]+\/[^/?#]+)$/.exec(value);
  return match !== null && isValidOwnerRepo(match[1]);
}

/** meta.json of a published report. Only GitHub repositories can be published. */
export const PublishedRepoMetaSchema = RepoMetaSchema.extend({
  slug: z.string().min(3),
  ownerRepo: z.string().refine(isValidOwnerRepo, "ownerRepo must be a GitHub owner/repo"),
  /** GitHub's numeric repository id: stays the same when a repository is renamed or transferred. */
  repoId: z.number().int().positive(),
  repoUrl: z
    .string()
    .refine(isGitHubRepoUrl, "repoUrl must be https://github.com/<owner>/<repo>"),
  commitSha: z.string().regex(/^[0-9a-f]{7,40}$/i),
  /** UTC date (YYYY-MM-DD) the analysis ran, not the date it was published. */
  generatedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "generatedAt must be YYYY-MM-DD"),
  model: z.string().min(1),
  promptVersion: z.string().min(1),
  costUsd: z.number().nonnegative(),
  hasMermaid: z.boolean().default(false),
})
  .refine((m) => m.slug === ownerRepoToSlug(m.ownerRepo), {
    message: "slug must equal ownerRepo with '/' replaced by '__'",
    path: ["slug"],
  })
  .refine((m) => m.repoUrl === `https://github.com/${m.ownerRepo}`, {
    message: "repoUrl must point to ownerRepo",
    path: ["repoUrl"],
  });

export type PublishedRepoMeta = z.infer<typeof PublishedRepoMetaSchema>;

export const ReadStatsSchema = z.object({
  files: z.number().int().nonnegative(),
  lines: z.number().int().nonnegative(),
});

export const PublishedReportSectionsSchema = z.object({
  positioning: MarkdownSectionSchema,
  quickStart: QuickStartDraftSchema.optional(),
  howItWorks: MarkdownSectionSchema,
  verdicts: VerdictsSectionSchema,
  comparison: MarkdownSectionSchema,
  health: MarkdownSectionSchema.optional(),
  architecture: MarkdownSectionSchema,
  tour: z.array(TourStepSchema).min(2).max(8),
  gems: z.array(EngineeringGemSchema).length(3),
});

export type PublishedReportSections = z.infer<typeof PublishedReportSectionsSchema>;

/**
 * Structured dual-layer report payload persisted at `content/repos/<slug>/report.json`.
 * Enables zero-LLM re-rendering of `report.md` and targeted single-section `anatomy patch` runs.
 */
export const PublishedReportDataSchema = z.object({
  schemaVersion: z.literal(1),
  /** SHA-256 hex digest of `report.md` as rendered from `(meta.json, report.json)`. */
  renderedMarkdownSha256: z.string().regex(/^[0-9a-f]{64}$/),
  readStats: ReadStatsSchema.optional(),
  sections: PublishedReportSectionsSchema,
});

export type PublishedReportData = z.infer<typeof PublishedReportDataSchema>;

export interface MdastLikeNode {
  type: string;
  lang?: string | null;
  value?: string;
  position?: { start: { line: number } };
  children?: MdastLikeNode[];
}

export interface MermaidCodeNode {
  code: string;
  lang: string;
  line?: number;
}

/**
 * Extracts all fenced `code` nodes whose language identifier is `mermaid` (case-insensitive)
 * from a parsed mdast tree. Covers backtick fences (3+ backticks), tilde fences (`~~~mermaid`),
 * indented fences, and fences with trailing info-string metadata (` ```mermaid title `).
 */
export function extractMermaidCodeNodes(root: MdastLikeNode): MermaidCodeNode[] {
  const blocks: MermaidCodeNode[] = [];
  const visit = (node: MdastLikeNode): void => {
    if (
      node.type === "code" &&
      typeof node.lang === "string" &&
      node.lang.trim().toLowerCase() === "mermaid"
    ) {
      blocks.push({
        code: node.value ?? "",
        lang: node.lang.trim(),
        line: node.position?.start.line,
      });
    }
    for (const child of node.children ?? []) {
      visit(child);
    }
  };
  visit(root);
  return blocks;
}

function splitMermaidStatements(line: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && !inSingle && line[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === "'" && !inDouble && line[i - 1] !== "\\") {
      inSingle = !inSingle;
    } else if (ch === ";" && !inSingle && !inDouble) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

const MERMAID_FRONTMATTER_REGEX = /^\s*---\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/;
const MERMAID_INTERACTION_STMT = /^(?:click|links?)\s+(?!--|==|-\.|~~|[([>{])/i;
const MERMAID_CALL_STMT = /^call\s+[A-Za-z_$][\w$.]*\s*\(/i;
const MERMAID_HREF_ATTR = /\bhref\s*(?:=|\s*["'])/i;

/**
 * Detects Mermaid directives and interactive link/callback statements (`%%{init:...}%%`,
 * YAML frontmatter config, `click ...`, `link ...`, `links ...`, `href`, `call(...)`)
 * that still execute or render arbitrary external links under Mermaid `securityLevel: "strict"`.
 */
export function findUnsafeMermaidDirectives(code: string): string[] {
  const findings: string[] = [];

  if (MERMAID_FRONTMATTER_REGEX.test(code)) {
    findings.push("禁止使用 Mermaid YAML frontmatter 配置头 (--- ... ---)");
  }
  if (/%%\{/.test(code)) {
    findings.push("禁止使用 Mermaid %%{...}%% 指令（如 %%{init:...}%%）");
  }

  for (const rawLine of code.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("%%")) continue;

    for (const stmt of splitMermaidStatements(trimmed)) {
      if (!stmt || stmt.startsWith("%%")) continue;
      if (
        MERMAID_INTERACTION_STMT.test(stmt) ||
        MERMAID_CALL_STMT.test(stmt) ||
        MERMAID_HREF_ATTR.test(stmt)
      ) {
        findings.push(`禁止在 Mermaid 图中使用交互链接或回调语句: ${stmt.slice(0, 80)}`);
      }
    }
  }

  return findings;
}

export * from "./render.js";


