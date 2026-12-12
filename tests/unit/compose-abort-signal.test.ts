import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  composeAbortSignals,
  isNativeAbortSignalAnyForced,
} from "../../open-sse/utils/composeAbortSignal.ts";

describe("composeAbortSignals (AbortSignal.any replacement, gateway-heap)", () => {
  it("aborts when the first source aborts, with that source's reason", () => {
    const a = new AbortController();
    const b = new AbortController();
    const { signal } = composeAbortSignals([a.signal, b.signal]);
    assert.equal(signal.aborted, false);
    const reason = new Error("client left");
    b.abort(reason);
    assert.equal(signal.aborted, true);
    assert.equal(signal.reason, reason);
  });

  it("is already aborted when a source is already aborted", () => {
    const a = new AbortController();
    a.abort("gone");
    const { signal } = composeAbortSignals([a.signal, new AbortController().signal]);
    assert.equal(signal.aborted, true);
    assert.equal(signal.reason, "gone");
  });

  it("returns the single signal itself and ignores null/undefined entries", () => {
    const a = new AbortController();
    assert.equal(composeAbortSignals([null, a.signal, undefined]).signal, a.signal);
  });

  it("fires its abort event exactly once and keeps the first reason", () => {
    const a = new AbortController();
    const b = new AbortController();
    const { signal } = composeAbortSignals([a.signal, b.signal]);
    let fired = 0;
    signal.addEventListener("abort", () => fired++);
    a.abort("first");
    b.abort("second");
    assert.equal(fired, 1);
    assert.equal(signal.reason, "first");
  });

  it("dispose() detaches from sources so a finished attempt does not accumulate listeners", () => {
    const longLived = new AbortController();
    const other = new AbortController();
    const composites = [];
    for (let i = 0; i < 50; i++) composites.push(composeAbortSignals([longLived.signal, other.signal]));
    for (const c of composites) c.dispose();
    composites[0].dispose(); // idempotent
    longLived.abort("late");
    assert.ok(
      composites.every((c) => !c.signal.aborted),
      "a disposed composite must not follow its sources"
    );
  });

  it("ABORT_SIGNAL_ANY_NATIVE switch is read as a boolean flag, default off", () => {
    assert.equal(isNativeAbortSignalAnyForced({}), false);
    assert.equal(isNativeAbortSignalAnyForced({ ABORT_SIGNAL_ANY_NATIVE: "0" }), false);
    assert.equal(isNativeAbortSignalAnyForced({ ABORT_SIGNAL_ANY_NATIVE: "1" }), true);
    assert.equal(isNativeAbortSignalAnyForced({ ABORT_SIGNAL_ANY_NATIVE: "true" }), true);
  });
});

describe("chatCore attempt signal (gateway-heap regression guard)", () => {
  it("does not compose the per-attempt stall signal with native AbortSignal.any", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../../open-sse/handlers/chatCore.ts", import.meta.url), "utf8");
    assert.doesNotMatch(
      src,
      /AbortSignal\.any\(\[\s*streamController\.signal,\s*stallSignal\s*\]\)/,
      "native composite retained the request body per request; use composeAbortSignals " +
        "(measure with scripts/perf/gateway-heap-growth.ts)"
    );
    assert.match(src, /composeAbortSignals\(\[streamController\.signal, stallSignal\]\)/);
  });
});
