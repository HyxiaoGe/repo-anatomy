import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface PrCreatorArgs {
  cwd: string;
  branch: string;
  base: string;
  title: string;
  body: string;
}

export type PrCreatorResult = { ok: true; url: string } | { ok: false; error: string };

export interface ContentPrOptions {
  /** Repository that holds content/ (any checkout of it; it is never modified). */
  repoRoot: string;
  remote: string;
  baseBranch: string;
  slug: string;
  /** Files to commit, keyed by path relative to the repository root. */
  files: Record<string, string>;
  commitMessage: string;
  title: string;
  body: string;
  /** Opens the pull request; defaults to the GitHub CLI. Injectable for tests. */
  prCreator?: (args: PrCreatorArgs) => PrCreatorResult;
  now?: Date;
}

export type ContentPrResult =
  | { ok: true; branch: string; prUrl: string }
  | { ok: false; error: string; branch?: string };

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

function git(cwd: string, args: string[]) {
  return spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
}

function ghPrCreate(args: PrCreatorArgs): PrCreatorResult {
  const res = spawnSync(
    "gh",
    ["pr", "create", "--base", args.base, "--head", args.branch, "--title", args.title, "--body", args.body],
    { cwd: args.cwd, encoding: "utf8", env: GIT_ENV },
  );
  if (res.error) return { ok: false, error: `gh pr create failed: ${res.error.message}` };
  if (res.status !== 0) return { ok: false, error: `gh pr create failed: ${res.stderr.trim()}` };
  return { ok: true, url: res.stdout.trim() };
}

function timestamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

/**
 * Commits content files on a new branch created from <remote>/<baseBranch> inside a temporary
 * git worktree, pushes it and opens a pull request. The caller's checkout is never touched:
 * its current branch, index and working tree stay exactly as they were, and unpushed local
 * commits cannot leak into the pull request.
 */
export function createContentPr(options: ContentPrOptions): ContentPrResult {
  const { repoRoot, remote, baseBranch } = options;
  const branch = `content/${options.slug}-${timestamp(options.now ?? new Date())}`;

  const fetched = git(repoRoot, ["fetch", remote, baseBranch]);
  if (fetched.status !== 0) {
    return { ok: false, error: `git fetch ${remote} ${baseBranch} failed: ${fetched.stderr.trim()}` };
  }
  if (git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0) {
    return { ok: false, error: `Branch already exists: ${branch}` };
  }

  const tempParent = mkdtempSync(join(tmpdir(), "anatomy-pr-"));
  const worktree = join(tempParent, "worktree");

  try {
    const added = git(repoRoot, ["worktree", "add", "-b", branch, worktree, `${remote}/${baseBranch}`]);
    if (added.status !== 0) {
      return { ok: false, error: `git worktree add failed: ${added.stderr.trim()}` };
    }

    const paths = Object.keys(options.files);
    for (const relPath of paths) {
      const target = join(worktree, relPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, options.files[relPath]);
    }

    const staged = git(worktree, ["add", "--", ...paths]);
    if (staged.status !== 0) return { ok: false, branch, error: `git add failed: ${staged.stderr.trim()}` };

    const committed = git(worktree, ["commit", "-m", options.commitMessage]);
    if (committed.status !== 0) {
      return { ok: false, branch, error: `git commit failed: ${committed.stderr.trim() || committed.stdout.trim()}` };
    }

    const push = git(worktree, ["push", "-u", remote, branch]);
    if (push.status !== 0) return { ok: false, branch, error: `git push failed: ${push.stderr.trim()}` };

    const pr = (options.prCreator ?? ghPrCreate)({
      cwd: worktree,
      branch,
      base: baseBranch,
      title: options.title,
      body: options.body,
    });
    if (!pr.ok) return { ok: false, branch, error: pr.error };
    return { ok: true, branch, prUrl: pr.url };
  } finally {
    git(repoRoot, ["worktree", "remove", "--force", worktree]);
    rmSync(tempParent, { recursive: true, force: true });
    // The branch only existed for the worktree. Once pushed, the remote copy backs the pull request;
    // if it never got there, dropping it lets a retry start clean. Either way, no local branch is left.
    git(repoRoot, ["branch", "-D", branch]);
  }
}
