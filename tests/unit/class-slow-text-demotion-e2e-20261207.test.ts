/**
 * Class slow-text demotion through the production entry point (handleComboChat), 2026-12-07.
 *
 * A model-free auto route (fit-first-free) over two seeded connections. The usage_history table
 * holds 10 successful class outcomes for the quality leader, 3 of them with first text at 10 s
 * (no failure code, normal totals: only first_text_delta_ms shows it) and 10 fast ones for the
 * other provider. With ROUTING_CLASS_SLOW_TEXT_DEMOTION off the leader is dispatched first; with
 * it on the other provider is, the leader stays as a fallback, and the persisted routing
 * decision's `demoted` list shows reason class_slow_text. Rows with the timing absent change
 * nothing. ROUTING_CLASS_STALLER_DEMOTION is left unset throughout: it cannot be what acts.
 */
import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { getDbInstance, resetDbInstance } from "@/lib/db/core";
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import { replaceSyncedAvailableModelsForConnection } from "../../src/lib/db/models.ts";

test.after(() => resetDbInstance());

const FLAG = "ROUTING_CLASS_SLOW_TEXT_DEMOTION";
const ROUTE = {
  name: "class-slow-text-e2e",
  strategy: "auto",
  models: [],
  allowedProviders: ["claude", "groq"],
  config: {
    explorationRate: 0,
    selectionPolicy: "fit-first-free",
    zeroAdditionalCostProviders: ["claude", "groq"],
    maxRetries: 0,
    retryDelayMs: 0,
    fallbackDelayMs: 0,
  },
};
const BODY = {
  stream: false,
  messages: [{ role: "user", content: "Summarize why the sky is blue in two sentences." }],
};
const noop = () => {};

let seeded = false;
async function seed() {
  if (seeded) return;
  seeded = true;
  const groq = (await createProviderConnection({
    provider: "groq",
    authType: "apikey",
    name: "Groq",
    apiKey: "gsk-test-not-a-real-key",
    providerSpecificData: { cashClass: "free" },
  })) as { id: string };
  await replaceSyncedAvailableModelsForConnection("groq", groq.id, [
    { id: "openai/gpt-oss-120b", name: "GPT OSS 120B" },
  ]);
  const claude = (await createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name: "Claude",
    accessToken: "test-access-token",
    providerSpecificData: { cashClass: "subscription" },
  })) as { id: string };
  await replaceSyncedAvailableModelsForConnection("claude", claude.id, [
    { id: "claude-opus-4-7", name: "Claude Opus 4.7" },
  ]);
}

function insert(provider: string, model: string, minutesAgo: number, firstTextMs: number | null) {
  getDbInstance()
    .prepare(
      `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, tokens_reasoning,
         status, success, latency_ms, ttft_ms, error_code, request_class, first_text_delta_ms,
         timestamp)
       VALUES (?, ?, 40, 60, 0, '200', 1, 12000, 0, NULL, 'c0n', ?, ?)`
    )
    .run(provider, model, firstTextMs, new Date(Date.now() - minutesAgo * 60_000).toISOString());
}
function seedHistory(timed: boolean) {
  getDbInstance().prepare("DELETE FROM usage_history").run();
  getDbInstance().prepare("DELETE FROM routing_decisions").run();
  for (let i = 0; i < 10; i++) {
    const slow = i < 3;
    insert("claude", "claude-opus-4-7", 30 + i * 10, timed ? (slow ? 10_234 : 1_100) : null);
  }
  for (let i = 0; i < 10; i++) insert("groq", "openai/gpt-oss-120b", 30 + i, timed ? 900 : null);
}

async function run(correlationId: string) {
  await seed();
  const { handleComboChat } = await import("../../open-sse/services/combo.ts");
  const calls: string[] = [];
  const response = await handleComboChat({
    body: structuredClone(BODY),
    combo: structuredClone(ROUTE),
    handleSingleModel: async (_b: unknown, modelStr: string) => {
      calls.push(modelStr);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    isModelAvailable: async () => true,
    log: { info: noop, warn: noop, error: noop, debug: noop },
    settings: null,
    allCombos: null,
    correlationId,
  } as never);
  await (response as Response).text();
  await new Promise((r) => setTimeout(r, 50)); // the decision is persisted in a microtask
  const row = getDbInstance()
    .prepare("SELECT factors_json FROM routing_decisions WHERE request_id = ?")
    .get(correlationId) as { factors_json: string } | undefined;
  return { calls, factors: row ? JSON.parse(row.factors_json) : null };
}

test("flag OFF: the leader whose first text is slow in 30 % of rows is still dispatched first", async () => {
  delete process.env[FLAG];
  seedHistory(true);
  const { calls, factors } = await run("slowtext-off");
  assert.equal(calls[0], "claude/claude-opus-4-7", JSON.stringify(calls));
  assert.deepEqual(factors?.demoted ?? [], []);
});

test("flag ON: the slow-text leader is demoted, the other provider goes first, decision shows class_slow_text", async () => {
  process.env[FLAG] = "1";
  try {
    seedHistory(true);
    const { calls, factors } = await run("slowtext-on");
    assert.equal(calls[0], "groq/openai/gpt-oss-120b", JSON.stringify(calls));
    assert.ok(factors, "a routing decision was persisted");
    const demoted = factors.demoted as Array<Record<string, unknown>>;
    assert.equal(demoted.length, 1);
    assert.equal(demoted[0].provider, "claude");
    assert.equal(demoted[0].model, "claude-opus-4-7");
    assert.equal(demoted[0].reason, "class_slow_text");
    assert.equal(demoted[0].tier, 1);
    assert.equal(demoted[0].rank, 2, "still ranked, as the tail");
    assert.equal(demoted[0].timedSamples, 10);
    assert.equal(demoted[0].slowText, 3);
  } finally {
    delete process.env[FLAG];
  }
});

test("flag ON but the timing was never written: unknown is not slow, the leader stays first", async () => {
  process.env[FLAG] = "1";
  try {
    seedHistory(false);
    const { calls, factors } = await run("slowtext-untimed");
    assert.equal(calls[0], "claude/claude-opus-4-7", JSON.stringify(calls));
    assert.deepEqual(factors?.demoted ?? [], []);
  } finally {
    delete process.env[FLAG];
  }
});
