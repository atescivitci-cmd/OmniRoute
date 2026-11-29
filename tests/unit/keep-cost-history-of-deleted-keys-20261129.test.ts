/**
 * The gateway-wide cash cap (budget "__global__") sums every domain_cost_history row. Two paths
 * deleted real spend from that total:
 *   - deleteApiKey removed the deleted key's cost rows, and
 *   - the startup/scheduled DB health repair removed cost rows whose key no longer exists.
 * Spend that happened stays spent when a key is deleted, so both must keep the rows. The key's
 * own budget row still goes with the key, and the global budget row is untouched.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-keep-cost-history-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "keep-cost-history-secret";

const core = await import("../../src/lib/db/core.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const healthCheckDb = await import("../../src/lib/db/healthCheck.ts");
const { GLOBAL_BUDGET_ID } = await import("../../src/lib/usage/cashCost.ts");

type CountRow = { count: number };
type SumRow = { total: number | null };
type Db = ReturnType<typeof core.getDbInstance>;

async function resetStorage() {
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(async () => {
  await resetStorage();
});

test.after(async () => {
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

function addCost(db: Db, apiKeyId: string, cost: number, cashCost: number) {
  db.prepare(
    "INSERT INTO domain_cost_history (api_key_id, cost, timestamp, cash_cost) VALUES (?, ?, ?, ?)"
  ).run(apiKeyId, cost, Date.now(), cashCost);
}

function costRows(db: Db, apiKeyId: string): number {
  return (
    db
      .prepare("SELECT COUNT(*) AS count FROM domain_cost_history WHERE api_key_id = ?")
      .get(apiKeyId) as CountRow
  ).count;
}

function totalCash(db: Db): number {
  return (
    (
      db
        .prepare("SELECT SUM(COALESCE(cash_cost, cost)) AS total FROM domain_cost_history")
        .get() as SumRow
    ).total || 0
  );
}

test("deleting an API key keeps its spend in the ledger and drops only its own budget", async () => {
  const created = await apiKeysDb.createApiKey("Spent Key", "machine-keep-cost");
  const db = core.getDbInstance();
  db.prepare(
    "INSERT INTO domain_budgets (api_key_id, daily_limit_usd, monthly_limit_usd, warning_threshold) VALUES (?, 0, 10, 0.8)"
  ).run(created.id);
  db.prepare(
    "INSERT INTO domain_budgets (api_key_id, daily_limit_usd, monthly_limit_usd, warning_threshold, cost_basis) VALUES (?, 0, 50, 0.8, 'cash')"
  ).run(GLOBAL_BUDGET_ID);
  addCost(db, created.id, 3, 3);

  assert.equal(await apiKeysDb.deleteApiKey(created.id), true);

  assert.equal(costRows(db, created.id), 1, "spend must survive key deletion");
  assert.equal(totalCash(db), 3, "the global cash total still counts it");
  assert.equal(
    (
      db
        .prepare("SELECT COUNT(*) AS count FROM domain_budgets WHERE api_key_id = ?")
        .get(created.id) as CountRow
    ).count,
    0,
    "the deleted key's own budget goes with it"
  );
  assert.equal(
    (
      db
        .prepare("SELECT COUNT(*) AS count FROM domain_budgets WHERE api_key_id = ?")
        .get(GLOBAL_BUDGET_ID) as CountRow
    ).count,
    1
  );
});

test("health repair keeps cost rows of keys that no longer exist", () => {
  const db = core.getDbInstance();
  addCost(db, "deleted-key", 2, 2);

  const result = healthCheckDb.runDbHealthCheck(db, {
    autoRepair: true,
    createBackupBeforeRepair: () => true,
  });

  assert.equal(costRows(db, "deleted-key"), 1, "historical spend is not an orphan");
  assert.equal(totalCash(db), 2);
  assert.equal(
    result.issues.some((issue) => issue.table === "domain_cost_history"),
    false
  );
});
