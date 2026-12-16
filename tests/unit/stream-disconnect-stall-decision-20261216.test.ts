import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyStreamDisconnectStall,
  DEFAULT_STREAM_DISCONNECT_STALL_MIN_MS,
  isStreamDisconnectStallMarkEnabled,
  resolveStreamDisconnectStallMinMs,
} from "../../open-sse/handlers/chatCore/streamDisconnectStall.ts";
import { STALL_FAILURE_CODES } from "../../open-sse/services/autoCombo/failureEvidence.ts";

const base = {
  enabled: true,
  statusCode: 499,
  errorCode: "client_disconnected",
  timing: { sawContent: false },
  waitedMs: 25_000,
  minWaitMs: 20_000,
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
  for (const waitedMs of [0, 1_000, 25_000, 600_000]) {
    for (const timing of [null, { sawContent: false }, { sawContent: true }]) {
      for (const deadlineKind of [null, "routing_deadline", "target_timeout"] as const) {
        const input = { ...base, enabled: false, waitedMs, timing, deadlineKind };
        assert.equal(classifyStreamDisconnectStall(input), null);
      }
    }
  }
});

test("a long wait with no content is the stall row the existing readers consume", () => {
  const row = classifyStreamDisconnectStall({ ...base });
  assert.deepEqual(row, { status: 504, code: "upstream_stalled" });
  assert.ok(STALL_FAILURE_CODES.has(row!.code), "the code is one the stall readers already count");
});

test("the wait boundary: below the minimum is a user cancelling, at the minimum is a stall", () => {
  assert.equal(classifyStreamDisconnectStall({ ...base, waitedMs: 19_999 }), null);
  assert.deepEqual(classifyStreamDisconnectStall({ ...base, waitedMs: 20_000 }), {
    status: 504,
    code: "upstream_stalled",
  });
  assert.equal(classifyStreamDisconnectStall({ ...base, waitedMs: 1_500 }), null);
  assert.equal(classifyStreamDisconnectStall({ ...base, waitedMs: Number.NaN }), null);
});

test("a stream that produced any content is never a stall", () => {
  assert.equal(classifyStreamDisconnectStall({ ...base, timing: { sawContent: true } }), null);
  assert.equal(
    classifyStreamDisconnectStall({
      ...base,
      timing: { sawContent: true },
      deadlineKind: "routing_deadline",
    }),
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

test("only a 499 client_disconnected is reclassified", () => {
  assert.equal(classifyStreamDisconnectStall({ ...base, statusCode: 502 }), null);
  assert.equal(classifyStreamDisconnectStall({ ...base, errorCode: "stream_terminated" }), null);
  assert.equal(classifyStreamDisconnectStall({ ...base, errorCode: null }), null);
});

test("a gateway deadline that cut a contentless stream keeps its own code, with no wait threshold", () => {
  assert.deepEqual(
    classifyStreamDisconnectStall({ ...base, waitedMs: 2_000, deadlineKind: "routing_deadline" }),
    { status: 504, code: "routing_deadline" }
  );
  assert.deepEqual(
    classifyStreamDisconnectStall({ ...base, waitedMs: 2_000, deadlineKind: "target_timeout" }),
    { status: 504, code: "target_timeout" }
  );
});

test("the wait setting: default 20 s, clamped to [10 s, 10 min], bad values use the default", () => {
  assert.equal(resolveStreamDisconnectStallMinMs({}), DEFAULT_STREAM_DISCONNECT_STALL_MIN_MS);
  assert.equal(DEFAULT_STREAM_DISCONNECT_STALL_MIN_MS, 20_000);
  const at = (v: string) =>
    resolveStreamDisconnectStallMinMs({ ROUTING_STREAM_DISCONNECT_STALL_MIN_MS: v });
  assert.equal(at("30000"), 30_000);
  assert.equal(at("100"), 10_000, "a mistyped small value cannot turn every cancel into a stall");
  assert.equal(at("99999999"), 600_000);
  for (const bad of ["", "abc", "-5", "0", "NaN"]) assert.equal(at(bad), 20_000);
});
