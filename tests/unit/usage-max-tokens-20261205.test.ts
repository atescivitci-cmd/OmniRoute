/**
 * USAGE_MAX_TOKENS_V1 (2026-12-05): usage_history.max_tokens, the output cap the client requested.
 *
 * Latency normalised by output length and "why did this stop at max_tokens" both need the cap, and
 * it was never stored. Only the integer is stored, never anything else from the body. Observation
 * only: nothing routes on it.
 *
 * The last block drives the real handleChatCore (stream, non-stream and a failure row) against a
 * mocked upstream fetch, because a helper that passes its own tests can still be wired to nothing.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-max-tokens-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const usageHistory = await import("../../src/lib/usage/usageHistory.ts");
const { runMigrations } = await import("../../src/lib/db/migrationRunner.ts");
const { extractRequestedMaxTokens, isMaxTokensPersistEnabled, resolveRequestedMaxTokens } =
  await import("../../open-sse/handlers/chatCore/requestedMaxTokens.ts");
const { buildFailureUsageRecord } =
  await import("../../open-sse/handlers/chatCore/failureUsage.ts");
const { recordSafeguardsRelayUsage } =
  await import("../../open-sse/handlers/chatCore/safeguardsRelayUsage.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");

function usageColumns(): string[] {
  return (
    core.getDbInstance().prepare("PRAGMA table_info(usage_history)").all() as Array<{
      name: string;
    }>
  ).map((c) => c.name);
}

test.beforeEach(() => {
  core.resetDbInstance();
  usageHistory.clearPendingRequests();
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

// ── extraction ────────────────────────────────────────────────────────────────────────────────

test("extract: each request shape", () => {
  assert.equal(extractRequestedMaxTokens({ max_tokens: 4096 }), 4096);
  assert.equal(extractRequestedMaxTokens({ max_completion_tokens: 2048 }), 2048);
  assert.equal(extractRequestedMaxTokens({ max_output_tokens: 1000 }), 1000);
  assert.equal(extractRequestedMaxTokens({ generationConfig: { maxOutputTokens: 777 } }), 777);
  assert.equal(extractRequestedMaxTokens({ generation_config: { max_output_tokens: 555 } }), 555);
});

test("extract: first present finite positive integer wins, unusable fields are skipped", () => {
  assert.equal(extractRequestedMaxTokens({ max_tokens: 10, max_completion_tokens: 20 }), 10);
  assert.equal(extractRequestedMaxTokens({ max_completion_tokens: 20, max_output_tokens: 30 }), 20);
  assert.equal(
    extractRequestedMaxTokens({ max_tokens: 0, max_completion_tokens: 20 }),
    20,
    "0 is skipped"
  );
  assert.equal(
    extractRequestedMaxTokens({ max_tokens: "x", max_output_tokens: 30, generationConfig: {} }),
    30
  );
  assert.equal(
    extractRequestedMaxTokens({ max_tokens: -1, generationConfig: { maxOutputTokens: 64 } }),
    64
  );
  assert.equal(
    extractRequestedMaxTokens({ max_tokens: 99, generationConfig: { maxOutputTokens: 1 } }),
    99
  );
});

test("extract: invalid values give null", () => {
  for (const bad of [
    0,
    -5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "4096",
    12.5,
    null,
    true,
    [],
    {},
  ]) {
    assert.equal(extractRequestedMaxTokens({ max_tokens: bad }), null, String(bad));
    assert.equal(extractRequestedMaxTokens({ generationConfig: { maxOutputTokens: bad } }), null);
  }
  assert.equal(extractRequestedMaxTokens({}), null);
  assert.equal(extractRequestedMaxTokens(null), null);
  assert.equal(extractRequestedMaxTokens(undefined), null);
  assert.equal(extractRequestedMaxTokens("max_tokens"), null);
  assert.equal(extractRequestedMaxTokens([{ max_tokens: 5 }]), null);
  assert.equal(extractRequestedMaxTokens({ generationConfig: "x" }), null);
});

test("kill switch: USAGE_MAX_TOKENS_V1", () => {
  assert.equal(isMaxTokensPersistEnabled({}), true, "default on");
  assert.equal(isMaxTokensPersistEnabled({ USAGE_MAX_TOKENS_V1: "1" }), true);
  for (const off of ["0", "false", "no", "off", " OFF ", "False"]) {
    assert.equal(isMaxTokensPersistEnabled({ USAGE_MAX_TOKENS_V1: off }), false, off);
  }
  assert.equal(resolveRequestedMaxTokens({ max_tokens: 50 }, {}), 50);
  assert.equal(resolveRequestedMaxTokens({ max_tokens: 50 }, { USAGE_MAX_TOKENS_V1: "0" }), null);
});

// ── migration ─────────────────────────────────────────────────────────────────────────────────

test("migration 146: a fresh database has the nullable column", () => {
  const column = (
    core.getDbInstance().prepare("PRAGMA table_info(usage_history)").all() as Array<{
      name: string;
      notnull: number;
      type: string;
    }>
  ).find((c) => c.name === "max_tokens");
  assert.ok(column, "max_tokens exists");
  assert.equal(column.notnull, 0);
  assert.equal(column.type, "INTEGER");
});

test("migration 146: creates the column on an old-schema database and is idempotent", () => {
  const db = core.getDbInstance();
  db.exec("ALTER TABLE usage_history DROP COLUMN max_tokens");
  db.prepare("DELETE FROM _omniroute_migrations WHERE version = '146'").run();
  assert.equal(usageColumns().includes("max_tokens"), false, "old schema has no column");

  runMigrations(db as never);
  assert.ok(usageColumns().includes("max_tokens"), "migration restored the column");
  const applied = db
    .prepare("SELECT name FROM _omniroute_migrations WHERE version = '146'")
    .all() as Array<{ name: string }>;
  assert.deepEqual(
    applied.map((r) => r.name),
    ["usage_history_max_tokens"]
  );

  // Second run, and a run where the column already exists but the row is gone: no error, one column.
  runMigrations(db as never);
  db.prepare("DELETE FROM _omniroute_migrations WHERE version = '146'").run();
  runMigrations(db as never);
  assert.equal(usageColumns().filter((c) => c === "max_tokens").length, 1);
});

// ── saveRequestUsage ──────────────────────────────────────────────────────────────────────────

function rows() {
  return core
    .getDbInstance()
    .prepare("SELECT model, max_tokens FROM usage_history ORDER BY id")
    .all() as Array<{ model: string; max_tokens: number | null }>;
}

function entry(model: string, extra: Record<string, unknown> = {}) {
  return {
    provider: "p",
    model,
    tokens: { input: 10, output: 5 },
    success: true,
    latencyMs: 100,
    timestamp: new Date(Date.now() + Math.floor(Math.random() * 100000)).toISOString(),
    ...extra,
  };
}

test("saveRequestUsage stores a valid cap and omits everything else (NULL)", async () => {
  await usageHistory.saveRequestUsage(entry("with-cap", { maxTokens: 8192 }));
  await usageHistory.saveRequestUsage(entry("no-cap"));
  await usageHistory.saveRequestUsage(entry("null-cap", { maxTokens: null }));
  for (const [model, bad] of [
    ["zero", 0],
    ["neg", -3],
    ["nan", Number.NaN],
    ["float", 10.5],
    ["str", "4096"],
    ["inf", Number.POSITIVE_INFINITY],
  ] as const) {
    await usageHistory.saveRequestUsage(entry(model, { maxTokens: bad as never }));
  }
  const byModel = Object.fromEntries(rows().map((r) => [r.model, r.max_tokens]));
  assert.equal(byModel["with-cap"], 8192);
  for (const model of ["no-cap", "null-cap", "zero", "neg", "nan", "float", "str", "inf"]) {
    assert.equal(byModel[model], null, model);
  }
});

test("a database without the column never breaks saveRequestUsage", async () => {
  core.getDbInstance().exec("ALTER TABLE usage_history DROP COLUMN max_tokens");
  await usageHistory.saveRequestUsage(entry("old-db", { maxTokens: 512 }));
  const stored = core
    .getDbInstance()
    .prepare("SELECT COUNT(*) AS n FROM usage_history WHERE model = 'old-db'")
    .get() as { n: number };
  assert.equal(stored.n, 1, "the row is still written");
});

// ── failure and relay records ─────────────────────────────────────────────────────────────────

const failureBase = {
  provider: "p",
  model: "m",
  connectionId: "c",
  apiKeyInfo: null,
  effectiveServiceTier: "standard" as const,
  isCombo: false,
  comboStrategy: null,
  statusCode: 502,
  errorCode: "x",
  latencyMs: 10,
};

test("failure record carries the cap; absent or null leaves the field out", async () => {
  const withCap = buildFailureUsageRecord({ ...failureBase, maxTokens: 1500 }) as Record<
    string,
    unknown
  >;
  assert.equal(withCap.maxTokens, 1500);
  const without = buildFailureUsageRecord(failureBase) as Record<string, unknown>;
  assert.equal("maxTokens" in without, false);
  const nulled = buildFailureUsageRecord({ ...failureBase, maxTokens: null }) as Record<
    string,
    unknown
  >;
  assert.equal("maxTokens" in nulled, false);

  // And the record lands in the column.
  await usageHistory.saveRequestUsage({ ...withCap, model: "failure-record-cap" } as never);
  assert.equal(rows().find((r) => r.model === "failure-record-cap")?.max_tokens, 1500);
});

function relayCtx(extra: Record<string, unknown>) {
  return {
    status: 200,
    provider: "claude",
    model: "m",
    startTime: 0,
    connectionId: "c",
    apiKeyInfo: null,
    effectiveServiceTier: "standard" as const,
    isCombo: false,
    comboStrategy: null,
    calculateCost: async () => 0,
    recordCost: () => {},
    ...extra,
  };
}

test("safeguards relay record carries the cap through to the usage recorder", () => {
  const seen: Array<Record<string, unknown>> = [];
  const recorders = {
    recordUsageStats: ((_u: unknown, ctx: Record<string, unknown>) => {
      seen.push(ctx);
    }) as never,
    recordCost: (() => {}) as never,
    scheduleQuotaShare: (() => {}) as never,
  };
  const usage = { prompt_tokens: 12, completion_tokens: 3 };
  recordSafeguardsRelayUsage(usage, relayCtx({ maxTokens: 3000 }) as never, recorders);
  recordSafeguardsRelayUsage(usage, relayCtx({}) as never, recorders);
  assert.equal(seen[0].maxTokens, 3000);
  assert.equal(seen[1].maxTokens, undefined, "no cap given, none invented");
});

// ── real chatCore call sites ──────────────────────────────────────────────────────────────────

function noopLog() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

async function settledRow(model: string): Promise<{ status: string; max_tokens: number | null }> {
  const read = () =>
    core
      .getDbInstance()
      .prepare("SELECT status, max_tokens FROM usage_history WHERE model = ? ORDER BY id")
      .all(model) as Array<{ status: string; max_tokens: number | null }>;
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline && read().length < 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await new Promise((r) => setTimeout(r, 150));
  const found = read();
  assert.equal(found.length, 1, `exactly one usage row for ${model}`);
  return found[0];
}

async function invoke(
  model: string,
  extraBody: Record<string, unknown>,
  stream: boolean,
  upstream: () => Response
) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => upstream()) as typeof fetch;
  try {
    const body = { model, stream, messages: [{ role: "user", content: "hello" }], ...extraBody };
    const result = (await handleChatCore({
      body: structuredClone(body),
      modelInfo: { provider: "openai", model, extendedContext: false },
      credentials: { apiKey: "sk-test", providerSpecificData: {} },
      log: noopLog(),
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body: structuredClone(body),
        headers: new Headers({
          accept: stream ? "text/event-stream" : "application/json",
          "user-agent": "unit-test",
        }),
      },
      apiKeyInfo: null,
      userAgent: "unit-test",
    } as never)) as { success: boolean; response?: Response };
    if (stream && result.response?.body) await result.response.text();
    return result;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const goodJson = (model: string) => () =>
  new Response(
    JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );

const goodSse = (model: string) => () => {
  const chunk = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
  const text =
    chunk({
      id: "c1",
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
    }) +
    chunk({
      id: "c1",
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
    }) +
    "data: [DONE]\n\n";
  return new Response(text, { status: 200, headers: { "Content-Type": "text/event-stream" } });
};

test("chatCore non-stream success row stores max_tokens from the client body", async () => {
  const model = "mt-nonstream";
  const result = await invoke(model, { max_tokens: 321 }, false, goodJson(model));
  assert.equal(result.success, true);
  const row = await settledRow(model);
  assert.equal(row.status, "200");
  assert.equal(row.max_tokens, 321);
});

test("chatCore non-stream: max_completion_tokens shape, and no cap stays NULL", async () => {
  const a = "mt-nonstream-completion";
  await invoke(a, { max_completion_tokens: 654 }, false, goodJson(a));
  assert.equal((await settledRow(a)).max_tokens, 654);
  const b = "mt-nonstream-none";
  await invoke(b, {}, false, goodJson(b));
  assert.equal((await settledRow(b)).max_tokens, null);
});

test("chatCore stream success row stores max_tokens from the client body", async () => {
  const model = "mt-stream";
  const result = await invoke(model, { max_tokens: 987 }, true, goodSse(model));
  assert.equal(result.success, true);
  const row = await settledRow(model);
  assert.equal(row.status, "200");
  assert.equal(row.max_tokens, 987);
});

test("chatCore failure row (malformed 200) carries max_tokens", async () => {
  const model = "mt-failure";
  const result = await invoke(
    model,
    { max_output_tokens: 111 },
    false,
    () =>
      new Response(
        JSON.stringify({
          id: "x",
          object: "chat.completion",
          model,
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
  );
  assert.equal(result.success, false);
  const row = await settledRow(model);
  assert.equal(row.status, "502");
  assert.equal(row.max_tokens, 111);
});

test("chatCore with USAGE_MAX_TOKENS_V1=0 writes NULL", async () => {
  const model = "mt-killswitch";
  process.env.USAGE_MAX_TOKENS_V1 = "0";
  try {
    await invoke(model, { max_tokens: 222 }, false, goodJson(model));
    const row = await settledRow(model);
    assert.equal(row.status, "200");
    assert.equal(row.max_tokens, null);
  } finally {
    delete process.env.USAGE_MAX_TOKENS_V1;
  }
});
