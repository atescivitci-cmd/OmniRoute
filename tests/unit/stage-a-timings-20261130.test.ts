/**
 * Stage A routing baseline (2026-11-30): observation-only timings.
 *
 * - usage_history.ttft_ms equals latency_ms for streams (a missing first-token time falls back to
 *   latency), and the speed ranking reads ttft_ms, so true values there would change routing.
 *   The real first upstream event time goes into its own column, first_event_ms.
 * - The auto strategy's phase timings go into the routing decision's factors (timingsMs).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-stage-a-timings-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const usageHistory = await import("../../src/lib/usage/usageHistory.ts");
const { selectionTimings } = await import("../../open-sse/services/combo/resolveAutoStrategy.ts");

test.beforeEach(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  usageHistory.clearPendingRequests();
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

function rows() {
  return core
    .getDbInstance()
    .prepare("SELECT model, latency_ms, ttft_ms, first_event_ms FROM usage_history ORDER BY id")
    .all() as Array<{
    model: string;
    latency_ms: number;
    ttft_ms: number;
    first_event_ms: number | null;
  }>;
}

test("first_event_ms stores the true first event time; ttft_ms keeps its old meaning", async () => {
  await usageHistory.saveRequestUsage({
    provider: "p",
    model: "stream",
    tokens: { input: 10, output: 5 },
    success: true,
    latencyMs: 4000,
    timestamp: new Date().toISOString(),
    firstEventMs: 850.4,
  });
  const [row] = rows();
  assert.equal(row.first_event_ms, 850);
  assert.equal(row.ttft_ms, 4000, "ttft_ms unchanged: still falls back to latency");
});

test("first_event_ms stays NULL when unknown or invalid", async () => {
  for (const [model, firstEventMs] of [
    ["none", undefined],
    ["null", null],
    ["nan", Number.NaN],
    ["negative", -5],
  ] as const) {
    await usageHistory.saveRequestUsage({
      provider: "p",
      model,
      tokens: { input: 1, output: 1 },
      success: true,
      latencyMs: 100,
      timestamp: new Date(Date.now() + model.length).toISOString(),
      firstEventMs,
    });
  }
  for (const row of rows()) assert.equal(row.first_event_ms, null, row.model);
});

test("selectionTimings rounds phase durations and reports a missing candidate build as null", () => {
  assert.deepEqual(selectionTimings(100, 160.6, 700.2), { candidates: 61, total: 600 });
  assert.deepEqual(selectionTimings(100, null, 105), { candidates: null, total: 5 });
});
