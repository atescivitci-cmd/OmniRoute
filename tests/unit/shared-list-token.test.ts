import test from "node:test";
import assert from "node:assert/strict";

import {
  __setSharedZeroCostProvidersForTest,
  effectiveZeroCostProviders,
  expandComboSharedProviders,
  expandSharedListToken,
} from "../../open-sse/services/autoCombo/sharedZeroCostProviders.ts";
import { isResolvableCombo } from "../../src/sse/services/model.ts";
import { pinIsEligibleForCombo } from "../../open-sse/services/combo/dispatchPrelude.ts";
import { resetDbInstance } from "../../src/lib/db/core.ts";

test.after(() => resetDbInstance());
test.afterEach(() => __setSharedZeroCostProvidersForTest(null));

test("@shared expands to the shared list, keeping other names, de-duplicated and lower-cased", () => {
  __setSharedZeroCostProvidersForTest(["claude", "xai"]);
  assert.deepEqual(expandSharedListToken(["@shared", "Github", "claude"]), [
    "claude",
    "xai",
    "github",
  ]);
  assert.deepEqual(expandSharedListToken(["claude"]), ["claude"]);
});

test("@shared expands to nothing when no shared list is configured (fail closed)", () => {
  assert.deepEqual(expandSharedListToken(["@shared"]), []);
  assert.deepEqual(expandSharedListToken(["@shared", "claude"]), ["claude"]);
});

test("adding a provider to the shared list reaches every combo that names @shared, and only those", () => {
  __setSharedZeroCostProvidersForTest(["claude", "codex"]);
  assert.deepEqual(effectiveZeroCostProviders(["@shared"]), ["claude", "codex"]);
  __setSharedZeroCostProvidersForTest(["claude", "codex", "xai"]);
  assert.deepEqual(effectiveZeroCostProviders(["@shared"]), ["claude", "codex", "xai"]);
  // A combo with its own explicit list is still narrow-only and does not gain xai.
  assert.deepEqual(effectiveZeroCostProviders(["claude", "codex"]), ["claude", "codex"]);
});

test("a combo naming @shared with no shared list has an empty effective list, never a wider one", () => {
  assert.deepEqual(effectiveZeroCostProviders(["@shared"]), []);
});

test("isResolvableCombo: a model-free auto combo is resolvable through @shared only while a shared list exists", () => {
  const combo = { strategy: "auto", models: [], allowedProviders: ["@shared"] };
  assert.equal(isResolvableCombo(combo), false);
  __setSharedZeroCostProvidersForTest(["claude"]);
  assert.equal(isResolvableCombo(combo), true);
  // Unchanged behaviour: no allowedProviders still means not resolvable.
  assert.equal(isResolvableCombo({ strategy: "auto", models: [] }), false);
  assert.equal(
    isResolvableCombo({ strategy: "auto", models: [], allowedProviders: ["claude"] }),
    true
  );
});

test("expandComboSharedProviders returns a request-time copy and never changes the stored combo", () => {
  __setSharedZeroCostProvidersForTest(["claude", "xai"]);
  const stored = {
    name: "c",
    strategy: "auto",
    models: [],
    allowedProviders: ["@shared"],
    invariant: { allowedProviders: ["@shared", "github"], other: 1 },
  };
  const copy = expandComboSharedProviders(stored);
  assert.deepEqual(copy.allowedProviders, ["claude", "xai"]);
  assert.deepEqual(copy.invariant.allowedProviders, ["claude", "xai", "github"]);
  assert.equal(copy.invariant.other, 1);
  assert.deepEqual(stored.allowedProviders, ["@shared"]);
  assert.deepEqual(stored.invariant.allowedProviders, ["@shared", "github"]);
});

test("expandComboSharedProviders returns the same object when no token is present", () => {
  __setSharedZeroCostProvidersForTest(["claude"]);
  const plain = { strategy: "auto", models: [], allowedProviders: ["claude"] };
  assert.equal(expandComboSharedProviders(plain), plain);
  assert.equal(expandComboSharedProviders(null), null);
});

test("with no shared list an @shared combo expands to an empty list, which is not resolvable", () => {
  const copy = expandComboSharedProviders({
    strategy: "auto",
    models: [],
    allowedProviders: ["@shared"],
  });
  // Never [] : readers treat an empty scope as unrestricted. The token stays so the scope matches nothing.
  assert.deepEqual(copy.allowedProviders, ["@shared"]);
  assert.equal(isResolvableCombo(copy), false);
});

test("without the token the entries come back untouched (flag-off identity)", () => {
  __setSharedZeroCostProvidersForTest(["claude"]);
  const mixed = ["Claude", 5, " github "] as unknown as string[];
  assert.deepEqual(expandSharedListToken(mixed), mixed);
  // A non-string entry must not make an otherwise unresolvable combo resolvable.
  assert.equal(
    isResolvableCombo({ strategy: "auto", models: [], allowedProviders: [5, null] }),
    false
  );
});

test("an expanded-empty @shared scope is not read as unrestricted by scope readers", () => {
  const copy = expandComboSharedProviders({
    strategy: "auto",
    models: [],
    allowedProviders: ["@shared"],
    invariant: { allowedProviders: ["@shared"] },
  });
  for (const scope of [copy.allowedProviders, copy.invariant.allowedProviders]) {
    assert.ok(scope.length > 0, "an empty list would read as unrestricted");
    assert.equal(
      scope.some((allowed: string) => allowed === "codex"),
      false
    );
  }
});

test("pinIsEligibleForCombo honours @shared: shared provider allowed, others and no-list denied", async () => {
  const combo = { name: "c", strategy: "auto", models: [], allowedProviders: ["@shared"] };
  const base = { combo, allCombos: [combo], isModelAvailable: async () => true };
  assert.equal(await pinIsEligibleForCombo({ ...base, pinnedModel: "codex/gpt-5.5-high" }), false);
  __setSharedZeroCostProvidersForTest(["codex"]);
  assert.equal(await pinIsEligibleForCombo({ ...base, pinnedModel: "codex/gpt-5.5-high" }), true);
  assert.equal(
    await pinIsEligibleForCombo({ ...base, pinnedModel: "github/gpt-5.3-codex" }),
    false
  );
});
