/**
 * ROUTING_QUOTA_SWR and ROUTING_SELECTION_PHASE_TIMING (both default off), 2026-12-12.
 *
 * Trace a9fcd24d: the auto candidate build awaited one live quota fetch per connection and took
 * 9015 ms against 64 to 88 ms warm. SWR serves a last-known quota (or races a cold fetch against
 * 1500 ms and falls back to today's fail-open "unknown quota" null); phase timing names the slow
 * step. Neither flag may change scoring, the candidate set, pins or exclusions.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quota-swr-20261212-"));
process.env.DATA_DIR = dir;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const swr = await import("../../open-sse/services/combo/quotaStrategies.ts");
const timing = await import("../../open-sse/services/combo/selectionPhaseTiming.ts");
const { buildAutoCandidates } = await import("../../open-sse/services/combo.ts");
const { registerQuotaFetcher } = await import("../../open-sse/services/quotaPreflight.ts");
const { resolveResilienceSettings } = await import("../../src/lib/resilience/settings.ts");
const { resolveResetWindowConfig } = await import("../../open-sse/services/combo/quotaScoring.ts");
const dbCore = await import("../../src/lib/db/core.ts");

const SWR_ENV = swr.ROUTING_QUOTA_SWR_ENV;
const TIMING_ENV = timing.ROUTING_SELECTION_PHASE_TIMING_ENV;

function restoreEnv(name: string, prior: string | undefined) {
  if (prior === undefined) delete process.env[name];
  else process.env[name] = prior;
}

// Resolves to "pending" if the promise has not settled by the next macrotask turn.
async function settledOrPending<T>(p: Promise<T>): Promise<T | "pending"> {
  return Promise.race([p, new Promise<"pending">((r) => setImmediate(() => r("pending")))]);
}

const warnLog = () => {
  const calls: unknown[][] = [];
  return { calls, warn: (...args: unknown[]) => void calls.push(args) };
};

describe("quotaForSelection (ROUTING_QUOTA_SWR)", () => {
  let clock = 1_000_000;
  const now = () => clock;

  beforeEach(() => {
    swr.__resetQuotaSwrForTests();
    clock = 1_000_000;
    mock.timers.enable({ apis: ["setTimeout"] });
  });
  afterEach(() => {
    mock.timers.reset();
    swr.__resetQuotaSwrForTests();
  });

  test("flag is off unless explicitly enabled, read at call time", () => {
    const prior = process.env[SWR_ENV];
    try {
      delete process.env[SWR_ENV];
      assert.equal(swr.isQuotaSwrEnabled(), false);
      process.env[SWR_ENV] = "0";
      assert.equal(swr.isQuotaSwrEnabled(), false);
      process.env[SWR_ENV] = "1";
      assert.equal(swr.isQuotaSwrEnabled(), true);
      process.env[SWR_ENV] = "off";
      assert.equal(swr.isQuotaSwrEnabled(), false);
    } finally {
      restoreEnv(SWR_ENV, prior);
    }
  });

  test("cold fetch that finishes inside the race returns its value", async () => {
    const quota = { percentUsed: 0.2 };
    const p = swr.quotaForSelection({
      key: "p:a",
      fetch: async () => quota,
      quotaCutoffEnabled: false,
      now,
    });
    assert.equal(await p, quota);
  });

  test("fresh last-known returns without awaiting the fetch", async () => {
    const first = { percentUsed: 0.1 };
    await swr.quotaForSelection({
      key: "p:a",
      fetch: async () => first,
      quotaCutoffEnabled: false,
      now,
    });
    clock += 5_000;
    let fetchStarted = 0;
    const hung = new Promise<unknown>(() => {});
    const p = swr.quotaForSelection({
      key: "p:a",
      fetch: () => {
        fetchStarted++;
        return hung;
      },
      quotaCutoffEnabled: false,
      now,
    });
    assert.equal(await settledOrPending(p), first, "served from last-known while fetch is hung");
    assert.equal(fetchStarted, 1, "refresh still started in the background");
  });

  test("stale-while-revalidate: old value now, new value on the next call", async () => {
    const oldQuota = { percentUsed: 0.1 };
    const newQuota = { percentUsed: 0.9 };
    await swr.quotaForSelection({
      key: "p:a",
      fetch: async () => oldQuota,
      quotaCutoffEnabled: false,
      now,
    });
    clock += 300_000; // 5 min: within the 10 min cap
    let release!: (v: unknown) => void;
    const slow = new Promise<unknown>((r) => (release = r));
    const served = await swr.quotaForSelection({
      key: "p:a",
      fetch: () => slow,
      quotaCutoffEnabled: false,
      now,
    });
    assert.equal(served, oldQuota);
    release(newQuota);
    await settledOrPending(slow);
    await new Promise((r) => setImmediate(r));
    const next = await swr.quotaForSelection({
      key: "p:a",
      fetch: async () => ({ percentUsed: 0.5 }),
      quotaCutoffEnabled: false,
      now,
    });
    assert.equal(next, newQuota, "background refresh replaced the last-known value");
  });

  test("last-known older than 10 minutes is not served", async () => {
    await swr.quotaForSelection({
      key: "p:a",
      fetch: async () => ({ percentUsed: 0.1 }),
      quotaCutoffEnabled: false,
      now,
    });
    assert.equal(swr.QUOTA_SWR_LAST_KNOWN_TTL_MS, 600_000);
    clock += 600_000; // literal on purpose: removing the 10 min expiry must fail this test
    const p = swr.quotaForSelection({
      key: "p:a",
      fetch: () => new Promise<unknown>(() => {}),
      quotaCutoffEnabled: false,
      now,
    });
    mock.timers.tick(1500);
    assert.equal(await p, null);
  });

  test("cold race: a hung fetch yields null at 1500 ms, not before", async () => {
    assert.equal(swr.QUOTA_SWR_COLD_RACE_MS, 1500);
    const p = swr.quotaForSelection({
      key: "p:cold",
      fetch: () => new Promise<unknown>(() => {}),
      quotaCutoffEnabled: false,
      now,
    });
    mock.timers.tick(1499);
    assert.equal(await settledOrPending(p), "pending");
    mock.timers.tick(1);
    assert.equal(await p, null);
  });

  test("the fetch that lost the race still completes and populates the last-known map", async () => {
    let release!: (v: unknown) => void;
    const late = new Promise<unknown>((r) => (release = r));
    const p = swr.quotaForSelection({
      key: "p:late",
      fetch: () => late,
      quotaCutoffEnabled: false,
      now,
    });
    mock.timers.tick(1500);
    assert.equal(await p, null);
    assert.equal(swr.__quotaSwrSizesForTests().lastKnown, 0);
    const quota = { percentUsed: 0.4 };
    release(quota);
    await new Promise((r) => setImmediate(r));
    assert.equal(swr.__quotaSwrSizesForTests().lastKnown, 1);
    const hung = new Promise<unknown>(() => {});
    const again = swr.quotaForSelection({
      key: "p:late",
      fetch: () => hung,
      quotaCutoffEnabled: false,
      now,
    });
    assert.equal(await settledOrPending(again), quota);
  });

  test("at most one in-flight refresh per key", async () => {
    let started = 0;
    let release!: (v: unknown) => void;
    const slow = new Promise<unknown>((r) => (release = r));
    const fetch = () => {
      started++;
      return slow;
    };
    const a = swr.quotaForSelection({ key: "p:d", fetch, quotaCutoffEnabled: false, now });
    const b = swr.quotaForSelection({ key: "p:d", fetch, quotaCutoffEnabled: false, now });
    const c = swr.quotaForSelection({ key: "p:other", fetch, quotaCutoffEnabled: false, now });
    assert.equal(started, 2, "one for p:d, one for p:other");
    const quota = { percentUsed: 0.3 };
    release(quota);
    assert.equal(await a, quota);
    assert.equal(await b, quota);
    assert.equal(await c, quota);
    assert.equal(swr.__quotaSwrSizesForTests().inflight, 0, "in-flight entry removed on settle");
  });

  test("a refresh hung past 30 s is replaced instead of pinning the key", async () => {
    let started = 0;
    const hang = () => {
      started++;
      return new Promise<unknown>(() => {});
    };
    void swr.quotaForSelection({ key: "p:h", fetch: hang, quotaCutoffEnabled: false, now });
    clock += 31_000;
    void swr.quotaForSelection({ key: "p:h", fetch: hang, quotaCutoffEnabled: false, now });
    assert.equal(started, 2);
  });

  test("rejection and synchronous throw are swallowed, logged once, and never unhandled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const log = warnLog();
      const r1 = await swr.quotaForSelection({
        key: "p:rej",
        fetch: () => Promise.reject(new Error("upstream 500 token=SECRET-VALUE-123")),
        quotaCutoffEnabled: false,
        log,
        now,
      });
      assert.equal(r1, null);
      const r2 = await swr.quotaForSelection({
        key: "p:throw",
        fetch: () => {
          throw new Error("boom");
        },
        quotaCutoffEnabled: false,
        log,
        now,
      });
      assert.equal(r2, null);
      await new Promise((r) => setImmediate(r));
      assert.equal(log.calls.length, 2);
      assert.equal(swr.__quotaSwrSizesForTests().lastKnown, 0, "failure is not remembered");
      assert.equal(swr.__quotaSwrSizesForTests().inflight, 0);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a stale value survives a failed refresh (served until the cap), a null result is not stored", async () => {
    const good = { percentUsed: 0.1 };
    await swr.quotaForSelection({
      key: "p:s",
      fetch: async () => good,
      quotaCutoffEnabled: false,
      now,
    });
    clock += 100_000;
    const served = await swr.quotaForSelection({
      key: "p:s",
      fetch: async () => null,
      quotaCutoffEnabled: false,
      now,
    });
    assert.equal(served, good);
    await new Promise((r) => setImmediate(r));
    clock += 100_000;
    const again = await swr.quotaForSelection({
      key: "p:s",
      fetch: async () => null,
      quotaCutoffEnabled: false,
      now,
    });
    assert.equal(again, good, "null never overwrote the last-known value");
  });

  test("last-known map is bounded at 512 entries, oldest dropped", async () => {
    for (let i = 0; i < 600; i++) {
      await swr.quotaForSelection({
        key: `p:${i}`,
        fetch: async () => ({ i }),
        quotaCutoffEnabled: false,
        now,
      });
    }
    assert.equal(swr.QUOTA_SWR_MAX_ENTRIES, 512);
    assert.equal(swr.__quotaSwrSizesForTests().lastKnown, 512);
    // p:0 was evicted, so it is a cold key again; p:599 is still served.
    const hung = new Promise<unknown>(() => {});
    assert.deepEqual(
      await settledOrPending(
        swr.quotaForSelection({ key: "p:599", fetch: () => hung, quotaCutoffEnabled: false, now })
      ),
      { i: 599 }
    );
    const evicted = swr.quotaForSelection({
      key: "p:0",
      fetch: () => new Promise<unknown>(() => {}),
      quotaCutoffEnabled: false,
      now,
    });
    assert.equal(await settledOrPending(evicted), "pending");
    mock.timers.tick(1500);
    assert.equal(await evicted, null);
  });

  test("quota cutoff enabled caps staleness at 60 s; disabled allows up to 10 min", async () => {
    assert.equal(swr.QUOTA_SWR_CUTOFF_TTL_MS, 60_000);
    const old = { percentUsed: 0.1 };
    for (const key of ["p:cutoff", "p:nocutoff"]) {
      await swr.quotaForSelection({
        key,
        fetch: async () => old,
        quotaCutoffEnabled: false,
        now,
      });
    }
    clock += 59_000;
    const hung = () => new Promise<unknown>(() => {});
    assert.equal(
      await settledOrPending(
        swr.quotaForSelection({ key: "p:cutoff", fetch: hung, quotaCutoffEnabled: true, now })
      ),
      old,
      "59 s old is still served under the cutoff cap"
    );
    clock += 2_000; // 61 s
    const capped = swr.quotaForSelection({
      key: "p:cutoff",
      fetch: hung,
      quotaCutoffEnabled: true,
      now,
    });
    assert.equal(await settledOrPending(capped), "pending", "61 s old is not served under cutoff");
    mock.timers.tick(1500);
    assert.equal(
      await capped,
      null,
      "a stale HEADROOM reading past the 60 s cap is never returned: fail-open unknown"
    );
    assert.equal(
      await settledOrPending(
        swr.quotaForSelection({ key: "p:nocutoff", fetch: hung, quotaCutoffEnabled: false, now })
      ),
      old,
      "61 s old is served when no cutoff is configured"
    );
  });
});

test("preflight on: stale headroom 2 min old + slow refresh -> null; stale exhausted -> exhausted value", async () => {
  swr.__resetQuotaSwrForTests();
  let clock = 3_000_000;
  const now = () => clock;
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const exhaustedShapes = [
      { limitReached: true },
      { percentUsed: 1 },
      { windows: { weekly: { percentUsed: 1 } } },
    ];
    const headroom = { percentUsed: 0.2, windows: { weekly: { percentUsed: 0.2 } } };
    const cases: Array<[string, unknown, unknown]> = [
      ["p:headroom", headroom, null],
      ...exhaustedShapes.map((q, i) => [`p:ex${i}`, q, q] as [string, unknown, unknown]),
    ];
    for (const [key, seed] of cases) {
      await swr.quotaForSelection({ key, fetch: async () => seed, quotaCutoffEnabled: true, now });
    }
    clock += 120_000;
    const pending = cases.map(([key]) =>
      swr.quotaForSelection({
        key,
        fetch: () => new Promise<unknown>(() => {}),
        quotaCutoffEnabled: true,
        now,
      })
    );
    mock.timers.tick(1500);
    const results = await Promise.all(pending);
    cases.forEach(([key, , expected], i) => assert.deepEqual(results[i], expected, key));
  } finally {
    mock.timers.reset();
    swr.__resetQuotaSwrForTests();
  }
});

test("a superseded refresh never overwrites a newer last-known value", async () => {
  swr.__resetQuotaSwrForTests();
  let clock = 4_000_000;
  const now = () => clock;
  try {
    let releaseOld!: (v: unknown) => void;
    const oldFetch = new Promise<unknown>((r) => (releaseOld = r));
    void swr.quotaForSelection({
      key: "p:sup",
      fetch: () => oldFetch,
      quotaCutoffEnabled: false,
      now,
    });
    clock += 31_000; // past the 30 s in-flight limit: the next call replaces the refresh
    const fresh = { percentUsed: 0.3, marker: "new" };
    assert.equal(
      await swr.quotaForSelection({
        key: "p:sup",
        fetch: async () => fresh,
        quotaCutoffEnabled: false,
        now,
      }),
      fresh
    );
    clock += 1_000;
    releaseOld({ percentUsed: 0.9, marker: "old" }); // the OLD refresh finally completes
    await new Promise((r) => setImmediate(r));
    const hung = new Promise<unknown>(() => {});
    assert.equal(
      await settledOrPending(
        swr.quotaForSelection({ key: "p:sup", fetch: () => hung, quotaCutoffEnabled: false, now })
      ),
      fresh,
      "last-known is still the newer reading"
    );
  } finally {
    swr.__resetQuotaSwrForTests();
  }
});

test("old refresh A replaced by B, B returns null and clears the entry, A then completes: A does not publish", async () => {
  swr.__resetQuotaSwrForTests();
  let clock = 6_000_000;
  const now = () => clock;
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let releaseA!: (v: unknown) => void;
    const fetchA = new Promise<unknown>((r) => (releaseA = r));
    void swr.quotaForSelection({
      key: "p:race",
      fetch: () => fetchA,
      quotaCutoffEnabled: false,
      now,
    });
    clock += 31_000; // A is past the 30 s in-flight limit: B replaces it
    const b = swr.quotaForSelection({
      key: "p:race",
      fetch: async () => null,
      quotaCutoffEnabled: false,
      now,
    });
    assert.equal(await b, null);
    await new Promise((r) => setImmediate(r)); // B's finally has cleared the in-flight entry
    assert.equal(swr.__quotaSwrSizesForTests().inflight, 0);
    releaseA({ marker: "stale-A" });
    await new Promise((r) => setImmediate(r));
    assert.equal(swr.__quotaSwrSizesForTests().lastKnown, 0, "A must not publish");
    const next = swr.quotaForSelection({
      key: "p:race",
      fetch: () => new Promise<unknown>(() => {}),
      quotaCutoffEnabled: false,
      now,
    });
    mock.timers.tick(1500);
    assert.equal(await next, null, "the next call must not return A's data");
  } finally {
    mock.timers.reset();
    swr.__resetQuotaSwrForTests();
  }
});

test("a key evicted from the 512-entry in-flight map while its refresh runs does not publish", async () => {
  swr.__resetQuotaSwrForTests();
  const now = () => 7_000_000;
  let releaseFirst!: (v: unknown) => void;
  const first = new Promise<unknown>((r) => (releaseFirst = r));
  void swr.quotaForSelection({
    key: "p:evict-0",
    fetch: () => first,
    quotaCutoffEnabled: false,
    now,
  });
  // 512 more distinct keys with hung fetches push p:evict-0 out of the in-flight map.
  for (let i = 1; i <= 512; i++) {
    void swr.quotaForSelection({
      key: `p:evict-${i}`,
      fetch: () => new Promise<unknown>(() => {}),
      quotaCutoffEnabled: false,
      now,
    });
  }
  assert.equal(swr.__quotaSwrSizesForTests().inflight, 512);
  releaseFirst({ marker: "evicted" });
  await new Promise((r) => setImmediate(r));
  // Acceptable: it costs only one skipped cache write; the caller that was racing still got the
  // value, and the next call refetches. Never a stale or wrong value.
  assert.equal(swr.__quotaSwrSizesForTests().lastKnown, 0);
  swr.__resetQuotaSwrForTests();
});

test("a superseded refresh that completes while the newer one is still in flight does not write", async () => {
  swr.__resetQuotaSwrForTests();
  let clock = 5_000_000;
  const now = () => clock;
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let releaseOld!: (v: unknown) => void;
    const oldFetch = new Promise<unknown>((r) => (releaseOld = r));
    void swr.quotaForSelection({
      key: "p:sup2",
      fetch: () => oldFetch,
      quotaCutoffEnabled: false,
      now,
    });
    clock += 31_000;
    const newerHung = new Promise<unknown>(() => {});
    void swr.quotaForSelection({
      key: "p:sup2",
      fetch: () => newerHung,
      quotaCutoffEnabled: false,
      now,
    });
    releaseOld({ marker: "old" });
    await new Promise((r) => setImmediate(r));
    assert.equal(swr.__quotaSwrSizesForTests().lastKnown, 0);
  } finally {
    mock.timers.reset();
    swr.__resetQuotaSwrForTests();
  }
});

test("reviewer case: cutoff on, last-known limitReached 2 min old, refresh slower than 1500 ms -> the exhausted value, not null", async () => {
  // Kept inside its own describe-less test: it needs the same timer and state setup.
  swr.__resetQuotaSwrForTests();
  let clock = 2_000_000;
  const now = () => clock;
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const exhausted = { limitReached: true, percentUsed: 1 };
    await swr.quotaForSelection({
      key: "p:exhausted",
      fetch: async () => exhausted,
      quotaCutoffEnabled: true,
      now,
    });
    clock += 120_000; // past the 60 s preflight cap, under 10 min
    const p = swr.quotaForSelection({
      key: "p:exhausted",
      fetch: () => new Promise<unknown>(() => {}),
      quotaCutoffEnabled: true,
      now,
    });
    assert.equal(await settledOrPending(p), "pending");
    mock.timers.tick(1500);
    assert.equal(await p, exhausted);
    // Truly cold and past-10-minute keys still resolve null.
    clock += 600_000;
    const stale = swr.quotaForSelection({
      key: "p:exhausted",
      fetch: () => new Promise<unknown>(() => {}),
      quotaCutoffEnabled: true,
      now,
    });
    mock.timers.tick(1500);
    assert.equal(await stale, null);
  } finally {
    mock.timers.reset();
    swr.__resetQuotaSwrForTests();
  }
});

describe("buildAutoCandidates quota path", () => {
  const PROVIDER = "openai";
  const connId = (n: number) => `swr-conn-${n}`;
  const targets = [1, 2].map((n) => ({
    kind: "model",
    provider: PROVIDER,
    modelStr: `${PROVIDER}/gpt-4o`,
    stepId: `step-${n}`,
    executionKey: `${PROVIDER}/gpt-4o@${connId(n)}`,
    connectionId: connId(n),
  }));
  let fetchCalls: string[] = [];
  let release: (() => void) | null = null;
  let gate: Promise<void> | null = null;
  let quotaFor: (id: string) => unknown = () => ({ used: 25, total: 100, percentUsed: 0.25 });
  let priorSwr: string | undefined;

  const build = (
    cutoff = false
  ): Promise<Array<Record<string, unknown> & { quotaRemaining: number }>> =>
    buildAutoCandidates(
      targets as never,
      "swr-combo",
      null,
      resolveResetWindowConfig(null),
      (cutoff
        ? {
            ...resolveResilienceSettings(null),
            quotaPreflight: { ...resolveResilienceSettings(null).quotaPreflight, enabled: true },
          }
        : null) as never,
      false
    ) as never;

  beforeEach(() => {
    priorSwr = process.env[SWR_ENV];
    delete process.env[SWR_ENV];
    swr.__resetQuotaSwrForTests();
    fetchCalls = [];
    gate = null;
    release = null;
    quotaFor = () => ({ used: 25, total: 100, percentUsed: 0.25 });
    registerQuotaFetcher(PROVIDER, async (connectionId: string) => {
      fetchCalls.push(connectionId);
      if (gate) await gate;
      return quotaFor(connectionId) as never;
    });
  });
  afterEach(() => {
    restoreEnv(SWR_ENV, priorSwr);
    swr.__resetQuotaSwrForTests();
  });

  test("flag off: one awaited fetch per connection per build, no cross-build reuse", async () => {
    const a = await build();
    assert.deepEqual(fetchCalls.sort(), [connId(1), connId(2)]);
    assert.equal(a[0].quotaRemaining, 75, "quota from the fetcher drives quotaRemaining");
    await build();
    assert.equal(fetchCalls.length, 4, "default TTL 0: every build fetches again, as before");
    assert.deepEqual(swr.__quotaSwrSizesForTests(), { lastKnown: 0, inflight: 0 });
  });

  test("flag off: a slow fetcher blocks the build until it answers (today's behaviour)", async () => {
    gate = new Promise<void>((r) => (release = r));
    const p = build();
    assert.equal(await settledOrPending(p), "pending");
    release!();
    const out = await p;
    assert.equal(out[0].quotaRemaining, 75);
  });

  test("flag on vs off: identical candidates when the fetcher answers inside the race", async () => {
    const off = await build();
    process.env[SWR_ENV] = "1";
    swr.__resetQuotaSwrForTests();
    const on = await build();
    assert.equal(on.length, off.length);
    // Only wall-clock stamps (evaluatedAt, acquiredAt) may differ between two builds.
    const stable = (value: unknown) =>
      JSON.parse(
        JSON.stringify(value, (key, v) =>
          key === "evaluatedAt" || key === "acquiredAt" ? "<time>" : v
        )
      );
    assert.deepEqual(stable(on), stable(off));
  });

  test("flag on: second build serves last-known without waiting on a hung refresh", async () => {
    process.env[SWR_ENV] = "1";
    const first = await build();
    assert.equal(first[0].quotaRemaining, 75);
    gate = new Promise<void>(() => {}); // refresh would hang forever
    quotaFor = () => ({ used: 90, total: 100, percentUsed: 0.9 });
    const second = await settledOrPending(build());
    assert.notEqual(second, "pending");
    assert.equal((second as Array<{ quotaRemaining: number }>)[0].quotaRemaining, 75);
  });

  test("flag on: cold build with a hung fetcher falls back to unknown quota (100, fail-open)", async () => {
    process.env[SWR_ENV] = "1";
    gate = new Promise<void>(() => {});
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const p = build();
      // The build awaits real I/O before the quota race starts: wait until the race timer exists.
      for (let i = 0; i < 200 && fetchCalls.length < 2; i++)
        await new Promise((r) => setImmediate(r));
      assert.equal(fetchCalls.length, 2, "both fetches were started (not skipped)");
      mock.timers.tick(1500);
      const out = await p;
      assert.equal(out.length, 2, "candidate set unchanged");
      assert.equal(out[0].quotaRemaining, 100);
      assert.equal(out[0].quotaCutoffBlocked, false);
    } finally {
      mock.timers.reset();
    }
  });

  test("flag on with quota cutoff configured: exhausted connection is still cut off from a fresh fetch", async () => {
    process.env[SWR_ENV] = "1";
    quotaFor = () => ({ used: 100, total: 100, percentUsed: 1 });
    const out = await build(true);
    assert.equal(out[0].quotaCutoffBlocked, true);
  });
});

describe("phaseMark (ROUTING_SELECTION_PHASE_TIMING)", () => {
  let t = 5_000;
  let lines: string[] = [];
  let prior: string | undefined;

  beforeEach(() => {
    prior = process.env[TIMING_ENV];
    delete process.env[TIMING_ENV];
    t = 5_000;
    lines = [];
    timing.__setPhaseTimingForTests({ now: () => t, sink: (line) => void lines.push(line) });
  });
  afterEach(() => {
    restoreEnv(TIMING_ENV, prior);
    timing.__setPhaseTimingForTests();
  });

  test("flag off: phaseNow is 0 and nothing is ever logged", () => {
    const t0 = timing.phaseNow();
    assert.equal(t0, 0);
    t += 60_000;
    timing.phaseMark("selection.x", t0);
    timing.phaseMark("selection.x", 4_000, { provider: "p", connectionId: "c" });
    assert.deepEqual(lines, []);
  });

  test("flag on: logs only phases strictly over 1000 ms", () => {
    process.env[TIMING_ENV] = "1";
    const t0 = timing.phaseNow();
    assert.ok(t0 > 0);
    t += 1000;
    timing.phaseMark("selection.exactly", t0);
    assert.deepEqual(lines, []);
    t += 1;
    timing.phaseMark("selection.over", t0);
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.deepEqual(entry, { event: "selection_phase_slow", label: "selection.over", ms: 1001 });
  });

  test("per-fetch mark carries provider and connectionId and nothing else", () => {
    process.env[TIMING_ENV] = "true";
    const t0 = timing.phaseNow();
    t += 9015;
    timing.phaseMark("candidates.quota_fetch", t0, {
      provider: "codex",
      connectionId: "conn-abc",
      // Anything not on the whitelist must never reach the line.
      ...({ accessToken: "sk-LEAK", email: "a@b.c", accountId: "acct-1" } as object),
    });
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.deepEqual(entry, {
      event: "selection_phase_slow",
      label: "candidates.quota_fetch",
      ms: 9015,
      provider: "codex",
      connectionId: "conn-abc",
    });
    assert.doesNotMatch(lines[0], /sk-LEAK|a@b\.c|acct-1/);
  });

  test("flag is read at call time: switching on mid-phase cannot log a bogus duration", () => {
    const t0 = timing.phaseNow(); // flag off here: 0
    process.env[TIMING_ENV] = "1";
    t += 9_000;
    timing.phaseMark("selection.midflip", t0);
    assert.deepEqual(lines, []);
    // Switching off mid-phase also logs nothing.
    const t1 = timing.phaseNow();
    delete process.env[TIMING_ENV];
    t += 9_000;
    timing.phaseMark("selection.midflip2", t1);
    assert.deepEqual(lines, []);
  });

  test("a throwing sink never reaches the caller", () => {
    process.env[TIMING_ENV] = "1";
    timing.__setPhaseTimingForTests({
      now: () => t,
      sink: () => {
        throw new Error("sink down");
      },
    });
    const t0 = timing.phaseNow();
    t += 5_000;
    assert.doesNotThrow(() => timing.phaseMark("selection.x", t0));
  });

  test("default sink emits one structured line through the repo logger", () => {
    process.env[TIMING_ENV] = "1";
    timing.__setPhaseTimingForTests({ now: () => t });
    const out: string[] = [];
    const orig = console.log;
    const origWarn = console.warn;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.warn = console.log;
    try {
      const t0 = timing.phaseNow();
      t += 2_000;
      timing.phaseMark("selection.default_sink", t0);
    } finally {
      console.log = orig;
      console.warn = origWarn;
    }
    const hits = out.filter((l) => l.includes("selection_phase_slow"));
    assert.equal(hits.length, 1);
    assert.match(hits[0], /"label":"selection.default_sink"/);
  });
});

test.after(() => {
  dbCore.resetDbInstance();
  fs.rmSync(dir, { recursive: true, force: true });
});
