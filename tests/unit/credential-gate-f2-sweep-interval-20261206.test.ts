/**
 * F2 (ROUTING_CREDENTIAL_GATE_CONFIRM_FAILURES) must not stretch the FLEET-WIDE sweep interval.
 * Review finding on bbd2892: with F2 on, a dead key is re-probed every sweep, its failure count
 * grows to 3, and scheduleSweep took the interval from the largest count (2 hours for everyone).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-f2-sweep-"));
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "f2-sweep-test-secret";

const F2 = "ROUTING_CREDENTIAL_GATE_CONFIRM_FAILURES";
const { nextSweepIntervalMs, scheduleSweep, isProbeDue } =
  await import("../../src/lib/credentialHealth/scheduler.ts");

const BASE = 300_000;
// The pre-change rule, copied verbatim, so flag-off behaviour is pinned to what shipped.
const OLD = (max: number) =>
  Math.max(BASE, [300_000, 600_000, 1_800_000, 7_200_000][Math.min(max, 3)]);

test("flag off: every failure count gives exactly the previous interval", () => {
  for (let max = 0; max <= 12; max++) {
    assert.equal(nextSweepIntervalMs(BASE, max, false), OLD(max), `max=${max}`);
  }
  assert.equal(nextSweepIntervalMs(BASE, 1, false), 600_000);
  assert.equal(nextSweepIntervalMs(BASE, 3, false), 7_200_000);
});

test("F2 on: the sweep stays at the base interval whatever the failure counts", () => {
  for (let max = 0; max <= 12; max++) {
    assert.equal(nextSweepIntervalMs(BASE, max, true), BASE, `max=${max}`);
  }
  // A larger configured base interval is still respected.
  assert.equal(nextSweepIntervalMs(900_000, 9, true), 900_000);
});

test("scheduleSweep uses it: real timer delay, one dead key at count 5", () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const delays: number[] = [];
  const prevFlag = process.env[F2];
  const prevInterval = process.env.CREDENTIAL_HEALTH_CHECK_INTERVAL;
  delete process.env.CREDENTIAL_HEALTH_CHECK_INTERVAL;
  try {
    // @ts-expect-error capture the delay only; never run the sweep
    globalThis.setTimeout = (_fn: unknown, ms?: number) => {
      delays.push(ms ?? -1);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    };
    globalThis.clearTimeout = (() => {}) as typeof clearTimeout;
    globalThis.__omnirouteCredentialHC = {
      initialized: true,
      sweepTimer: null,
      sweepInProgress: false,
      failureCounts: new Map([
        ["dead-key", 5],
        ["healthy", 0],
      ]),
    };

    delete process.env[F2];
    scheduleSweep();
    process.env[F2] = "1";
    scheduleSweep();

    assert.deepEqual(delays, [7_200_000, BASE]);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClear;
    if (prevFlag === undefined) delete process.env[F2];
    else process.env[F2] = prevFlag;
    if (prevInterval !== undefined) process.env.CREDENTIAL_HEALTH_CHECK_INTERVAL = prevInterval;
    globalThis.__omnirouteCredentialHC = undefined;
  }
});

test("scheduleSweep does nothing before the scheduler is initialized", () => {
  const realSetTimeout = globalThis.setTimeout;
  let called = 0;
  try {
    // @ts-expect-error count calls only
    globalThis.setTimeout = () => {
      called++;
      return 0 as unknown as ReturnType<typeof setTimeout>;
    };
    globalThis.__omnirouteCredentialHC = {
      initialized: false,
      sweepTimer: null,
      sweepInProgress: false,
      failureCounts: new Map(),
    };
    scheduleSweep();
    assert.equal(called, 0);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.__omnirouteCredentialHC = undefined;
  }
});

test("F2 confirmation probe is bounded: a failed connection is re-probed once, then left alone", () => {
  // Flag off: a failed connection (600 s backoff > 300 s sweep) is never due again.
  assert.equal(isProbeDue(true, 600_000, 300_000, false, 1), false);
  assert.equal(isProbeDue(true, 600_000, 300_000, false, 5), false);
  // F2 on: count 1 -> one confirmation probe; count 2 and above -> no more probes.
  assert.equal(isProbeDue(true, 600_000, 300_000, true, 1), true);
  assert.equal(isProbeDue(true, 1_800_000, 300_000, true, 2), false);
  assert.equal(isProbeDue(true, 7_200_000, 300_000, true, 9), false);
  // Never-failed connections are always due; count unknown counts as one failure.
  assert.equal(isProbeDue(false, 300_000, 300_000, true, undefined), true);
  assert.equal(isProbeDue(true, 600_000, 300_000, true), true);
  // The old interval rule still wins when the backoff fits inside the sweep interval.
  assert.equal(isProbeDue(true, 300_000, 300_000, false, 4), true);
});
