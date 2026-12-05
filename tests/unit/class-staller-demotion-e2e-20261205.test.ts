/**
 * Class stall rate demotion through the production entry point (handleComboChat), 2026-12-05.
 *
 * A model-free auto route (fit-first-free) over two seeded connections. The usage_history table
 * holds 1 stall in 10 class outcomes for the quality leader, 40 minutes ago (outside the 15
 * minute recent window, so only the class stall rate can act). With ROUTING_CLASS_STALLER_DEMOTION
 * off the leader is dispatched first; with it on the other provider is, the leader stays as a
 * fallback, and the persisted routing decision's `demoted` list shows reason class_staller.
 */
import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { getDbInstance, resetDbInstance } from "@/lib/db/core";
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import { replaceSyncedAvailableModelsForConnection } from "../../src/lib/db/models.ts";

test.after(() => resetDbInstance());

const FLAG = "ROUTING_CLASS_STALLER_DEMOTION";
const ROUTE = {
  name: "class-staller-e2e",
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

function insert(provider: string, model: string, ok: boolean, minutesAgo: number) {
  getDbInstance()
    .prepare(
      `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, tokens_reasoning,
         status, success, latency_ms, ttft_ms, error_code, request_class, timestamp)
       VALUES (?, ?, 40, ?, 0, ?, ?, ?, 0, ?, 'c0n', ?)`
    )
    .run(
      provider,
      model,
      ok ? 60 : 0,
      ok ? "200" : "504",
      ok ? 1 : 0,
      ok ? 2000 : 64000,
      ok ? null : "routing_deadline",
      new Date(Date.now() - minutesAgo * 60_000).toISOString()
    );
}
function seedHistory() {
  getDbInstance().prepare("DELETE FROM usage_history").run();
  getDbInstance().prepare("DELETE FROM routing_decisions").run();
  insert("claude", "claude-opus-4-7", false, 40);
  for (let i = 0; i < 9; i++) insert("claude", "claude-opus-4-7", true, 45 + i * 10);
  for (let i = 0; i < 10; i++) insert("groq", "openai/gpt-oss-120b", true, 30 + i);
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

test("flag OFF: the leader with a 10 % stall rate is still dispatched first", async () => {
  delete process.env[FLAG];
  seedHistory();
  const { calls, factors } = await run("staller-off");
  assert.equal(calls[0], "claude/claude-opus-4-7", JSON.stringify(calls));
  assert.deepEqual(factors?.demoted ?? [], []);
});

test("flag ON: the staller is demoted, the other provider is dispatched first, decision shows class_staller", async () => {
  process.env[FLAG] = "1";
  try {
    seedHistory();
    const { calls, factors } = await run("staller-on");
    assert.equal(calls[0], "groq/openai/gpt-oss-120b", JSON.stringify(calls));
    assert.ok(factors, "a routing decision was persisted");
    const demoted = factors.demoted as Array<Record<string, unknown>>;
    assert.equal(demoted.length, 1);
    assert.equal(demoted[0].provider, "claude");
    assert.equal(demoted[0].model, "claude-opus-4-7");
    assert.equal(demoted[0].reason, "class_staller");
    assert.equal(demoted[0].tier, 1);
    assert.equal(demoted[0].rank, 2, "still ranked, as the tail");
  } finally {
    delete process.env[FLAG];
  }
});
