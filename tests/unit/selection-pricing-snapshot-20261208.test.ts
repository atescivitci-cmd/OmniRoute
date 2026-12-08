import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pricing-snapshot-"));
process.env.DATA_DIR = dataDir;

const core = await import("../../src/lib/db/core.ts");
const localDb = await import("../../src/lib/localDb.ts");
const { buildAutoCandidates } = await import("../../open-sse/services/combo.ts");
const { sortModelsByCost } = await import("../../open-sse/services/combo/targetSorters.ts");

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const MODELS = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
const targets = MODELS.map((model, index) => ({
  kind: "model" as const,
  stepId: `s${index}`,
  executionKey: `k${index}`,
  modelStr: `priced/${model}`,
  provider: "priced",
  providerId: null,
  connectionId: null,
  weight: 0,
  label: null,
}));

async function seedPricing(inputBase: number) {
  await localDb.updatePricing({
    priced: Object.fromEntries(
      MODELS.map((model, index) => [model, { input: inputBase + index, output: inputBase + index }])
    ),
  });
}

/** Counts how often the user pricing layer is read from the database while `run` executes. */
async function countPricingReads<T>(run: () => Promise<T>) {
  const db = core.getDbInstance();
  const original = db.prepare.bind(db);
  let reads = 0;
  (db as { prepare: unknown }).prepare = (sql: string) => {
    const statement = original(sql);
    if (!/SELECT key, value FROM key_value WHERE namespace = \?/.test(sql)) return statement;
    return {
      all: (...args: unknown[]) => {
        if (args[0] === "pricing") reads += 1;
        return (statement.all as (...a: unknown[]) => unknown)(...args);
      },
    };
  };
  try {
    return { result: await run(), reads };
  } finally {
    (db as { prepare: unknown }).prepare = original;
  }
}

test("candidate building reads pricing once, not once per candidate", async () => {
  await seedPricing(1);
  const { result, reads } = await countPricingReads(() => buildAutoCandidates(targets, "c"));
  assert.equal(result.length, MODELS.length);
  assert.equal(reads, 1);
  assert.deepEqual(
    result.map((candidate) => candidate.costPer1MTokens),
    MODELS.map((_, index) => 1 + index)
  );
});

test("a price change is seen by the very next selection", async () => {
  await seedPricing(1);
  await buildAutoCandidates(targets, "c");
  await seedPricing(100);
  const next = await buildAutoCandidates(targets, "c");
  assert.equal(next[0].costPer1MTokens, 100);
});

test("cost sorting reads pricing once and keeps cheapest first", async () => {
  await seedPricing(1);
  const reversed = [...MODELS].reverse().map((model) => `priced/${model}`);
  const { result, reads } = await countPricingReads(() => sortModelsByCost(reversed));
  assert.equal(reads, 1);
  assert.deepEqual(
    result,
    MODELS.map((model) => `priced/${model}`)
  );
});

test("snapshot lookup matches getPricingForModel, including fallbacks", async () => {
  await localDb.updatePricing({ priced: { "m-1-5": { input: 7, output: 9 } } });
  const lookup = await localDb.createPricingLookup();
  for (const [provider, model] of [
    ["priced", "m-1-5"],
    ["PRICED", "M-1.5"],
    ["priced-cn", "m-1-5"],
    ["priced", "absent"],
    ["nobody", "m-1-5"],
  ]) {
    assert.deepEqual(lookup(provider, model), await localDb.getPricingForModel(provider, model));
  }
});
