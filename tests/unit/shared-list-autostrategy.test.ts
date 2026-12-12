import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-shared-autostrategy-"));
const ORIGINAL_DATA_DIR = process.env.DATA_DIR;
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const combo = await import("../../open-sse/services/combo.ts");
const shared = await import("../../open-sse/services/autoCombo/sharedZeroCostProviders.ts");

test.after(() => {
  shared.__setSharedZeroCostProvidersForTest(null);
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  if (ORIGINAL_DATA_DIR === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = ORIGINAL_DATA_DIR;
});

async function connect() {
  await providersDb.createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: "OpenAI",
    apiKey: "sk-test-openai",
    defaultModel: "gpt-4o-mini",
  });
  await providersDb.createProviderConnection({
    provider: "nvidia",
    authType: "apikey",
    name: "NVIDIA",
    apiKey: "nvapi-test",
    defaultModel: "meta/llama-3.1-8b-instruct",
  });
}

test("model-free auto discovery expands @shared into the shared list's providers only", async () => {
  await connect();
  shared.__setSharedZeroCostProvidersForTest(["openai"]);
  const expanded = await combo.expandAutoComboCandidatePool([], {
    strategy: "auto",
    models: [],
    allowedProviders: ["@shared"],
    config: {},
  });
  assert.ok(expanded.length > 0, "the shared provider should contribute catalog models");
  assert.ok(expanded.every((entry) => entry.provider === "openai"));
  assert.ok(!expanded.some((entry) => entry.provider === "nvidia"));
});

test("model-free auto discovery with @shared and no shared list discovers nothing", async () => {
  shared.__setSharedZeroCostProvidersForTest(null);
  const expanded = await combo.expandAutoComboCandidatePool([], {
    strategy: "auto",
    models: [],
    allowedProviders: ["@shared"],
    config: {},
  });
  assert.equal(expanded.length, 0);
});
