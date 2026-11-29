/**
 * COST_HISTORY_ROLLUP_V1 (owner decision 2026-11-29): keep at most 3 days of per-request spend
 * rows in domain_cost_history, and fix the cleanup that never pruned (it built its cutoff in
 * seconds against millisecond timestamps).
 *
 * The budgets read the same table: per-key daily/weekly/monthly windows, the provider-share sums
 * and the gateway-wide __global__ monthly cash cap. Pruning must therefore not change any total:
 * the pruned spend is rolled up per key, provider and hour in the same transaction, and every
 * reader sums both tables. These tests prove the totals are identical across a prune.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-cost-rollup-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "cost-rollup-secret";

const core = await import("../../src/lib/db/core.ts");
const domainState = await import("../../src/lib/db/domainState.ts");
const cleanup = await import("../../src/lib/db/cleanup.ts");
const { GLOBAL_BUDGET_ID } = await import("../../src/lib/usage/cashCost.ts");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// A fixed "now" so month and hour boundaries are deterministic: 2026-11-29 01:17:00Z.
const NOW = Date.UTC(2026, 10, 29, 1, 17, 0);
const MONTH_START = Date.UTC(2026, 10, 1, 10, 0, 0); // 05:00 EST reset, as the live cap uses

function resetStorage() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(() => resetStorage());
test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

type Row = { key: string; cost: number; cash: number | null; at: number; provider: string | null };

// Spend across the month: some older than 3 days (to be pruned), some recent (kept), including
// NULL cash_cost (counts at list), NULL provider, two rows in one hour, and one row before the
// month start (must stay outside the monthly window after the prune too).
const ROWS: Row[] = [
  {
    key: "k-a",
    cost: 1.25,
    cash: 1.25,
    at: MONTH_START + 2 * DAY + 5 * 60_000,
    provider: "openai",
  },
  {
    key: "k-a",
    cost: 0.75,
    cash: null,
    at: MONTH_START + 2 * DAY + 40 * 60_000,
    provider: "openai",
  },
  { key: "k-b", cost: 2.0, cash: 0, at: MONTH_START + 9 * DAY + 3 * HOUR, provider: "claude" },
  { key: "k-b", cost: 0.5, cash: 0.5, at: MONTH_START + 15 * DAY, provider: null },
  { key: "k-a", cost: 3.1, cash: 3.1, at: NOW - 5 * DAY, provider: "gemini" },
  { key: "k-a", cost: 0.4, cash: 0.4, at: NOW - 2 * DAY, provider: "openai" },
  { key: "k-b", cost: 0.9, cash: null, at: NOW - 3 * HOUR, provider: "claude" },
  { key: "k-a", cost: 9.0, cash: 9.0, at: MONTH_START - 2 * DAY, provider: "openai" },
];

function seed() {
  const db = core.getDbInstance();
  const insert = db.prepare(
    "INSERT INTO domain_cost_history (api_key_id, cost, timestamp, cash_cost, provider) VALUES (?, ?, ?, ?, ?)"
  );
  for (const r of ROWS) insert.run(r.key, r.cost, r.at, r.cash, r.provider);
}

function snapshot() {
  const out: Record<string, number | Record<string, number>> = {};
  for (const basis of ["list", "cash"] as const) {
    for (const key of ["k-a", "k-b", GLOBAL_BUDGET_ID]) {
      out[`total:${key}:${basis}`] = round(domainState.loadCostTotal(key, MONTH_START, basis));
      const entries = domainState.loadCostEntries(key, MONTH_START) as Array<{
        cost: number;
        cashCost: number | null;
      }>;
      out[`entries:${key}:${basis}`] = round(
        entries.reduce((s, e) => s + (basis === "cash" ? (e.cashCost ?? e.cost) : e.cost), 0)
      );
      const ranged = domainState.loadCostEntriesInRange(key, MONTH_START, NOW + HOUR) as Array<{
        cost: number;
        cashCost: number | null;
      }>;
      out[`range:${key}:${basis}`] = round(
        ranged.reduce((s, e) => s + (basis === "cash" ? (e.cashCost ?? e.cost) : e.cost), 0)
      );
    }
    out[`providers:${basis}`] = Object.fromEntries(
      [...domainState.loadCostByProvider(MONTH_START, basis)].map(([p, v]) => [p, round(v)])
    );
  }
  return out;
}

function round(n: number) {
  return Math.round(n * 1e6) / 1e6;
}

function historyCount(): number {
  return (
    core.getDbInstance().prepare("SELECT COUNT(*) AS n FROM domain_cost_history").get() as {
      n: number;
    }
  ).n;
}

test("cleanup prunes spend rows older than 3 days (the old seconds cutoff pruned none)", async () => {
  seed();
  const before = historyCount();
  const result = await cleanup.cleanupDomainCostHistory(NOW);
  assert.equal(result.errors, 0);
  // Older than 3 days: 4 in-month rows, the NOW-5d row and the pre-month row = 6.
  assert.equal(result.deleted, 6);
  assert.equal(historyCount(), before - 6);
  const oldest = core
    .getDbInstance()
    .prepare("SELECT MIN(timestamp) AS t FROM domain_cost_history")
    .get() as { t: number };
  assert.ok(oldest.t >= NOW - 3 * DAY - HOUR, "no per-request row older than the 3-day window");
});

test("every budget total is identical before and after a prune (monthly __global__ cap intact)", async () => {
  seed();
  const before = snapshot();
  await cleanup.cleanupDomainCostHistory(NOW);
  const after = snapshot();
  assert.deepEqual(after, before);
  // Sanity: the monthly cash total really includes pruned spend, not only the last 3 days.
  // In-month cash: 1.25 + 0.75 + 0 + 0.5 + 3.1 + 0.4 + 0.9 = 6.9 (pre-month 9.0 excluded).
  assert.equal(after[`total:${GLOBAL_BUDGET_ID}:cash`], 6.9);
  // List: 1.25 + 0.75 + 2.0 + 0.5 + 3.1 + 0.4 + 0.9 = 8.9.
  assert.equal(after[`total:${GLOBAL_BUDGET_ID}:list`], 8.9);
});

test("repeated cleanups are idempotent and never double count", async () => {
  seed();
  const before = snapshot();
  await cleanup.cleanupDomainCostHistory(NOW);
  await cleanup.cleanupDomainCostHistory(NOW);
  await cleanup.cleanupDomainCostHistory(NOW + 2 * DAY);
  assert.deepEqual(snapshot(), before);
});

test("rollup and prune happen in one transaction (a failed prune leaves no rollup)", () => {
  seed();
  const db = core.getDbInstance();
  db.exec(`CREATE TRIGGER fail_prune BEFORE DELETE ON domain_cost_history
           BEGIN SELECT RAISE(ABORT, 'forced'); END;`);
  assert.throws(() => domainState.rollupAndPruneCostHistory(NOW - 3 * DAY));
  const rolled = db.prepare("SELECT COUNT(*) AS n FROM domain_cost_rollup").get() as { n: number };
  assert.equal(rolled.n, 0, "rollup rolled back with the failed delete");
  assert.equal(historyCount(), ROWS.length);
  db.exec("DROP TRIGGER fail_prune");
});

test("deleteAllCostData clears rolled-up spend too", async () => {
  seed();
  await cleanup.cleanupDomainCostHistory(NOW);
  domainState.deleteAllCostData();
  assert.equal(domainState.loadCostTotal(GLOBAL_BUDGET_ID, 0, "list"), 0);
});
