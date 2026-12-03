import test from "node:test";
import assert from "node:assert/strict";
import { FREE_MODEL_BUDGETS } from "../../open-sse/config/freeModelCatalog.ts";

// 2026-12-03 dead-model prune. Each pair below was verified by Ates with real
// routed calls through the live gateway: 410 Gone / end-of-life on nvidia, and
// 404 does-not-exist on groq. Advertising them produced false failures that fed
// the model-quarantine job.
//
// Matching is on the (provider, modelId) PAIR, never modelId alone: the same
// modelId string is hosted by many providers in this catalog and liveness is
// per-provider. `openai/gpt-oss-120b` is the canonical trap — 410 on nvidia,
// fully alive on groq.

type Pair = readonly [provider: string, modelId: string];

const pairs = new Set(FREE_MODEL_BUDGETS.map((m) => `${m.provider}\u0000${m.modelId}`));
const has = ([provider, modelId]: Pair): boolean => pairs.has(`${provider}\u0000${modelId}`);

/** Verified dead and removed from the free catalog in this change. */
const REMOVED_DEAD_PAIRS: readonly Pair[] = [
  ["nvidia", "z-ai/glm-5.2"], // 410 Gone / end-of-life
  ["nvidia", "minimaxai/minimax-m2.7"], // 410 Gone / end-of-life
  ["nvidia", "openai/gpt-oss-120b"], // 410 Gone on nvidia ONLY
  ["groq", "llama-3.3-70b-versatile"], // 404 does-not-exist on groq
  ["groq", "qwen/qwen3-32b"], // 404 does-not-exist on groq
];

/**
 * Verified alive. Only the pairs this catalog actually carries are asserted
 * present; the rest of the confirmed-alive list is served by other registries
 * (provider registries / alias maps), not by FREE_MODEL_BUDGETS.
 */
const SURVIVING_ALIVE_PAIRS: readonly Pair[] = [
  ["groq", "openai/gpt-oss-120b"], // groq's copy WORKS — must never be pruned
  ["gemini", "gemini-3-flash-preview"],
];

test("dead (provider, modelId) pairs are absent from the free-model catalog", () => {
  for (const pair of REMOVED_DEAD_PAIRS) {
    assert.ok(
      !has(pair),
      `${pair[0]}/${pair[1]} is confirmed dead (2026-12-03) and must not be advertised`
    );
  }
});

test("confirmed-alive pairs still present in the free-model catalog", () => {
  for (const pair of SURVIVING_ALIVE_PAIRS) {
    assert.ok(has(pair), `${pair[0]}/${pair[1]} is alive and must stay advertised`);
  }
});

test("gpt-oss-120b prune is provider-scoped: groq survives, nvidia is gone", () => {
  assert.ok(
    has(["groq", "openai/gpt-oss-120b"]),
    "removing groq's gpt-oss-120b would be a regression — it is alive"
  );
  assert.ok(
    !has(["nvidia", "openai/gpt-oss-120b"]),
    "nvidia's gpt-oss-120b returns 410 Gone and must be pruned"
  );

  // nvidia gpt-oss-20b and glm-5.1 were ALSO verified dead: HTTP 410 and absent
  // from GET https://integrate.api.nvidia.com/v1/models on 2026-12-03. The whole
  // nvidia free-tier block is pruned, not just the first three ids.
  assert.ok(!has(["nvidia", "openai/gpt-oss-20b"]), "nvidia gpt-oss-20b returns 410 Gone");
  assert.ok(!has(["nvidia", "z-ai/glm-5.1"]), "nvidia glm-5.1 returns 410 Gone");
  assert.ok(has(["groq", "openai/gpt-oss-20b"]), "groq gpt-oss-20b is unrelated to the prune");
  assert.ok(
    has(["api-airforce", "qwen/qwen3-32b"]),
    "only groq's qwen3-32b was verified dead; other providers' copies stay"
  );
});

test("no duplicate (provider, modelId) pairs remain after the prune", () => {
  const seen = new Set<string>();
  const dupes: string[] = [];
  for (const m of FREE_MODEL_BUDGETS) {
    const key = `${m.provider}/${m.modelId}`;
    if (seen.has(key)) dupes.push(key);
    seen.add(key);
  }
  assert.deepEqual(dupes, [], `duplicate catalog entries: ${dupes.join(", ")}`);
});
