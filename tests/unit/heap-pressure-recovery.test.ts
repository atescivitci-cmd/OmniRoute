import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  checkHeapPressureGuardWithRecovery,
  createHeapGuardState,
  formatHeapLineForTest,
} from "./heap-pressure-recovery.helpers.ts";

type Calls = { collect: number; exit: number[]; logs: string[] };

function runtime(opts: { heapAfter: number; start?: number }) {
  let t = opts.start ?? 1_000_000;
  const calls: Calls = { collect: 0, exit: [], logs: [] };
  return {
    calls,
    advance: (ms: number) => (t += ms),
    rt: {
      now: () => t,
      collect: () => {
        calls.collect++;
        return true;
      },
      readHeapUsedMb: () => opts.heapAfter,
      exit: (code: number) => calls.exit.push(code),
      log: (m: string) => calls.logs.push(m),
    },
  };
}

describe("checkHeapPressureGuardWithRecovery", () => {
  it("flags unset: identical to the plain guard, no GC, no exit", () => {
    const { rt, calls } = runtime({ heapAfter: 100 });
    const over = checkHeapPressureGuardWithRecovery(3600, 3563, { env: {}, runtime: rt, state: createHeapGuardState() });
    assert.equal(over?.status, 503);
    assert.equal(calls.collect, 0);
    assert.equal(calls.exit.length, 0);
    assert.equal(checkHeapPressureGuardWithRecovery(100, 3563, { env: {}, runtime: rt, state: createHeapGuardState() }), null);
  });

  it("HEAP_GUARD_RECLAIM=1: a GC that frees the heap lets the request through", () => {
    const { rt, calls } = runtime({ heapAfter: 900 });
    const res = checkHeapPressureGuardWithRecovery(3700, 3563, {
      env: { HEAP_GUARD_RECLAIM: "1" },
      runtime: rt,
      state: createHeapGuardState(),
    });
    assert.equal(res, null);
    assert.equal(calls.collect, 1);
    assert.match(calls.logs[0], /3700MB -> 900MB/);
  });

  it("HEAP_GUARD_RECLAIM=1: a real leak (heap still over after GC) is still shed", () => {
    const { rt } = runtime({ heapAfter: 3650 });
    const res = checkHeapPressureGuardWithRecovery(3700, 3563, {
      env: { HEAP_GUARD_RECLAIM: "1" },
      runtime: rt,
      state: createHeapGuardState(),
    });
    assert.equal(res?.status, 503);
  });

  it("the forced GC is rate limited (default 30 s) so a lockout cannot GC on every request", () => {
    const { rt, calls, advance } = runtime({ heapAfter: 3650 });
    const state = createHeapGuardState();
    const env = { HEAP_GUARD_RECLAIM: "1" };
    for (let i = 0; i < 20; i++) checkHeapPressureGuardWithRecovery(3700, 3563, { env, runtime: rt, state });
    assert.equal(calls.collect, 1);
    advance(31_000);
    checkHeapPressureGuardWithRecovery(3700, 3563, { env, runtime: rt, state });
    assert.equal(calls.collect, 2);
  });

  it("no GC when under the threshold", () => {
    const { rt, calls } = runtime({ heapAfter: 1 });
    checkHeapPressureGuardWithRecovery(500, 3563, { env: { HEAP_GUARD_RECLAIM: "1" }, runtime: rt, state: createHeapGuardState() });
    assert.equal(calls.collect, 0);
  });

  it("HEAP_GUARD_EXIT_AFTER_MS: exits only after the heap stays over the threshold that long", () => {
    const { rt, calls, advance } = runtime({ heapAfter: 3650 });
    const state = createHeapGuardState();
    const env = { HEAP_GUARD_EXIT_AFTER_MS: "600000" };
    checkHeapPressureGuardWithRecovery(3700, 3563, { env, runtime: rt, state });
    advance(300_000);
    checkHeapPressureGuardWithRecovery(3700, 3563, { env, runtime: rt, state });
    assert.equal(calls.exit.length, 0, "5 min over: not yet");
    advance(300_000);
    checkHeapPressureGuardWithRecovery(3700, 3563, { env, runtime: rt, state });
    assert.deepEqual(calls.exit, [75]);
  });

  it("a recovery in between resets the exit clock", () => {
    const { rt, calls, advance } = runtime({ heapAfter: 3650 });
    const state = createHeapGuardState();
    const env = { HEAP_GUARD_EXIT_AFTER_MS: "600000" };
    checkHeapPressureGuardWithRecovery(3700, 3563, { env, runtime: rt, state });
    advance(500_000);
    assert.equal(checkHeapPressureGuardWithRecovery(800, 3563, { env, runtime: rt, state }), null);
    advance(500_000);
    checkHeapPressureGuardWithRecovery(3700, 3563, { env, runtime: rt, state });
    assert.equal(calls.exit.length, 0);
  });

  it("exit switch unset or invalid never exits", () => {
    for (const v of [undefined, "", "0", "abc", "-5"]) {
      const { rt, calls, advance } = runtime({ heapAfter: 3650 });
      const state = createHeapGuardState();
      const env = v === undefined ? {} : { HEAP_GUARD_EXIT_AFTER_MS: v };
      checkHeapPressureGuardWithRecovery(3700, 3563, { env, runtime: rt, state });
      advance(10_000_000);
      checkHeapPressureGuardWithRecovery(3700, 3563, { env, runtime: rt, state });
      assert.equal(calls.exit.length, 0, `value ${String(v)}`);
    }
  });

  it("503 body is unchanged and carries no heap figures", async () => {
    const { rt } = runtime({ heapAfter: 3650 });
    const res = checkHeapPressureGuardWithRecovery(3700, 3563, { env: { HEAP_GUARD_RECLAIM: "1" }, runtime: rt, state: createHeapGuardState() });
    const body = await res!.response.json();
    assert.equal(body.error.code, "heap_pressure");
    assert.doesNotMatch(JSON.stringify(body), /\d{4}\s?MB/);
  });
});

describe("heap monitor line", () => {
  it("formats one grep-able line", () => {
    const line = formatHeapLineForTest();
    assert.match(line, /^\[HEAP\] used=\d+MB total=\d+MB rss=\d+MB external=\d+MB buffers=\d+MB old=\d+MB large=\d+MB limit=\d+MB$/);
  });
});
