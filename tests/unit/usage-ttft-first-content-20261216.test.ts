// USAGE_TTFT_FIRST_CONTENT (default off): usage_history.ttft_ms of a streamed row.
//
// Live (2026-12-14 to 2026-12-16) ttft_ms equalled latency_ms on every streamed success row: the
// stream completion callback passes no time to first token, and saveRequestUsage then stores the
// total latency in its place. With the flag on the streaming writer stores the time to the first
// content-bearing event when it is known, else the first upstream event, else NULL (unknown, never
// zero and never the total). Flag off: the row is exactly what it was.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omni-ttft-first-content-test-"));
process.env.DATA_DIR = testDataDir;

const coreDb = await import("../../src/lib/db/core.ts");
const { recordStreamingUsageStats } =
  await import("../../open-sse/handlers/chatCore/streamingUsageStats.ts");
const { isUsageTtftFirstContentEnabled } =
  await import("../../open-sse/handlers/chatCore/streamContentTiming.ts");

const FLAG = "USAGE_TTFT_FIRST_CONTENT";
const savedFlag = process.env[FLAG];

function ctx(model: string, overrides: Record<string, unknown> = {}) {
  return {
    provider: "ttft-prov",
    model,
    streamStatus: 200,
    startTime: Date.now() - 5000,
    // What the stream completion callback passes on a success today: nothing.
    ttft: undefined,
    streamErrorCode: null,
    connectionId: "conn-ttft",
    apiKeyInfo: { id: "key-ttft", name: "Key" },
    effectiveServiceTier: "standard",
    isCombo: false,
    comboStrategy: null,
    ...overrides,
  } as Parameters<typeof recordStreamingUsageStats>[1];
}

type Row = { latency_ms: number; ttft_ms: number | null; first_content_ms: number | null };

async function rowFor(model: string): Promise<Row> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const row = coreDb
      .getDbInstance()
      .prepare(
        "SELECT latency_ms, ttft_ms, first_content_ms FROM usage_history WHERE provider = 'ttft-prov' AND model = ?"
      )
      .get(model) as Row | undefined;
    if (row) return row;
    if (Date.now() > deadline) throw new Error(`no usage row for ${model}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const USAGE = { prompt_tokens: 20, completion_tokens: 9 };
const TIMING = { firstContentMs: 800, firstTextDeltaMs: 1400, endedWithoutContent: false };

before(async () => {
  await coreDb.ensureDbInitialized();
});
beforeEach(() => {
  delete process.env[FLAG];
});
afterEach(() => {
  if (savedFlag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = savedFlag;
});
after(() => {
  coreDb.resetDbInstance();
  try {
    fs.rmSync(testDataDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
});

test("the flag is off unless explicitly turned on", () => {
  assert.equal(isUsageTtftFirstContentEnabled({}), false);
  assert.equal(isUsageTtftFirstContentEnabled({ [FLAG]: "" }), false);
  assert.equal(isUsageTtftFirstContentEnabled({ [FLAG]: "0" }), false);
  assert.equal(isUsageTtftFirstContentEnabled({ [FLAG]: "false" }), false);
  for (const on of ["1", "true", "yes", "on", " ON "]) {
    assert.equal(isUsageTtftFirstContentEnabled({ [FLAG]: on }), true, on);
  }
});

test("flag off: ttft_ms is the total latency, exactly as today", async () => {
  recordStreamingUsageStats(USAGE, ctx("off-timed", { contentTiming: TIMING, firstEventMs: 300 }));
  const row = await rowFor("off-timed");
  assert.equal(row.ttft_ms, row.latency_ms, "the old behaviour: ttft_ms equals latency_ms");
  assert.ok(row.latency_ms >= 5000);
  assert.equal(row.first_content_ms, 800, "the first-content column is unchanged");
});

test("flag off: an explicit ttft from the caller is stored as before", async () => {
  recordStreamingUsageStats(USAGE, ctx("off-explicit", { ttft: 12 }));
  assert.equal((await rowFor("off-explicit")).ttft_ms, 12);
});

test("flag on: ttft_ms is the time to the first content-bearing event", async () => {
  process.env[FLAG] = "1";
  recordStreamingUsageStats(USAGE, ctx("on-content", { contentTiming: TIMING, firstEventMs: 300 }));
  const row = await rowFor("on-content");
  assert.equal(row.ttft_ms, 800);
  assert.ok(row.latency_ms >= 5000, "latency_ms is still the total");
});

test("flag on: first content time missing but content seen falls back to the first upstream event", async () => {
  process.env[FLAG] = "1";
  recordStreamingUsageStats(
    USAGE,
    ctx("on-event", {
      contentTiming: { firstContentMs: null, firstTextDeltaMs: null, endedWithoutContent: false },
      firstEventMs: 300,
    })
  );
  assert.equal((await rowFor("on-event")).ttft_ms, 300);
});

test("flag on: a stream that ended without content stores NULL, not the flattering first event", async () => {
  process.env[FLAG] = "1";
  recordStreamingUsageStats(
    USAGE,
    ctx("on-empty", {
      contentTiming: { firstContentMs: null, firstTextDeltaMs: null, endedWithoutContent: true },
      firstEventMs: 300,
    })
  );
  assert.equal((await rowFor("on-empty")).ttft_ms, null);
});

test("flag on: content seen is not known (no timer, or timing unknown) stores NULL, never the first event", async () => {
  process.env[FLAG] = "1";
  recordStreamingUsageStats(USAGE, ctx("on-notiming", { firstEventMs: 450 }));
  assert.equal((await rowFor("on-notiming")).ttft_ms, null);
  recordStreamingUsageStats(
    USAGE,
    ctx("on-unknown-timing", {
      contentTiming: { firstContentMs: null, firstTextDeltaMs: null, endedWithoutContent: null },
      firstEventMs: 300,
    })
  );
  assert.equal((await rowFor("on-unknown-timing")).ttft_ms, null);
});

test("flag on: nothing known stores NULL, never zero and never the total", async () => {
  process.env[FLAG] = "1";
  recordStreamingUsageStats(USAGE, ctx("on-unknown"));
  const row = await rowFor("on-unknown");
  assert.equal(row.ttft_ms, null);
  recordStreamingUsageStats(
    USAGE,
    ctx("on-unknown-null-event", {
      contentTiming: { firstContentMs: null, firstTextDeltaMs: null, endedWithoutContent: false },
      firstEventMs: null,
    })
  );
  assert.equal((await rowFor("on-unknown-null-event")).ttft_ms, null);
});

test("flag on: a first content of 0 ms is a real value, not unknown", async () => {
  process.env[FLAG] = "1";
  recordStreamingUsageStats(
    USAGE,
    ctx("on-zero", {
      contentTiming: { firstContentMs: 0, firstTextDeltaMs: 0, endedWithoutContent: false },
    })
  );
  assert.equal((await rowFor("on-zero")).ttft_ms, 0);
});

test("flag on: the safeguards relay path (explicit ttft = total) gets the same treatment", async () => {
  const { recordSafeguardsRelayUsage } =
    await import("../../open-sse/handlers/chatCore/safeguardsRelayUsage.ts");
  const relayCtx = (model: string, contentTiming?: Record<string, unknown>) => ({
    status: 200,
    provider: "ttft-prov",
    model,
    startTime: Date.now() - 5000,
    connectionId: "conn-ttft",
    apiKeyInfo: { id: "key-ttft", name: "Key" },
    effectiveServiceTier: "standard" as const,
    isCombo: false,
    comboStrategy: null,
    contentTiming,
    calculateCost: async () => 0,
    recordCost: () => undefined,
  });
  // Flag off: the relay stores its explicit total, as before.
  recordSafeguardsRelayUsage(USAGE, relayCtx("relay-off", TIMING) as never);
  const off = await rowFor("relay-off");
  assert.equal(off.ttft_ms, off.latency_ms);
  // Flag on: first content when known, NULL when the relay has no content timing.
  process.env[FLAG] = "1";
  recordSafeguardsRelayUsage(USAGE, relayCtx("relay-on", TIMING) as never);
  assert.equal((await rowFor("relay-on")).ttft_ms, 800);
  recordSafeguardsRelayUsage(USAGE, relayCtx("relay-on-untimed") as never);
  assert.equal((await rowFor("relay-on-untimed")).ttft_ms, null);
});
