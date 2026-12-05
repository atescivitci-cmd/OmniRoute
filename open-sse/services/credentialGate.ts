/**
 * Fast Credential Gate
 *
 * Pre-checks credential health before combo dispatch.
 * Uses in-memory cache (<1ms lookup) to skip targets with
 * known-bad credentials instead of waiting for a network timeout.
 *
 * Integration point: combo.ts handleComboChat(), before
 * handleSingleModelWrapped() at line ~2162.
 *
 * Health status is populated by the background scheduler
 * (credentialHealth/scheduler.ts) which periodically calls
 * testSingleConnection() for all connections.
 */

import {
  getCredentialHealth,
  isCredentialHealthy,
  isCredentialStale,
  getCredentialHealthSummary,
  noteGateEngaged,
  noteGateSuppressed,
} from "@/lib/credentialHealth/cache";
import { decideGate, readGateFlags } from "@/lib/credentialHealth/gateDecision";
import { getLastConnectionSuccessMs } from "@/lib/credentialHealth/recentSuccess";

export interface CredentialGateResult {
  /** true = healthy, false = skip (bad), undefined = unknown */
  allowed: boolean | undefined;
  /** Human-readable reason if skipped */
  reason?: string;
  /**
   * Set when the cached status is "error" but ROUTING_CREDENTIAL_GATE_CONFIRM_FAILURES (f2)
   * or ROUTING_CREDENTIAL_GATE_AUTHORITATIVE_ONLY (f3) kept the gate off. allowed is then
   * undefined (treated as unknown, the target is dispatched).
   */
  suppressedBy?: "f2" | "f3";
}

/**
 * Fast pre-check before dispatching to a combo target.
 *
 * @param connectionId - The connection ID to check
 * @param provider - Provider identifier (for logging)
 * @param modelStr - Model string (for logging)
 * @returns CredentialGateResult
 *
 * Returns { allowed: undefined } if no cached data exists — the
 * caller can still allow the request but should log a warning.
 */
export function checkCredentialGate(
  connectionId: string,
  provider: string,
  modelStr: string
): CredentialGateResult {
  // 1. Check cache (sub-millisecond)
  const healthy = isCredentialHealthy(connectionId);

  if (healthy === false) {
    // F2/F3 (both default OFF): with both flags unset this block is skipped and the gate
    // behaves exactly as before, any cached "error" skips the target.
    const flags = readGateFlags();
    if (flags.confirmFailures || flags.authoritativeOnly) {
      const entry = getCredentialHealth(connectionId);
      if (entry) {
        const decision = decideGate(
          entry,
          { nowMs: Date.now(), lastSuccessMs: getLastConnectionSuccessMs(connectionId) },
          flags
        );
        if (decision.suppressedBy) {
          noteGateSuppressed(entry, decision);
          return { allowed: undefined, suppressedBy: decision.suppressedBy };
        }
        // Gating now. If an earlier read or write had been suppressed (for example the F2
        // recent-success window elapsed), log that once and forget the suppression.
        noteGateEngaged(entry, decision);
      }
    }
    return {
      allowed: false,
      reason: `Credential gate: ${modelStr} — connection ${connectionId} has known-bad credentials (skipping)`,
    };
  }

  if (healthy === true) {
    return { allowed: true };
  }

  // 2. Unknown — check if stale
  const stale = isCredentialStale(connectionId);
  if (stale) {
    // Allow but log warning — credentials haven't been tested recently
    return {
      allowed: undefined,
      reason: `Credential gate: ${modelStr} — connection ${connectionId} has stale credentials (allowing, but untested for >10m)`,
    };
  }

  // Not in cache at all — allow (optimistic)
  return { allowed: undefined };
}

/**
 * Log a credential gate skip event.
 * This emits a structured warning for observability.
 */
export function logCredentialSkip(log: any, modelStr: string, reason: string): void {
  if (log?.info) {
    log.info("CREDENTIAL_GATE", reason);
  }
}

// Re-export cache functions for convenience
export { getCredentialHealthSummary } from "@/lib/credentialHealth/cache";
