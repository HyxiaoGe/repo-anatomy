import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  draftFromPublishedReport,
  extractVerifiedRangesFromSections,
  fencedCodeBlock,
  isValidOwnerRepo,
  ownerRepoToSlug,
  PATCHABLE_SECTION_IDS,
  PublishedRepoMetaSchema,
  PublishedReportDataSchema,
  type PatchableSectionId,
  type PublishedRepoMeta,
  type PublishedReportData,
  type ReadRangeLike,
  type ReportDraft,
} from "@repo-anatomy/schema";

const PATCHABLE_SET = new Set<string>(PATCHABLE_SECTION_IDS);

export function resolveDefaultContentRoot(cwd = process.cwd()): string {
  const initCwd = process.env.INIT_CWD?.trim();
  const base = initCwd && existsSync(initCwd) ? initCwd : cwd;
  const res = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: base,
    encoding: "utf8",
  });
  const top = res.status === 0 ? res.stdout.trim() : "";
  return join(top || base, "content");
}

/**
 * Parses one or more `--sections` CLI values (comma-separated, deduplicated, validated against `PATCHABLE_SECTION_IDS`).
 */
export function parsePatchSections(rawValues: string[]): PatchableSectionId[] {
  const sections: PatchableSectionId[] = [];
  const seen = new Set<PatchableSectionId>();

  for (const raw of rawValues) {
    for (const token of raw.split(",")) {
      const trimmed = token.trim();
      if (!trimmed) continue;
      if (!PATCHABLE_SET.has(trimmed)) {
        throw new Error(
          `Unknown section "${trimmed}". Allowed sections: ${PATCHABLE_SECTION_IDS.join(", ")}`,
        );
      }
      const id = trimmed as PatchableSectionId;
      if (!seen.has(id)) {
        seen.add(id);
        sections.push(id);
      }
    }
  }

  if (sections.length === 0) {
    throw new Error(
      `At least one section is required (--sections <name,...>). Allowed sections: ${PATCHABLE_SECTION_IDS.join(", ")}`,
    );
  }
  return sections;
}

export interface LoadedPatchTarget {
  slug: string;
  dir: string;
  meta: PublishedRepoMeta;
  reportData: PublishedReportData;
  initialDraft: ReportDraft;
  initialReadRanges: ReadRangeLike[];
}

export function loadPublishedReportForPatch(
  contentRoot: string,
  ownerRepoOrSlug: string,
): LoadedPatchTarget {
  const trimmed = ownerRepoOrSlug.trim();
  const slug = isValidOwnerRepo(trimmed) ? ownerRepoToSlug(trimmed) : trimmed;
  const dir = join(resolve(contentRoot), "repos", slug);
  if (!existsSync(dir)) {
    throw new Error(`Published report directory not found: ${dir}`);
  }

  const metaPath = join(dir, "meta.json");
  const reportJsonPath = join(dir, "report.json");
  if (!existsSync(metaPath)) {
    throw new Error(`Missing meta.json in ${dir}`);
  }
  if (!existsSync(reportJsonPath)) {
    throw new Error(
      `Missing report.json in ${dir} (legacy v0 report). Run 'anatomy analyze ${trimmed}' once to upgrade to v1 structured format first.`,
    );
  }

  const meta = PublishedRepoMetaSchema.parse(JSON.parse(readFileSync(metaPath, "utf8")));
  const reportData = PublishedReportDataSchema.parse(
    JSON.parse(readFileSync(reportJsonPath, "utf8")),
  );
  if (!/^[0-9a-f]{40}$/i.test(meta.commitSha)) {
    throw new Error(
      `Cannot patch ${meta.ownerRepo}: meta.commitSha "${meta.commitSha}" is not a full 40-char commit SHA.`,
    );
  }

  const initialDraft = draftFromPublishedReport(meta, reportData, false);
  const initialReadRanges = extractVerifiedRangesFromSections(reportData.sections);

  return {
    slug,
    dir,
    meta,
    reportData,
    initialDraft,
    initialReadRanges,
  };
}

/**
 * Builds the targeted patch prompt providing the model with:
 * - Exact allowed section IDs (all other sections are read-only and blocked by `submit_report`)
 * - Existing published structured draft as read-only reference context so terminology, competitors,
 *   and `verdicts.relatedTourStep` / `relatedGem` indices stay consistent
 * - Repo Brief at the pinned `commitSha`
 */
export function buildPatchUserPrompt(params: {
  meta: PublishedRepoMeta;
  reportData: PublishedReportData;
  sections: readonly PatchableSectionId[];
  repoBrief: string;
}): string {
  const { meta, reportData, sections, repoBrief } = params;
  const sectionList = sections.join(", ");
  const referenceContext = {
    meta: {
      oneLiner: meta.oneLiner,
      bestFor: meta.bestFor,
      primaryLanguage: meta.primaryLanguage,
      domains: meta.domains,
      difficulty: meta.difficulty,
      coreEntrypoints: meta.coreEntrypoints,
      competitors: meta.competitors,
    },
    sections: reportData.sections,
  };

  return [
    `当前任务为【单板块局部更新（patch 模式）】，仓库锁定于原 commit \`${meta.commitSha}\`。`,
    "",
    `### 局部更新硬性规则`,
    `1. 本次**只允许更新并提交以下板块**：\`[${sectionList}]\`。其余板块均已锁定保留，请勿在 \`submit_report\` 中传入任何未授权板块（校验器会直接拒绝）。`,
    `2. 凡是本次新增或修改行号范围的源码/文档引用，必须先在本会话中通过 \`repo_read\` 实际读取对应行范围后再引用；保留原有已校验 \`evidence\` 不变的部分可直接复用。`,
    `3. 请参考下方“现有已发布报告上下文”保持术语一致，并确保交叉引用合法（如 \`comparison\` 中的竞品需与 \`meta.competitors\` 一致；\`verdicts\` 的 \`relatedTourStep\` / \`relatedGem\` 需在 \`tour\` / \`gems\` 编号范围内）。`,
    `4. 完成目标板块 \`[${sectionList}]\` 的精读与撰写后，调用 \`submit_report\` 只传入这些板块并设置 \`finalize: true\`。`,
    "",
    "### 现有已发布报告上下文（只读参考）",
    fencedCodeBlock(JSON.stringify(referenceContext, null, 2), "json"),
    "",
    repoBrief,
  ].join("\n");
}
