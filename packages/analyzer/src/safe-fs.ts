import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";

export const MAX_READ_FILE_BYTES = 2 * 1024 * 1024; // 2 MB whole-file cap against generated dumps
export const MAX_READ_LINES = 250;
export const MAX_READ_RESPONSE_BYTES = 32 * 1024; // 32 KB per repo_read call
export const MAX_SINGLE_LINE_BYTES = 4 * 1024; // >4 KB counts as an overlong line
export const MAX_HARD_LINE_BYTES = 64 * 1024; // >64 KB on a single line is always treated as minified/generated
export const MAX_DISPLAY_LINE_CHARS = 2000; // per-line display truncation in repo_read

export const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "vendor",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".astro",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".pi",
]);

const ALLOWED_ENV_EXAMPLES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
]);

const SENSITIVE_EXACT_NAMES = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  ".pypirc",
  "auth.json",
  "credentials.json",
  ".htpasswd",
  "secrets.yaml",
  "secrets.yml",
  "secrets.json",
]);

const SENSITIVE_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx"]);

const BLOCKED_FILENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "cargo.lock",
  "poetry.lock",
  "composer.lock",
  "gemfile.lock",
  "go.sum",
]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".7z",
  ".wasm",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".ttf",
  ".woff",
  ".woff2",
  ".mp4",
  ".mp3",
  ".sqlite",
  ".db",
]);

// Strictly negative globs only (any positive glob in rg switches it to whitelist mode!)
export const RG_EXCLUDE_GLOBS: readonly string[] = [
  "!.git/**",
  "!.pi/**",
  "!node_modules/**",
  "!vendor/**",
  "!dist/**",
  "!build/**",
  "!.env",
  "!.env.*",
  "!*.pem",
  "!*.key",
  "!*.p12",
  "!*.pfx",
  "!id_rsa*",
  "!id_ed25519*",
  "!.npmrc",
  "!.netrc",
  "!.pypirc",
  "!.htpasswd",
  "!auth.json",
  "!credentials.json",
  "!secrets.json",
  "!secrets.yml",
  "!secrets.yaml",
];

export class SafeFsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafeFsError";
  }
}

export function isSensitiveFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (ALLOWED_ENV_EXAMPLES.has(lower)) {
    return false;
  }
  if (SENSITIVE_EXACT_NAMES.has(lower)) {
    return true;
  }
  if (lower.startsWith(".env.")) {
    return true;
  }
  if (lower.startsWith("id_rsa") || lower.startsWith("id_ed25519")) {
    return true;
  }
  const ext = extname(lower);
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return true;
  }
  return false;
}

/**
 * Safely resolves a repository-relative path inside `repoRoot`.
 * Rejects absolute paths, path traversal, IGNORED_DIRS segments, and any symlink component.
 */
/**
 * Splits file content into lines the way editors, `wc -l` and GitHub number them: a trailing newline
 * ends the last line instead of starting an empty extra one ("a\nb\n" has 2 lines, not 3).
 */
export function splitSourceLines(content: string): string[] {
  const lines = content.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function safeResolveInRepo(repoRoot: string, relPath: string): string {
  if (!relPath || relPath.includes("\0")) {
    throw new SafeFsError("Invalid path");
  }
  if (isAbsolute(relPath)) {
    throw new SafeFsError(`Absolute paths are forbidden: ${relPath}`);
  }

  const canonicalRoot = realpathSync(repoRoot);
  const candidate = resolve(canonicalRoot, relPath);

  // Check lexical containment first
  const relFromRoot = relative(canonicalRoot, candidate);
  if (relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) {
    throw new SafeFsError(`Path escapes repository root: ${relPath}`);
  }

  // Walk every path segment to reject IGNORED_DIRS and symlinks explicitly
  const segments = relFromRoot ? relFromRoot.split(sep) : [];
  let current = canonicalRoot;
  for (const seg of segments) {
    if (IGNORED_DIRS.has(seg.toLowerCase())) {
      throw new SafeFsError(`Access to ignored directory "${seg}" is forbidden: ${relPath}`);
    }
    current = resolve(current, seg);
    const st = lstatSync(current);
    if (st.isSymbolicLink()) {
      throw new SafeFsError(`Symlinks are forbidden: ${relPath}`);
    }
  }

  // Final realpath check (and re-check canonical segments on case-insensitive filesystems)
  const canonicalTarget = realpathSync(candidate);
  if (
    canonicalTarget !== canonicalRoot &&
    !canonicalTarget.startsWith(canonicalRoot + sep)
  ) {
    throw new SafeFsError(`Resolved path escapes repository root: ${relPath}`);
  }
  const canonicalRel = relative(canonicalRoot, canonicalTarget);
  for (const seg of canonicalRel ? canonicalRel.split(sep) : []) {
    if (IGNORED_DIRS.has(seg.toLowerCase())) {
      throw new SafeFsError(`Access to ignored directory "${seg}" is forbidden: ${relPath}`);
    }
  }

  return canonicalTarget;
}

export function assertReadableSourceFile(absPath: string, relPath: string): void {
  const name = basename(absPath);
  const lowerName = name.toLowerCase();
  if (isSensitiveFile(name)) {
    throw new SafeFsError(`Sensitive file is blocked from reading: ${relPath}`);
  }
  if (BLOCKED_FILENAMES.has(lowerName)) {
    throw new SafeFsError(`Lockfile is blocked from reading: ${relPath}`);
  }
  if (lowerName.endsWith(".min.js") || lowerName.endsWith(".min.css")) {
    throw new SafeFsError(`Minified file is blocked from reading: ${relPath}`);
  }
  const ext = extname(name).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) {
    throw new SafeFsError(`Binary file is blocked from reading: ${relPath}`);
  }

  const st = lstatSync(absPath);
  if (st.isSymbolicLink()) {
    throw new SafeFsError(`Symlinks are forbidden: ${relPath}`);
  }
  if (!st.isFile()) {
    throw new SafeFsError(`Target is not a regular file: ${relPath}`);
  }
  if (st.size > MAX_READ_FILE_BYTES) {
    throw new SafeFsError(
      `File exceeds ${MAX_READ_FILE_BYTES} bytes limit (${st.size} bytes): ${relPath}`,
    );
  }

  // NUL-byte check (first 4 KB) for binary files without known extensions, plus overlong-line
  // ratio check across the file: reject un-suffixed minified bundles (>=50% of bytes in >4 KB lines,
  // or any single line >64 KB) while tolerating occasional embedded SVG/base64 constants in source files.
  const buf = readFileSync(absPath);
  const sampleLen = Math.min(buf.length, 4096);
  let lineBytes = 0;
  let overlongBytes = 0;
  for (let i = 0; i < buf.length; i++) {
    const byte = buf[i];
    if (i < sampleLen && byte === 0) {
      throw new SafeFsError(`Binary content detected: ${relPath}`);
    }
    if (byte === 0x0a) {
      if (lineBytes > MAX_SINGLE_LINE_BYTES) {
        overlongBytes += lineBytes;
      }
      lineBytes = 0;
    } else if (byte !== 0x0d) {
      lineBytes += 1;
      if (lineBytes > MAX_HARD_LINE_BYTES) {
        throw new SafeFsError(
          `Minified or overlong-line file is blocked from reading (line exceeds ${MAX_HARD_LINE_BYTES} bytes): ${relPath}`,
        );
      }
    }
  }
  if (lineBytes > MAX_SINGLE_LINE_BYTES) {
    overlongBytes += lineBytes;
  }
  if (buf.length > MAX_SINGLE_LINE_BYTES && overlongBytes * 2 >= buf.length) {
    throw new SafeFsError(
      `Minified or overlong-line file is blocked from reading (${Math.round((overlongBytes / buf.length) * 100)}% of file is in >${MAX_SINGLE_LINE_BYTES}-byte lines): ${relPath}`,
    );
  }
}
