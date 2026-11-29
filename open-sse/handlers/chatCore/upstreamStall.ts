/**
 * Per-attempt "no first byte" deadline for a combo attempt whose upstream call streams
 * (ROUTING_STALL_DEADLINE_MS, default off; recommended value when enabled: 120000).
 *
 * Live 2026-11-26: a model that never answered (nvidia/z-ai/glm-5.3-flash) held each combo
 * request until the client gave up at 140 s. Nothing before that could fire: the combo per-target
 * headers timeout is 310 s while combo cooldown-wait is on (max(120 s, wait budget + 10 s)), the
 * upstream start timeout is FETCH_TIMEOUT_MS (600 s), and stream readiness (80 s, adaptive up to
 * 180 s) only starts once response headers exist. The client's abort then wrote no usage row for
 * the model at all, so the "broken right now" guard never saw the stall.
 *
 * With the flag set, the deadline counts from dispatch (after any local queue or semaphore wait):
 *   - Headers phase: no response headers by the deadline aborts the attempt.
 *   - First-event phase: stream readiness waits max(its own adaptive timeout, what is left of the
 *     deadline). The deadline never shortens what readiness already grants; it only extends the
 *     wait to the deadline when readiness alone would give up earlier, and labels the timeout
 *     upstream_stalled when the deadline was the binding bound.
 * A stall writes a per-model 504 `upstream_stalled` row and returns a JSON 504 to the combo.
 * Nothing has reached the client at that point: chatCore holds the response until stream
 * readiness confirms the first event. Whether the combo then fails over is decided by the
 * routing replay-safety guard, unchanged here.
 *
 * Why 120 s and not lower: live nvidia/mistralai/mistral-large-4-1t-a52b on /v1/messages had
 * successful answers with tiny outputs after 73 s and 285 s, so first-token time itself can be
 * that long; usage_history.ttft_ms cannot settle it (it equals latency_ms for streams).
 *
 * Ordinary non-streaming calls are not watched. The narrow exception is a text-only structured
 * call with a trusted fallback reservation from the routing guard: its headers deadline is at
 * most half the remaining combo budget, leaving one normally selected alternative time to run.
 * The reservation is computed at dispatch, after queue waits, and is not renewed after a
 * stall failover. The existing replay guard still decides whether advancing is permitted.
 *
 * DEADLINE_AWARE_FIRST_EVENT_V1 (2026-11-29): on a deadline-aware route the routing guard also
 * gives a STREAMING attempt a reservation when a stall failover would be permitted for the
 * request (see routingAttemptSafety.ts). The same half-budget deadline then bounds both phases:
 * no headers by it aborts the attempt, and with headers but no first model event the first-event
 * wait is capped at it even when stream readiness alone would wait longer. Live: cammy-route
 * (40 s budget) waited max(readiness 80 s, 120 s) on a model that sent headers and then nothing,
 * so the attempt ate the whole route budget and ended 504 with no failover. Without a binding
 * reservation (no deadline-aware route, or half the budget is longer than the deadline) the
 * first-event wait is exactly as before.
 *
 * Outside that exception, NOT applied to an upstream call that does not stream, nor to a stream:true call
 * that the upstream answered with a JSON body. Those legitimately send nothing until the whole
 * generation is done (real non-streaming generations of 60 to 285 s exist), so "no first byte
 * yet" is no evidence of a stall. They keep today's timeouts.
 */

export const UPSTREAM_STALLED_CODE = "upstream_stalled";
export const ROUTING_STALL_DEADLINE_ENV = "ROUTING_STALL_DEADLINE_MS";

/** The deadline in ms, or 0 (off) when unset, empty, zero, negative or not a number. */
export function resolveRoutingStallDeadlineMs(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = env[ROUTING_STALL_DEADLINE_ENV];
  if (raw == null || raw.trim() === "") return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  // setTimeout clamps anything above 2^31-1 to 1 ms; keep the value meaningful.
  return Math.min(Math.floor(parsed), 2_147_483_647);
}

/**
 * ROUTING_DEADLINE_STREAM_UPGRADE (default off). On a deadline-aware route, a stream:false combo
 * attempt that would get the streaming fallback reservation is sent to the upstream as a stream,
 * so the half-budget first-event cap can cut a model that sends nothing. The stream is drained
 * server-side and returned to the client as ordinary JSON. Live 2026-11-29: Cammy's reasoner
 * (stream:false) waited the full 40 s cammy-route budget on nvidia/stepfun-ai/step-5-preview and
 * on gemini-3.5-flash, each sending nothing, and the request ended 504 with no failover.
 */
export const ROUTING_DEADLINE_STREAM_UPGRADE_ENV = "ROUTING_DEADLINE_STREAM_UPGRADE";

export function isDeadlineStreamUpgradeEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = (env[ROUTING_DEADLINE_STREAM_UPGRADE_ENV] ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

// Only errors created here are trusted as a stall, by identity: an upstream error whose name or
// message merely reads like one must not be relabelled a model stall.
const trustedStallErrors = new WeakSet<object>();

export function createUpstreamStalledError(
  deadlineMs: number,
  provider: string,
  model: string
): Error & { code: string; status: number } {
  const err = new Error(
    `Upstream produced no response within ${deadlineMs}ms (${provider}/${model})`
  ) as Error & { code: string; status: number };
  // TimeoutError, not AbortError: the request was not cancelled by the client.
  err.name = "TimeoutError";
  err.code = UPSTREAM_STALLED_CODE;
  err.status = 504;
  trustedStallErrors.add(err);
  return err;
}

export function isUpstreamStalledError(error: unknown): boolean {
  return error !== null && typeof error === "object" && trustedStallErrors.has(error);
}

/** The JSON error response a stalled attempt returns to the combo layer. */
export function createUpstreamStalledResponse(message: string): Response {
  return new Response(
    JSON.stringify({
      error: { message, type: "stream_timeout", code: UPSTREAM_STALLED_CODE },
    }),
    { status: 504, headers: { "Content-Type": "application/json" } }
  );
}

type StallPhase = "idle" | "awaiting_headers" | "awaiting_first_event" | "done";

export type UpstreamStallWatch = {
  readonly enabled: boolean;
  readonly deadlineMs: number;
  /**
   * Start one upstream attempt. Returns a signal that aborts with a trusted stall error when the
   * attempt has not received response headers by the deadline, or null when the watch is off.
   */
  beginAttempt: () => AbortSignal | null;
  /**
   * Response headers arrived. The headers timer stops. Pass `awaitFirstEvent` only when the
   * caller will next wait for the first SSE event (stream readiness); otherwise (a JSON body, or
   * a body drained server-side) the watch is finished for this attempt.
   */
  markHeaders: (awaitFirstEvent: boolean) => void;
  /** The first non-ping event arrived. Returns ms from dispatch to it, or null when not watched. */
  markFirstEvent: () => number | null;
  /** The attempt ended without a response (it threw): stop the timer, close the phase. */
  endAttempt: () => void;
  /**
   * Budget for the first event in ms: what is left of the deadline (at least 1), or Infinity when
   * no first-event phase is open.
   */
  remainingMs: (now?: number) => number;
  /**
   * Hard cap for the first-event wait in ms when a trusted fallback reservation is the binding
   * bound of this attempt (it is shorter than the plain deadline); Infinity otherwise, and
   * Infinity when no first-event phase is open.
   */
  reservedCapMs: (now?: number) => number;
  /** ms since the current (or last) attempt was dispatched; 0 before any attempt or when off. */
  attemptElapsedMs: (now?: number) => number;
  dispose: () => void;
};

const DISABLED_WATCH: UpstreamStallWatch = {
  enabled: false,
  deadlineMs: 0,
  beginAttempt: () => null,
  markHeaders: () => {},
  markFirstEvent: () => null,
  endAttempt: () => {},
  remainingMs: () => Infinity,
  reservedCapMs: () => Infinity,
  attemptElapsedMs: () => 0,
  dispose: () => {},
};

export function createUpstreamStallWatch(options: {
  deadlineMs: number;
  /** Trusted total deadline: reserve half the remaining time for fallback. */
  fallbackDeadlineAt?: number;
  provider: string;
  model: string;
  log?: { warn?: (tag: string, message: string) => void } | null;
}): UpstreamStallWatch {
  const deadlineMs = Math.floor(options.deadlineMs);
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) return DISABLED_WATCH;

  let attemptDeadlineMs = deadlineMs;
  // True when the fallback reservation, not the plain deadline, bounds the current attempt.
  let reservationBinding = false;
  let phase: StallPhase = "idle";
  let startedAt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  return {
    enabled: true,
    get deadlineMs() {
      return attemptDeadlineMs;
    },
    beginAttempt() {
      clearTimer();
      phase = "awaiting_headers";
      startedAt = Date.now();
      attemptDeadlineMs = options.fallbackDeadlineAt
        ? Math.max(
            1,
            Math.min(deadlineMs, Math.floor((options.fallbackDeadlineAt - startedAt) / 2))
          )
        : deadlineMs;
      reservationBinding = attemptDeadlineMs < deadlineMs;
      const controller = new AbortController();
      timer = setTimeout(() => {
        timer = null;
        if (phase !== "awaiting_headers") return;
        const error = createUpstreamStalledError(
          attemptDeadlineMs,
          options.provider,
          options.model
        );
        options.log?.warn?.("STALL", `${error.message}; aborting this attempt`);
        controller.abort(error);
      }, attemptDeadlineMs);
      // A pending stall timer must never keep an otherwise exiting process alive.
      timer.unref?.();
      return controller.signal;
    },
    markHeaders(awaitFirstEvent) {
      clearTimer();
      if (phase !== "awaiting_headers") return;
      phase = awaitFirstEvent ? "awaiting_first_event" : "done";
    },
    markFirstEvent() {
      clearTimer();
      const watched = phase === "awaiting_first_event";
      phase = "done";
      return watched ? Date.now() - startedAt : null;
    },
    endAttempt() {
      clearTimer();
      phase = "done";
    },
    remainingMs(now = Date.now()) {
      if (phase !== "awaiting_first_event") return Infinity;
      return Math.max(1, startedAt + attemptDeadlineMs - now);
    },
    reservedCapMs(now = Date.now()) {
      if (phase !== "awaiting_first_event" || !reservationBinding) return Infinity;
      return Math.max(1, startedAt + attemptDeadlineMs - now);
    },
    attemptElapsedMs(now = Date.now()) {
      return startedAt > 0 ? Math.max(0, now - startedAt) : 0;
    },
    dispose() {
      clearTimer();
    },
  };
}

/**
 * The usage row for a client that left while the first stream event was awaited. A client that
 * gives up after the model already had its fair wait left because the model stalled: that is a
 * model failure, or a stalled model that outlasts every client would never be excluded. A quick
 * Escape below the threshold is the client's choice and stays client_disconnected (499).
 *   - flag on:  threshold = the stall deadline, measured from dispatch -> 504 upstream_stalled
 *   - flag off: threshold = the BASE readiness timeout (not the adaptive extension), measured from
 *               the start of the first-event wait -> 504 STREAM_READINESS_TIMEOUT
 */
export function classifyFirstEventClientAbort(args: {
  stallDeadlineMs: number;
  attemptElapsedMs: number;
  baseReadinessTimeoutMs: number;
  readinessElapsedMs: number;
}): { status: number; code: string } {
  if (args.stallDeadlineMs > 0) {
    return args.attemptElapsedMs >= args.stallDeadlineMs
      ? { status: 504, code: UPSTREAM_STALLED_CODE }
      : { status: 499, code: "client_disconnected" };
  }
  return args.baseReadinessTimeoutMs > 0 && args.readinessElapsedMs >= args.baseReadinessTimeoutMs
    ? { status: 504, code: "STREAM_READINESS_TIMEOUT" }
    : { status: 499, code: "client_disconnected" };
}

/**
 * The first-event wait under the stall deadline: never shorter than stream readiness's own
 * (adaptive) timeout, extended to the rest of the stall budget when that is longer. Reports which
 * bound is binding so a timeout is labelled by cause, not by clock comparison afterwards.
 *
 * `reservedCapMs` (watch.reservedCapMs()) is the one exception: a binding fallback reservation on
 * a deadline-aware route caps the wait, even below readiness, and the cut is labelled a stall.
 */
export function resolveFirstEventWait(
  readinessTimeoutMs: number,
  stallRemainingMs: number,
  reservedCapMs: number = Infinity
): { timeoutMs: number; stallBound: boolean } {
  let wait: { timeoutMs: number; stallBound: boolean };
  if (!Number.isFinite(stallRemainingMs))
    wait = { timeoutMs: readinessTimeoutMs, stallBound: false };
  // readiness <= 0 means readiness is off; the stall budget alone then bounds the wait.
  else if (readinessTimeoutMs <= 0) wait = { timeoutMs: stallRemainingMs, stallBound: true };
  else
    wait =
      stallRemainingMs > readinessTimeoutMs
        ? { timeoutMs: stallRemainingMs, stallBound: true }
        : { timeoutMs: readinessTimeoutMs, stallBound: false };
  if (
    Number.isFinite(reservedCapMs) &&
    reservedCapMs > 0 &&
    (wait.timeoutMs <= 0 || reservedCapMs < wait.timeoutMs)
  )
    return { timeoutMs: reservedCapMs, stallBound: true };
  return wait;
}
