import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-shared-getcombo-"));
const ORIGINAL_DATA_DIR = process.env.DATA_DIR;
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const combosDb = await import("../../src/lib/db/combos.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const model = await import("../../src/sse/services/model.ts");
const shared = await import("../../open-sse/services/autoCombo/sharedZeroCostProviders.ts");

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  if (ORIGINAL_DATA_DIR === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = ORIGINAL_DATA_DIR;
});

test("getCombo expands @shared from the stored setting, leaves the stored row alone, and follows list edits", async () => {
  await combosDb.createCombo({
    name: "shared-auto",
    strategy: "auto",
    models: [],
    allowedProviders: ["@shared"],
  });

  // No shared list yet: the model-free combo is not resolvable (fails closed).
  await shared.refreshSharedZeroCostProviders(true);
  assert.equal(await model.getCombo("shared-auto"), null);

  await settingsDb.updateSettings({ zeroAdditionalCostProviders: ["claude", "xai"] });
  await shared.refreshSharedZeroCostProviders(true);
  const resolved = await model.getCombo("shared-auto");
  assert.deepEqual(resolved.allowedProviders, ["claude", "xai"]);

  // Stored combo unchanged.
  const stored = await combosDb.getComboByName("shared-auto");
  assert.deepEqual(stored.allowedProviders, ["@shared"]);

  // Adding a provider to the shared list reaches the combo with no combo edit.
  await settingsDb.updateSettings({ zeroAdditionalCostProviders: ["claude", "xai", "groq"] });
  await shared.refreshSharedZeroCostProviders(true);
  const again = await model.getCombo("shared-auto");
  assert.deepEqual(again.allowedProviders, ["claude", "xai", "groq"]);
});

test("a combo with its own list and no token is returned as stored", async () => {
  await combosDb.createCombo({
    name: "plain-auto",
    strategy: "auto",
    models: [],
    allowedProviders: ["Claude"],
  });
  await shared.refreshSharedZeroCostProviders(true);
  const resolved = await model.getCombo("plain-auto");
  assert.deepEqual(resolved.allowedProviders, ["Claude"]);
});
