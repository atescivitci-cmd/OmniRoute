import { inheritRoutingResponseState, isRoutingTerminal } from "./routingAttemptSafety.ts";

/**
 * Gap 2 (retry-path audit, 2026-12-18): a combo that is waiting out a known cooldown and is cut by
 * its shared deadline used to return a bare 504 routing_deadline although the upstream retry hint
 * was known. The hint is parked here while the wait is in progress and read by the outermost combo
 * call when the deadline cut comes back.
 *
 * - Retry-After header and body cause/retry_after: ALWAYS on (information only; the status and the
 *   routing_deadline code are unchanged).
 * - ROUTING_DEADLINE_COOLDOWN_429 (default OFF): also turns that cut into status 429. The wait was
 *   cut before any redispatch, so nothing is in flight and 429 is accurate, but a client-visible
 *   status change is a routing-behaviour change and ships dark.
 * - ROUTING_COMBO_WAIT_CEILING_MS (default OFF, unset/0/invalid = off): when a combo has no
 *   comboTimeoutMs, caps the total cooldown waiting at this many ms.
 */
export const DEADLINE_COOLDOWN_HINT_KEY = "__omniroute_deadline_cooldown_hint";
export const DEADLINE_COOLDOWN_429_ENV = "ROUTING_DEADLINE_COOLDOWN_429";
export const COMBO_WAIT_CEILING_ENV = "ROUTING_COMBO_WAIT_CEILING_MS";

export type DeadlineCooldownHint = { untilMs: number | null; reason: string | null };

export function createDeadlineCooldownHint(): DeadlineCooldownHint {
  return { untilMs: null, reason: null };
}

/** A wait of waitMs starts now. */
export function beginCooldownWait(
  hint: DeadlineCooldownHint | undefined,
  waitMs: number,
  reason: string | null | undefined,
  nowMs = Date.now()
): void {
  if (!hint || !Number.isFinite(waitMs) || waitMs <= 0) return;
  hint.untilMs = nowMs + waitMs;
  hint.reason = typeof reason === "string" && /^[a-z_]{1,32}$/.test(reason) ? reason : "rate_limit";
}

/** The wait finished (or was abandoned): a later cut is a cut of a redispatch, not of the wait. */
export function endCooldownWait(hint: DeadlineCooldownHint | undefined): void {
  if (!hint) return;
  hint.untilMs = null;
  hint.reason = null;
}

export function isDeadlineCooldown429Enabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = (env[DEADLINE_COOLDOWN_429_ENV] ?? "").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(raw);
}

/** Positive integer ms, or null when the ceiling is off. */
export function comboWaitCeilingMs(
  env: Record<string, string | undefined> = process.env
): number | null {
  const raw = (env[COMBO_WAIT_CEILING_ENV] ?? "").trim();
  if (!/^[1-9][0-9]{0,9}$/.test(raw)) return null;
  return Number(raw);
}

/**
 * Decorates the response of the outermost combo call. Only a terminal 504 produced while a cooldown
 * wait was in progress is touched; every other response is returned as is.
 */
export function withDeadlineCooldownHint(
  response: Response,
  hint: DeadlineCooldownHint | undefined,
  nowMs = Date.now()
): Response {
  if (!hint || hint.untilMs === null) return response;
  if (response.status !== 504 || !isRoutingTerminal(response)) return response;
  const retryAfter = Math.max(1, Math.ceil((hint.untilMs - nowMs) / 1000));
  const status = isDeadlineCooldown429Enabled() ? 429 : 504;
  const decorated = new Response(
    JSON.stringify({
      error: {
        code: "routing_deadline",
        type: "routing_error",
        cause: "cooldown_wait",
        reason: hint.reason ?? "rate_limit",
        retry_after: retryAfter,
        message: `Routing deadline reached while waiting for an upstream cooldown to end; retry in about ${retryAfter}s.`,
      },
    }),
    {
      status,
      headers: { "Content-Type": "application/json", "Retry-After": String(retryAfter) },
    }
  );
  return inheritRoutingResponseState(response, decorated);
}
