import { spawnSync } from "node:child_process";

/**
 * Directory the user ran the command from. `pnpm --filter` runs scripts inside packages/publisher,
 * so relative paths must be resolved against INIT_CWD (set by pnpm) instead of process.cwd().
 */
export function invocationDir(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  return env.INIT_CWD?.trim() || cwd;
}

/** Top level of the git repository containing `dir`, or undefined outside a repository. */
export function gitTopLevel(dir: string): string | undefined {
  const res = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim() : undefined;
}
