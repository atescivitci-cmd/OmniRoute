/**
 * LEARNED_REQUEST_SIZE_LIMIT_V1 through the real combo handler: what one request is refused for
 * decides where the next one starts, whatever sits between the two (max_tokens preparation,
 * context pins, stickiness, the same-provider lane).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Never open the real ~/.omniroute database: DATA_DIR is a throwaway temp dir BEFORE any import.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-learned-size-e2e-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "learned-size-e2e-secret";
delete process.env.ROUTING_LEARNED_SIZE_LIMIT;

const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { resetLearnedRequestSizeLimits, recordSizeRefusal, demoteKnownTooSmall } =
  await import("../../open-sse/services/combo/learnedRequestSizeLimit.ts");
const { createRoutingAttemptGuard } =
  await import("../../open-sse/services/combo/routingAttemptSafety.ts");
const { resolveComboTargetPipeline } =
  await import("../../open-sse/services/combo/targetResolution.ts");
const sticky = await import("../../open-sse/services/combo/sessionStickiness.ts");
const { contextPinSessionKey } = await import("../../open-sse/services/combo/contextPinKey.ts");
const { recordSessionModelUsage } = await import("../../src/lib/db/contextHandoffs.ts");
const { getDbInstance, resetDbInstance } = await import("../../src/lib/db/core.ts");

test.beforeEach(() => {
  resetLearnedRequestSizeLimits();
  sticky.clearAllStickyBindings();
  sticky.__setStickinessConnectionFetcherForTests(async () => null as never);
  sticky.__setStickinessHeadroomFetcherForTests(async () => null as never);
});
test.after(() => {
  resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

const noop = () => {};
const log = { info: noop, warn: noop, debug: noop, error: noop };
const tooLarge = (numbers: string) =>
  Response.json(
    { error: { message: `Request too large for model on tokens per minute (TPM): ${numbers}` } },
    { status: 413 }
  );
const served = () =>
  Response.json({ choices: [{ message: { role: "assistant", content: "served" } }] });
const bodyOf = (tokens: number, extra: Record<string, unknown> = {}) => ({
  model: "x",
  messages: [{ role: "user", content: "x".repeat(tokens * 4) }],
  ...extra,
});

let seq = 0;
/** Send `body` through an auto combo; `answer` decides per model. Returns the models tried. */
async function send(
  models: string[],
  body: Record<string, unknown>,
  answer: (model: string) => Response,
  over: { combo?: Record<string, unknown>; sessionId?: string } = {}
) {
  const calls: string[] = [];
  const combo = {
    name: `size-e2e-${seq++}`,
    strategy: "auto",
    models: models.map((model) => ({ model })),
    config: { maxRetries: 0, retryDelayMs: 0, explorationRate: 0 },
    ...over.combo,
  };
  const res = await handleComboChat({
    body,
    combo,
    allCombos: [combo],
    handleSingleModel: async (_b: Record<string, unknown>, m: string) => {
      calls.push(m);
      return answer(m);
    },
    isModelAvailable: async () => true,
    log,
    settings: { modelLockout: { enabled: false }, promptCacheAffinityEnabled: false },
    relayOptions: { sessionId: over.sessionId ?? `size-e2e-session-${seq}` },
  } as never);
  return { status: res.status, calls };
}

test("the same request goes elsewhere the second time, with or without numbers or max_tokens", async () => {
  for (const numbers of ["", "Limit 8000, Requested 40000"]) {
    for (const extra of [{}, { max_tokens: 8000 }]) {
      resetLearnedRequestSizeLimits();
      const models = ["openai/gpt-5.5", "gemini/gemini-3-flash-preview"];
      const body = bodyOf(40_000, extra);
      const lead = (await send(models, body, served)).calls[0];
      const refuseLead = (m: string) => (m === lead ? tooLarge(numbers) : served());
      const first = await send(models, body, refuseLead);
      assert.deepEqual([first.status, first.calls.length, first.calls[0]], [200, 2, lead]);
      const second = await send(models, body, refuseLead);
      assert.equal(second.status, 200);
      assert.equal(second.calls.length, 1, `${numbers || "no numbers"} ${JSON.stringify(extra)}`);
      assert.notEqual(second.calls[0], lead);
    }
  }
});

// Pin tests: the pinned model is the one the ranking would NOT choose, so being tried first can
// only come from the pin.
const seedPinConnections = () => {
  for (const provider of ["openai", "gemini", "claude"])
    getDbInstance()
      .prepare(
        `INSERT OR IGNORE INTO provider_connections (id,provider,auth_type,name,is_active,test_status,created_at,updated_at) VALUES ('size-${provider}','${provider}','api_key','fixture',1,'active',datetime('now'),datetime('now'))`
      )
      .run();
};
seedPinConnections();
const PAIR = ["openai/gpt-5.5", "gemini/gemini-3-flash-preview"];
async function pinPair() {
  const lead = (await send(PAIR, bodyOf(500), served)).calls[0];
  return { lead, pinned: PAIR.find((m) => m !== lead)! };
}
/** One turn of a conversation pinned to `pinned`, which refuses anything big. */
async function pinnedTurn(
  pinned: string,
  body: Record<string, unknown>,
  { strategy = "auto", models = PAIR, big = true } = {}
) {
  const name = `size-pin-${seq}`;
  const sessionId = `size-pin-session-${seq}`;
  const key = contextPinSessionKey(sessionId, body)!;
  recordSessionModelUsage(key, name, pinned, pinned.split("/")[0]);
  return send(
    models,
    body,
    (m) => (big && m === pinned ? tooLarge("Limit 8000, Requested 40000") : served()),
    { combo: { name, strategy, context_cache_protection: true }, sessionId }
  );
}

test("a pinned conversation that outgrew its model starts elsewhere once that is known", async () => {
  const { lead, pinned } = await pinPair();
  const big = bodyOf(40_000);
  assert.deepEqual(await pinnedTurn(pinned, big), { status: 413, calls: [pinned] });
  // The pin named no account, so the ranking may still try this one once; after that it knows.
  const second = await pinnedTurn(pinned, big);
  assert.deepEqual([second.status, second.calls.at(-1)], [200, lead]);
  assert.deepEqual(await pinnedTurn(pinned, big), { status: 200, calls: [lead] });
  const small = await pinnedTurn(pinned, bodyOf(500), { big: false });
  assert.deepEqual(small, { status: 200, calls: [pinned] }, "a small turn keeps its pin");
});

test("a pin stays when the provider holds the conversation, or outside auto", async () => {
  const { lead, pinned } = await pinPair();
  const big = bodyOf(40_000);
  // Known on every account, so a dropped pin would start elsewhere.
  for (const connectionId of [null, "size-openai", "size-gemini"])
    recordSizeRefusal({ modelStr: pinned, connectionId }, big, "");
  assert.deepEqual((await pinnedTurn(pinned, big)).calls, [lead], "in auto the pin is dropped");
  const held = { ...big, previous_response_id: "resp_fixture" };
  assert.deepEqual((await pinnedTurn(pinned, held)).calls, [pinned]);
  const listed = { strategy: "priority", models: [lead, pinned], big: false };
  assert.deepEqual((await pinnedTurn(pinned, big, listed)).calls, [pinned]);
});

test("a safeguards turn that outgrew its pinned Claude model stays on Claude", async () => {
  const models = ["openai/gpt-5.5", "claude/claude-opus-4-8", "claude/claude-sonnet-5"];
  const body = bodyOf(40_000, { safeguards: [{ type: "classifier" }] });
  const pinned = models[1];
  recordSizeRefusal({ modelStr: pinned }, body, "");
  const { status, calls } = await pinnedTurn(pinned, body, { models });
  assert.equal(status, 200);
  assert.ok(
    calls.every((m) => m.startsWith("claude/")),
    calls.join(",")
  );
});

test("a too large request that nothing can take still says so", async () => {
  const { pinned } = await pinPair();
  for (let turn = 0; turn < 2; turn++)
    assert.equal((await pinnedTurn(pinned, bodyOf(40_000), { models: [pinned] })).status, 413);
});

test("the guard learns per account, reads the numbers, and forgets when a big request is served", async () => {
  const target = { modelStr: "alpha/m", connectionId: "one" };
  const other = { modelStr: "beta/m", connectionId: "two" };
  const attempt = async (tokens: number, response: Response) => {
    const body = bodyOf(tokens);
    const guard = createRoutingAttemptGuard({ body, limit: 3 });
    const run = guard.wrap((async () => response) as never);
    await run(body, target.modelStr, { kind: "model", provider: "alpha", ...target } as never);
  };
  const movesBack = (tokens: number, connectionId = "one") =>
    demoteKnownTooSmall([{ ...target, connectionId }, other], bodyOf(tokens)).targets[0] === other;
  await attempt(40_000, tooLarge("Limit 8000, Requested 40000"));
  assert.equal(movesBack(12_000), true, "only the named limit can tell");
  assert.equal(movesBack(40_000, "elsewhere"), false);
  await attempt(20_000, served());
  assert.equal(movesBack(40_000), false);
});

const pipeline = (strategy: string, body: Record<string, unknown>) =>
  resolveComboTargetPipeline({
    body,
    combo: {
      id: "s",
      name: "s",
      strategy,
      models: [
        { model: "openai/small", connectionId: "small-conn" },
        { model: "openai/roomy", connectionId: "roomy-conn" },
      ],
      config: { explorationRate: 0 },
    },
    strategy,
    config: { explorationRate: 0 },
    settings: { promptCacheAffinityEnabled: false },
    allCombos: null,
    relayOptions: null,
    signal: null,
    apiKeyAllowedConnections: null,
    log,
    resilienceSettings: {
      providerCooldown: { enabled: false },
      quotaPreflight: { enabled: false },
    },
    handleSingleModelWithTimeout: async () => served(),
    buildAutoCandidates: async (targets: Array<Record<string, unknown> & { modelStr: string }>) =>
      targets.map((t, i) => ({
        ...t,
        model: t.modelStr.split("/")[1],
        quotaRemaining: 100,
        quotaTotal: 100,
        circuitBreakerState: "CLOSED",
        costPer1MTokens: 1 + i,
        p95LatencyMs: 100,
        latencyStdDev: 10,
        errorRate: 0,
      })),
  } as never).then((result) => {
    assert.ok("orderedTargets" in result);
    return result as Extract<typeof result, { orderedTargets: unknown }>;
  });
const SMALL = { modelStr: "openai/small", connectionId: "small-conn" };

test("stickiness cannot bring a too small target back to the front", async () => {
  const body = bodyOf(40_000);
  const hash = (await pipeline("auto", body)).sticky.messageHash;
  assert.ok(hash);
  sticky.recordStickyBinding(hash, "small-conn");
  const stuck = await pipeline("auto", body);
  assert.equal(stuck.sticky.stuck, true);
  assert.equal(stuck.orderedTargets[0].modelStr, SMALL.modelStr, "baseline: the binding leads");
  recordSizeRefusal(SMALL, body, undefined);
  const after = await pipeline("auto", body);
  assert.equal(after.orderedTargets[0].modelStr, "openai/roomy");
  assert.equal(after.leadBeforeSizeDemotion?.modelStr, SMALL.modelStr);
});

test("an order the operator wrote down is left alone", async () => {
  const body = bodyOf(40_000);
  recordSizeRefusal(SMALL, body, undefined);
  assert.equal((await pipeline("priority", body)).orderedTargets[0].modelStr, SMALL.modelStr);
});

test("the same-provider lane stays the lead's own", async () => {
  // No explicit session: a terminal combo may only use the lead's provider.
  const body = bodyOf(40_000);
  const combo = { same_terminal_continuity: true, universalHandoff: { enabled: true } };
  const over = { combo, sessionId: "input:sha256:fixture" };
  const lead = (await send(PAIR, body, served, over)).calls[0];
  for (const connectionId of [null, "size-openai", "size-gemini"])
    recordSizeRefusal({ modelStr: lead, connectionId }, body, "");
  assert.deepEqual((await send(PAIR, body, served, over)).calls, [lead]);
});
