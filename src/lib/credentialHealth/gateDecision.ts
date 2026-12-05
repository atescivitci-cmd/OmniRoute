/**
 * Credential gate decision (flag-gated softening of the probe-driven gate).
 *
 * Today (both flags off) a cached status of "error" gates the connection: the first failed
 * background probe is enough. Two opt-in flags soften that. Both default OFF, and with both
 * off decideGate() reproduces the previous behaviour exactly (gate iff status is "error").
 *
 *   ROUTING_CREDENTIAL_GATE_AUTHORITATIVE_ONLY (F3)
 *     Gate only on authoritative causes (invalid/revoked token, deactivated account, missing
 *     credential, expired or unrefreshable token, stored terminal state). Timeouts, network
 *     errors, 5xx, 429, ambiguous and unclassified failures never gate.
 *
 *   ROUTING_CREDENTIAL_GATE_CONFIRM_FAILURES (F2)
 *     A NON-authoritative failure gates only when confirmed: consecutiveFailures >= 2, or
 *     one failure and no accepted real request on that connection within
 *     ROUTING_CREDENTIAL_GATE_RECENT_SUCCESS_MIN minutes (default 10). Authoritative
 *     causes still gate immediately.
 *
 * With both on, F3 decides first and F2 has nothing left to soften.
 *
 * Pure: no cache or clock access, so the whole table is unit-testable.
 */

import type { CredentialHealthStatus } from "./cache";

const TRUE_ENV_VALUES = new Set(["1", "true", "yes", "on"]);
const DEFAULT_RECENT_SUCCESS_MIN = 10;

/**
 * diagnosis.type values (and stored terminal states) that prove the credential itself is
 * unusable. Everything else, including the "unknown" a failure gets when it carries no
 * diagnosis, is non-authoritative.
 *
 * Deliberately NOT here: network_error, upstream_unavailable (5xx), upstream_rate_limited
 * (429), upstream_error (unclassified), upstream_ambiguous_auth_or_quota (Mistral 401 that
 * is byte-identical for quota exhaustion and a revoked key), runtime_error, unsupported,
 * validation_error, unknown.
 */
export const AUTHORITATIVE_ERROR_TYPES: ReadonlySet<string> = new Set([
  "upstream_auth_error", // HTTP 401/403 or an explicit invalid/revoked/unauthorized message
  "token_expired",
  "token_refresh_failed",
  "reauth_required",
  "account_deactivated",
  "auth_missing", // no api key / no access token stored
  "terminal_state_retained", // stored credits_exhausted / banned / expired
  // Stored terminal statuses, in case a caller records them directly as the error type.
  "credits_exhausted",
  "banned",
  "expired",
]);

export interface GateFlags {
  confirmFailures: boolean;
  authoritativeOnly: boolean;
  recentSuccessWindowMs: number;
}

export interface GateContext {
  nowMs: number;
  /** Epoch ms of the last accepted real request on this connection, if known. */
  lastSuccessMs?: number;
}

export type GateSuppressedBy = "f2" | "f3";

export interface GateDecision {
  /** true = skip the target (gate on). */
  gate: boolean;
  /** Set when the cached status is "error" but a flag kept the gate off. */
  suppressedBy?: GateSuppressedBy;
  /** Short machine-readable basis, for logs and tests. */
  basis: string;
}

function envOn(value: string | undefined): boolean {
  return value ? TRUE_ENV_VALUES.has(value.trim().toLowerCase()) : false;
}

export function readGateFlags(env: Record<string, string | undefined> = process.env): GateFlags {
  const rawMin = Number.parseFloat(env.ROUTING_CREDENTIAL_GATE_RECENT_SUCCESS_MIN ?? "");
  const minutes = Number.isFinite(rawMin) && rawMin > 0 ? rawMin : DEFAULT_RECENT_SUCCESS_MIN;
  return {
    confirmFailures: envOn(env.ROUTING_CREDENTIAL_GATE_CONFIRM_FAILURES),
    authoritativeOnly: envOn(env.ROUTING_CREDENTIAL_GATE_AUTHORITATIVE_ONLY),
    recentSuccessWindowMs: minutes * 60_000,
  };
}

export function isAuthoritativeFailure(errorType: string | undefined | null): boolean {
  return !!errorType && AUTHORITATIVE_ERROR_TYPES.has(errorType);
}

export function decideGate(
  status: Pick<CredentialHealthStatus, "status" | "lastErrorType" | "consecutiveFailures">,
  ctx: GateContext,
  flags: GateFlags
): GateDecision {
  if (status.status !== "error") return { gate: false, basis: "not_error" };

  const authoritative = isAuthoritativeFailure(status.lastErrorType);

  if (flags.authoritativeOnly && !authoritative) {
    return {
      gate: false,
      suppressedBy: "f3",
      basis: `non_authoritative:${status.lastErrorType || "unknown"}`,
    };
  }

  if (flags.confirmFailures && !authoritative) {
    if (status.consecutiveFailures >= 2) return { gate: true, basis: "confirmed_failures" };
    const last = ctx.lastSuccessMs;
    if (last !== undefined && ctx.nowMs - last <= flags.recentSuccessWindowMs) {
      return { gate: false, suppressedBy: "f2", basis: "single_failure_recent_success" };
    }
    return { gate: true, basis: "single_failure_no_recent_success" };
  }

  return { gate: true, basis: authoritative ? "authoritative" : "error" };
}
