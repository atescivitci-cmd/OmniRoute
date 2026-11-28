/**
 * The gateway-wide cash cap is stored as a domain_budgets row with api_key_id "__global__"
 * (GLOBAL_BUDGET_ID). That id is not an API key on purpose: it is one total across every key.
 *
 * The startup health check (core.ts runs runDbHealthCheck with autoRepair: true) deleted every
 * domain_budgets row whose api_key_id is not in api_keys, so each gateway restart silently
 * removed the cap. Live evidence 2026-11-26: the health-check-repair backups taken at 08:30Z and
 * 18:30Z both contain the __global__ $50 cash row; the live table did not afterwards.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-db-health-global-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "global-budget-health-secret";

const core = await import("../../src/lib/db/core.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const healthCheckDb = await import("../../src/lib/db/healthCheck.ts");
const { GLOBAL_BUDGET_ID } = await import("../../src/lib/usage/cashCost.ts");

type CountRow = { count: number };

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

function insertBudget(db: ReturnType<typeof core.getDbInstance>, apiKeyId: string) {
  db.prepare(
    `INSERT INTO domain_budgets
       (api_key_id, daily_limit_usd, monthly_limit_usd, warning_threshold, reset_interval,
        reset_time, cost_basis)
     VALUES (?, 0, 50, 0.8, 'monthly', '05:00', 'cash')`
  ).run(apiKeyId);
}

function budgetCount(db: ReturnType<typeof core.getDbInstance>, apiKeyId: string): number {
  return (
    db
      .prepare("SELECT COUNT(*) AS count FROM domain_budgets WHERE api_key_id = ?")
      .get(apiKeyId) as CountRow
  ).count;
}

test("auto-repair keeps the gateway-wide budget row", () => {
  const db = core.getDbInstance();
  insertBudget(db, GLOBAL_BUDGET_ID);

  const result = healthCheckDb.runDbHealthCheck(db, {
    autoRepair: true,
    createBackupBeforeRepair: () => true,
  });

  assert.equal(budgetCount(db, GLOBAL_BUDGET_ID), 1, "the __global__ cap must survive startup");
  assert.equal(
    result.issues.some((issue) => issue.table === "domain_budgets"),
    false,
    "the global budget is not an orphan"
  );
});

test("auto-repair still deletes budgets of API keys that no longer exist", () => {
  const db = core.getDbInstance();
  insertBudget(db, GLOBAL_BUDGET_ID);
  insertBudget(db, "deleted-key");

  const result = healthCheckDb.runDbHealthCheck(db, {
    autoRepair: true,
    createBackupBeforeRepair: () => true,
  });

  assert.equal(budgetCount(db, "deleted-key"), 0);
  assert.equal(budgetCount(db, GLOBAL_BUDGET_ID), 1);
  const issue = result.issues.find((i) => i.table === "domain_budgets");
  assert.equal(issue?.count, 1, "only the real orphan is reported");
});
