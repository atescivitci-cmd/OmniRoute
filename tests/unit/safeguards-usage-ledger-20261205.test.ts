/**
 * SAFEGUARDS_USAGE_LEDGER_V1. The native Claude server-safeguards relay returns before the normal
 * stream-complete block, so relayed turns reached call_logs (usage tee) but never usage_history,
 * per-key token or cost counters, or quota-share pools. recordSafeguardsRelayUsage makes the relay
 * call the same three recorders. These tests pin WHAT it calls and when; they cannot prove the
 * wiring inside handleChatCore, which is checked live (a new usage_history row after a real turn).
 */
import test from "node:test";
import assert from "node:assert/strict";

const { recordSafeguardsRelayUsage } =
  await import("../../open-sse/handlers/chatCore/safeguardsRelayUsage.ts");

const USAGE = { prompt_tokens: 170, completion_tokens: 30, cache_read_input_tokens: 50 };

function harness() {
  const calls: { stats: unknown[]; cost: unknown[]; share: unknown[] } = {
    stats: [],
    cost: [],
    share: [],
  };
  const recorders = {
    recordUsageStats: (u: unknown, c: unknown) => void calls.stats.push({ u, c }),
    recordCost: (a: unknown) => void calls.cost.push(a),
    scheduleQuotaShare: (a: unknown) => void calls.share.push(a),
  };
  const ctx = (over: Record<string, unknown> = {}) =>
    ({
      status: 200,
      provider: "claude",
      model: "claude-opus-5",
      startTime: Date.now() - 1500,
      connectionId: "conn-1",
      apiKeyInfo: { id: "key-1", name: "terminal-claude" },
      effectiveServiceTier: "standard",
      isCombo: true,
      comboStrategy: "auto",
      endpoint: "/v1/messages",
      cashClass: "metered",
      costProvider: "claude",
      calculateCost: async () => 0.01,
      recordCost: () => {},
      ...over,
    }) as never;
  return { calls, recorders: recorders as never, ctx };
}

test("a 200 relay with usage calls all three recorders with the stream-path context shape", () => {
  const { calls, recorders, ctx } = harness();
  recordSafeguardsRelayUsage(USAGE, ctx(), recorders);
  assert.equal(calls.stats.length, 1);
  assert.equal(calls.cost.length, 1);
  assert.equal(calls.share.length, 1);
  const s = calls.stats[0] as { u: unknown; c: Record<string, unknown> };
  assert.equal(s.u, USAGE);
  assert.equal(s.c.provider, "claude");
  assert.equal(s.c.model, "claude-opus-5");
  assert.equal(s.c.streamStatus, 200);
  assert.equal(s.c.connectionId, "conn-1");
  assert.equal(s.c.comboStrategy, "auto");
  assert.equal(s.c.endpoint, "/v1/messages");
  assert.equal(s.c.firstEventMs, null);
  const cost = calls.cost[0] as Record<string, unknown>;
  assert.equal(cost.apiKeyId, "key-1");
  assert.equal(cost.cashClass, "metered");
  assert.equal(cost.streamUsage, USAGE);
  const share = calls.share[0] as Record<string, unknown>;
  assert.equal(share.connectionId, "conn-1");
  assert.equal(share.streamStatus, 200);
});

test("ttft equals total latency, matching what stream rows already hold", () => {
  const { calls, recorders, ctx } = harness();
  const start = Date.now() - 2000;
  recordSafeguardsRelayUsage(USAGE, ctx({ startTime: start }), recorders);
  const c = (calls.stats[0] as { c: { ttft: number; startTime: number } }).c;
  assert.equal(c.startTime, start);
  assert.ok(c.ttft >= 2000 && c.ttft < 4000, `ttft ${c.ttft} should be about the latency`);
});

test("no usage records nothing (nothing is invented)", () => {
  for (const u of [undefined, null, "x", 0]) {
    const { calls, recorders, ctx } = harness();
    recordSafeguardsRelayUsage(u, ctx(), recorders);
    assert.equal(calls.stats.length + calls.cost.length + calls.share.length, 0);
  }
});

test("a non-200 relay records nothing", () => {
  for (const status of [204, 400, 429, 500, 529]) {
    const { calls, recorders, ctx } = harness();
    recordSafeguardsRelayUsage(USAGE, ctx({ status }), recorders);
    assert.equal(calls.stats.length + calls.cost.length + calls.share.length, 0, `status ${status}`);
  }
});

test("a throwing recorder never escapes to the relay finalizer", () => {
  const { ctx } = harness();
  const boom = () => {
    throw new Error("db down");
  };
  assert.doesNotThrow(() =>
    recordSafeguardsRelayUsage(
      USAGE,
      ctx(),
      { recordUsageStats: boom, recordCost: boom, scheduleQuotaShare: boom } as never
    )
  );
});

test("an api key is not required for the usage row; cost and share guard themselves", () => {
  const { calls, recorders, ctx } = harness();
  recordSafeguardsRelayUsage(USAGE, ctx({ apiKeyInfo: null }), recorders);
  assert.equal(calls.stats.length, 1);
  assert.equal((calls.cost[0] as { apiKeyId: unknown }).apiKeyId, undefined);
});
