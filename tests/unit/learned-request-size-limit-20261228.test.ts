/**
 * LEARNED_REQUEST_SIZE_LIMIT_V1: a target that refused a request for its size (413) is tried
 * after the others for the next request that is clearly too big for it. No provider is named.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Never open the real ~/.omniroute database: DATA_DIR is a throwaway temp dir BEFORE any import.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-learned-size-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "learned-size-test-secret";
delete process.env.ROUTING_LEARNED_SIZE_LIMIT;

const {
  LESSON_TTL_MS,
  demoteKnownTooSmall,
  forgetSizeRefusalIfServed,
  measureRequestSize,
  parseSizeRefusal,
  recordSizeRefusal,
  resetLearnedRequestSizeLimits,
} = await import("../../open-sse/services/combo/learnedRequestSizeLimit.ts");
const { resolveComboTargetPipeline } =
  await import("../../open-sse/services/combo/targetResolution.ts");
const { createRoutingAttemptGuard, markKnownNonDispatch } =
  await import("../../open-sse/services/combo/routingAttemptSafety.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");

test.beforeEach(() => {
  resetLearnedRequestSizeLimits();
  delete process.env.ROUTING_LEARNED_SIZE_LIMIT;
});
test.after(() => {
  resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

const refusal = (limit: number | string, requested: number | string) =>
  `[413]: Request too large for model \`m\` in organization \`org_X\` service tier \`on_demand\` ` +
  `on tokens per minute (TPM): Limit ${limit}, Requested ${requested}, please reduce your message size.`;
/** A body whose estimated input is close to `tokens`. */
const bodyOf = (tokens: number, extra: Record<string, unknown> = {}) => ({
  messages: [{ role: "user", content: "x".repeat(tokens * 4) }],
  ...extra,
});
const A = { modelStr: "alpha/small-plan", connectionId: "a-1" };
const B = { modelStr: "beta/roomy", connectionId: "b-1" };
/** Whether a request of this body tries A only after B. */
const movesBack = (body: unknown, target = A, now?: number) =>
  demoteKnownTooSmall([target, B], body, undefined, now).targets[0] === B;

test("the limit and the counted size are read from the refusal, commas included", () => {
  assert.deepEqual(parseSizeRefusal(refusal(8000, 39948)), { limit: 8000, requested: 39948 });
  assert.deepEqual(parseSizeRefusal(refusal("8,000", "12,442")), { limit: 8000, requested: 12442 });
  assert.equal(parseSizeRefusal("Request Entity Too Large"), null);
  assert.equal(parseSizeRefusal(refusal(8000, 500)), null, "not about this request's own size");
  assert.equal(parseSizeRefusal(undefined), null);
});

test("nothing learned: nothing moves", () => {
  assert.equal(movesBack(bodyOf(1_000_000)), false);
});

test("a named limit moves what is clearly above it and keeps what fits or nearly fits", () => {
  recordSizeRefusal(A, bodyOf(40_000), refusal(8000, 40_000));
  assert.equal(movesBack(bodyOf(3_000)), false);
  assert.equal(movesBack(bodyOf(7_900)), false);
  assert.equal(movesBack(bodyOf(9_500)), false, "inside the margin it is still tried");
  assert.equal(movesBack(bodyOf(12_000)), true);
});

test("our estimate can raise the named limit but never lower it", () => {
  // The upstream counted 40,000 where we estimated 10,000 (another script): the next request may
  // be plain English, so the limit stays at least the 8,000 it named.
  recordSizeRefusal(A, bodyOf(10_000), refusal(8000, 40_000));
  assert.equal(movesBack(bodyOf(3_000)), false);
  assert.equal(movesBack(bodyOf(10_100)), true, "bigger than the refused one");
  resetLearnedRequestSizeLimits();
  // It counted 10,000 where we estimated 20,000: its 8,000 is about 16,000 here.
  recordSizeRefusal(A, bodyOf(20_000), refusal(8000, 10_000));
  assert.equal(movesBack(bodyOf(12_000)), false);
});

test("a large requested output alone never makes a small request too big", () => {
  recordSizeRefusal(A, bodyOf(10_000, { max_tokens: 4_000 }), refusal(8000, 13_000));
  assert.equal(movesBack(bodyOf(1_000, { max_tokens: 32_000 })), false);
  // The output was what broke the limit: only a request at least as big all round moves.
  resetLearnedRequestSizeLimits();
  recordSizeRefusal(A, bodyOf(3_000, { max_tokens: 32_000 }), refusal(8000, 35_000));
  assert.equal(movesBack(bodyOf(3_100, { max_tokens: 32_000 })), true);
  assert.equal(movesBack(bodyOf(3_100, { max_tokens: 500 })), false);
  assert.equal(movesBack(bodyOf(3_100)), false, "a request that names no output is not compared");
  resetLearnedRequestSizeLimits();
  recordSizeRefusal(A, bodyOf(3_000), refusal(8000, 35_000));
  assert.equal(movesBack(bodyOf(3_100)), true);
  assert.equal(movesBack(bodyOf(3_100, { max_tokens: 500 })), false);
});

test("without numbers only a request at least as big as a refused one moves", () => {
  recordSizeRefusal(A, bodyOf(20_000), undefined);
  assert.equal(movesBack(bodyOf(19_000)), false);
  assert.equal(movesBack(bodyOf(20_000)), true);
  recordSizeRefusal(A, bodyOf(12_000), undefined);
  assert.equal(movesBack(bodyOf(13_000)), true, "a smaller refusal tightens it");
  recordSizeRefusal(A, bodyOf(50_000), undefined);
  assert.equal(movesBack(bodyOf(13_000)), true, "a larger one does not loosen it");
});

test("a refused picture says nothing about text", () => {
  const url = `data:image/png;base64,${"A".repeat(2_000_000)}`;
  const picture = {
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }],
  };
  recordSizeRefusal(A, picture, undefined);
  assert.equal(movesBack(bodyOf(20_000)), false);
  assert.equal(movesBack(picture), true);
});

test("a lesson belongs to one account and one model, and it expires", () => {
  recordSizeRefusal(A, bodyOf(40_000), refusal(8000, 40_000), { now: 1_000 });
  const big = bodyOf(40_000);
  assert.equal(movesBack(big, A, 2_000), true);
  assert.equal(movesBack(big, { ...A, connectionId: "a-2" }, 2_000), false);
  assert.equal(movesBack(big, { ...A, modelStr: "alpha/other" }, 2_000), false);
  assert.equal(movesBack(big, A, 1_000 + LESSON_TTL_MS), false);
});

test("a big request that was served ends the lesson, a small one does not", () => {
  recordSizeRefusal(A, bodyOf(40_000), refusal(8000, 40_000));
  forgetSizeRefusalIfServed(A, bodyOf(2_000));
  assert.equal(movesBack(bodyOf(40_000)), true);
  forgetSizeRefusalIfServed(A, bodyOf(30_000));
  assert.equal(movesBack(bodyOf(40_000)), false);
});

test("system text and tools are part of the size", () => {
  const plain = measureRequestSize(bodyOf(100)).input;
  assert.ok(measureRequestSize(bodyOf(100, { system: "s".repeat(4000) })).input > plain + 900);
  assert.ok(measureRequestSize(bodyOf(100, { tools: ["t".repeat(4000)] })).input > plain + 900);
});

test("targets are moved, never removed, and only among their own group", () => {
  const c = { modelStr: "gamma/x", connectionId: "c-1" };
  const d = { modelStr: "delta/y", connectionId: "d-1" };
  recordSizeRefusal(A, bodyOf(40_000), refusal(8000, 40_000));
  const group = (t: { modelStr: string }) => t === A || t === B;
  const { targets, tooSmall } = demoteKnownTooSmall([A, B, c, d], bodyOf(40_000), group);
  assert.deepEqual(targets, [B, A, c, d]);
  assert.deepEqual(tooSmall, [A]);
  assert.deepEqual(demoteKnownTooSmall([A], bodyOf(40_000)).targets, [A]);
});

test("off means off, for learning and for moving", () => {
  recordSizeRefusal(A, bodyOf(40_000), refusal(8000, 40_000));
  process.env.ROUTING_LEARNED_SIZE_LIMIT = "0";
  assert.equal(movesBack(bodyOf(40_000)), false);
  resetLearnedRequestSizeLimits();
  recordSizeRefusal(A, bodyOf(40_000), refusal(8000, 40_000));
  delete process.env.ROUTING_LEARNED_SIZE_LIMIT;
  assert.equal(movesBack(bodyOf(40_000)), false);
});

// ── through the routing guard and the whole target pipeline ─────────────────────────────
const models = {
  small: "openai/gpt-fixture",
  roomy: "github/roomy-fixture",
  claudeA: "claude/a-fixture",
  claudeB: "claude/b-fixture",
};
type Candidate = Record<string, unknown> & { modelStr: string };
/** The order a request is really tried in. Cheaper and faster first, by position in `list`. */
async function order(
  body: Record<string, unknown>,
  list: string[],
  events: string[] = [],
  over: Record<string, Record<string, unknown>> = {}
) {
  const result = await resolveComboTargetPipeline({
    body,
    combo: {
      id: "size",
      name: "size-auto",
      strategy: "auto",
      models: list,
      config: { explorationRate: 0 },
    },
    strategy: "auto",
    config: { explorationRate: 0 },
    settings: { promptCacheAffinityEnabled: false },
    allCombos: null,
    relayOptions: null,
    signal: null,
    apiKeyAllowedConnections: null,
    log: {
      info: (_tag: string, msg: unknown) => events.push(String(msg)),
      warn() {},
      error() {},
      debug() {},
    },
    resilienceSettings: {
      providerCooldown: { enabled: false },
      quotaPreflight: { enabled: false },
    },
    isModelAvailable: undefined,
    handleSingleModelWithTimeout: async () => new Response("{}"),
    buildAutoCandidates: async (targets: Array<{ modelStr: string; provider: string }>) =>
      targets.map((t): Candidate => ({
        ...t,
        model: t.modelStr.slice(t.modelStr.indexOf("/") + 1),
        quotaRemaining: 100,
        quotaTotal: 100,
        circuitBreakerState: "CLOSED",
        costPer1MTokens: 0.1 + 5 * list.indexOf(t.modelStr),
        p95LatencyMs: 50 + 800 * list.indexOf(t.modelStr),
        latencyStdDev: 10,
        errorRate: 0,
        ...over[t.modelStr],
      })),
  } as never);
  assert.ok(!("earlyResponse" in result), "expected an order");
  if ("earlyResponse" in result) return { ranked: [] as string[], sticky: null };
  return { ranked: result.orderedTargets.map((t) => t.modelStr), sticky: result.sticky };
}

async function refuse(modelStr: string, body: Record<string, unknown>, response?: Response) {
  const guard = createRoutingAttemptGuard({ body, limit: 3 });
  const dispatch = guard.wrap(
    (async () =>
      response ??
      Response.json(
        { error: { message: refusal(8000, 40_000), type: "tokens", code: "rate_limit_exceeded" } },
        { status: 413 }
      )) as never
  );
  const provider = modelStr.split("/")[0];
  return dispatch(body, modelStr, {
    kind: "model",
    modelStr,
    provider,
    connectionId: null,
  } as never);
}

test("a real 413 teaches the order: the next big request starts elsewhere, a small one does not", async () => {
  const list = [models.small, models.roomy];
  const big = bodyOf(40_000);
  assert.deepEqual((await order(big, list)).ranked, list, "baseline");
  assert.equal((await refuse(models.small, big)).status, 413);
  const events: string[] = [];
  assert.deepEqual((await order(big, list, events)).ranked, [models.roomy, models.small]);
  const line = events.find((e) => e.includes("request_size_demotion"));
  assert.deepEqual(JSON.parse(line ?? "{}").demoted, [models.small]);
  assert.deepEqual((await order(bodyOf(500), list)).ranked, list);
});

test("a signed history that may not move on still teaches the next request", async () => {
  const signed = {
    messages: [
      { role: "user", content: "x".repeat(160_000) },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "t", signature: "sig" },
          { type: "text", text: "ok" },
        ],
      },
      { role: "user", content: "go on" },
    ],
  };
  await refuse(models.small, signed);
  assert.equal((await order(signed, [models.small, models.roomy])).ranked[0], models.roomy);
});

test("a refusal made here, before any upstream saw the request, teaches nothing", async () => {
  const big = bodyOf(40_000);
  const local = Response.json({ error: { message: refusal(8000, 40_000) } }, { status: 413 });
  await refuse(models.small, big, markKnownNonDispatch(local));
  assert.equal((await order(big, [models.small, models.roomy])).ranked[0], models.small);
});

test("the only usable target is still tried, however small it is", async () => {
  recordSizeRefusal({ modelStr: models.small }, bodyOf(40_000), refusal(8000, 40_000));
  const { ranked } = await order(bodyOf(40_000), [models.small, models.roomy], [], {
    [models.roomy]: { quotaCutoffBlocked: true },
  });
  assert.ok(ranked.includes(models.small));
});

test("safeguards: a small Claude target stays ahead of every target that cannot carry them", async () => {
  const list = [models.small, models.roomy, models.claudeA, models.claudeB];
  const body = bodyOf(40_000, { safeguards: [{ type: "classifier" }] });
  const before = (await order(body, list)).ranked;
  assert.ok(before[0].startsWith("claude/") && before[1].startsWith("claude/"));
  recordSizeRefusal({ modelStr: before[0] }, body, refusal(8000, 40_000));
  const after = (await order(body, list)).ranked;
  assert.deepEqual(after, [before[1], before[0], ...before.slice(2)]);
});
