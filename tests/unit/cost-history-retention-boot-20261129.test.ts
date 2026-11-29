/**
 * Row 9 (owner: keep only 3 days of per-request spend rows) shipped as PR #61, but its cleanup
 * only ran from startCleanupScheduler(), which is called from src/server-init.ts, the module
 * production never runs. Live check after installing e9a973c: domain_cost_history kept all
 * 26,542 rows and domain_cost_rollup stayed empty. The retention must start from the real boot
 * path (src/instrumentation-node.ts) and must actually prune with the rollup.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-cost-retention-boot-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const retention = await import("../../src/lib/db/costHistoryRetention.ts");
const { loadCostTotal } = await import("../../src/lib/db/domainState.ts");
const { GLOBAL_BUDGET_ID } = await import("../../src/lib/usage/cashCost.ts");

test.after(() => {
  retention.stopCostHistoryRetention();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

test("the production boot path starts the cost-history retention", () => {
  const src = fs.readFileSync(path.join(here, "../../src/instrumentation-node.ts"), "utf8");
  assert.match(src, /costHistoryRetention/, "instrumentation-node.ts must import the retention");
  assert.match(src, /startCostHistoryRetention\(/, "instrumentation-node.ts must start it at boot");
});

test("a retention run prunes old rows into the rollup and keeps budget totals exact", async () => {
  const db = core.getDbInstance();
  const day = 86_400_000;
  const now = Date.now();
  const insert = db.prepare(
    "INSERT INTO domain_cost_history (api_key_id, cost, timestamp, cash_cost, provider) VALUES (?, ?, ?, ?, ?)"
  );
  insert.run("k1", 1.25, now - 10 * day, 0, "claude");
  insert.run("k1", 2.5, now - 5 * day, 2.5, "openai");
  insert.run("k2", 0.75, now - 1 * day, 0, "nvidia");
  const since = now - 30 * day;
  const before = {
    list: loadCostTotal(GLOBAL_BUDGET_ID, since, "list"),
    cash: loadCostTotal(GLOBAL_BUDGET_ID, since, "cash"),
  };

  const result = await retention.runCostHistoryRetentionOnce();

  assert.equal(result.deleted, 2, "rows older than the 3-day default are pruned");
  const remaining = (
    db.prepare("SELECT COUNT(*) AS n FROM domain_cost_history").get() as { n: number }
  ).n;
  assert.equal(remaining, 1);
  assert.ok(
    Math.abs(loadCostTotal(GLOBAL_BUDGET_ID, since, "list") - before.list) < 1e-9,
    "list total unchanged"
  );
  assert.ok(
    Math.abs(loadCostTotal(GLOBAL_BUDGET_ID, since, "cash") - before.cash) < 1e-9,
    "cash total unchanged"
  );
});

test("start is idempotent and the scheduled run fires", async () => {
  let runs = 0;
  retention.startCostHistoryRetention({
    initialDelayMs: 5,
    intervalMs: 60_000,
    run: async () => void runs++,
  });
  retention.startCostHistoryRetention({
    initialDelayMs: 5,
    intervalMs: 60_000,
    run: async () => void runs++,
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(runs, 1, "a second start must not create a second schedule");
  retention.stopCostHistoryRetention();
});
