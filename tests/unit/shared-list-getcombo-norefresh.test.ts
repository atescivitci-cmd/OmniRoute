import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Own file on purpose: this process must never call refreshSharedZeroCostProviders itself, so a
// getCombo that stops refreshing the shared list leaves the cache empty and this test fails.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-shared-norefresh-"));
const ORIGINAL_DATA_DIR = process.env.DATA_DIR;
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const combosDb = await import("../../src/lib/db/combos.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const model = await import("../../src/sse/services/model.ts");

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  if (ORIGINAL_DATA_DIR === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = ORIGINAL_DATA_DIR;
});

test("getCombo itself loads the shared list from settings (no manual refresh)", async () => {
  await combosDb.createCombo({
    name: "shared-auto-norefresh",
    strategy: "auto",
    models: [],
    allowedProviders: ["@shared"],
  });
  await settingsDb.updateSettings({ zeroAdditionalCostProviders: ["claude", "xai"] });
  const resolved = await model.getCombo("shared-auto-norefresh");
  assert.ok(resolved, "an @shared combo must resolve once the setting exists");
  assert.deepEqual(resolved.allowedProviders, ["claude", "xai"]);
});
