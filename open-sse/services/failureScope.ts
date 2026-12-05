/**
 * Failure scope (2026-12-05): which failures say something about the MODEL or PROVIDER, and which
 * only describe the request or momentary capacity. Two switches, both OFF by default, so with
 * nothing set every function that reads this module behaves exactly like the build before it.
 *
 *  ROUTING_413_REQUEST_SCOPED          1|0  an HTTP 413 (request entity too large) is about the
 *      REQUEST, not the provider. With it on: the quality-first broken-now count ignores a 413
 *      (qualityFirst.isRealModelFailure), a 413 never marks the whole provider quota-exhausted for
 *      the rest of the request (combo/targetExhaustion.isProviderQuotaExhausted), and it sets no
 *      cooldown (accountFallback.checkFallbackError). The class-scoped evidence
 *      (failureEvidence.modelOutcome) is deliberately unchanged: the request class carries the
 *      input-size bucket, so a 413 on a t2s request is a true fact about that model for that class.
 *
 *  ROUTING_CAPACITY_NOT_MODEL_FAILURE  1|0  429, 503, 529 and a RATE_LIMIT_QUEUE_* code say nothing
 *      about the model's quality. With it on: failureEvidence.modelOutcome returns null for them
 *      (class_unreliable, class_staller and the tiered speed success rate all read it) and
 *      qualityFirst.isRealModelFailure returns false (broken_now). NOT changed: the model lockout
 *      statuses (a 429 stays a lockout input), the provider breaker statuses, overload failover,
 *      and the status written to usage_history.
 *
 * Mechanism: read from the process environment at call time, like fairSelectionSettings.ts, so
 * the pure evidence functions stay DB-free. Changing a value needs a restart of the gateway
 * process. One value applies to every request from every client; there is no per-provider,
 * per-model or per-consumer variant. This module imports nothing, so any layer may use it.
 */

export const FLAG_413_REQUEST_SCOPED = "ROUTING_413_REQUEST_SCOPED";
export const FLAG_CAPACITY_NOT_MODEL_FAILURE = "ROUTING_CAPACITY_NOT_MODEL_FAILURE";

export interface FailureScopeSettings {
  request413Scoped: boolean;
  capacityNotModelFailure: boolean;
}

function flag(env: NodeJS.ProcessEnv, name: string): boolean {
  const raw = String(env[name] ?? "")
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export function failureScopeSettings(env: NodeJS.ProcessEnv = process.env): FailureScopeSettings {
  return {
    request413Scoped: flag(env, FLAG_413_REQUEST_SCOPED),
    capacityNotModelFailure: flag(env, FLAG_CAPACITY_NOT_MODEL_FAILURE),
  };
}

export interface ScopedOutcomeRow {
  success?: boolean;
  errorCode?: string | null;
  status?: string | number | null;
}

/** Statuses of momentary capacity: rate limit, overload, Anthropic's dedicated overloaded status. */
const CAPACITY_STATUSES = new Set(["429", "503", "529"]);
/** The error codes the gateway writes for the same three statuses (usage_history.error_code). */
const CAPACITY_CODES = new Set(["upstream_429", "upstream_503", "upstream_529"]);
/** Gateway-local rate-limit queue codes: RATE_LIMIT_QUEUE_TIMEOUT, _FULL, _WEDGED. */
const LOCAL_QUEUE_CODE_PREFIX = "RATE_LIMIT_QUEUE_";

/** A request-size refusal: status 413 or the code the gateway writes for it. */
export function isPayloadTooLargeOutcome(row: ScopedOutcomeRow): boolean {
  return String(row.status ?? "") === "413" || row.errorCode === "upstream_413";
}

/** A capacity refusal (429, 503, 529) or a local rate-limit queue code. */
export function isCapacityOutcome(row: ScopedOutcomeRow): boolean {
  const code = row.errorCode ?? "";
  return (
    CAPACITY_STATUSES.has(String(row.status ?? "")) ||
    CAPACITY_CODES.has(code) ||
    code.startsWith(LOCAL_QUEUE_CODE_PREFIX)
  );
}
