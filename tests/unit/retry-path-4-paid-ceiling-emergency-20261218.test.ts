/**
 * Retry-path test 4 (2026-12-18): total dispatch ceiling and the emergency budget fallback.
 *
 * (a) Every provider dispatch of one request, whether a retry, a set retry, a fallback target,
 *     a stall replay or a second combo call under the same guard, draws on ONE attempt budget
 *     (MAX_GLOBAL_ATTEMPTS = 30). The budget does not know which targets cost money, so there is
 *     no separate paid-dispatch ceiling. Characterization tests assert today's numbers; the
 *     `todo` tests assert the desired separate ceiling.
 * (b) The emergency fallback (open-sse/services/emergencyFallback.ts, called from
 *     src/sse/handlers/chat.ts) keys off HTTP 402 and a keyword list that includes the bare phrase
 *     "quota exceeded". Characterization tests assert today's decision per status/body; the
 *     DESIRED tests assert, behind ROUTING_EMERGENCY_FALLBACK_STRICT (closed 12-20), that a 429
 *     rate/quota-window message and 200/5xx bodies must not redirect.
 * (c) Where the fallback model id comes from is read from the module and asserted.
 *
 * No network, no provider, no Ollama: fake dispatch functions only. DATA_DIR points at a temp
 * directory (and tests/_setup/isolateDataDir.ts isolates the data dir), never ~/.omniroute.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const originalDataDir = process.env.DATA_DIR;
const originalFetch = globalThis.fetch;
const originalEmergencyEnv = process.env.OMNIROUTE_EMERGENCY_FALLBACK;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "retry-path-4-"));
process.env.DATA_DIR = dataDir;
let networkAttempts = 0;
globalThis.fetch = async () => {
  networkAttempts++;
  throw new Error("fixture_network_forbidden");
};

const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { parseModel } = await import("../../open-sse/services/model.ts");
const comboPredicates = await import("../../open-sse/services/combo/comboPredicates.ts");
const { MAX_GLOBAL_ATTEMPTS } = comboPredicates;
const {
  createRoutingAttemptGuard,
  isRoutingTerminal,
  isKnownNonDispatch,
  markStallReplayCandidate,
} = await import("../../open-sse/services/combo/routingAttemptSafety.ts");
const { MAX_STALL_FAILOVERS_PER_REQUEST } =
  await import("../../open-sse/services/combo/stallFailover.ts");
const { createUpstreamStalledResponse } =
  await import("../../open-sse/handlers/chatCore/upstreamStall.ts");
const emergency = await import("../../open-sse/services/emergencyFallback.ts");
const { EMERGENCY_FALLBACK_CONFIG, shouldUseFallback, isFallbackDecision } = emergency;
const { resetAllCircuitBreakers, getCircuitBreaker } =
  await import("../../src/shared/utils/circuitBreaker.ts");
const { clearCooldownState, isProviderInCooldown } =
  await import("../../open-sse/services/providerCooldownTracker.ts");
const { clearAllModelLockouts, isModelLocked } =
  await import("../../open-sse/services/accountFallback.ts");
const dbCore = await import("../../src/lib/db/core.ts");

const log = { info() {}, warn() {}, error() {}, debug() {} };
const failure = (status: number, code = "upstream_unavailable") =>
  Response.json({ error: { type: "upstream_error", message: "fixture", code } }, { status });

let seq = 0;
function comboOptions(
  models: string[],
  handleSingleModel: (body: unknown, model: string, target?: unknown) => Promise<Response>,
  config: Record<string, unknown> = {}
) {
  return {
    body: { stream: false, messages: [{ role: "user", content: "fixture" }] },
    combo: {
      name: `retry-path-4-${seq++}`,
      strategy: "priority",
      models: models.map((model) => ({ model })),
      config: {
        maxRetries: 0,
        maxSetRetries: 0,
        retryDelayMs: 0,
        fallbackDelayMs: 0,
        disableSessionStickiness: true,
        reasoningTokenBufferEnabled: false,
        ...config,
      },
    },
    handleSingleModel,
    isModelAvailable: async () => true,
    log,
    settings: {},
  };
}
// Real provider ids. The combo resolves the part before the slash with parseModel, and after a
// provider fails (503) its remaining targets are skipped within the request (observed: 40 openai
// targets give 1 dispatch). So a budget can only be spent across DISTINCT providers, or by retrying
// the same target. These 18 are per-token API providers; I did not read their cost class from
// config, so "paid" below means "a real provider id that bills per token in production".
const REAL_API_PROVIDERS = [
  "openai",
  "anthropic",
  "gemini",
  "groq",
  "mistral",
  "deepseek",
  "xai",
  "cohere",
  "together",
  "fireworks",
  "openrouter",
  "perplexity",
  "cerebras",
  "sambanova",
  "glm",
  "qwen",
  "kimi",
  "minimax",
];
const realTargets = (n: number, offset = 0) =>
  Array.from({ length: n }, (_, i) => `${REAL_API_PROVIDERS[offset + i]}/m${offset + i}`);
// 40 distinct model names on ONE provider, for the fusion fan-out test only.
const syntheticModels = (n: number, provider = "openai") =>
  Array.from({ length: n }, (_, i) => `${provider}/gpt-x${i}`);

/** Strip block and line comments so a text check cannot be satisfied by a comment. */
const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");

/** Run a real combo whose every dispatch fails with `status`; returns calls per model. */
async function runAllFailing(models: string[], config: Record<string, unknown>, status = 503) {
  const calls: string[] = [];
  const counted = async (_b: unknown, model: string) => {
    calls.push(model);
    return failure(status);
  };
  const response = await handleComboChat(comboOptions(models, counted, config) as never);
  const text = await response.text();
  return { calls, response, text };
}

test.beforeEach(() => {
  resetAllCircuitBreakers();
  clearCooldownState();
  clearAllModelLockouts();
  networkAttempts = 0;
  delete process.env.OMNIROUTE_EMERGENCY_FALLBACK;
  emergency.resetEmergencyFallbackEnvCache();
});
test.afterEach(() => {
  assert.equal(networkAttempts, 0, "no real network permitted");
});
test.after(async () => {
  await new Promise((r) => setTimeout(r, 100));
  dbCore.resetDbInstance?.();
  globalThis.fetch = originalFetch;
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  if (originalEmergencyEnv === undefined) delete process.env.OMNIROUTE_EMERGENCY_FALLBACK;
  else process.env.OMNIROUTE_EMERGENCY_FALLBACK = originalEmergencyEnv;
  emergency.resetEmergencyFallbackEnvCache();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// ── (a) total dispatch ceiling ──────────────────────────────────────────────────────────────

test("(a) the real ceiling constant is 30 attempts", () => {
  assert.equal(MAX_GLOBAL_ATTEMPTS, 30);
});

test("(a) the provider ids used here resolve to themselves (same parser the combo uses)", () => {
  for (const id of [...REAL_API_PROVIDERS, "ollama-local", "nvidia"]) {
    assert.equal(parseModel(`${id}/m0`).provider, id, id);
  }
});

test("(a) after one provider fails, the rest of that provider's targets are skipped: 40 openai targets, 1 dispatch", async () => {
  const { calls } = await runAllFailing(syntheticModels(40), {});
  assert.equal(calls.length, 1);
});

test("(a) 18 distinct real providers, no retries: one dispatch each (18), below the ceiling", async () => {
  const { calls, response } = await runAllFailing(realTargets(18), {});
  assert.equal(calls.length, 18);
  assert.equal(response.status, 503);
});

test("(a) 18 real providers x (maxRetries 2 + 1) = 54 would-be dispatches: exactly 30 are sent, then a 503 retry-limit stop", async () => {
  const { calls, response, text } = await runAllFailing(realTargets(18), { maxRetries: 2 });
  assert.equal(calls.length, MAX_GLOBAL_ATTEMPTS);
  assert.equal(response.status, 503);
  assert.match(text, /Maximum combo retry limit reached/);
  // Providers 0..9 each took 3 dispatches; the rest never ran.
  assert.deepEqual(
    [...new Set(calls)],
    realTargets(10),
    "the budget is spent front to back on the first targets"
  );
});

test("(a) the ceiling is a TOTAL: retries on target 1 starve the later targets, it is not per target", async () => {
  const [first, second] = realTargets(2);
  const { calls } = await runAllFailing([first, second], { maxRetries: 40 });
  assert.equal(calls.length, MAX_GLOBAL_ATTEMPTS, "total, not per-target and not 2 x 41");
  const n1 = calls.filter((m) => m === first).length;
  const n2 = calls.filter((m) => m === second).length;
  assert.equal(n1 + n2, MAX_GLOBAL_ATTEMPTS);
  assert.ok(n1 > 1, "target 1 consumed retries from the shared budget");
});

test("(a) retries x set retries x targets multiply, but only up to the single 30 ceiling", async () => {
  // 3 providers x (2 retries + 1) x (2 set retries + 1) = 27 dispatches, below the ceiling.
  const under = await runAllFailing(realTargets(3), { maxRetries: 2, maxSetRetries: 2 });
  assert.equal(under.calls.length, 27);
  // 10 providers x 6 x 6 would be 360; the ceiling cuts it to 30.
  const over = await runAllFailing(realTargets(10), { maxRetries: 5, maxSetRetries: 5 });
  assert.equal(over.calls.length, MAX_GLOBAL_ATTEMPTS);
  assert.equal(over.response.status, 503);
});

test("(a) the budget does not look at the provider: a real local, a real free-tier and a real paid provider each hit the same 30", async () => {
  for (const target of ["ollama-local/m0", "nvidia/m0", "openai/m0"]) {
    const { calls } = await runAllFailing([target], { maxRetries: 40 });
    assert.equal(calls.length, MAX_GLOBAL_ATTEMPTS, target);
    assert.ok(calls.every((m) => m === target));
  }
});

test("(a) a second combo call under the same guard (the global-fallback shape) shares the 30, it does not get a fresh 30", async () => {
  const guard = createRoutingAttemptGuard({
    body: { stream: false, messages: [{ role: "user", content: "fixture" }] },
    limit: MAX_GLOBAL_ATTEMPTS,
  });
  const calls: string[] = [];
  const dispatch = guard.wrap(async (_b: unknown, model: string) => {
    calls.push(model);
    return failure(503);
  });
  const first = await handleComboChat(
    comboOptions(realTargets(10), dispatch, { maxRetries: 1 }) as never
  );
  await first.text();
  assert.equal(calls.length, 20, "10 providers x 2");
  const second = await handleComboChat(
    comboOptions(realTargets(10, 8), dispatch, { maxRetries: 1 }) as never
  );
  await second.text();
  assert.equal(calls.length, MAX_GLOBAL_ATTEMPTS, "20 + 10, not 20 + 20");
  assert.equal(guard.attempts(), MAX_GLOBAL_ATTEMPTS);
});

test("(a) the guard the combo creates for itself carries limit MAX_GLOBAL_ATTEMPTS, independent of the in-loop counter", async () => {
  // No pre-built guard: handleComboChat creates its own (combo.ts, createRoutingAttemptGuard with
  // limit MAX_GLOBAL_ATTEMPTS). The fusion strategy fans out to the whole panel through that guard
  // and does not use the priority loop's globalAttempts counter, so a wrong guard limit shows up
  // here as a different dispatch count (30 is the only value that passes).
  const calls: string[] = [];
  const options = comboOptions(
    syntheticModels(40),
    async (_b: unknown, model: string) => {
      calls.push(model);
      return failure(503);
    },
    {}
  );
  options.combo.strategy = "fusion";
  const response = await handleComboChat(options as never);
  await response.text();
  assert.equal(calls.length, MAX_GLOBAL_ATTEMPTS);
});

// Stall failover: the audit says it accepts a duplicate paid generation by design, cap 1,
// plain client tools only. Driven through the real guard with the real stall response type.
const TOOL_BODY = {
  model: "combo",
  tools: [{ name: "read_file", input_schema: {} }],
  messages: [{ role: "user", content: "fixture" }],
};
async function withStallFlags<T>(fn: () => Promise<T>): Promise<T> {
  const saved = [process.env.ROUTING_STALL_FAILOVER, process.env.ROUTING_STALL_DEADLINE_MS];
  process.env.ROUTING_STALL_FAILOVER = "1";
  process.env.ROUTING_STALL_DEADLINE_MS = "120000";
  try {
    return await fn();
  } finally {
    if (saved[0] === undefined) delete process.env.ROUTING_STALL_FAILOVER;
    else process.env.ROUTING_STALL_FAILOVER = saved[0];
    if (saved[1] === undefined) delete process.env.ROUTING_STALL_DEADLINE_MS;
    else process.env.ROUTING_STALL_DEADLINE_MS = saved[1];
  }
}
const stalled = () => markStallReplayCandidate(createUpstreamStalledResponse("stalled"));

test("(a) stall failover cap is 1: a stalled attempt is replayed once (two paid dispatches), a second stall stops", async () => {
  assert.equal(MAX_STALL_FAILOVERS_PER_REQUEST, 1);
  await withStallFlags(async () => {
    const guard = createRoutingAttemptGuard({ body: TOOL_BODY, limit: MAX_GLOBAL_ATTEMPTS });
    let dispatched = 0;
    const wrapped = guard.wrap(async () => {
      dispatched++;
      return stalled();
    });
    const first = await wrapped(TOOL_BODY, "prov/a", {} as never);
    assert.equal(isRoutingTerminal(first), false, "first stall may move on to another target");
    const second = await wrapped(TOOL_BODY, "prov/b", {} as never);
    assert.equal(isRoutingTerminal(second), true, "second stall is terminal");
    const third = await wrapped(TOOL_BODY, "prov/c", {} as never);
    assert.equal(isRoutingTerminal(third), true);
    assert.equal(dispatched, 2, "the stalled first generation plus one replay; nothing more");
    assert.equal(guard.attempts(), 2);
  });
});

test("(a) a stall replay consumes the same shared budget (it is not an extra allowance)", async () => {
  await withStallFlags(async () => {
    const guard = createRoutingAttemptGuard({ body: TOOL_BODY, limit: 2 });
    let dispatched = 0;
    const wrapped = guard.wrap(async () => {
      dispatched++;
      return dispatched === 1 ? stalled() : failure(429, "rate_limited");
    });
    const first = await wrapped(TOOL_BODY, "prov/a", {} as never);
    assert.equal(isRoutingTerminal(first), false);
    const second = await wrapped(TOOL_BODY, "prov/b", {} as never);
    assert.equal(second.status, 429);
    const third = await wrapped(TOOL_BODY, "prov/c", {} as never);
    assert.equal(third.status, 503);
    assert.match(await third.text(), /routing_attempt_limit/);
    assert.equal(dispatched, 2, "limit 2 holds across stall replay plus ordinary failover");
  });
});

test("(a) stall failover is refused for provider-executed tools (only plain client tools may duplicate a generation)", async () => {
  await withStallFlags(async () => {
    const body = { ...TOOL_BODY, tools: [{ type: "web_search_20250305", name: "web_search" }] };
    const guard = createRoutingAttemptGuard({ body, limit: MAX_GLOBAL_ATTEMPTS });
    const result = await guard.wrap(async () => stalled())(body, "prov/a", {} as never);
    assert.equal(isRoutingTerminal(result), true);
  });
});

test("(a) comboPredicates exports no paid/cost/spend-named constant (name-based inspection only; proves nothing about other modules)", () => {
  const names = Object.keys(comboPredicates).filter((k) => /PAID|SPEND|CASH|COST/.test(k));
  assert.deepEqual(names, [], "no paid/cost ceiling constant is exported from comboPredicates");
});

// node:test does NOT flag a todo whose body starts passing: it still reports "todo", never "pass".
// A human must rerun the todo bodies (for example by removing the `todo` option locally) to learn
// that a gap has closed. Keep this in mind for every `{ todo: ... }` below.
// Gap closed behind ROUTING_PAID_DISPATCH_CEILING (default off; value = max dispatches to a target
// that is not provably free, request-wide). Flag unset keeps the 30 above (characterized earlier).
async function withPaidCeiling<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.ROUTING_PAID_DISPATCH_CEILING;
  if (value === undefined) delete process.env.ROUTING_PAID_DISPATCH_CEILING;
  else process.env.ROUTING_PAID_DISPATCH_CEILING = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.ROUTING_PAID_DISPATCH_CEILING;
    else process.env.ROUTING_PAID_DISPATCH_CEILING = saved;
  }
}

test("(a) DESIRED: 18 failing real per-token providers with retries stop before 30 provider dispatches (ROUTING_PAID_DISPATCH_CEILING=12)", async () => {
  await withPaidCeiling("12", async () => {
    const { calls, response, text } = await runAllFailing(realTargets(18), { maxRetries: 2 });
    assert.ok(
      calls.every((m) => REAL_API_PROVIDERS.includes(m.split("/")[0])),
      "real provider ids"
    );
    assert.equal(calls.length, 12, `dispatched ${calls.length}`);
    assert.ok(calls.length < MAX_GLOBAL_ATTEMPTS);
    assert.equal(response.ok, false, "every target failed, so the request fails");
    assert.ok(response.status >= 400, String(response.status));
    assert.ok(text.length > 0);
  });
});

test("(a) the paid ceiling is generic: the same number for any provider id, not per model", async () => {
  await withPaidCeiling("5", async () => {
    for (const target of ["openai/m0", "anthropic/m0", "nvidia/m0"]) {
      const { calls } = await runAllFailing([target], { maxRetries: 40 });
      assert.equal(calls.length, 5, target);
    }
  });
});

test("(a) the paid ceiling holds across a second combo call under the same guard", async () => {
  await withPaidCeiling("12", async () => {
    const guard = createRoutingAttemptGuard({
      body: { stream: false, messages: [{ role: "user", content: "fixture" }] },
      limit: MAX_GLOBAL_ATTEMPTS,
    });
    const calls: string[] = [];
    const dispatch = guard.wrap(async (_b: unknown, model: string) => {
      calls.push(model);
      return failure(503);
    });
    await (
      await handleComboChat(comboOptions(realTargets(10), dispatch, { maxRetries: 1 }) as never)
    ).text();
    await (
      await handleComboChat(comboOptions(realTargets(10, 8), dispatch, { maxRetries: 1 }) as never)
    ).text();
    assert.equal(calls.length, 12);
  });
});

// ── ceiling changes requested by the challenger (12-20): refuse only PAID attempts, and
//    recognize a free provider when the guard is not told the connection ─────────────────────

const OK_BODY = {
  id: "chatcmpl-fixture",
  object: "chat.completion",
  choices: [
    { index: 0, message: { role: "assistant", content: "fixture ok" }, finish_reason: "stop" },
  ],
  usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
};
let freeSeq = 0;
/** Insert one provider connection row; returns its id. */
function insertConnection(provider: string, cashClass: string | null, active = 1): string {
  const id = `gap-conn-${freeSeq++}`;
  dbCore
    .getDbInstance()
    .prepare(
      "INSERT INTO provider_connections(id,provider,auth_type,is_active,provider_specific_data,created_at,updated_at) VALUES(?,?,?,?,?,?,?)"
    )
    .run(id, provider, "apikey", active, JSON.stringify(cashClass ? { cashClass } : {}), "t", "t");
  return id;
}

test("(a) PROBLEM A: a tripped ceiling refuses only PAID attempts; a provably free target after the trip still runs ([paid, paid, paid, free], N=2)", async () => {
  insertConnection("zzfree", "free");
  await withPaidCeiling("2", async () => {
    const calls: string[] = [];
    const handler = async (_b: unknown, model: string) => {
      calls.push(model);
      return model.startsWith("zzfree/") ? Response.json(OK_BODY) : failure(503);
    };
    const response = await handleComboChat(
      comboOptions(["openai/m0", "anthropic/m1", "groq/m2", "zzfree/m3"], handler, {}) as never
    );
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(calls, ["openai/m0", "anthropic/m1", "zzfree/m3"]);
  });
});

test("(a) PROBLEM A at the guard: the refusal is not terminal, the guard stays open, a free attempt after it is dispatched", async () => {
  const freeId = insertConnection("zzfree", "free");
  await withPaidCeiling("1", async () => {
    const guard = createRoutingAttemptGuard({
      body: { stream: false, messages: [{ role: "user", content: "fixture" }] },
      limit: MAX_GLOBAL_ATTEMPTS,
    });
    const calls: string[] = [];
    const wrapped = guard.wrap(async (_b: unknown, model: string) => {
      calls.push(model);
      return failure(503);
    });
    const paid = { provider: "openai", connectionId: "nope" } as never;
    await wrapped({}, "openai/a", paid);
    const refused = await wrapped({}, "openai/b", paid);
    assert.equal(isRoutingTerminal(refused), false, "refusal must not end the request");
    assert.equal(guard.terminal(), null, "guard still open");
    assert.deepEqual(calls, ["openai/a"], "the refused paid attempt was not dispatched");
    await wrapped({}, "zzfree/c", { provider: "zzfree", connectionId: freeId } as never);
    assert.deepEqual(calls, ["openai/a", "zzfree/c"]);
    assert.equal(guard.attempts(), 2, "a refusal does not consume an attempt");
  });
});

test("(a) PROBLEM A: when only paid targets remain after the trip, the request ends as a failure without dispatching more", async () => {
  await withPaidCeiling("2", async () => {
    const { calls, response } = await runAllFailing(
      ["openai/m0", "anthropic/m1", "groq/m2", "mistral/m3"],
      {}
    );
    assert.equal(calls.length, 2);
    assert.equal(response.ok, false);
  });
});

test("(a) PROBLEM B: a priority combo passes no connection id; a provider whose every ACTIVE connection is free-class does not spend the ceiling", async () => {
  insertConnection("zzfree", "free");
  insertConnection("zzfree", "local");
  insertConnection("zzfree", "metered", 0); // inactive: never selected, must be ignored
  await withPaidCeiling("3", async () => {
    // 1 target retried 20 times = 21 dispatches, far past N=3, all to a free provider.
    const { calls } = await runAllFailing(["zzfree/m0"], { maxRetries: 20 });
    assert.equal(calls.length, 21);
  });
});

test("(a) PROBLEM B: provider-level classification (no connection id): all active free-class = not paid; one metered/unlabelled/none/no active connection = paid", async () => {
  const { attemptCountsAsPaid } =
    await import("../../open-sse/services/combo/paidDispatchCeiling.ts");
  insertConnection("zzp-allfree", "free");
  insertConnection("zzp-allfree", "subscription");
  insertConnection("zzp-mixed", "free");
  insertConnection("zzp-mixed", "metered");
  insertConnection("zzp-unlabelled", "free");
  insertConnection("zzp-unlabelled", null);
  insertConnection("zzp-inactiveonly", "free", 0);
  const cache = new Map<string, boolean>();
  const paid = (provider: string) => attemptCountsAsPaid({ provider }, cache);
  assert.equal(await paid("zzp-allfree"), false);
  assert.equal(await paid("zzp-mixed"), true);
  assert.equal(await paid("zzp-unlabelled"), true);
  assert.equal(await paid("zzp-inactiveonly"), true, "no active connection: cannot prove free");
  assert.equal(await paid("zzp-none"), true);
  // an explicit connection id still decides by that connection, not by its siblings
  const freeInMixed = insertConnection("zzp-mixed", "free");
  assert.equal(
    await attemptCountsAsPaid({ provider: "zzp-mixed", connectionId: freeInMixed }, cache),
    false
  );
});

test("(a) the classification cache is shared by every guard of one request (a fork does not repeat the lookup)", async () => {
  insertConnection("zzfree", "free");
  await withPaidCeiling("5", async () => {
    const guard = createRoutingAttemptGuard({
      body: { stream: false, messages: [{ role: "user", content: "fixture" }] },
      limit: MAX_GLOBAL_ATTEMPTS,
    });
    const db = dbCore.getDbInstance();
    let selects = 0;
    const realPrepare = db.prepare.bind(db);
    (db as unknown as { prepare: unknown }).prepare = (sql: string) => {
      if (/cashClass/.test(sql)) selects++;
      return realPrepare(sql);
    };
    try {
      const run = (g: ReturnType<typeof createRoutingAttemptGuard>) =>
        g.wrap(async () => failure(503))({}, "zzfree/a", { provider: "zzfree" } as never);
      await run(guard);
      await run(guard.fork({ messages: [] }, 5));
      await run(guard.fork({ messages: [] }, 5));
    } finally {
      (db as unknown as { prepare: unknown }).prepare = realPrepare;
    }
    assert.equal(selects, 1, "one provider lookup for the whole request");
  });
});

test("(a) the ceiling refusal is request-scoped: it must never poison provider cooldown, lockout or breaker state", () => {
  assert.equal(
    comboPredicates.isRequestScopedUpstreamFailure({ code: "paid_dispatch_ceiling" }),
    true
  );
  assert.equal(
    comboPredicates.isRequestScopedUpstreamFailure({ code: "upstream_unavailable" }),
    false
  );
});

// Mutant-killing tests (challenger survivors M4c, M4e).
test("(a) a failed cash-class lookup counts as PAID (fail closed)", async () => {
  const { attemptCountsAsPaid } =
    await import("../../open-sse/services/combo/paidDispatchCeiling.ts");
  const freeId = insertConnection("zzfail", "free");
  const db = dbCore.getDbInstance();
  db.exec("ALTER TABLE provider_connections RENAME TO provider_connections_hold");
  try {
    assert.equal(
      await attemptCountsAsPaid({ provider: "zzfail", connectionId: freeId }, new Map()),
      true
    );
    assert.equal(await attemptCountsAsPaid({ provider: "zzfail" }, new Map()), true);
  } finally {
    db.exec("ALTER TABLE provider_connections_hold RENAME TO provider_connections");
  }
  assert.equal(
    await attemptCountsAsPaid({ provider: "zzfail", connectionId: freeId }, new Map()),
    false
  );
});

test("(a) the classification cache is keyed by provider AND connection (same connection id under two providers)", async () => {
  const { attemptCountsAsPaid } =
    await import("../../open-sse/services/combo/paidDispatchCeiling.ts");
  const id = insertConnection("zzkey-a", "free");
  const cache = new Map<string, boolean>();
  assert.equal(await attemptCountsAsPaid({ provider: "zzkey-a", connectionId: id }, cache), false);
  assert.equal(
    await attemptCountsAsPaid({ provider: "zzkey-b", connectionId: id }, cache),
    true,
    "the connection belongs to zzkey-a only; asking as zzkey-b must not reuse the cached 'free'"
  );
});

test("(a) flag unset, 0, or garbage: no paid ceiling, today's 30 is unchanged", async () => {
  for (const value of [undefined, "0", "abc", "-3", "1.5", ""]) {
    resetAllCircuitBreakers();
    clearCooldownState();
    clearAllModelLockouts();
    await withPaidCeiling(value, async () => {
      const { calls } = await runAllFailing(realTargets(18), { maxRetries: 2 });
      assert.equal(calls.length, MAX_GLOBAL_ATTEMPTS, String(value));
    });
  }
});

test("(a) a connection labelled free/subscription/local does not spend the paid ceiling; unlabelled and metered do", async () => {
  const { attemptCountsAsPaid } =
    await import("../../open-sse/services/combo/paidDispatchCeiling.ts");
  const db = dbCore.getDbInstance();
  let n = 0;
  const mk = async (cashClass?: string) => {
    const id = `paid-ceiling-conn-${n++}`;
    db.prepare(
      "INSERT INTO provider_connections(id,provider,auth_type,is_active,provider_specific_data,created_at,updated_at) VALUES(?,?,?,1,?,?,?)"
    ).run(id, "openai", "apikey", JSON.stringify(cashClass ? { cashClass } : {}), "t", "t");
    return id;
  };
  const cache = new Map<string, boolean>();
  for (const [cls, paid] of [
    ["free", false],
    ["subscription", false],
    ["local", false],
    ["metered", true],
    [undefined, true],
  ] as const) {
    const id = await mk(cls);
    assert.equal(
      await attemptCountsAsPaid({ provider: "openai", connectionId: id }, cache),
      paid,
      String(cls)
    );
  }
  assert.equal(
    await attemptCountsAsPaid({ provider: "openai" }, cache),
    true,
    "unknown connection counts as paid"
  );
  assert.equal(
    await attemptCountsAsPaid({ provider: "openai", connectionId: "nope" }, cache),
    true
  );
});

// ── fix 3 (12-23): a refused paid attempt is NON-transient and costs no combo attempt ─────────
// Defect 1: refused paid retries burnt the combo's own in-loop 30-attempt counter, so with a high
// maxRetries the free target after the trip was never reached. Defect 2: the 429 refusal was
// treated as transient, so a refused target was retried maxRetries more times with the full retry
// delay. Both are fixed by classifying a local paid_dispatch_ceiling refusal as non-transient and
// not counting its pass.

const GUARD_BODY = { stream: false, messages: [{ role: "user", content: "fixture" }] };
const refusalEvents = (events: Array<Record<string, unknown>>) =>
  events.filter((e) => e.event === "skip" && e.reason === "paid_dispatch_ceiling");

test("(a) DEFECT 1: refused paid retries do not burn the combo's 30-attempt counter; the free target after the trip still runs (ceiling 2, maxRetries 10)", async () => {
  insertConnection("zzfree-d1", "free");
  await withPaidCeiling("2", async () => {
    const calls: string[] = [];
    const handler = async (_b: unknown, model: string) => {
      calls.push(model);
      return model.startsWith("zzfree-d1/") ? Response.json(OK_BODY) : failure(503);
    };
    const response = await handleComboChat(
      comboOptions(["openai/m0", "anthropic/m1", "groq/m2", "zzfree-d1/m3"], handler, {
        maxRetries: 10,
      }) as never
    );
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(calls.filter((m) => !m.startsWith("zzfree-d1/")).length, 2, "paid dispatches");
    assert.equal(calls.at(-1), "zzfree-d1/m3", "the free target ran last");
    assert.equal(calls.filter((m) => m === "zzfree-d1/m3").length, 1);
  });
});

test("(a) DEFECT 1 (round-robin strategy): same starvation, same fix", async () => {
  insertConnection("zzfree-d1rr", "free");
  await withPaidCeiling("2", async () => {
    const calls: string[] = [];
    const handler = async (_b: unknown, model: string) => {
      calls.push(model);
      return model.startsWith("zzfree-d1rr/") ? Response.json(OK_BODY) : failure(503);
    };
    const options = comboOptions(
      ["openai/m0", "anthropic/m1", "groq/m2", "zzfree-d1rr/m3"],
      handler,
      { maxRetries: 10 }
    );
    (options.combo as { strategy: string }).strategy = "round-robin";
    const response = await handleComboChat(options as never);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(calls.filter((m) => !m.startsWith("zzfree-d1rr/")).length, 2, "paid dispatches");
    assert.ok(calls.includes("zzfree-d1rr/m3"), calls.join(","));
  });
});

test("(a) DEFECT 2: a refused target is moved past at once, not retried (ceiling 1, 3 paid targets, maxRetries 2): exactly one refusal per refused target", async () => {
  await withPaidCeiling("1", async () => {
    const events: Array<Record<string, unknown>> = [];
    const guard = createRoutingAttemptGuard({
      body: GUARD_BODY,
      limit: MAX_GLOBAL_ATTEMPTS,
      emit: (e) => events.push(e),
    });
    const calls: string[] = [];
    const dispatch = guard.wrap(async (_b: unknown, model: string) => {
      calls.push(model);
      return failure(503);
    });
    const started = Date.now();
    const response = await handleComboChat(
      comboOptions(["openai/a", "anthropic/b", "groq/c"], dispatch, {
        maxRetries: 2,
        retryDelayMs: 300,
      }) as never
    );
    await response.text();
    const elapsed = Date.now() - started;
    assert.deepEqual(calls, ["openai/a"], "one paid dispatch");
    // openai/a: dispatch, then its first retry is the one refusal; anthropic/b and groq/c one each.
    // Before the fix the 429 was retried maxRetries more times per refused target (7 refusals).
    assert.equal(refusalEvents(events).length, 3, JSON.stringify(refusalEvents(events)));
    assert.ok(elapsed < 1000, `refused targets must not sleep through retries: ${elapsed} ms`);
  });
});

test("(a) DEFECT 2 (round-robin strategy): a refused target is not retried", async () => {
  await withPaidCeiling("1", async () => {
    const events: Array<Record<string, unknown>> = [];
    const guard = createRoutingAttemptGuard({
      body: GUARD_BODY,
      limit: MAX_GLOBAL_ATTEMPTS,
      emit: (e) => events.push(e),
    });
    const calls: string[] = [];
    const dispatch = guard.wrap(async (_b: unknown, model: string) => {
      calls.push(model);
      return failure(503);
    });
    const options = comboOptions(["openai/a", "anthropic/b", "groq/c"], dispatch, {
      maxRetries: 2,
      retryDelayMs: 0,
    });
    (options.combo as { strategy: string }).strategy = "round-robin";
    await (await handleComboChat(options as never)).text();
    assert.equal(calls.length, 1, calls.join(","));
    assert.ok(
      refusalEvents(events).length <= 3,
      `refusals: ${refusalEvents(events).length} (one per refused target, none retried)`
    );
  });
});

test("(a) a refusal in a real combo stays request-scoped: no breaker, cooldown or model lockout for the refused providers, the request still fails over", async () => {
  await withPaidCeiling("1", async () => {
    const response = await runAllFailing(["openai/m0", "anthropic/m1", "groq/m2"], {
      maxRetries: 3,
    });
    assert.equal(response.calls.length, 1, "only the first dispatch; its retries are refused");
    for (const [provider, model] of [
      ["anthropic", "m1"],
      ["groq", "m2"],
    ]) {
      const state = getCircuitBreaker(provider)?.getStatus?.()?.state;
      assert.notEqual(state, "OPEN", `${provider} breaker`);
      assert.equal(isProviderInCooldown(provider, undefined, {} as never), false, provider);
      assert.equal(isModelLocked(provider, "", model), false, `${provider}/${model} lockout`);
    }
  });
});

test("(a) a wire body that merely carries code paid_dispatch_ceiling is NOT a local refusal: with the flag unset it is retried like any other 429 (flag off keeps the previous path)", async () => {
  await withPaidCeiling(undefined, async () => {
    const { calls } = await runAllFailing(["openai/m0"], { maxRetries: 2 }, 429);
    assert.equal(calls.length, 3, "plain 429 is transient: 1 + 2 retries");
    const forged: string[] = [];
    const handler = async (_b: unknown, model: string) => {
      forged.push(model);
      return failure(429, "paid_dispatch_ceiling");
    };
    await (
      await handleComboChat(comboOptions(["openai/m0"], handler, { maxRetries: 2 }) as never)
    ).text();
    assert.equal(forged.length, 3, "an unmarked upstream response is not a local refusal");
    forged.length = 0;
    const rr = comboOptions(["openai/m0"], handler, { maxRetries: 2 });
    (rr.combo as { strategy: string }).strategy = "round-robin";
    await (await handleComboChat(rr as never)).text();
    assert.equal(forged.length, 3, "round-robin: same rule");
  });
});

for (const strategy of ["priority", "round-robin"]) {
  test(`(a) a refused pass does not count toward the combo's 30-attempt limit (${strategy}): 1 dispatch + 40 refused paid targets, then a free target still runs`, async () => {
    insertConnection(`zzfree-cnt-${strategy}`, "free");
    await withPaidCeiling("1", async () => {
      const calls: string[] = [];
      const freeModel = `zzfree-cnt-${strategy}/last`;
      const handler = async (_b: unknown, model: string) => {
        calls.push(model);
        return model === freeModel ? Response.json(OK_BODY) : failure(503);
      };
      const paidModels = Array.from({ length: 40 }, (_, i) => `zzpaid-${strategy}-${i}/m`);
      const options = comboOptions([...paidModels, freeModel], handler, {});
      (options.combo as { strategy: string }).strategy = strategy;
      const response = await handleComboChat(options as never);
      assert.equal(response.status, 200, (await response.clone().text()).slice(0, 300));
      assert.equal(calls.filter((m) => m !== freeModel).length, 1, "one paid dispatch");
      assert.equal(calls.filter((m) => m === freeModel).length, 1, "the free target ran");
    });
  });
}

// ── mutant-killing tests (challenger 2 survivors, 12-23) ────────────────────────────────────

test("(a) the refusal is an HTTP 429 with body code paid_dispatch_ceiling, marked non-dispatch, and emits one skip event; it consumes no attempt and is not terminal (kills status 429->503, dropped skip event)", async () => {
  await withPaidCeiling("1", async () => {
    const events: Array<Record<string, unknown>> = [];
    const guard = createRoutingAttemptGuard({
      body: GUARD_BODY,
      limit: MAX_GLOBAL_ATTEMPTS,
      emit: (e) => events.push(e),
    });
    const wrapped = guard.wrap(async () => failure(503));
    const target = { provider: "openai", connectionId: "nope" } as never;
    await wrapped({}, "openai/a", target);
    const before = guard.attempts();
    const refused = await wrapped({}, "openai/b", target);
    assert.equal(refused.status, 429);
    const body = (await refused.clone().json()) as { error: { code: string; type: string } };
    assert.equal(body.error.code, "paid_dispatch_ceiling");
    assert.equal(body.error.type, "rate_limit_error");
    assert.equal(isKnownNonDispatch(refused), true, "local non-dispatch refusal");
    assert.equal(isRoutingTerminal(refused), false);
    assert.equal(guard.attempts(), before, "a refusal consumes no attempt");
    const skips = refusalEvents(events);
    assert.equal(skips.length, 1, JSON.stringify(events));
    assert.equal(skips[0].model, "openai/b");
  });
});

test("(a) a target with no provider counts as paid, a free-class target does not (kills 'no provider counted free')", async () => {
  const { attemptCountsAsPaid } =
    await import("../../open-sse/services/combo/paidDispatchCeiling.ts");
  const cache = new Map<string, boolean>();
  assert.equal(await attemptCountsAsPaid(undefined, cache), true);
  assert.equal(await attemptCountsAsPaid({}, cache), true);
  assert.equal(await attemptCountsAsPaid({ provider: "" }, cache), true);
  assert.equal(await attemptCountsAsPaid({ connectionId: "x" }, cache), true);
  await withPaidCeiling("1", async () => {
    const guard = createRoutingAttemptGuard({ body: GUARD_BODY, limit: MAX_GLOBAL_ATTEMPTS });
    const calls: string[] = [];
    const wrapped = guard.wrap(
      async (_b: unknown, model: string) => (calls.push(model), failure(503))
    );
    await wrapped({}, "openai/a", { provider: "openai" } as never);
    const noTarget = await wrapped({}, "x/b");
    const noProvider = await wrapped({}, "x/c", {} as never);
    assert.equal(noTarget.status, 429, "undefined target is paid");
    assert.equal(noProvider.status, 429, "target without provider is paid");
    assert.deepEqual(calls, ["openai/a"]);
  });
});

test("(a) an INACTIVE connection id is never counted as free, even if labelled free (kills inactive-connection-counted)", async () => {
  const { attemptCountsAsPaid } =
    await import("../../open-sse/services/combo/paidDispatchCeiling.ts");
  const inactiveFree = insertConnection("zzinactive", "free", 0);
  const activeFree = insertConnection("zzinactive", "free", 1);
  const cache = new Map<string, boolean>();
  assert.equal(
    await attemptCountsAsPaid({ provider: "zzinactive", connectionId: inactiveFree }, cache),
    true
  );
  assert.equal(
    await attemptCountsAsPaid({ provider: "zzinactive", connectionId: activeFree }, cache),
    false
  );
});

test("(a) flag unset: no cash-class lookup, no classification cache, dispatch is invoked before any await (kills 'unset treated as a huge ceiling')", async () => {
  await withPaidCeiling(undefined, async () => {
    const db = dbCore.getDbInstance();
    let selects = 0;
    const realPrepare = db.prepare.bind(db);
    (db as unknown as { prepare: unknown }).prepare = (sql: string) => {
      if (/cashClass/.test(sql)) selects++;
      return realPrepare(sql);
    };
    try {
      const guard = createRoutingAttemptGuard({ body: GUARD_BODY, limit: MAX_GLOBAL_ATTEMPTS });
      const order: string[] = [];
      const wrapped = guard.wrap(async () => (order.push("dispatch"), failure(503)));
      const pending = wrapped({}, "openai/a", { provider: "openai", connectionId: "c" } as never);
      order.push("after-call");
      await pending;
      assert.equal(order[0], "dispatch", "flag off: no await before the dispatch");
      assert.equal(selects, 0, "flag off: no cash-class lookup");
      // 40 attempts through a combo, none refused, no lookup at all
      const { calls } = await runAllFailing(realTargets(18), { maxRetries: 2 });
      assert.equal(calls.length, MAX_GLOBAL_ATTEMPTS);
      assert.equal(selects, 0, "flag off: still no lookup through a real combo");
    } finally {
      (db as unknown as { prepare: unknown }).prepare = realPrepare;
    }
  });
});

test("(a) flag parsing: whitespace is trimmed, values past the safe-integer range are off (kills dropped trim, dropped safe-integer check)", async () => {
  const { resolvePaidDispatchCeiling } =
    await import("../../open-sse/services/combo/paidDispatchCeiling.ts");
  const parse = (v: string | undefined) =>
    resolvePaidDispatchCeiling({ ROUTING_PAID_DISPATCH_CEILING: v });
  assert.equal(parse(" 5 "), 5);
  assert.equal(parse("\n5\n"), 5);
  assert.equal(parse("\t12"), 12);
  assert.equal(parse("9007199254740991"), 9007199254740991);
  assert.equal(parse("9007199254740992"), undefined);
  assert.equal(parse("99999999999999999999"), undefined);
  for (const off of [
    undefined,
    "",
    " ",
    "0",
    "00",
    "-1",
    "1.5",
    "1e3",
    "0x10",
    "abc",
    "+5",
    "5abc",
  ])
    assert.equal(parse(off), undefined, JSON.stringify(off));
});

test("(a) free attempts never count toward the paid budget (kills 'free attempts counted as paid'): 5 free dispatches, then the paid ceiling of 2 is still fully available", async () => {
  const freeId = insertConnection("zzfree-m5", "free");
  await withPaidCeiling("2", async () => {
    const guard = createRoutingAttemptGuard({ body: GUARD_BODY, limit: MAX_GLOBAL_ATTEMPTS });
    const calls: string[] = [];
    const wrapped = guard.wrap(
      async (_b: unknown, model: string) => (calls.push(model), failure(503))
    );
    for (let i = 0; i < 5; i++)
      await wrapped({}, `zzfree-m5/f${i}`, {
        provider: "zzfree-m5",
        connectionId: freeId,
      } as never);
    const p1 = await wrapped({}, "openai/p1", { provider: "openai" } as never);
    const p2 = await wrapped({}, "openai/p2", { provider: "openai" } as never);
    const p3 = await wrapped({}, "openai/p3", { provider: "openai" } as never);
    assert.equal(p1.status, 503, "first paid dispatch runs");
    assert.equal(p2.status, 503, "second paid dispatch runs");
    assert.equal(p3.status, 429, "third paid is refused");
    assert.equal(calls.length, 7);
    assert.equal(guard.attempts(), 7);
  });
});

// ── (b) emergency fallback predicate ────────────────────────────────────────────────────────

const GEMINI_STYLE_429 =
  "Quota exceeded for metric generativelanguage.googleapis.com/generate_content_free_tier_requests";
const OPENAI_INSUFFICIENT_QUOTA_429 =
  "You exceeded your current quota, please check your plan and billing details.";

type Row = {
  name: string;
  status: number;
  body: string;
  fallback: boolean;
  matchedFragment?: string;
};
const TODAY: Row[] = [
  {
    name: "402 with empty body",
    status: 402,
    body: "",
    fallback: true,
    matchedFragment: "HTTP 402",
  },
  {
    name: "402 with unrelated body",
    status: 402,
    body: "nope",
    fallback: true,
    matchedFragment: "HTTP 402",
  },
  {
    name: '429 containing "quota exceeded" (Gemini style rate window)',
    status: 429,
    body: GEMINI_STYLE_429,
    fallback: true,
    matchedFragment: "quota exceeded",
  },
  {
    name: '429 containing "rate limit"',
    status: 429,
    body: "Rate limit reached for requests, retry after 20s",
    fallback: false,
  },
  {
    name: '429 containing "insufficient_quota" only',
    status: 429,
    body: "insufficient_quota",
    fallback: false,
  },
  {
    name: "429 OpenAI insufficient_quota prose (contains the word billing)",
    status: 429,
    body: OPENAI_INSUFFICIENT_QUOTA_429,
    fallback: true,
    matchedFragment: "billing",
  },
  { name: '400 containing only "budget"', status: 400, body: "budget", fallback: false },
  {
    name: "400 thinking budget_tokens validation error",
    status: 400,
    body: "thinking.budget_tokens must be less than max_tokens",
    fallback: false,
  },
  {
    name: '400 containing "budget exceeded"',
    status: 400,
    body: "Monthly budget exceeded for this key",
    fallback: true,
    matchedFragment: "budget exceeded",
  },
  { name: "500 with generic body", status: 500, body: "internal error", fallback: false },
  {
    name: "500 containing quota exceeded (status is not a gate for keywords)",
    status: 500,
    body: "quota exceeded",
    fallback: true,
    matchedFragment: "quota exceeded",
  },
  { name: "200 with empty body", status: 200, body: "", fallback: false },
  {
    name: "200 whose text contains billing (status 200 is not a gate either)",
    status: 200,
    body: "see billing page",
    fallback: true,
    matchedFragment: "billing",
  },
  { name: "empty body, status 0", status: 0, body: "", fallback: false },
  {
    name: "keyword match is case-insensitive",
    status: 429,
    body: "QUOTA EXCEEDED",
    fallback: true,
    matchedFragment: "quota exceeded",
  },
];

test("(b) real shouldUseFallback: today's decision per status and body (non-tool request, flag at its default)", () => {
  assert.equal(emergency.isEmergencyFallbackEnvEnabled(), true, "default flag is on");
  for (const row of TODAY) {
    const result = shouldUseFallback(row.status, row.body, false);
    assert.equal(result.shouldFallback, row.fallback, row.name);
    assert.equal(isFallbackDecision(result), row.fallback, row.name);
    if (isFallbackDecision(result)) {
      assert.ok(row.matchedFragment && result.reason.includes(row.matchedFragment), row.name);
      assert.equal(result.provider, EMERGENCY_FALLBACK_CONFIG.provider);
      assert.equal(result.model, EMERGENCY_FALLBACK_CONFIG.model);
      assert.equal(result.maxOutputTokens, EMERGENCY_FALLBACK_CONFIG.maxOutputTokens);
    } else {
      assert.equal(result.reason, "no budget error detected", row.name);
    }
  }
});

test("(b) tool requests never emergency-hop, even on 402", () => {
  for (const status of [402, 429]) {
    const result = shouldUseFallback(status, "quota exceeded", true);
    assert.equal(result.shouldFallback, false);
    assert.equal(result.reason, "skipped: request has tools");
  }
});

test("(b) OMNIROUTE_EMERGENCY_FALLBACK=false (or 0) turns the redirect off", () => {
  for (const off of ["false", "0"]) {
    process.env.OMNIROUTE_EMERGENCY_FALLBACK = off;
    emergency.resetEmergencyFallbackEnvCache();
    const result = shouldUseFallback(402, "", false);
    assert.equal(result.shouldFallback, false, off);
    assert.match(result.reason, /disabled via OMNIROUTE_EMERGENCY_FALLBACK/);
  }
});

test("(b) the keyword list holds the bare phrase 'quota exceeded', which is what a 429 window message trips", () => {
  assert.ok(EMERGENCY_FALLBACK_CONFIG.budgetKeywords.includes("quota exceeded"));
  assert.ok(EMERGENCY_FALLBACK_CONFIG.budgetKeywords.includes("billing"));
  assert.equal(EMERGENCY_FALLBACK_CONFIG.triggerOnBudgetKeywords, true);
  assert.equal(EMERGENCY_FALLBACK_CONFIG.triggerOn402, true);
});

// Gap closed behind ROUTING_EMERGENCY_FALLBACK_STRICT (default off). The TODAY table above is the
// flag-off contract; these assert the flag-on behavior.
function withStrict<T>(fn: () => T): T {
  const saved = process.env.ROUTING_EMERGENCY_FALLBACK_STRICT;
  process.env.ROUTING_EMERGENCY_FALLBACK_STRICT = "1";
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.ROUTING_EMERGENCY_FALLBACK_STRICT;
    else process.env.ROUTING_EMERGENCY_FALLBACK_STRICT = saved;
  }
}

test("(b) DESIRED: a 429 rate/quota-window message with 'quota exceeded' must NOT trigger the emergency fallback model (strict flag)", () => {
  withStrict(() => {
    assert.equal(shouldUseFallback(429, GEMINI_STYLE_429, false).shouldFallback, false);
    assert.equal(shouldUseFallback(429, "QUOTA_EXCEEDED", false).shouldFallback, false);
  });
});

test("(b) DESIRED: a transient 429 whose text merely mentions 'billing' must NOT trigger the emergency fallback model (strict flag)", () => {
  withStrict(() => {
    const result = shouldUseFallback(429, "Rate limit reached. See billing docs for tiers.", false);
    assert.equal(result.shouldFallback, false);
  });
});

test("(b) DESIRED: keyword matching on a 500 or 200 status must not redirect (strict flag)", () => {
  withStrict(() => {
    for (const status of [200, 500, 502, 503, 0]) {
      assert.equal(
        shouldUseFallback(status, "quota exceeded", false).shouldFallback,
        false,
        String(status)
      );
      assert.equal(
        shouldUseFallback(status, "see billing page", false).shouldFallback,
        false,
        String(status)
      );
      assert.equal(
        shouldUseFallback(status, "insufficient funds", false).shouldFallback,
        false,
        String(status)
      );
    }
  });
});

test("(b) strict flag keeps every real budget refusal: 402 always, OpenAI insufficient-quota 429, strong phrases on 429, all keywords on 400/403", () => {
  withStrict(() => {
    assert.equal(shouldUseFallback(402, "", false).shouldFallback, true);
    assert.equal(shouldUseFallback(429, OPENAI_INSUFFICIENT_QUOTA_429, false).shouldFallback, true);
    assert.equal(shouldUseFallback(429, "You are out of credits", false).shouldFallback, true);
    assert.equal(
      shouldUseFallback(429, "Monthly budget exceeded for this key", false).shouldFallback,
      true
    );
    assert.equal(
      shouldUseFallback(400, "Monthly budget exceeded for this key", false).shouldFallback,
      true
    );
    assert.equal(shouldUseFallback(400, "billing hard limit reached", false).shouldFallback, true);
    assert.equal(shouldUseFallback(403, "quota exceeded", false).shouldFallback, true);
    // Rows that were already "no" stay "no".
    assert.equal(
      shouldUseFallback(429, "Rate limit reached for requests, retry after 20s", false)
        .shouldFallback,
      false
    );
    assert.equal(
      shouldUseFallback(400, "thinking.budget_tokens must be less than max_tokens", false)
        .shouldFallback,
      false
    );
    // Tool requests still never hop.
    assert.equal(shouldUseFallback(402, "", true).shouldFallback, false);
  });
});

test("(b) strict flag: unset, 0 or garbage leaves today's table untouched (every TODAY row holds)", () => {
  for (const v of [undefined, "0", "false", "maybe"]) {
    if (v === undefined) delete process.env.ROUTING_EMERGENCY_FALLBACK_STRICT;
    else process.env.ROUTING_EMERGENCY_FALLBACK_STRICT = v;
    try {
      for (const row of TODAY)
        assert.equal(
          shouldUseFallback(row.status, row.body, false).shouldFallback,
          row.fallback,
          `${v}: ${row.name}`
        );
    } finally {
      delete process.env.ROUTING_EMERGENCY_FALLBACK_STRICT;
    }
  }
});

// ── (c) where the fallback model id comes from ──────────────────────────────────────────────

test("(c) the emergency model id is a hardcoded constant in the module, not read from settings or env", () => {
  assert.equal(EMERGENCY_FALLBACK_CONFIG.provider, "nvidia");
  assert.equal(EMERGENCY_FALLBACK_CONFIG.model, "openai/gpt-oss-120b");
  const source = stripComments(
    fs.readFileSync(path.join(process.cwd(), "open-sse/services/emergencyFallback.ts"), "utf8")
  );
  assert.match(source, /provider:\s*"nvidia"/);
  assert.match(source, /model:\s*"openai\/gpt-oss-120b"/);
  // The only env/flag read is the on/off switch; no model or provider is read from env or DB.
  const envReads = [...source.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(envReads)], ["OMNIROUTE_EMERGENCY_FALLBACK"]);
});

test("(c) text-presence check only: comment-stripped chat.ts still has the `if` that gates the emergency hop (does NOT prove the combo-hop rule behaves)", () => {
  // Weak by design: it reads source text. It fails if the guard is deleted or moved into a comment,
  // but a behavior change that keeps this text (for example another path that hops combos) passes.
  const source = stripComments(
    fs.readFileSync(path.join(process.cwd(), "src/sse/handlers/chat.ts"), "utf8")
  );
  assert.match(
    source,
    /if\s*\(\s*!runtimeOptions\.requireZeroCostAdmission\s*&&\s*!runtimeOptions\.emergencyFallbackTried\s*&&\s*!comboName\s*\)\s*\{\s*const fallbackDecision = shouldUseFallback\(\s*Number\(result\.status \|\| 0\),\s*String\(result\.error \|\| ""\)/
  );
});
