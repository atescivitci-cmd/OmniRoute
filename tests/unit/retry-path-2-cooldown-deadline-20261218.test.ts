/**
 * Retry-path test 2 (2026-12-18): combo cooldown / Retry-After wait versus the combo deadline.
 *
 * Production path under test (real functions, fake provider targets, fake clock, no network):
 *   handleComboChat (open-sse/services/combo.ts)
 *     -> buildTargetTimeoutRunner (open-sse/services/combo/targetTimeoutRunner.ts)  [shared deadline]
 *     -> handleComboChatRemote -> dispatchWithCooldownRetry
 *     -> resolveComboCooldownWaitDecision / shouldWaitForComboCooldown (combo/comboCooldownRetry.ts)
 *     -> waitForCooldownAwareRetry (src/sse/services/cooldownAwareRetry.ts)
 *   Limits come from DEFAULT_RESILIENCE_SETTINGS.comboCooldownWait (src/lib/resilience/settings.ts).
 *
 * Characterization tests assert what the code does TODAY. Section E asserts the behavior
 * the audit asked for (gap fixes 2a to 2c); E1b and E3 need their flags, the rest are on by default.
 *
 * Time is faked with node:test mock.timers (setTimeout + Date). Nothing sleeps for real.
 */
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omr-retry-path-2-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "test-retry-path-2-secret";

const core = await import("../../src/lib/db/core.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { clearAllModelLockouts, checkFallbackError, getModelLockoutInfo } =
  await import("../../open-sse/services/accountFallback.ts");
const { resolveResilienceSettings, DEFAULT_RESILIENCE_SETTINGS } =
  await import("../../src/lib/resilience/settings.ts");
const {
  shouldWaitForComboCooldown,
  resolveComboCooldownWaitDecision,
  COMBO_COOLDOWN_WAIT_MARGIN_MS,
} = await import("../../open-sse/services/combo/comboCooldownRetry.ts");
const {
  computeClosestRetryAfter,
  resolveCooldownAwareRetrySettings,
  getCooldownAwareRetryDecision,
} = await import("../../src/sse/services/cooldownAwareRetry.ts");

// ───────────────────────────── helpers ─────────────────────────────

const T0 = Date.parse("2026-12-18T09:00:00.000Z");
const STEP_MS = 25;
// The lock written by the first 429 (modelLockout.baseCooldownMs). It is deliberately short so the
// upstream retry hint in the body, not the lock, decides how long the combo waits.
const LOCK_BASE_MS = 150;
const MARGIN_MS = COMBO_COOLDOWN_WAIT_MARGIN_MS;

function createLog() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}

function lockSettings(extra: Record<string, unknown> = {}) {
  return {
    modelLockout: {
      enabled: true,
      errorCodes: [403, 429],
      baseCooldownMs: LOCK_BASE_MS,
      maxCooldownMs: 600_000,
      maxBackoffSteps: 0,
      useExponentialBackoff: false,
    },
    ...extra,
  };
}

function json(status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

const ok = () => json(200, { id: "ok", choices: [{ message: { content: "recovered" } }] });

/** 429 whose body carries the retry hint the combo reads (`retryAfter`, any JSON type). */
function rateLimited(retryAfter: unknown, headers: Record<string, string> = {}) {
  const body: Record<string, unknown> = { error: { message: "rate limited (429)" } };
  if (retryAfter !== undefined) body.retryAfter = retryAfter;
  return json(429, body, headers);
}

const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();

let comboSeq = 0;
function comboOf(extraConfig: Record<string, unknown> = {}) {
  comboSeq += 1;
  return {
    name: `retry-path-2-${comboSeq}`,
    strategy: "priority",
    models: ["openai/gpt-4"],
    config: {
      maxRetries: 0,
      retryDelayMs: 0,
      fallbackDelayMs: 0,
      maxSetRetries: 0,
      ...extraConfig,
    },
  };
}

type Dispatch = (n: number) => Response | Promise<Response>;

function run(opts: {
  dispatch: Dispatch;
  config?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  signal?: AbortSignal;
}) {
  const calls: number[] = []; // fake Date.now() at each upstream dispatch
  const handleSingleModel = async () => {
    calls.push(Date.now());
    return opts.dispatch(calls.length);
  };
  const promise = handleComboChat({
    body: { model: "openai/gpt-4" },
    combo: comboOf(opts.config),
    handleSingleModel,
    isModelAvailable: async () => true,
    log: createLog() as never,
    settings: opts.settings ?? lockSettings(),
    allCombos: null,
    signal: opts.signal,
  } as never);
  return { promise, calls };
}

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Advance the fake clock in small steps, letting promise chains run between ticks. */
async function drive<T>(
  promise: Promise<T>,
  maxMs: number
): Promise<{ value: T; elapsedMs: number }> {
  let done = false;
  let value: T | undefined;
  let error: unknown;
  promise.then(
    (v) => {
      done = true;
      value = v;
    },
    (e) => {
      done = true;
      error = e;
    }
  );
  const start = Date.now();
  await settle();
  while (!done && Date.now() - start < maxMs) {
    mock.timers.tick(STEP_MS);
    await settle(3);
  }
  if (error) throw error;
  assert.ok(done, `combo call still pending after ${maxMs}ms of fake time`);
  return { value: value as T, elapsedMs: Date.now() - start };
}

function withFakeClock<T>(fn: () => Promise<T>) {
  return async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
    try {
      return await fn();
    } finally {
      mock.timers.reset();
    }
  };
}

type ErrorBody = {
  error?: { message?: string; code?: string; type?: string; retry_after?: unknown };
  retryAfter?: unknown;
  raw?: string;
};

async function bodyOf(res: Response): Promise<ErrorBody> {
  const text = await res.clone().text();
  try {
    return JSON.parse(text) as ErrorBody;
  } catch {
    return { raw: text };
  }
}

test.before(async () => {
  // Warm module graph / DB / dynamic imports with real timers so the fake-clock runs below only
  // exercise timer-driven logic.
  clearAllModelLockouts();
  const warm = await handleComboChat({
    body: { model: "openai/gpt-4" },
    combo: comboOf(),
    handleSingleModel: async () => ok(),
    isModelAvailable: async () => true,
    log: createLog() as never,
    settings: lockSettings(),
    allCombos: null,
  } as never);
  assert.equal(warm.status, 200);
});

test.beforeEach(() => {
  clearAllModelLockouts();
});

test.after(() => {
  mock.timers.reset();
  clearAllModelLockouts();
  try {
    core.resetDbInstance();
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

// ───────────── A. which constants apply when no comboTimeoutMs is set ─────────────

test("A1 defaults: combo cooldown wait is 90 s per wait, 5 attempts, 300 s total (read through the real resolver)", () => {
  const cw = resolveResilienceSettings(null).comboCooldownWait;
  assert.deepEqual(
    {
      enabled: cw.enabled,
      maxWaitMs: cw.maxWaitMs,
      maxAttempts: cw.maxAttempts,
      budgetMs: cw.budgetMs,
    },
    { enabled: true, maxWaitMs: 90_000, maxAttempts: 5, budgetMs: 300_000 }
  );
  assert.deepEqual(DEFAULT_RESILIENCE_SETTINGS.comboCooldownWait, cw);
});

test("A2 shouldWaitForComboCooldown boundaries with the default settings (inclusive 90 s, attempt < 5, budget >= wait)", () => {
  const settings = resolveResilienceSettings(null).comboCooldownWait;
  const base = { reason: "rate_limit", attempt: 0, budgetLeftMs: 300_000, settings };
  assert.equal(
    shouldWaitForComboCooldown({ ...base, waitMs: 90_000 }).wait,
    true,
    "90 s is allowed"
  );
  assert.equal(
    shouldWaitForComboCooldown({ ...base, waitMs: 90_001 }).wait,
    false,
    "90.001 s is refused"
  );
  assert.equal(
    shouldWaitForComboCooldown({ ...base, waitMs: 1_000, attempt: 4 }).wait,
    true,
    "5th wait (attempt 4) allowed"
  );
  assert.equal(
    shouldWaitForComboCooldown({ ...base, waitMs: 1_000, attempt: 5 }).wait,
    false,
    "6th wait refused"
  );
  assert.equal(
    shouldWaitForComboCooldown({ ...base, waitMs: 60_000, budgetLeftMs: 60_000 }).wait,
    true
  );
  assert.equal(
    shouldWaitForComboCooldown({ ...base, waitMs: 60_000, budgetLeftMs: 59_999 }).wait,
    false
  );
  // The deadline is not an input of the decision: extra deadline-like fields passed through the real
  // function change nothing (the function reads only reason/waitMs/attempt/budgetLeftMs/settings).
  const withDeadline = { ...base, waitMs: 90_000, deadlineMs: Date.now() + 1, comboTimeoutMs: 1 };
  assert.deepEqual(
    shouldWaitForComboCooldown(withDeadline as never),
    shouldWaitForComboCooldown({ ...base, waitMs: 90_000 })
  );
});

test("A3 resolveComboCooldownWaitDecision adds a 50 ms margin, so a 89 950 ms lock is the longest accepted", () => {
  const settings = resolveResilienceSettings(null).comboCooldownWait;
  const decide = (remainingMs: number) =>
    resolveComboCooldownWaitDecision({
      targets: [{ provider: "openai", connectionId: "c1", modelStr: "openai/gpt-4" }],
      earliestRetryAfter: null,
      attempt: 0,
      budgetLeftMs: settings.budgetMs,
      settings,
      lookupLock: () => ({ reason: "rate_limit", remainingMs }),
      computeWaitMs: () => null,
    });
  assert.equal(MARGIN_MS, 50);
  assert.deepEqual(decide(89_950), { wait: true, waitMs: 90_000, reason: "rate_limit" });
  assert.equal(decide(89_951).wait, false);
  assert.equal(decide(89_951).waitMs, 90_001);
  // quota_exhausted is never waited, whatever the length (the primary barrier).
  const quota = resolveComboCooldownWaitDecision({
    targets: [{ provider: "openai", connectionId: "c1", modelStr: "openai/gpt-4" }],
    earliestRetryAfter: null,
    attempt: 0,
    budgetLeftMs: settings.budgetMs,
    settings,
    lookupLock: () => ({ reason: "quota_exhausted", remainingMs: 1_000 }),
    computeWaitMs: () => null,
  });
  assert.equal(quota.wait, false);
});

test("A4 direct (non-combo) request path uses the same 90 s x 5 / 300 s defaults", () => {
  const s = resolveCooldownAwareRetrySettings(null);
  assert.equal(s.enabled, true);
  assert.equal(s.maxRetries, 5);
  assert.equal(s.maxRetryWaitMs, 90_000);
  assert.equal(s.budgetMs, 300_000);
  const at = (waitMs: number, attempt = 0, budgetLeftMs?: number) =>
    getCooldownAwareRetryDecision({
      retryAfter: new Date(Date.now() + waitMs + 200).toISOString(),
      settings: s,
      attempt,
      budgetLeftMs,
    }).shouldRetry;
  assert.equal(at(60_000), true);
  assert.equal(at(95_000), false, "a 95 s hint is not waited");
  assert.equal(at(1_000, 5), false, "6th retry refused");
});

// ───────── B. deadline shorter than the provider Retry-After (characterization) ─────────

test(
  "B1 comboTimeoutMs 2 s < Retry-After 30 s: the wait is cut at the deadline; status stays 504 routing_deadline, now WITH the known retry hint (gap 2a/2b, information only)",
  withFakeClock(async () => {
    const { promise, calls } = run({
      dispatch: () => rateLimited(inMs(30_000)),
      config: { comboTimeoutMs: 2_000 },
    });
    const { value: res, elapsedMs } = await drive(promise, 60_000);

    assert.equal(
      calls.length,
      1,
      "exactly one upstream dispatch; the redispatch after the wait never happens"
    );
    assert.ok(
      elapsedMs >= 2_000 && elapsedMs < 2_000 + 2 * STEP_MS,
      `cut at the deadline, not at 30 s (fake elapsed ${elapsedMs} ms)`
    );
    assert.equal(res.status, 504, "default status unchanged (429 is behind a flag, see E1b)");
    const retryAfter = Number(res.headers.get("retry-after"));
    assert.ok(
      Number.isInteger(retryAfter) && retryAfter >= 28 && retryAfter <= 31,
      `Retry-After header ${retryAfter}`
    );
    assert.equal(res.headers.get("content-type")?.includes("application/json"), true);
    const body = await bodyOf(res);
    assert.equal(body.error?.code, "routing_deadline", "existing code is kept");
    assert.equal(body.error?.type, "routing_error", "existing type is kept");
    assert.equal(body.error?.retry_after, retryAfter);
  })
);

test(
  "B1b a deadline cut with NO cooldown wait in progress stays the bare 504 (no Retry-After, original body)",
  withFakeClock(async () => {
    // The dispatch itself hangs past the deadline: nothing is waiting on a cooldown.
    const { promise } = run({
      dispatch: () => new Promise<Response>(() => {}),
      config: { comboTimeoutMs: 2_000 },
    });
    const { value: res } = await drive(promise, 60_000);
    assert.equal(res.status, 504);
    assert.equal(res.headers.get("retry-after"), null);
    assert.deepEqual(await bodyOf(res), {
      error: {
        code: "routing_deadline",
        type: "routing_error",
        message: "Routing stopped safely; inspect the correlated failure chain.",
      },
    });
  })
);

test(
  "B2 the same 30 s hint WITHOUT a deadline is waited out (30.05 s) and the redispatch succeeds; this is what the deadline cut forfeits",
  withFakeClock(async () => {
    const { promise, calls } = run({
      dispatch: (n) => (n === 1 ? rateLimited(inMs(30_000)) : ok()),
    });
    const { value: res } = await drive(promise, 120_000);
    assert.equal(res.status, 200);
    assert.equal(calls.length, 2);
    const gap = calls[1] - calls[0];
    // wait = max(lock 150 ms, hint 30 000 ms) + 50 ms margin
    assert.ok(gap >= 30_050 && gap < 30_050 + 2 * STEP_MS, `waited ${gap} ms`);
  })
);

test(
  "B3 deadline longer than the wait (60 s vs 30 s hint): the wait completes and the request succeeds",
  withFakeClock(async () => {
    const { promise, calls } = run({
      dispatch: (n) => (n === 1 ? rateLimited(inMs(30_000)) : ok()),
      config: { comboTimeoutMs: 60_000 },
    });
    const { value: res } = await drive(promise, 120_000);
    assert.equal(res.status, 200);
    assert.equal(calls.length, 2);
  })
);

test(
  "B4 client abort during the wait returns 499 (not the 504) and does not redispatch",
  withFakeClock(async () => {
    const controller = new AbortController();
    const { promise, calls } = run({
      dispatch: () => rateLimited(inMs(30_000)),
      signal: controller.signal,
    });
    await settle();
    mock.timers.tick(1_000);
    await settle();
    controller.abort();
    const { value: res } = await drive(promise, 5_000);
    assert.equal(calls.length, 1);
    assert.equal(res.status, 499);
  })
);

// ───── C. no deadline (comboTimeoutMs unset): the caps that actually bound the wait ─────

test(
  "C1 single-wait cap: a hint of exactly 90 s of wait (lock+margin) is waited; a 91 s hint is NOT waited and surfaces a 429 with Retry-After",
  withFakeClock(async () => {
    // Accepted: hint 89 950 ms + 50 ms margin = 90 000 ms (the inclusive ceiling).
    const accepted = run({ dispatch: (n) => (n === 1 ? rateLimited(inMs(89_950)) : ok()) });
    const a = await drive(accepted.promise, 200_000);
    assert.equal(a.value.status, 200);
    assert.equal(accepted.calls.length, 2);
    const gap = accepted.calls[1] - accepted.calls[0];
    assert.ok(gap >= 90_000 && gap < 90_000 + 2 * STEP_MS, `waited ${gap} ms`);

    clearAllModelLockouts();

    // Refused: 91 s hint. No wait, one dispatch, immediate 429 carrying Retry-After.
    const refused = run({ dispatch: () => rateLimited(inMs(91_000)) });
    const r = await drive(refused.promise, 10_000);
    assert.equal(refused.calls.length, 1, "no redispatch");
    assert.ok(r.elapsedMs < 2 * STEP_MS, `returned immediately (fake ${r.elapsedMs} ms)`);
    assert.equal(r.value.status, 429);
    assert.equal(
      Number(r.value.headers.get("retry-after")),
      91,
      "Retry-After seconds derived from the hint"
    );
    assert.match((await bodyOf(r.value)).error.message, /rate limited \(429\)/);
  })
);

test(
  "C2 total-wait cap: with a 60 s hint every time, only 4 waits fit in the 300 s budget (the 5th would exceed it), then the 429 surfaces",
  withFakeClock(async () => {
    const { promise, calls } = run({ dispatch: () => rateLimited(inMs(60_000)) });
    const { value: res, elapsedMs } = await drive(promise, 400_000);
    assert.equal(calls.length, 5, "1 initial dispatch + 4 redispatches");
    const gaps = calls.slice(1).map((t, i) => t - calls[i]);
    for (const g of gaps)
      assert.ok(g >= 60_050 && g < 60_050 + 2 * STEP_MS, `each wait ~60.05 s, got ${g}`);
    assert.ok(
      elapsedMs >= 4 * 60_050 && elapsedMs < 4 * 60_050 + 8 * STEP_MS,
      `caller waited ~240.2 s in total (fake ${elapsedMs} ms)`
    );
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get("retry-after")) >= 59);
  })
);

test(
  "C3 attempt cap: with a 30 s hint every time, 5 waits happen (attempt cap) even though the 300 s budget would allow 9; 6 dispatches, ~150 s total, then 429",
  withFakeClock(async () => {
    const { promise, calls } = run({ dispatch: () => rateLimited(inMs(30_000)) });
    const { value: res, elapsedMs } = await drive(promise, 400_000);
    assert.equal(calls.length, 6, "1 initial dispatch + 5 redispatches");
    assert.ok(
      elapsedMs >= 5 * 30_050 && elapsedMs < 5 * 30_050 + 10 * STEP_MS,
      `caller waited ~150.25 s (fake ${elapsedMs} ms)`
    );
    assert.equal(res.status, 429);
  })
);

test(
  "C4 worst case today for a combo with no comboTimeoutMs: 3 waits x 90 s = 270 s of pure waiting; the 300 s budget refuses the 4th",
  withFakeClock(async () => {
    // Each 429 hints 89.95 s -> 90.0 s waits. Budget 300 s admits 3 waits (270 s); a 4th needs 360 s.
    const { promise, calls } = run({ dispatch: () => rateLimited(inMs(89_950)) });
    const { value: res, elapsedMs } = await drive(promise, 600_000);
    assert.equal(calls.length, 4, "1 initial + 3 redispatches");
    assert.ok(
      elapsedMs >= 270_000 && elapsedMs < 270_000 + 8 * STEP_MS,
      `fake elapsed ${elapsedMs} ms`
    );
    assert.equal(res.status, 429);
  })
);

test(
  "C5 an explicit deadline overrides those caps: comboTimeoutMs 10 s with a 60 s hint stops at 10 s (504), not after 4 x 60 s",
  withFakeClock(async () => {
    const { promise, calls } = run({
      dispatch: () => rateLimited(inMs(60_000)),
      config: { comboTimeoutMs: 10_000 },
    });
    const { value: res, elapsedMs } = await drive(promise, 400_000);
    assert.equal(calls.length, 1);
    assert.ok(elapsedMs < 10_000 + 2 * STEP_MS);
    assert.equal(res.status, 504);
  })
);

test(
  "C6 comboCooldownWait disabled: no wait at all, immediate 429",
  withFakeClock(async () => {
    const { promise, calls } = run({
      dispatch: () => rateLimited(inMs(5_000)),
      settings: lockSettings({ resilienceSettings: { comboCooldownWait: { enabled: false } } }),
    });
    const { value: res, elapsedMs } = await drive(promise, 10_000);
    assert.equal(calls.length, 1);
    assert.ok(elapsedMs < 2 * STEP_MS);
    assert.equal(res.status, 429);
  })
);

test(
  "C7 the 50 ms margin is counted INSIDE the budget: budget N x (hint+50) allows N waits, one ms less allows N-1",
  withFakeClock(async () => {
    // hint 1000 ms -> each wait = max(lock 150, 1000) + 50 = 1050 ms. maxWaitMs raised to 2000 so
    // normalization (budgetMs >= maxWaitMs) accepts a 2100 ms budget.
    const waitMs = 1_000 + MARGIN_MS;
    const settingsFor = (budgetMs: number) =>
      lockSettings({
        resilienceSettings: { comboCooldownWait: { maxWaitMs: 2_000, budgetMs } },
      });
    const dispatchesFor = async (budgetMs: number) => {
      clearAllModelLockouts();
      const { promise, calls } = run({
        dispatch: () => rateLimited(inMs(1_000)),
        settings: settingsFor(budgetMs),
      });
      const { value: res } = await drive(promise, 20_000);
      assert.equal(res.status, 429);
      return calls.length;
    };
    // Budget exactly 2 waits: 2 waits allowed -> 3 dispatches.
    assert.equal(await dispatchesFor(2 * waitMs), 3);
    // One ms less: the 2nd wait (1050) no longer fits the remaining 1049 -> 1 wait -> 2 dispatches.
    // If the margin were not deducted (decrement by waitMs - 50), 1099 would remain and a 2nd wait would fire.
    assert.equal(await dispatchesFor(2 * waitMs - 1), 2);
  })
);

// ───────────────── D. Retry-After value forms ─────────────────
// D1/D2: the HTTP `Retry-After` header, parsed by checkFallbackError (real function, real Headers).

function headerCooldown(value: string, provider: string | null = "openai") {
  const r = checkFallbackError(
    429,
    "rate limited",
    0,
    null,
    provider,
    new Headers({ "retry-after": value })
  );
  return { cooldownMs: r.cooldownMs, usedUpstreamRetryHint: r.usedUpstreamRetryHint === true };
}

test("D1 header Retry-After as delta-seconds is honored exactly (provider profile with upstream hints)", () => {
  assert.deepEqual(headerCooldown("30"), { cooldownMs: 30_000, usedUpstreamRetryHint: true });
  assert.deepEqual(headerCooldown("120"), { cooldownMs: 120_000, usedUpstreamRetryHint: true });
});

test("D2 header Retry-After as an HTTP-date IS parsed (via Date fallback), within ~1 s; a past date and an ISO string also behave", () => {
  const future = new Date(Date.now() + 45_000).toUTCString(); // "Fri, 18 Dec 2026 09:02:44 GMT"
  const r = headerCooldown(future);
  assert.equal(r.usedUpstreamRetryHint, true);
  assert.ok(r.cooldownMs > 43_000 && r.cooldownMs <= 45_000, `HTTP-date cooldown ${r.cooldownMs}`);
  const past = headerCooldown(new Date(Date.now() - 45_000).toUTCString());
  assert.deepEqual(
    past,
    { cooldownMs: 3_000, usedUpstreamRetryHint: false },
    "past date falls back to the profile base cooldown"
  );
  const iso = headerCooldown(new Date(Date.now() + 45_000).toISOString());
  assert.equal(
    iso.usedUpstreamRetryHint,
    true,
    "ISO-8601 (not valid per RFC 9110) is also accepted"
  );
});

test("D3 header Retry-After 0, negative, non-numeric, empty, decimal, exponent and unit-suffixed all fall back to the base cooldown (hint ignored)", () => {
  for (const v of ["0", "-5", "soon", "", "1.5", "1e9", "30 seconds", "+30"]) {
    assert.deepEqual(
      headerCooldown(v),
      { cooldownMs: 3_000, usedUpstreamRetryHint: false },
      `value ${JSON.stringify(v)}`
    );
  }
});

test("D4 header Retry-After is ignored entirely by a provider profile without upstream hints (claude profile): base 5 s whatever the value", () => {
  for (const v of ["30", new Date(Date.now() + 45_000).toUTCString(), "0"]) {
    assert.deepEqual(headerCooldown(v, "claude"), {
      cooldownMs: 5_000,
      usedUpstreamRetryHint: false,
    });
  }
});

// S1 note: honoring a genuine upstream reset exactly, even a very long one, is deliberate (#6863 and
// #7940: a real "Resets in 92h" must not be clamped). The 31.7-year figure below therefore reflects a
// missing sanity ceiling for absurd values, not a clamping bug.
test("D5 absurdly large header Retry-After (1e9 s) is passed through UNCAPPED as a 1e12 ms cooldown (about 31.7 years)", () => {
  const r = headerCooldown("1000000000");
  assert.deepEqual(r, { cooldownMs: 1_000_000_000_000, usedUpstreamRetryHint: true });
});

// D6..: the retry hint the combo reads from the 429 BODY (`retryAfter`). computeClosestRetryAfter is the
// function the combo uses to turn it into a wait; the combo tests then run the real loop.

test("D6 computeClosestRetryAfter: ISO string and HTTP-date work; a numeric value is read as epoch MILLISECONDS (so seconds => ~0 wait); numeric strings and junk give null", () => {
  const iso = computeClosestRetryAfter(inMs(45_000));
  assert.ok(iso.waitMs !== null && iso.waitMs > 44_000 && iso.waitMs <= 45_000);
  const httpDate = computeClosestRetryAfter(new Date(Date.now() + 45_000).toUTCString());
  assert.ok(
    httpDate.waitMs !== null && httpDate.waitMs > 43_000 && httpDate.waitMs <= 45_000,
    "HTTP-date handled"
  );
  assert.equal(
    computeClosestRetryAfter(30).waitMs,
    0,
    "30 (seconds) is treated as 30 ms after the epoch"
  );
  assert.equal(computeClosestRetryAfter(-5).waitMs, 0);
  assert.equal(computeClosestRetryAfter(1e9).waitMs, 0, "1e9 (seconds) is Jan 1970 in ms");
  assert.equal(computeClosestRetryAfter(0).waitMs, null);
  assert.equal(computeClosestRetryAfter("30").waitMs, null, "numeric STRING is not a date");
  assert.equal(computeClosestRetryAfter("abc").waitMs, null);
  assert.equal(computeClosestRetryAfter("").waitMs, null);
  assert.equal(computeClosestRetryAfter(null).waitMs, null);
});

function comboWaitFor(retryAfter: unknown) {
  return run({ dispatch: (n) => (n === 1 ? rateLimited(retryAfter) : ok()) });
}

test(
  "D7 combo with body retryAfter as an HTTP-date string: waited like an ISO hint (~45 s)",
  withFakeClock(async () => {
    const { promise, calls } = comboWaitFor(new Date(Date.now() + 45_000).toUTCString());
    const { value: res } = await drive(promise, 120_000);
    assert.equal(res.status, 200);
    const gap = calls[1] - calls[0];
    // HTTP-date has 1 s resolution (truncated), so the hint is up to 1 s shorter than 45 s.
    assert.ok(gap >= 44_000 && gap <= 45_100, `waited ${gap} ms`);
  })
);

test(
  'D8 combo with body retryAfter as numeric seconds (30), negative (-5), 1e9 or junk ("abc"): only the model lock (150 ms) + 50 ms margin is waited, the hint is effectively ignored (display side, toRetryAfterDisplayValue / normalizeRetryAfterSeconds, treats a number under 1e9 as seconds: out of scope here)',
  withFakeClock(async () => {
    for (const hint of [30, -5, 1e9, "abc", "30"]) {
      clearAllModelLockouts();
      const { promise, calls } = comboWaitFor(hint);
      const { value: res } = await drive(promise, 5_000);
      assert.equal(res.status, 200, `hint ${JSON.stringify(hint)}`);
      assert.equal(calls.length, 2, `hint ${JSON.stringify(hint)}`);
      const gap = calls[1] - calls[0];
      assert.ok(
        gap >= LOCK_BASE_MS + MARGIN_MS && gap < LOCK_BASE_MS + MARGIN_MS + 2 * STEP_MS,
        `hint ${JSON.stringify(hint)} waited ${gap} ms`
      );
    }
  })
);

test(
  "D9 combo with body retryAfter 0 (falsy) or absent: no wait at all, the 429 is returned immediately",
  withFakeClock(async () => {
    for (const hint of [0, undefined]) {
      clearAllModelLockouts();
      const { promise, calls } = comboWaitFor(hint);
      const { value: res, elapsedMs } = await drive(promise, 5_000);
      assert.equal(calls.length, 1, `hint ${String(hint)}`);
      assert.ok(elapsedMs < 2 * STEP_MS);
      assert.equal(res.status, 429);
    }
  })
);

test(
  "D10 combo with an absurd body hint (ISO date 1e9 seconds away): no wait, 429 with Retry-After of 1e9 s",
  withFakeClock(async () => {
    const { promise, calls } = comboWaitFor(inMs(1_000_000_000 * 1000));
    const { value: res, elapsedMs } = await drive(promise, 5_000);
    assert.equal(calls.length, 1);
    assert.ok(elapsedMs < 2 * STEP_MS);
    assert.equal(res.status, 429);
    assert.equal(Number(res.headers.get("retry-after")), 1_000_000_000);
  })
);

test(
  "D11 a 429 whose ONLY hint is the HTTP header Retry-After (no body retryAfter): the combo does NOT wait on it; 429 returned at once",
  withFakeClock(async () => {
    // NOTE: the fake target bypasses chatCore, so a real header-only 429 (chatCore may copy the header
    // into the body) is NOT covered by this test.
    const { promise, calls } = run({
      dispatch: () =>
        json(429, { error: { message: "rate limited (429)" } }, { "retry-after": "30" }),
    });
    const { value: res, elapsedMs } = await drive(promise, 5_000);
    assert.equal(
      calls.length,
      1,
      "wait entry needs earliestRetryAfter, which is only read from the body"
    );
    assert.ok(elapsedMs < 2 * STEP_MS);
    assert.equal(res.status, 429);
  })
);

test(
  "D12 header Retry-After 1e9 s records a model lock of ~31.7 years (uncapped, honored as an upstream reset)",
  withFakeClock(async () => {
    const { promise } = run({
      dispatch: () =>
        json(429, { error: { message: "rate limited (429)" } }, { "retry-after": "1000000000" }),
    });
    await drive(promise, 5_000);
    // A fake target has no connection, so the lock key uses an empty connectionId.
    const info = getModelLockoutInfo("openai", "", "gpt-4");
    assert.ok(info, "a model lock was recorded");
    assert.ok(
      (info!.remainingMs as number) > 365 * 24 * 3600 * 1000,
      `lock remaining ${info!.remainingMs} ms (expected > 1 year; header value was accepted without a cap)`
    );
  })
);

// ───────── E. desired behavior (gap fixes 2a, 2b, 2c) ─────────

const FLAG_429 = "ROUTING_DEADLINE_COOLDOWN_429";
const FLAG_CEILING = "ROUTING_COMBO_WAIT_CEILING_MS";
async function withEnv<T>(name: string, value: string | undefined, fn: () => Promise<T>) {
  const before = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  }
}

test(
  "E1 DESIRED (2a): a deadline-cut cooldown wait carries a Retry-After hint (on by default, status unchanged)",
  withFakeClock(async () => {
    const { promise } = run({
      dispatch: () => rateLimited(inMs(30_000)),
      config: { comboTimeoutMs: 2_000 },
    });
    const { value: res } = await drive(promise, 60_000);
    const retryAfter = Number(res.headers.get("retry-after"));
    assert.ok(
      Number.isFinite(retryAfter) && retryAfter >= 28 && retryAfter <= 31,
      `Retry-After ${retryAfter}`
    );
  })
);

test(
  `E1b DESIRED (2a): with ${FLAG_429}=1 the same cut is an actionable 429 with Retry-After; flag off keeps 504`,
  withFakeClock(async () => {
    await withEnv(FLAG_429, "1", async () => {
      const { promise } = run({
        dispatch: () => rateLimited(inMs(30_000)),
        config: { comboTimeoutMs: 2_000 },
      });
      const { value: res } = await drive(promise, 60_000);
      assert.equal(res.status, 429, "actionable status");
      const retryAfter = Number(res.headers.get("retry-after"));
      assert.ok(retryAfter >= 28 && retryAfter <= 31, `Retry-After ${retryAfter}`);
      assert.equal((await bodyOf(res)).error?.code, "routing_deadline");
    });
    clearAllModelLockouts();
    await withEnv(FLAG_429, "off", async () => {
      const { promise } = run({
        dispatch: () => rateLimited(inMs(30_000)),
        config: { comboTimeoutMs: 2_000 },
      });
      const { value: res } = await drive(promise, 60_000);
      assert.equal(res.status, 504);
    });
  })
);

test(
  "E2 DESIRED (2b): the deadline-cut body names the cause (cooldown / rate limit) and carries retry_after",
  withFakeClock(async () => {
    const { promise } = run({
      dispatch: () => rateLimited(inMs(30_000)),
      config: { comboTimeoutMs: 2_000 },
    });
    const { value: res } = await drive(promise, 60_000);
    const body = await bodyOf(res);
    assert.ok(
      body.error?.retry_after !== undefined || body.retryAfter !== undefined,
      "body should carry the retry hint"
    );
    assert.equal((body.error as { cause?: string }).cause, "cooldown_wait");
    assert.equal((body.error as { reason?: string }).reason, "rate_limit");
    assert.match(body.error?.message ?? "", /cooldown/i);
  })
);

test(
  "E2b the decoration never applies once the wait finished: a deadline that hits the REDISPATCH is still the bare 504",
  withFakeClock(async () => {
    // Wait ~30.05 s fits in a 40 s deadline; the redispatch then hangs until the deadline cuts it.
    // Execution is uncertain at that point, so no retry hint and no cooldown wording.
    const { promise, calls } = run({
      dispatch: (n) => (n === 1 ? rateLimited(inMs(30_000)) : new Promise<Response>(() => {})),
      config: { comboTimeoutMs: 40_000 },
    });
    const { value: res } = await drive(promise, 120_000);
    assert.equal(calls.length, 2);
    assert.equal(res.status, 504);
    assert.equal(res.headers.get("retry-after"), null);
    assert.equal((await bodyOf(res)).error?.retry_after, undefined);
  })
);

test(
  `E3 DESIRED (2c): with ${FLAG_CEILING}=120000 a combo with no comboTimeoutMs is not held past the ceiling by cooldown waits`,
  withFakeClock(async () => {
    await withEnv(FLAG_CEILING, "120000", async () => {
      const { promise, calls } = run({ dispatch: () => rateLimited(inMs(89_950)) });
      const { value: res, elapsedMs } = await drive(promise, 600_000);
      assert.ok(elapsedMs <= 120_000, `caller was held ${elapsedMs} ms`);
      assert.equal(calls.length, 2, "one 90 s wait fits the 120 s ceiling, a second does not");
      assert.equal(res.status, 429, "the upstream 429 with its Retry-After surfaces");
      assert.ok(Number(res.headers.get("retry-after")) >= 89);
    });
  })
);

test(
  `E3b ${FLAG_CEILING} unset (default) or invalid keeps today's 270 s worst case; an explicit comboTimeoutMs is untouched by the ceiling`,
  withFakeClock(async () => {
    for (const value of [undefined, "", "0", "-5", "abc", "off"]) {
      clearAllModelLockouts();
      await withEnv(FLAG_CEILING, value, async () => {
        const { promise, calls } = run({ dispatch: () => rateLimited(inMs(89_950)) });
        const { elapsedMs } = await drive(promise, 600_000);
        assert.equal(calls.length, 4, `value ${JSON.stringify(value)}`);
        assert.ok(elapsedMs >= 270_000, `elapsed ${elapsedMs}`);
      });
    }
    clearAllModelLockouts();
    // Explicit deadline wins: ceiling 5 s does not shorten a combo that set comboTimeoutMs 200 s.
    await withEnv(FLAG_CEILING, "5000", async () => {
      const { promise, calls } = run({
        dispatch: (n) => (n === 1 ? rateLimited(inMs(30_000)) : ok()),
        config: { comboTimeoutMs: 200_000 },
      });
      const { value: res } = await drive(promise, 120_000);
      assert.equal(res.status, 200);
      assert.equal(calls.length, 2);
    });
  })
);

// ───────── F. challenger follow-up (2026-12-20): pins for the hint plumbing ─────────

const { lockModel } = await import("../../open-sse/services/accountFallback.ts");
const { withDeadlineCooldownHint, beginCooldownWait } = await import(
  "../../open-sse/services/combo/deadlineCooldownHint.ts"
);
const { markRoutingTerminal } = await import("../../open-sse/services/combo/routingAttemptSafety.ts");

test(
  "F1 the cooldown REASON from the real lockout is passed through to the body (a non-rate_limit reason survives)",
  withFakeClock(async () => {
    // The 429 writes a short rate_limit lock; the dispatch also parks a longer 'overloaded' lock, the
    // one getModelLockoutInfo returns, so decision.reason (not a constant) must reach the body.
    for (const reason of ["overloaded", "server_error", "transient"]) {
      clearAllModelLockouts();
      const { promise } = run({
        dispatch: () => {
          lockModel("openai", "", "gpt-4", reason, 30_000);
          return rateLimited(inMs(30_000));
        },
        config: { comboTimeoutMs: 2_000 },
      });
      const { value: res } = await drive(promise, 60_000);
      const body = await bodyOf(res);
      assert.equal((body.error as { reason?: string }).reason, reason, `reason ${reason}`);
      assert.equal((body.error as { cause?: string }).cause, "cooldown_wait");
    }
  })
);

test("F2 beginCooldownWait keeps a transient lockout reason and sanitizes anything else to rate_limit", () => {
  const hint = { untilMs: null as number | null, reason: null as string | null };
  beginCooldownWait(hint, 1000, "overloaded", 0);
  assert.equal(hint.reason, "overloaded");
  for (const bad of [null, undefined, "", "UPPER", "has space", "x".repeat(40), "a-b", 5 as never]) {
    beginCooldownWait(hint, 1000, bad as never, 0);
    assert.equal(hint.reason, "rate_limit", `reason ${String(bad)}`);
  }
});

test("F3 withDeadlineCooldownHint touches ONLY a terminal 504: non-terminal 504 and other statuses pass through untouched", async () => {
  const hint = { untilMs: 31_000, reason: "rate_limit" };
  const make = (status: number, terminal: boolean) => {
    const response = new Response(JSON.stringify({ error: { code: "routing_deadline" } }), {
      status,
      headers: { "Content-Type": "application/json" },
    });
    return terminal ? markRoutingTerminal(response) : response;
  };
  const plain504 = make(504, false);
  assert.equal(withDeadlineCooldownHint(plain504, hint, 1000), plain504, "non-terminal 504 returned as is");
  assert.equal(plain504.headers.get("retry-after"), null);
  for (const status of [200, 429, 502, 503]) {
    const other = make(status, true);
    assert.equal(withDeadlineCooldownHint(other, hint, 1000), other, `status ${status} returned as is`);
  }
  const noHint = make(504, true);
  assert.equal(withDeadlineCooldownHint(noHint, { untilMs: null, reason: null }, 1000), noHint, "no live wait");
  assert.equal(withDeadlineCooldownHint(noHint, undefined, 1000), noHint, "no hint at all");
  // Control: the same inputs with a terminal 504 and a live wait ARE decorated.
  const decorated = withDeadlineCooldownHint(make(504, true), hint, 1000);
  assert.equal(decorated.headers.get("retry-after"), "30");
  assert.equal(((await decorated.json()) as ErrorBody).error?.retry_after, 30);
});

function nestedCombos(outerConfig: Record<string, unknown>, innerConfig: Record<string, unknown>) {
  comboSeq += 1;
  const inner = {
    name: `retry-path-2-inner-${comboSeq}`,
    strategy: "priority",
    models: ["openai/gpt-4"],
    config: { maxRetries: 0, retryDelayMs: 0, fallbackDelayMs: 0, maxSetRetries: 0, ...innerConfig },
  };
  const outer = {
    name: `retry-path-2-outer-${comboSeq}`,
    strategy: "priority",
    models: [{ kind: "combo-ref", comboName: inner.name }],
    config: {
      nestedComboMode: "execute",
      maxRetries: 0,
      retryDelayMs: 0,
      fallbackDelayMs: 0,
      maxSetRetries: 0,
      ...outerConfig,
    },
  };
  return { inner, outer };
}

function runNested(outer: unknown, inner: unknown, dispatch: Dispatch) {
  const calls: number[] = [];
  const promise = handleComboChat({
    body: { model: "openai/gpt-4" },
    combo: outer,
    handleSingleModel: async () => {
      calls.push(Date.now());
      return dispatch(calls.length);
    },
    isModelAvailable: async () => true,
    log: createLog() as never,
    settings: lockSettings(),
    allCombos: [outer, inner],
  } as never);
  return { promise, calls };
}

test(
  "F4 nested combos: a wait inside the INNER combo is cut by the OUTER deadline and the outer response carries the hint (one shared hint)",
  withFakeClock(async () => {
    const { inner, outer } = nestedCombos({ comboTimeoutMs: 2_000 }, {});
    const { promise, calls } = runNested(outer, inner, () => rateLimited(inMs(30_000)));
    const { value: res } = await drive(promise, 60_000);
    assert.equal(calls.length, 1, "the inner combo dispatched once and is waiting when the outer deadline hits");
    assert.equal(res.status, 504);
    const retryAfter = Number(res.headers.get("retry-after"));
    assert.ok(retryAfter >= 28 && retryAfter <= 31, `Retry-After ${retryAfter}`);
    const body = await bodyOf(res);
    assert.equal((body.error as { cause?: string }).cause, "cooldown_wait");
    assert.equal(body.error?.code, "routing_deadline");
  })
);

test(
  "F5 nested combos: the outer redispatch cut after the wait finished stays the bare 504 (the shared hint was cleared by the inner wait's end)",
  withFakeClock(async () => {
    const { inner, outer } = nestedCombos({ comboTimeoutMs: 40_000 }, {});
    const { promise, calls } = runNested(outer, inner, (n) =>
      n === 1 ? rateLimited(inMs(30_000)) : new Promise<Response>(() => {})
    );
    const { value: res } = await drive(promise, 120_000);
    assert.equal(calls.length, 2);
    assert.equal(res.status, 504);
    assert.equal(res.headers.get("retry-after"), null);
  })
);

test("F6 decorating twice is idempotent (why a nested call that decorated too would be harmless; the outermost-owns rule only avoids the extra rebuild)", async () => {
  const hint = { untilMs: 31_000, reason: "overloaded" };
  const bare = markRoutingTerminal(
    new Response(JSON.stringify({ error: { code: "routing_deadline" } }), { status: 504 })
  );
  const once = withDeadlineCooldownHint(bare, hint, 1000);
  const onceBody = await once.clone().text();
  const twice = withDeadlineCooldownHint(once, hint, 1000);
  assert.equal(twice.status, once.status);
  assert.equal(twice.headers.get("retry-after"), once.headers.get("retry-after"));
  assert.equal(await twice.text(), onceBody);
  await withEnv(FLAG_429, "1", async () => {
    const decorated429 = withDeadlineCooldownHint(
      markRoutingTerminal(new Response("{}", { status: 504 })),
      hint,
      1000
    );
    assert.equal(decorated429.status, 429);
    assert.equal(withDeadlineCooldownHint(decorated429, hint, 1000), decorated429, "a 429 is never re-decorated");
  });
});
