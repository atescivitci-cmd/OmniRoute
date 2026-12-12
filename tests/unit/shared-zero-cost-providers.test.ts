import test from "node:test";
import assert from "node:assert/strict";

import {
  __setSharedZeroCostProvidersForTest,
  effectiveZeroCostProviders,
  getSharedZeroCostProviders,
  normalizeProviderList,
} from "../../open-sse/services/autoCombo/sharedZeroCostProviders.ts";
import {
  rankFitFirstFreeCandidates,
  resolveFitFirstFreeConfig,
} from "../../open-sse/services/autoCombo/fitFirstPolicy.ts";
import { parseAutoConfig } from "../../open-sse/services/combo/autoConfig.ts";
import { updateSettingsSchema } from "../../src/shared/validation/settingsSchemas.ts";
import { resetDbInstance } from "../../src/lib/db/core.ts";
import { updateSettings } from "../../src/lib/db/settings.ts";
import { refreshSharedZeroCostProviders } from "../../open-sse/services/autoCombo/sharedZeroCostProviders.ts";

test.after(() => resetDbInstance());

test.afterEach(() => __setSharedZeroCostProvidersForTest(null));

const OLD_LIST = ["claude", "codex", "github", "nvidia", "ollama-local", "gemini", "groq"];

function combo(list: string[] | undefined) {
  return {
    name: "auto-test",
    strategy: "auto",
    models: [],
    config: {
      selectionPolicy: "fit-first-free",
      ...(list ? { zeroAdditionalCostProviders: list } : {}),
    },
  };
}

function candidate(provider: string, model: string) {
  return {
    provider,
    model,
    modelStr: `${provider}/${model}`,
    quotaRemaining: 100,
    quotaTotal: 100,
    circuitBreakerState: "CLOSED" as const,
    costPer1MTokens: 1,
    p95LatencyMs: 100,
    latencyStdDev: 10,
    errorRate: 0,
  };
}

test("normalizeProviderList trims, lower-cases, de-duplicates and treats empty as unset", () => {
  assert.deepEqual(normalizeProviderList([" XAI ", "xai", "Claude", "", 5, null]), [
    "xai",
    "claude",
  ]);
  assert.equal(normalizeProviderList([]), null);
  assert.equal(normalizeProviderList(["  "]), null);
  assert.equal(normalizeProviderList("claude"), null);
  assert.equal(normalizeProviderList(undefined), null);
});

test("with no shared list every combo keeps its own list exactly as before", () => {
  assert.equal(getSharedZeroCostProviders(), null);
  assert.deepEqual(effectiveZeroCostProviders(["Claude", "claude", "NVIDIA"]), [
    "claude",
    "nvidia",
  ]);
  assert.deepEqual(
    resolveFitFirstFreeConfig(combo(OLD_LIST)).zeroAdditionalCostProviders,
    OLD_LIST
  );
  assert.deepEqual(parseAutoConfig(combo(OLD_LIST), []).zeroAdditionalCostProviders, OLD_LIST);
  // A combo with no list of its own still has nothing: the fail-closed 503 path is unchanged.
  assert.deepEqual(resolveFitFirstFreeConfig(combo(undefined)).zeroAdditionalCostProviders, []);
  assert.deepEqual(parseAutoConfig(combo(undefined), []).zeroAdditionalCostProviders, []);
});

test("a combo with no list of its own checks the shared list", () => {
  __setSharedZeroCostProvidersForTest([...OLD_LIST, "xai"]);
  assert.deepEqual(getSharedZeroCostProviders(), [...OLD_LIST, "xai"]);
  const c = combo(undefined);
  assert.deepEqual(resolveFitFirstFreeConfig(c).zeroAdditionalCostProviders, [...OLD_LIST, "xai"]);
  assert.deepEqual(parseAutoConfig(c, []).zeroAdditionalCostProviders, [...OLD_LIST, "xai"]);
});

test("a combo's own list can only narrow the shared list, never widen it", () => {
  __setSharedZeroCostProvidersForTest([...OLD_LIST, "xai"]);
  // The Pressed sandbox pool stays exactly its three approved providers.
  const sandbox = combo(["claude", "codex", "github"]);
  assert.deepEqual(resolveFitFirstFreeConfig(sandbox).zeroAdditionalCostProviders, [
    "claude",
    "codex",
    "github",
  ]);
  assert.deepEqual(parseAutoConfig(sandbox, []).zeroAdditionalCostProviders, [
    "claude",
    "codex",
    "github",
  ]);
  // A provider the combo lists but the shared list does not have is not admitted.
  const wider = combo(["claude", "openrouter"]);
  assert.deepEqual(resolveFitFirstFreeConfig(wider).zeroAdditionalCostProviders, ["claude"]);
  // An old full copy does not pick up a new shared provider until the copy is removed.
  const oldCopy = combo(OLD_LIST);
  assert.equal(
    resolveFitFirstFreeConfig(oldCopy).zeroAdditionalCostProviders.includes("xai"),
    false
  );
  // A narrowing list with no overlap fails closed (empty), it never falls back to the shared list.
  assert.deepEqual(
    resolveFitFirstFreeConfig(combo(["openrouter"])).zeroAdditionalCostProviders,
    []
  );
});

test("adding a provider to the one shared list admits it in every combo at once", () => {
  const body = { messages: [{ role: "user", content: "Say ok" }] };
  const candidates = [candidate("claude", "claude-sonnet-4-6"), candidate("xai", "grok-4.20")];
  const run = (c: ReturnType<typeof combo>) =>
    rankFitFirstFreeCandidates({
      candidates,
      body,
      zeroAdditionalCostProviders: resolveFitFirstFreeConfig(c).zeroAdditionalCostProviders,
    });

  const combos = [combo(undefined), combo(undefined), combo(undefined)];

  // Before: xai is excluded with the documented reason in the combos that carry the old list.
  __setSharedZeroCostProvidersForTest(null);
  const before = run(combo(OLD_LIST));
  assert.deepEqual(
    before.excluded.map((e: { provider: string; reason: string }) => [e.provider, e.reason]),
    [["xai", "not_verified_zero_additional_cost"]]
  );

  // After one edit to the shared list, every combo without its own list admits xai.
  __setSharedZeroCostProvidersForTest([...OLD_LIST, "xai"]);
  for (const c of combos) {
    const after = run(c);
    assert.equal(after.excluded.length, 0);
    assert.ok(
      after.ranked.some((r: { candidate: { provider: string } }) => r.candidate.provider === "xai")
    );
  }
});

test("removing the shared list restores the per-combo lists", () => {
  __setSharedZeroCostProvidersForTest(["xai"]);
  assert.deepEqual(resolveFitFirstFreeConfig(combo(undefined)).zeroAdditionalCostProviders, [
    "xai",
  ]);
  __setSharedZeroCostProvidersForTest(null);
  assert.deepEqual(
    resolveFitFirstFreeConfig(combo(OLD_LIST)).zeroAdditionalCostProviders,
    OLD_LIST
  );
  assert.deepEqual(resolveFitFirstFreeConfig(combo(undefined)).zeroAdditionalCostProviders, []);
});

test("the settings API accepts the shared list and rejects a malformed one", () => {
  assert.equal(
    updateSettingsSchema.safeParse({ zeroAdditionalCostProviders: ["claude", "xai"] }).success,
    true
  );
  assert.equal(
    updateSettingsSchema.safeParse({ zeroAdditionalCostProviders: "xai" }).success,
    false
  );
  assert.equal(
    updateSettingsSchema.safeParse({ zeroAdditionalCostProviders: [1, 2] }).success,
    false
  );
});

test("the cached shared list follows the real settings store, and a clear restores per-combo lists", async () => {
  await updateSettings({ zeroAdditionalCostProviders: ["Claude", "xai", "xai"] });
  await refreshSharedZeroCostProviders(true);
  assert.deepEqual(getSharedZeroCostProviders(), ["claude", "xai"]);
  assert.deepEqual(resolveFitFirstFreeConfig(combo(undefined)).zeroAdditionalCostProviders, [
    "claude",
    "xai",
  ]);
  // A combo's own list only narrows: groq is not on the shared list, so it is not admitted.
  assert.deepEqual(resolveFitFirstFreeConfig(combo(["groq"])).zeroAdditionalCostProviders, []);

  await updateSettings({ zeroAdditionalCostProviders: [] });
  await refreshSharedZeroCostProviders(true);
  assert.equal(getSharedZeroCostProviders(), null);
  assert.deepEqual(resolveFitFirstFreeConfig(combo(["groq"])).zeroAdditionalCostProviders, [
    "groq",
  ]);
});
