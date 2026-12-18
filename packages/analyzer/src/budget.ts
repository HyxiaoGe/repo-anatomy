import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** UTC date (YYYY-MM-DD) of a run: draft.json's analyzedAt, else the run directory's timestamp prefix. */
function runDate(dirName: string, analyzedAt: unknown): string | undefined {
  if (typeof analyzedAt === "string" && /^\d{4}-\d{2}-\d{2}T/.test(analyzedAt)) return analyzedAt.slice(0, 10);
  return /^(\d{4}-\d{2}-\d{2})T/.exec(dirName)?.[1];
}

/**
 * Estimated spend (USD) of the runs recorded under runsRoot on a UTC date, from each run's draft.json.
 * Failed runs count too (they were billed). A run killed before it wrote draft.json is not counted,
 * which is why every run is still bounded by its own per-run cap.
 */
export function spentOnDate(runsRoot: string, date: string): number {
  if (!existsSync(runsRoot)) return 0;
  let total = 0;
  for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const draftPath = join(runsRoot, entry.name, "draft.json");
    if (!existsSync(draftPath)) continue;
    try {
      const data = JSON.parse(readFileSync(draftPath, "utf8")) as {
        analyzedAt?: unknown;
        usage?: { totalCostUsd?: unknown };
      };
      if (runDate(entry.name, data.analyzedAt) !== date) continue;
      const cost = Number(data.usage?.totalCostUsd ?? 0);
      if (Number.isFinite(cost) && cost > 0) total += cost;
    } catch {
      // Unreadable draft.json: nothing to count.
    }
  }
  return total;
}

export interface DailyBudgetCheck {
  ok: boolean;
  spentUsd: number;
  message?: string;
}

/**
 * A run may start only if today's total stays within the daily cap even when this run spends its
 * whole per-run cap. Runs must not overlap: concurrent runs would each see the same spend.
 */
export function checkDailyBudget(
  runsRoot: string,
  now: Date,
  maxCostUsd: number,
  dailyCostUsd: number,
): DailyBudgetCheck {
  const date = now.toISOString().slice(0, 10);
  const spentUsd = spentOnDate(runsRoot, date);
  if (spentUsd + maxCostUsd > dailyCostUsd) {
    return {
      ok: false,
      spentUsd,
      message:
        `Daily budget reached: $${spentUsd.toFixed(2)} spent on ${date} (UTC); another run may cost up to ` +
        `$${maxCostUsd.toFixed(2)}, which would exceed ANATOMY_DAILY_COST_USD=$${dailyCostUsd.toFixed(2)}.`,
    };
  }
  return { ok: true, spentUsd };
}
