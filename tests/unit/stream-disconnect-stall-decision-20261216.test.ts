import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyStreamDisconnectStall,
  DEFAULT_STREAM_DISCONNECT_STALL_MIN_MS,
  FALLBACK_STREAM_DISCONNECT_STALL_MIN_MS,
  isStreamDisconnectStallMarkEnabled,
  resolveStreamDisconnectStallMinMs,
} from "../../open-sse/handlers/chatCore/streamDisconnectStall.ts";
import { STALL_FAILURE_CODES } from "../../open-sse/services/autoCombo/failureEvidence.ts";

const base = {
  enabled: true,
  statusCode: 499,
  errorCode: "client_disconnected",
  timing: { sawContent: false, reliable: true },
  requestClass: "c0s",
  waitedMs: 130_000,
  minWaitMs: 120_000,
  deadlineKind: null,
} as const;

test("the flag is off unless explicitly turned on", () => {
  const flag = (value: string) => ({ ROUTING_STREAM_DISCONNECT_STALL_MARK: value });
  assert.equal(isStreamDisconnectStallMarkEnabled({}), false);
  for (const off of ["", "0", "off", "false", "no"]) {
    assert.equal(isStreamDisconnectStallMarkEnabled(flag(off)), false, off);
  }
  for (const on of ["1", "true", "yes", "on", " ON "]) {
    assert.equal(isStreamDisconnectStallMarkEnabled(flag(on)), true, on);
  }
});

test("flag off: every input is left as the unchanged 499 row", () => {
  for (const waitedMs of [0, 1_000, 130_000, 600_000]) {
    for (const timing of [
      null,
      { sawContent: false, reliable: true },
      { sawContent: true, reliable: true },
    ]) {
      for (const deadlineKind of [null, "routing_deadline", "target_timeout"] as const) {
        const input = { ...base, enabled: false, waitedMs, timing, deadlineKind };
        assert.equal(classifyStreamDisconnectStall(input), null);
      }
    }
  }
});

test("a long wait with no content is the stall row the existing readers consume", () => {
  const row = classifyStreamDisconnectStall({ ...base });
  assert.deepEqual(row, { status: 504, code: "upstream_stalled", requestClass: "c0s" });
  assert.ok(STALL_FAILURE_CODES.has(row!.code), "the code is one the stall readers already count");
});

test("the mark row carries the request class captured at stream start", () => {
  for (const requestClass of ["c0s", "t2s", "c1n"]) {
    assert.equal(
      classifyStreamDisconnectStall({ ...base, requestClass })?.requestClass,
      requestClass
    );
  }
});

test("fail safe: a request class that cannot be determined is never marked", () => {
  for (const requestClass of [null, undefined, "", "  "]) {
    assert.equal(classifyStreamDisconnectStall({ ...base, requestClass }), null);
    assert.equal(
      classifyStreamDisconnectStall({ ...base, requestClass, deadlineKind: "routing_deadline" }),
      null,
      "also for a gateway deadline cut"
    );
  }
});

test("the wait boundary: below the minimum is a user cancelling, at the minimum is a stall", () => {
  assert.equal(classifyStreamDisconnectStall({ ...base, waitedMs: 119_999 }), null);
  assert.equal(classifyStreamDisconnectStall({ ...base, waitedMs: 120_000 })?.status, 504);
  assert.equal(classifyStreamDisconnectStall({ ...base, waitedMs: 1_500 }), null);
  assert.equal(classifyStreamDisconnectStall({ ...base, waitedMs: Number.NaN }), null);
});

test("a stream that produced any content is never a stall", () => {
  const seen = { sawContent: true, reliable: true };
  assert.equal(classifyStreamDisconnectStall({ ...base, timing: seen }), null);
  assert.equal(
    classifyStreamDisconnectStall({ ...base, timing: seen, deadlineKind: "routing_deadline" }),
    null
  );
});

test("unknown content timing is never read as no content", () => {
  assert.equal(classifyStreamDisconnectStall({ ...base, timing: null }), null);
  assert.equal(
    classifyStreamDisconnectStall({ ...base, timing: null, deadlineKind: "target_timeout" }),
    null
  );
});

test("a timer that did not observe the stream reliably reads as unknown, not as no content", () => {
  // disabled observer, no SSE data line ever seen (NDJSON, binary), a skipped oversize line
  const unreliable = { sawContent: false, reliable: false };
  assert.equal(classifyStreamDisconnectStall({ ...base, timing: unreliable }), null);
  assert.equal(
    classifyStreamDisconnectStall({
      ...base,
      timing: unreliable,
      deadlineKind: "routing_deadline",
    }),
    null
  );
});

test("only a 499 client_disconnected is reclassified", () => {
  assert.equal(classifyStreamDisconnectStall({ ...base, statusCode: 502 }), null);
  assert.equal(classifyStreamDisconnectStall({ ...base, errorCode: "stream_terminated" }), null);
  assert.equal(classifyStreamDisconnectStall({ ...base, errorCode: null }), null);
});

test("a gateway deadline that cut a contentless stream keeps its own code, with no wait threshold", () => {
  assert.deepEqual(
    classifyStreamDisconnectStall({ ...base, waitedMs: 2_000, deadlineKind: "routing_deadline" }),
    { status: 504, code: "routing_deadline", requestClass: "c0s" }
  );
  assert.deepEqual(
    classifyStreamDisconnectStall({ ...base, waitedMs: 2_000, deadlineKind: "target_timeout" }),
    { status: 504, code: "target_timeout", requestClass: "c0s" }
  );
});

test("the wait: the explicit setting, else the stall deadline, else 120 s; always [10 s, 10 min]", () => {
  assert.equal(DEFAULT_STREAM_DISCONNECT_STALL_MIN_MS, FALLBACK_STREAM_DISCONNECT_STALL_MIN_MS);
  assert.equal(FALLBACK_STREAM_DISCONNECT_STALL_MIN_MS, 120_000);
  // Nothing set: the 120 s fallback (the live stall deadline).
  assert.equal(resolveStreamDisconnectStallMinMs({}), 120_000);
  // The existing stall deadline is the default bar, as in the first-event phase.
  assert.equal(resolveStreamDisconnectStallMinMs({ ROUTING_STALL_DEADLINE_MS: "90000" }), 90_000);
  assert.equal(resolveStreamDisconnectStallMinMs({ ROUTING_STALL_DEADLINE_MS: "200" }), 10_000);
  assert.equal(
    resolveStreamDisconnectStallMinMs({ ROUTING_STALL_DEADLINE_MS: "9999999" }),
    600_000
  );
  // A stall deadline that is off (0, empty, junk) falls back, it does not disable the bar.
  for (const off of ["0", "", "abc", "-1"]) {
    assert.equal(resolveStreamDisconnectStallMinMs({ ROUTING_STALL_DEADLINE_MS: off }), 120_000);
  }
  // The explicit setting wins over the stall deadline.
  const both = (v: string) => ({
    ROUTING_STREAM_DISCONNECT_STALL_MIN_MS: v,
    ROUTING_STALL_DEADLINE_MS: "90000",
  });
  assert.equal(resolveStreamDisconnectStallMinMs(both("30000")), 30_000);
  assert.equal(resolveStreamDisconnectStallMinMs(both("100")), 10_000, "mistyped small value");
  assert.equal(resolveStreamDisconnectStallMinMs(both("99999999")), 600_000);
  for (const bad of ["", "abc", "-5", "0", "NaN"]) {
    assert.equal(resolveStreamDisconnectStallMinMs(both(bad)), 90_000, "bad value: next source");
  }
});
