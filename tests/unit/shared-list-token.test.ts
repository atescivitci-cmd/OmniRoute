import test from "node:test";
import assert from "node:assert/strict";

import {
  __setSharedZeroCostProvidersForTest,
  effectiveZeroCostProviders,
  expandComboSharedProviders,
  expandSharedListToken,
} from "../../open-sse/services/autoCombo/sharedZeroCostProviders.ts";
import { isResolvableCombo } from "../../src/sse/services/model.ts";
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
  assert.deepEqual(copy.allowedProviders, []);
  assert.equal(isResolvableCombo(copy), false);
});
