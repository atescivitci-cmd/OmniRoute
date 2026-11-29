/**
 * A billed non-streaming failure is charged to the per-key spend ledger (domain_cost_history).
 *
 * Live (2026-11-27 20:03-20:09Z): 26 keyed requests consumed about 170k input tokens each and ended
 * as 502 malformed_translated_response. call_logs priced them (cost_usd, pricing_table) and
 * usage_history kept the tokens on the failure row, but domain_cost_history had no row for any of
 * them: the malformed branch of chatCore returned before recordConnectionCost. Per-key budgets, the
 * __global__ cash cap and the provider-share limit all read domain_cost_history, so a billed failure
 * on a metered connection was invisible to them. The 200 path and the guardrail-block path already
 * recorded the cost.
 *
 * Rules under test (real handleChatCore, real spend batch writer, real SQLite in a temp DATA_DIR):
 *  - malformed 200 with provider usage, metered connection: one ledger row, cost = cash_cost > 0,
 *    provider recorded, and the ledger agrees with call_logs.cost_usd for the same key
 *  - same on a subscription connection: one ledger row, list cost > 0, cash_cost 0
 *  - malformed 200 with NO usage: no ledger row (nothing billed, nothing estimated)
 *  - a good 200 still records exactly one ledger row (no double count, unchanged)
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-ledger-malformed-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "ledger-malformed-test-secret";

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const core = await import("../../src/lib/db/core.ts");
const localDb = await import("../../src/lib/localDb.ts");
const { flushSpendBatchWriter } = await import("../../src/lib/spend/batchWriter.ts");

const PRICED_MODELS = [
  "ledger-malformed-metered",
  "ledger-malformed-subscription",
  "ledger-malformed-no-usage",
  "ledger-good",
];

await localDb.updatePricing({
  openai: Object.fromEntries(
    PRICED_MODELS.map((m) => [
      m,
      { input: 1, cached: 1, output: 1, reasoning: 1, cache_creation: 1 },
    ])
  ),
});

function noopLog() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

type LedgerRow = { cost: number; cash_cost: number | null; provider: string | null };

function ledgerFor(apiKeyId: string): LedgerRow[] {
  return core
    .getDbInstance()
    .prepare(
      "SELECT cost, cash_cost, provider FROM domain_cost_history WHERE api_key_id = ? ORDER BY id"
    )
    .all(apiKeyId) as LedgerRow[];
}

function callLogCostFor(apiKeyId: string): { n: number; total: number } {
  return core
    .getDbInstance()
    .prepare(
      "SELECT COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS total FROM call_logs WHERE api_key_id = ? AND cost_usd > 0"
    )
    .get(apiKeyId) as { n: number; total: number };
}

/** recordCost and saveCallLog are fire-and-forget: flush the batch writer and let writes land. */
async function settle(apiKeyId: string, expectCallLogs = 0) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && callLogCostFor(apiKeyId).n < expectCallLogs) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await new Promise((r) => setTimeout(r, 100));
  await flushSpendBatchWriter();
}

async function invoke(
  model: string,
  apiKeyId: string,
  cashClass: string,
  upstream: () => Response
) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => upstream()) as typeof fetch;
  try {
    const body = { model, stream: false, messages: [{ role: "user", content: "hello" }] };
    return (await handleChatCore({
      body: structuredClone(body),
      modelInfo: { provider: "openai", model, extendedContext: false },
      credentials: {
        apiKey: "sk-test",
        provider: "openai",
        connectionId: `conn-${apiKeyId}`,
        providerSpecificData: { cashClass },
      },
      log: noopLog(),
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body: structuredClone(body),
        headers: new Headers({ accept: "application/json", "user-agent": "unit-test" }),
      },
      apiKeyInfo: { id: apiKeyId, name: apiKeyId },
      userAgent: "unit-test",
    } as never)) as { success: boolean; status: number };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const json = (payload: unknown) =>
  new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

// A structurally valid 200 that translates to no usable output, with provider-reported usage.
const MALFORMED_WITH_USAGE = (model: string) => () =>
  json({
    id: "chatcmpl-malformed",
    object: "chat.completion",
    model,
    usage: { prompt_tokens: 170000, completion_tokens: 0, total_tokens: 170000 },
  });

test.after(() => {
  try {
    core.resetDbInstance();
  } catch {}
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

test("malformed 200 on a metered connection is charged to the key's ledger, cash included", async () => {
  const key = "key-ledger-metered";
  const model = "ledger-malformed-metered";
  const result = await invoke(model, key, "metered", MALFORMED_WITH_USAGE(model));
  assert.equal(result.success, false);
  assert.equal(result.status, 502);
  await settle(key, 1);

  const rows = ledgerFor(key);
  assert.equal(rows.length, 1, "the billed failure must reach domain_cost_history exactly once");
  assert.ok(rows[0].cost > 0, "list cost is recorded");
  assert.equal(rows[0].cash_cost, rows[0].cost, "metered connection: cash = list");
  assert.equal(rows[0].provider, "openai");

  const logged = callLogCostFor(key);
  assert.equal(logged.n, 1, "call_logs priced the same request");
  assert.ok(
    Math.abs(logged.total - rows[0].cost) < 1e-9,
    `ledger ${rows[0].cost} must agree with call_logs ${logged.total}`
  );
});

test("malformed 200 on a subscription connection: list cost recorded, cash 0", async () => {
  const key = "key-ledger-subscription";
  const model = "ledger-malformed-subscription";
  const result = await invoke(model, key, "subscription", MALFORMED_WITH_USAGE(model));
  assert.equal(result.status, 502);
  await settle(key, 1);

  const rows = ledgerFor(key);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].cost > 0);
  assert.equal(rows[0].cash_cost, 0);
});

test("malformed 200 with no usage writes no ledger row", async () => {
  const key = "key-ledger-no-usage";
  const model = "ledger-malformed-no-usage";
  const result = await invoke(model, key, "metered", () =>
    json({ id: "chatcmpl-empty", object: "chat.completion", model })
  );
  assert.equal(result.status, 502);
  await settle(key);
  assert.deepEqual(ledgerFor(key), []);
});

test("a good 200 still records exactly one ledger row", async () => {
  const key = "key-ledger-good";
  const model = "ledger-good";
  const result = await invoke(model, key, "metered", () =>
    json({
      id: "chatcmpl-good",
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
    })
  );
  assert.equal(result.success, true);
  await settle(key, 1);
  const rows = ledgerFor(key);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].cost > 0);
  assert.equal(rows[0].cash_cost, rows[0].cost);
});
