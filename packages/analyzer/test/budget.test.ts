import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkDailyBudget, spentOnDate } from "../src/budget.js";

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
});

function runsRoot(runs: Array<{ dir: string; draft?: object }>): string {
  const root = mkdtempSync(join(tmpdir(), "anatomy-budget-"));
  roots.push(root);
  for (const run of runs) {
    mkdirSync(join(root, run.dir), { recursive: true });
    if (run.draft) writeFileSync(join(root, run.dir, "draft.json"), JSON.stringify(run.draft));
  }
  return root;
}

describe("daily budget", () => {
  const root = () =>
    runsRoot([
      { dir: "2026-12-18T04-42-59-168Z-a__b", draft: { analyzedAt: "2026-12-18T04:42:59.168Z", usage: { totalCostUsd: 0.5 } } },
      // Failed runs were billed too.
      { dir: "2026-12-18T05-00-00-000Z-c__d", draft: { analyzedAt: "2026-12-18T05:00:00.000Z", usage: { totalCostUsd: 1.2 } } },
      // Older runs have no analyzedAt: the directory timestamp gives the date.
      { dir: "2026-12-18T06-00-00-000Z-e__f", draft: { usage: { totalCostUsd: 0.3 } } },
      { dir: "2026-12-17T23-59-59-000Z-g__h", draft: { analyzedAt: "2026-12-17T23:59:59.000Z", usage: { totalCostUsd: 3 } } },
      { dir: "2026-12-18T07-00-00-000Z-no-draft" },
      { dir: "2026-12-18T07-30-00-000Z-bad", draft: { usage: { totalCostUsd: "oops" } } },
    ]);

  it("sums the runs of one UTC date", () => {
    expect(spentOnDate(root(), "2026-12-18")).toBeCloseTo(2.0);
    expect(spentOnDate(root(), "2026-12-17")).toBeCloseTo(3.0);
    expect(spentOnDate(join(tmpdir(), "does-not-exist-anatomy"), "2026-12-18")).toBe(0);
  });

  it("refuses a run that could push the day over the cap at its per-run maximum", () => {
    const now = new Date("2026-12-18T08:00:00Z");
    expect(checkDailyBudget(root(), now, 1.1, 4).ok).toBe(true); // 2.0 + 1.1 <= 4
    const refused = checkDailyBudget(root(), now, 1.1, 3);
    expect(refused.ok).toBe(false); // 2.0 + 1.1 > 3
    expect(refused.message).toContain("ANATOMY_DAILY_COST_USD");
  });
});
