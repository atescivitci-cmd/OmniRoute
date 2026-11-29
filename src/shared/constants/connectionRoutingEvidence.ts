/**
 * Per-connection routing evidence (R6 F8, 2026-11-29).
 *
 * Routing safety used to branch on the provider NAME in four places (failover guard,
 * overload failover, zero-cost admission, catalog negatives). Owner rule: same selection
 * logic for everyone, no provider or model naming in selector logic. The facts those
 * branches encoded are now operator DATA on the connection (providerSpecificData), so the
 * code reads the data and never the name.
 *
 * Unset is the behaviour every connection without the old name match already had.
 */

/**
 * providerSpecificData.wireErrorEvidence
 *
 * - "qualified" (default when unset): an upstream refusal status (429, 5xx, ...) is evidence
 *   the attempt produced nothing, so the router may try another target where the request
 *   shape allows it.
 * - "unqualified": the upstream's wire error codes do NOT prove non-generation. Only a
 *   refusal the gateway itself marked locally (known non-dispatch, definite rejection)
 *   may move the request on; every other refusal stops it (`no_safe_fallback`), and the
 *   overload failover is refused.
 */
export const WIRE_ERROR_EVIDENCE_VALUES = ["qualified", "unqualified"] as const;
export type WireErrorEvidence = (typeof WIRE_ERROR_EVIDENCE_VALUES)[number];
export function isWireErrorEvidence(value: unknown): value is WireErrorEvidence {
  return (
    typeof value === "string" && (WIRE_ERROR_EVIDENCE_VALUES as readonly string[]).includes(value)
  );
}

/**
 * providerSpecificData.zeroCostEvidence
 *
 * - unset (default): no connection-specific zero-cost resolver; the cash-class path
 *   (ROUTING_ZERO_COST_BY_CASH_CLASS) applies as before.
 * - "hosted_trial": admission asks the hosted-trial resolver, which still proves the exact
 *   account, endpoint and model itself and returns no evidence when they do not match.
 */
export const ZERO_COST_EVIDENCE_VALUES = ["hosted_trial"] as const;
export type ZeroCostEvidenceSource = (typeof ZERO_COST_EVIDENCE_VALUES)[number];
export function isZeroCostEvidenceSource(value: unknown): value is ZeroCostEvidenceSource {
  return (
    typeof value === "string" && (ZERO_COST_EVIDENCE_VALUES as readonly string[]).includes(value)
  );
}
