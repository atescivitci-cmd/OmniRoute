/**
 * ROUTING_STALL_DEADLINE_MS unit coverage: flag parsing, the per-attempt stall watch, the trusted
 * stall error, the combo predicate, and that an upstream_stalled usage row counts as a real model
 * failure for the quality-first "broken right now" guard. The production request path is covered
 * end to end in combo-stall-deadline-e2e-20261126.test.ts.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  UPSTREAM_STALLED_CODE,
  createUpstreamStallWatch,
  createUpstreamStalledError,
  createUpstreamStalledResponse,
  isUpstreamStalledError,
  classifyFirstEventClientAbort,
  resolveFirstEventWait,
  resolveRoutingStallDeadlineMs,
} from "../../open-sse/handlers/chatCore/upstreamStall.ts";
import {
  ensureStreamReadiness,
  STREAM_READINESS_CLIENT_ABORT_CODE,
} from "../../open-sse/utils/streamReadiness.ts";
import {
  BROKEN_NOW_MIN_FAILURES,
  brokenNowFor,
  countRecentRealFailures,
  isRealModelFailure,
} from "../../open-sse/services/autoCombo/qualityFirst.ts";
import {
  isStreamReadinessFailureErrorBody,
  shouldRecordProviderBreakerFailure,
} from "../../open-sse/services/combo/comboPredicates.ts";
import { isLocalStreamLifecycleError } from "../../src/shared/utils/circuitBreaker.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("flag parsing: unset, empty, zero, negative and junk are off; a positive number is the deadline", () => {
  assert.equal(resolveRoutingStallDeadlineMs({}), 0);
  assert.equal(resolveRoutingStallDeadlineMs({ ROUTING_STALL_DEADLINE_MS: "" }), 0);
  assert.equal(resolveRoutingStallDeadlineMs({ ROUTING_STALL_DEADLINE_MS: "  " }), 0);
  assert.equal(resolveRoutingStallDeadlineMs({ ROUTING_STALL_DEADLINE_MS: "0" }), 0);
  assert.equal(resolveRoutingStallDeadlineMs({ ROUTING_STALL_DEADLINE_MS: "-5" }), 0);
  assert.equal(resolveRoutingStallDeadlineMs({ ROUTING_STALL_DEADLINE_MS: "soon" }), 0);
  assert.equal(resolveRoutingStallDeadlineMs({ ROUTING_STALL_DEADLINE_MS: "60000" }), 60000);
  assert.equal(resolveRoutingStallDeadlineMs({ ROUTING_STALL_DEADLINE_MS: "1500.9" }), 1500);
  assert.equal(
    resolveRoutingStallDeadlineMs({ ROUTING_STALL_DEADLINE_MS: "1e12" }),
    2_147_483_647,
    "clamped to the largest timer setTimeout honours"
  );
});

test("a disabled watch never aborts and leaves the first-event budget unlimited", () => {
  const watch = createUpstreamStallWatch({ deadlineMs: 0, provider: "p", model: "m" });
  assert.equal(watch.enabled, false);
  assert.equal(watch.beginAttempt(), null);
  watch.markHeaders(true);
  assert.equal(watch.remainingMs(), Infinity);
  assert.equal(watch.markFirstEvent(), null);
  watch.endAttempt();
});

test("the attempt signal aborts at the deadline with a trusted stall error when no headers arrive", async () => {
  const watch = createUpstreamStallWatch({ deadlineMs: 40, provider: "nvidia", model: "glm" });
  const signal = watch.beginAttempt()!;
  assert.equal(signal.aborted, false);
  await sleep(80);
  assert.equal(signal.aborted, true);
  assert.ok(isUpstreamStalledError(signal.reason));
  assert.equal((signal.reason as { code: string }).code, UPSTREAM_STALLED_CODE);
  assert.equal((signal.reason as { status: number }).status, 504);
  assert.equal((signal.reason as Error).name, "TimeoutError");
  assert.match((signal.reason as Error).message, /nvidia\/glm/);
  watch.dispose();
});

test("headers before the deadline stop the timer; the first-event phase gets the rest of the budget", async () => {
  const watch = createUpstreamStallWatch({ deadlineMs: 60, provider: "p", model: "m" });
  const signal = watch.beginAttempt()!;
  await sleep(20);
  watch.markHeaders(true);
  const remaining = watch.remainingMs();
  assert.ok(remaining > 0 && remaining <= 40, `remaining ${remaining}`);
  await sleep(80);
  assert.equal(signal.aborted, false, "the headers timer no longer fires");
  assert.equal(watch.remainingMs(), 1, "budget never reads as 0 (0 would disable readiness)");
  const firstEventMs = watch.markFirstEvent();
  assert.ok(firstEventMs !== null && firstEventMs >= 100, `first event after ${firstEventMs}`);
  assert.equal(watch.remainingMs(), Infinity);
});

test("headers without a first-event wait (JSON body, server-side drain) close the watch", async () => {
  const watch = createUpstreamStallWatch({ deadlineMs: 20, provider: "p", model: "m" });
  const signal = watch.beginAttempt()!;
  watch.markHeaders(false);
  await sleep(50);
  assert.equal(signal.aborted, false);
  assert.equal(watch.remainingMs(), Infinity, "readiness keeps its own timeout");
  assert.equal(watch.markFirstEvent(), null, "nothing was watched");
});

test("an attempt that ends without a response stops its timer (no late abort, no stray STALL log)", async () => {
  const warnings: string[] = [];
  const watch = createUpstreamStallWatch({
    deadlineMs: 30,
    provider: "p",
    model: "m",
    log: { warn: (_tag, message) => warnings.push(message) },
  });
  const signal = watch.beginAttempt()!;
  watch.endAttempt(); // e.g. ECONNREFUSED before the deadline
  await sleep(60);
  assert.equal(signal.aborted, false);
  assert.deepEqual(warnings, []);
});

test("first-event wait: the deadline never shortens readiness and labels by the binding bound", () => {
  // Watch off: readiness unchanged, never a stall.
  assert.deepEqual(resolveFirstEventWait(80_000, Infinity), {
    timeoutMs: 80_000,
    stallBound: false,
  });
  // Readiness (adaptive, e.g. 180 s) longer than the rest of the deadline: readiness wins.
  assert.deepEqual(resolveFirstEventWait(180_000, 110_000), {
    timeoutMs: 180_000,
    stallBound: false,
  });
  // Rest of the deadline longer than readiness: the wait extends to the deadline.
  assert.deepEqual(resolveFirstEventWait(80_000, 110_000), {
    timeoutMs: 110_000,
    stallBound: true,
  });
  // Equal: readiness is binding (its own label is kept).
  assert.deepEqual(resolveFirstEventWait(80_000, 80_000), { timeoutMs: 80_000, stallBound: false });
  // Readiness disabled: the deadline alone bounds the wait.
  assert.deepEqual(resolveFirstEventWait(0, 5_000), { timeoutMs: 5_000, stallBound: true });
});

test("only errors the watch created are trusted as stalls", () => {
  assert.equal(isUpstreamStalledError(createUpstreamStalledError(10, "p", "m")), true);
  const lookalike = Object.assign(new Error("Upstream produced no response within 10ms"), {
    name: "TimeoutError",
    code: UPSTREAM_STALLED_CODE,
  });
  assert.equal(isUpstreamStalledError(lookalike), false);
  assert.equal(isUpstreamStalledError(null), false);
  assert.equal(isUpstreamStalledError(UPSTREAM_STALLED_CODE), false);
});

test("a stall is not mistaken for a client abort (that would map it to 499 and drop the row)", () => {
  assert.equal(isLocalStreamLifecycleError(createUpstreamStalledError(10, "p", "m")), false);
});

test("the stall response is a 504 JSON body carrying upstream_stalled", async () => {
  const response = createUpstreamStalledResponse("no answer");
  assert.equal(response.status, 504);
  assert.match(response.headers.get("content-type") || "", /application\/json/);
  const body = await response.json();
  assert.equal(body.error.code, UPSTREAM_STALLED_CODE);
  assert.equal(body.error.type, "stream_timeout");
});

test("combo: upstream_stalled is handled like a readiness stall only while the flag is on", () => {
  const body = { error: { code: UPSTREAM_STALLED_CODE } };
  const previous = process.env.ROUTING_STALL_DEADLINE_MS;
  try {
    delete process.env.ROUTING_STALL_DEADLINE_MS;
    assert.equal(isStreamReadinessFailureErrorBody(body), false, "flag off: unchanged");
    process.env.ROUTING_STALL_DEADLINE_MS = "60000";
    assert.equal(isStreamReadinessFailureErrorBody(body), true);
    // A readiness-class failure never trips the whole provider's breaker.
    assert.equal(
      shouldRecordProviderBreakerFailure({
        isStreamReadinessFailure: isStreamReadinessFailureErrorBody(body),
        status: 504,
        sameProviderNext: false,
      }),
      false
    );
    // Existing codes are untouched either way.
    assert.equal(
      isStreamReadinessFailureErrorBody({ error: { code: "STREAM_READINESS_TIMEOUT" } }),
      true
    );
  } finally {
    if (previous === undefined) delete process.env.ROUTING_STALL_DEADLINE_MS;
    else process.env.ROUTING_STALL_DEADLINE_MS = previous;
  }
});

test("quality-first: an upstream_stalled row is a real model failure, and three of them exclude the model", () => {
  const now = Date.parse("2026-11-26T14:30:00.000Z");
  const row = (minutesAgo: number, extra: Record<string, unknown> = {}) => ({
    provider: "nvidia",
    model: "z-ai/glm-5.3-flash",
    success: false,
    errorCode: UPSTREAM_STALLED_CODE,
    status: "504",
    source: null,
    timestamp: new Date(now - minutesAgo * 60_000).toISOString(),
    ...extra,
  });
  assert.equal(isRealModelFailure(row(1)), true);
  // Contrast: what the live incident wrote (nothing per model) and what a client leaving writes.
  assert.equal(
    isRealModelFailure(row(1, { errorCode: "client_disconnected", status: "499" })),
    false
  );

  const counts = countRecentRealFailures([row(1), row(5), row(10)], { now });
  const failures = counts.get("nvidia/z-ai/glm-5.3-flash") ?? 0;
  assert.equal(failures, BROKEN_NOW_MIN_FAILURES);
  assert.deepEqual(
    brokenNowFor({ recentRealFailures: failures, modelLocked: false, providerCooldown: false }),
    { reason: "broken_now_recent_failures", recentRealFailures: 3, windowMinutes: 30 }
  );
});

function abortingBody(controller: AbortController) {
  return new ReadableStream<Uint8Array>({
    start(sink) {
      sink.enqueue(new TextEncoder().encode(": ping\n\n"));
      controller.signal.addEventListener("abort", () => {
        const error = new Error("The operation was aborted");
        error.name = "AbortError";
        sink.error(error);
      });
    },
  });
}

test("stream readiness: a read error while the request's own signal is aborted is client_disconnected (499)", async () => {
  const client = new AbortController();
  setTimeout(() => client.abort(), 20);
  const result = await ensureStreamReadiness(
    new Response(abortingBody(client), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
    { timeoutMs: 5_000, provider: "p", model: "m", abortSignal: client.signal }
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, STREAM_READINESS_CLIENT_ABORT_CODE);
  assert.equal(result.response.status, 499);
});

test("stream readiness: an AbortError-shaped read error is NOT a client abort unless the request signal is aborted", async () => {
  // A local abort (another controller, an AbortSignal.timeout) with the request still live.
  const local = new AbortController();
  const requestSignal = new AbortController().signal;
  setTimeout(() => local.abort(), 20);
  const live = await ensureStreamReadiness(new Response(abortingBody(local), { status: 200 }), {
    timeoutMs: 5_000,
    abortSignal: requestSignal,
  });
  assert.equal(live.ok === false && live.code, "STREAM_READINESS_TIMEOUT");
  assert.equal(live.ok === false && live.response.status, 504);

  // No signal passed (e.g. the glm executor): the old classification is kept.
  const other = new AbortController();
  setTimeout(() => other.abort(), 20);
  const unsignalled = await ensureStreamReadiness(
    new Response(abortingBody(other), { status: 200 }),
    { timeoutMs: 5_000 }
  );
  assert.equal(unsignalled.ok === false && unsignalled.code, "STREAM_READINESS_TIMEOUT");
});

test("stream readiness: a non-abort body error and a real timeout keep STREAM_READINESS_TIMEOUT", async () => {
  const broken = new ReadableStream<Uint8Array>({
    start(sink) {
      setTimeout(() => sink.error(new Error("socket hang up")), 10);
    },
  });
  const failed = await ensureStreamReadiness(new Response(broken, { status: 200 }), {
    timeoutMs: 5_000,
  });
  assert.equal(failed.ok === false && failed.code, "STREAM_READINESS_TIMEOUT");

  const silent = new ReadableStream<Uint8Array>({ start() {} });
  const timedOut = await ensureStreamReadiness(new Response(silent, { status: 200 }), {
    timeoutMs: 30,
  });
  assert.equal(timedOut.ok === false && timedOut.code, "STREAM_READINESS_TIMEOUT");
  assert.equal(timedOut.ok === false && timedOut.response.status, 504);
});

test("client leaving during the first-event wait: model failure past the threshold, 499 below it", () => {
  // Flag on: the stall deadline, measured from dispatch.
  const on = { stallDeadlineMs: 120_000, baseReadinessTimeoutMs: 80_000, readinessElapsedMs: 0 };
  assert.deepEqual(classifyFirstEventClientAbort({ ...on, attemptElapsedMs: 140_000 }), {
    status: 504,
    code: UPSTREAM_STALLED_CODE,
  });
  assert.deepEqual(classifyFirstEventClientAbort({ ...on, attemptElapsedMs: 119_999 }), {
    status: 499,
    code: "client_disconnected",
  });
  // Flag off: the BASE readiness timeout (80 s), from the start of the first-event wait, even
  // when the adaptive window is longer (the live 140 s Claude Code case).
  const off = { stallDeadlineMs: 0, attemptElapsedMs: 0, baseReadinessTimeoutMs: 80_000 };
  assert.deepEqual(classifyFirstEventClientAbort({ ...off, readinessElapsedMs: 139_000 }), {
    status: 504,
    code: "STREAM_READINESS_TIMEOUT",
  });
  assert.deepEqual(classifyFirstEventClientAbort({ ...off, readinessElapsedMs: 80_000 }), {
    status: 504,
    code: "STREAM_READINESS_TIMEOUT",
  });
  assert.deepEqual(classifyFirstEventClientAbort({ ...off, readinessElapsedMs: 2_000 }), {
    status: 499,
    code: "client_disconnected",
  });
  // Readiness disabled and flag off: no threshold, the client leaving stays a 499.
  assert.deepEqual(
    classifyFirstEventClientAbort({
      ...off,
      baseReadinessTimeoutMs: 0,
      readinessElapsedMs: 10 ** 9,
    }),
    { status: 499, code: "client_disconnected" }
  );
});

test("trusted fallback reservation is measured at dispatch after queue wait", () => {
  const originalNow = Date.now;
  let now = 100000;
  Date.now = () => now;
  try {
    const watch = createUpstreamStallWatch({
      deadlineMs: 120000,
      fallbackDeadlineAt: 165000,
      provider: "p",
      model: "m",
    });
    now += 10000;
    watch.beginAttempt();
    assert.equal(watch.deadlineMs, 27500);
    watch.markHeaders(false);
    assert.equal(watch.remainingMs(), Infinity);
    watch.dispose();
  } finally {
    Date.now = originalNow;
  }
});
