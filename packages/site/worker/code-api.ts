export interface AllowedRepoCommit {
  ownerRepo: string;
  sha: string;
}

export type RepoCommitAllowlist = Readonly<Record<string, AllowedRepoCommit>>;

export const MAX_PREVIEW_LINES = 250;
export const MAX_UPSTREAM_FILE_BYTES = 2_500_000;

export interface ValidatedCodeQuery {
  ownerRepo: string;
  sha: string;
  path: string;
  encodedPath: string;
  startLine: number;
  requestedEndLine: number;
  clampedEndLine: number;
}

export type CodeQueryValidationResult =
  | { ok: true; query: ValidatedCodeQuery }
  | { ok: false; status: 400 | 403; error: string };

const COMMIT_SHA_40_RE = /^[0-9a-f]{40}$/i;
function hasUnsafePathChar(path: string): boolean {
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c || code === 0x3f || code === 0x23) {
      return true;
    }
  }
  return false;
}

export function parseAndValidateCodeQuery(
  params: URLSearchParams,
  allowlist: RepoCommitAllowlist,
): CodeQueryValidationResult {
  const rawRepo = (params.get("repo") ?? "").trim();
  const rawSha = (params.get("sha") ?? "").trim();
  const rawPath = (params.get("path") ?? "").trim();
  const rawStart = (params.get("start") ?? "").trim();
  const rawEnd = (params.get("end") ?? rawStart).trim();

  if (!rawRepo || !rawSha || !rawPath || !rawStart) {
    return { ok: false, status: 400, error: "Missing required query parameters (repo, sha, path, start)." };
  }

  if (!COMMIT_SHA_40_RE.test(rawSha)) {
    return { ok: false, status: 400, error: "sha must be a 40-character hexadecimal commit SHA." };
  }

  const allowed = allowlist[rawRepo.toLowerCase()];
  if (!allowed || allowed.sha.toLowerCase() !== rawSha.toLowerCase()) {
    return {
      ok: false,
      status: 403,
      error: "Repository or commit SHA is not in the published allowlist.",
    };
  }

  if (
    rawPath.length > 300 ||
    rawPath.startsWith("/") ||
    rawPath.endsWith("/") ||
    hasUnsafePathChar(rawPath)
  ) {
    return { ok: false, status: 400, error: "Invalid repository file path." };
  }

  const segments = rawPath.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    return { ok: false, status: 400, error: "Path must not contain empty, '.' or '..' segments." };
  }

  if (!/^\d+$/.test(rawStart) || !/^\d+$/.test(rawEnd)) {
    return { ok: false, status: 400, error: "start and end must be positive integers." };
  }

  const startLine = Number(rawStart);
  const requestedEndLine = Number(rawEnd);
  if (
    !Number.isSafeInteger(startLine) ||
    !Number.isSafeInteger(requestedEndLine) ||
    startLine < 1 ||
    requestedEndLine < startLine
  ) {
    return { ok: false, status: 400, error: "Invalid line range (require 1 <= start <= end)." };
  }

  const clampedEndLine = Math.min(requestedEndLine, startLine + MAX_PREVIEW_LINES - 1);
  const encodedPath = segments.map((seg) => encodeURIComponent(seg)).join("/");

  return {
    ok: true,
    query: {
      ownerRepo: allowed.ownerRepo,
      sha: allowed.sha,
      path: segments.join("/"),
      encodedPath,
      startLine,
      requestedEndLine,
      clampedEndLine,
    },
  };
}

export interface SlicedSourceSnippet {
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  lines: string[];
}

/** Splits source text identically to GitHub and safe-fs.ts (trailing newline does not add an empty line). */
export function splitGitHubLines(rawText: string): string[] {
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

export function sliceSourceLines(
  rawText: string,
  startLine: number,
  clampedEndLine: number,
  requestedEndLine: number,
): SlicedSourceSnippet | { error: string; status: 416 } {
  const allLines = splitGitHubLines(rawText);
  if (allLines.length === 0) {
    if (startLine === 1) {
      return { startLine: 1, endLine: 1, totalLines: 0, truncated: false, lines: [] };
    }
    return { status: 416, error: "Requested start line exceeds empty file." };
  }

  if (startLine > allLines.length) {
    return {
      status: 416,
      error: `Requested startLine ${startLine} exceeds file length (${allLines.length} lines).`,
    };
  }

  const endLine = Math.min(clampedEndLine, allLines.length);
  const truncated = Math.min(requestedEndLine, allLines.length) > endLine;

  return {
    startLine,
    endLine,
    totalLines: allLines.length,
    truncated,
    lines: allLines.slice(startLine - 1, endLine),
  };
}
