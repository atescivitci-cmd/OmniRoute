/**
 * Credential Health Cache
 *
 * In-memory cache for provider credential health status.
 * Follows the same pattern as localHealthCheck.ts — globalThis singleton
 * survives HMR re-evaluation.
 *
 * Tracks testStatus, lastError, lastTested per connectionId with
 * configurable TTL. Auto-expiry on read for stale entries.
 */

import { decideGate, readGateFlags, type GateDecision } from "./gateDecision";
import { getLastConnectionSuccessMs } from "./recentSuccess";

export interface CredentialHealthStatus {
  connectionId: string;
  provider: string;
  /** "active" | "error" | "unknown" — mirrors testStatus from provider_connections */
  status: "active" | "error" | "unknown";
  lastTested: Date;
  lastError?: string;
  lastErrorType?: string;
  lastErrorSource?: string;
  /** Consecutive failures since last success */
  consecutiveFailures: number;
  /** Response time of the last test in ms */
  responseTimeMs?: number;
}

export interface CredentialCacheEntry {
  status: CredentialHealthStatus;
  /** Expiry timestamp (epoch ms) */
  expiresAt: number;
}

// ── Config ────────────────────────────────────────────────────────────────

const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes
const STALE_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes — considered stale
const MAX_ENTRIES = 500;

// ── State (globalThis singleton) ──────────────────────────────────────────

declare global {
  var __omnirouteCredentialCache:
    | {
        initialized: boolean;
        cache: Map<string, CredentialCacheEntry>;
      }
    | undefined;
}

function getCacheState() {
  if (!globalThis.__omnirouteCredentialCache) {
    globalThis.__omnirouteCredentialCache = {
      initialized: false,
      cache: new Map(),
    };
  }
  return globalThis.__omnirouteCredentialCache;
}

// ── Transition logging (CREDENTIAL_GATE_LOG_V1) ───────────────────────────
//
// The credential gate skips every target of a connection whose cached status is "error",
// and until now nothing recorded WHY a connection entered or left that state (the
// terminal_state_retained path wrote no log at all). One line per CHANGE of (status, error
// type) makes a gating incident explainable from app.log. Repeated identical results are
// not logged, so a connection that stays bad does not log every sweep.

const LOG_PREFIX = "[CredentialHealth]";
const LOG_ERROR_MAX = 160;

/** @internal exported for tests: shorten and scrub an error string before it is logged. */
export function sanitizeHealthError(message: string | undefined): string {
  if (!message) return "";
  return message
    .replace(/\s+/g, " ")
    .replace(/[A-Za-z0-9_\-.+/=]{40,}/g, "[redacted]")
    .slice(0, LOG_ERROR_MAX);
}

function shortId(connectionId: string): string {
  return connectionId.slice(0, 8);
}

function logGateTransition(line: string): void {
  try {
    console.log(LOG_PREFIX, line);
  } catch {
    // logging must never affect the gate
  }
}

// ── Suppression logging (F2 / F3) ─────────────────────────────────────────
//
// When ROUTING_CREDENTIAL_GATE_CONFIRM_FAILURES or ROUTING_CREDENTIAL_GATE_AUTHORITATIVE_ONLY
// keeps an "error" entry from gating, the F1 "gate ON" line would be false. One line per
// CHANGE of (suppressedBy, error type) is logged instead, and the memo below remembers the
// last one so later sweeps and per-request gate reads stay silent. The memo is dropped when
// the connection is no longer suppressed (gate ON, recovery, expiry, removal).

const suppressionMemo = new Map<string, string>();

/** @internal exported for tests. */
export function clearSuppressionMemoForTests(): void {
  suppressionMemo.clear();
}

/** Drop the memo for a connection. Cheap no-op when nothing is suppressed anywhere. */
export function forgetGateSuppression(connectionId: string): boolean {
  return suppressionMemo.size > 0 && suppressionMemo.delete(connectionId);
}

/**
 * Log a suppressed gate once per change. Returns true when the line was written.
 * Used by the write path (setCredentialHealth) and the read path (credentialGate).
 */
export function noteGateSuppressed(
  status: Pick<
    CredentialHealthStatus,
    "provider" | "connectionId" | "lastErrorType" | "consecutiveFailures" | "lastError"
  >,
  decision: GateDecision
): boolean {
  if (!decision.suppressedBy) return false;
  const key = `${decision.suppressedBy}:${status.lastErrorType || "unknown"}`;
  if (suppressionMemo.get(status.connectionId) === key) return false;
  suppressionMemo.set(status.connectionId, key);
  logGateTransition(
    `gate suppressed_by_${decision.suppressedBy}: ${status.provider}/${shortId(status.connectionId)}` +
      ` error type=${status.lastErrorType || "unknown"} failures=${status.consecutiveFailures}` +
      ` basis=${decision.basis} error="${sanitizeHealthError(status.lastError)}"`
  );
  return true;
}

/**
 * Read path: the gate is now ON for an entry that was previously suppressed (for example
 * the F2 recent-success window elapsed). Logs once, then forgets the suppression.
 */
export function noteGateEngaged(
  status: Pick<
    CredentialHealthStatus,
    "provider" | "connectionId" | "lastErrorType" | "consecutiveFailures"
  >,
  decision: GateDecision
): boolean {
  if (!forgetGateSuppression(status.connectionId)) return false;
  logGateTransition(
    `gate ON after suppression: ${status.provider}/${shortId(status.connectionId)}` +
      ` type=${status.lastErrorType || "unknown"} failures=${status.consecutiveFailures}` +
      ` basis=${decision.basis}`
  );
  return true;
}

// ── Public API ────────────────────────────────────────────────────────────

/**
 * Get cached credential health for a connection.
 * Returns undefined if not cached or expired.
 */
export function getCredentialHealth(connectionId: string): CredentialHealthStatus | undefined {
  const state = getCacheState();
  const entry = state.cache.get(connectionId);

  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    // Expired — remove and return undefined
    state.cache.delete(connectionId);
    if (entry.status.status === "error" && forgetGateSuppression(connectionId)) {
      // The gate was suppressed by F2/F3, so it was never on and nothing was lifted.
      logGateTransition(
        `suppressed gate expired: ${entry.status.provider}/${shortId(connectionId)} error` +
          ` (${entry.status.lastErrorType || "unknown"}) aged out; untested until next sweep`
      );
    } else if (entry.status.status === "error") {
      logGateTransition(
        `gate lifted by expiry: ${entry.status.provider}/${shortId(connectionId)} was error` +
          ` (${entry.status.lastErrorType || "unknown"}), entry aged out; untested until next sweep`
      );
    }
    return undefined;
  }

  return entry.status;
}

/**
 * Check if a connection's credential health is "active" (recently tested and passing).
 * Returns:
 *   - true  → healthy, proceed
 *   - false → known-bad, skip
 *   - undefined → unknown / not cached (proceed but mark as unchecked)
 */
export function isCredentialHealthy(connectionId: string): boolean | undefined {
  const status = getCredentialHealth(connectionId);
  if (!status) return undefined;

  if (status.status === "active") return true;
  if (status.status === "error") return false;

  return undefined;
}

/**
 * Check if a connection's credential status is stale (not tested recently).
 */
export function isCredentialStale(connectionId: string): boolean {
  const status = getCredentialHealth(connectionId);
  if (!status) return true; // Not cached = stale

  const age = Date.now() - status.lastTested.getTime();
  return age > STALE_THRESHOLD_MS;
}

/**
 * Update the cached health status for a connection.
 */
export function setCredentialHealth(
  connectionId: string,
  provider: string,
  status: "active" | "error" | "unknown",
  lastError?: string,
  lastErrorType?: string,
  lastErrorSource?: string,
  responseTimeMs?: number,
  /**
   * Durable failure count from the scheduler. Passed only when
   * ROUTING_CREDENTIAL_GATE_CONFIRM_FAILURES is on: the cache's own counter restarts at 1
   * whenever an entry aged out (TTL 5 min) between probes, which is always the case at the
   * 10 minute re-probe spacing, so it could never reach 2.
   */
  consecutiveFailuresOverride?: number
): void {
  const state = getCacheState();

  // Enforce max entries (evict oldest if full)
  if (state.cache.size >= MAX_ENTRIES) {
    const oldest = state.cache.entries().next().value;
    if (oldest) state.cache.delete(oldest[0]);
  }

  const prev = state.cache.get(connectionId);
  const consecutiveFailures =
    status === "error" && consecutiveFailuresOverride !== undefined
      ? consecutiveFailuresOverride
      : status === "error"
        ? (prev?.status.consecutiveFailures ?? 0) + 1
        : status === "active"
          ? 0
          : (prev?.status.consecutiveFailures ?? 0);

  const prevStatus = prev?.status.status;
  const prevType = prev?.status.lastErrorType;
  const flags = readGateFlags();
  const flagsOn = flags.confirmFailures || flags.authoritativeOnly;
  // Decision as it stands at write time. Only consulted when an F2/F3 flag is on; with both
  // off this block is exactly the F1 behaviour.
  const decision: GateDecision | null =
    flagsOn && status === "error"
      ? decideGate(
          { status, lastErrorType, consecutiveFailures },
          { nowMs: Date.now(), lastSuccessMs: getLastConnectionSuccessMs(connectionId) },
          flags
        )
      : null;
  const entryView = {
    connectionId,
    provider,
    lastErrorType,
    consecutiveFailures,
    lastError,
  };

  if (decision?.suppressedBy) {
    noteGateSuppressed(entryView, decision);
  } else {
    const wasSuppressed = forgetGateSuppression(connectionId);
    if (
      prevStatus !== status ||
      (status === "error" && prevType !== lastErrorType) ||
      wasSuppressed
    ) {
      if (status === "error") {
        logGateTransition(
          `gate ON: ${provider}/${shortId(connectionId)} ${prevStatus ?? "none"} -> error` +
            ` type=${lastErrorType || "unknown"} source=${lastErrorSource || "unknown"}` +
            ` failures=${consecutiveFailures} error="${sanitizeHealthError(lastError)}"` +
            (decision ? ` basis=${decision.basis}` : "")
        );
      } else if (wasSuppressed) {
        logGateTransition(
          `suppressed gate cleared: ${provider}/${shortId(connectionId)} error -> ${status}` +
            ` after ${prev?.status.consecutiveFailures ?? 0} failure(s); the gate was never on`
        );
      } else if (prevStatus === "error") {
        logGateTransition(
          `gate OFF: ${provider}/${shortId(connectionId)} error -> ${status}` +
            ` after ${prev?.status.consecutiveFailures ?? 0} failure(s)`
        );
      }
    }
  }

  state.cache.set(connectionId, {
    status: {
      connectionId,
      provider,
      status,
      lastTested: new Date(),
      lastError,
      lastErrorType,
      lastErrorSource,
      consecutiveFailures,
      responseTimeMs,
    },
    expiresAt: Date.now() + DEFAULT_TTL_MS,
  });
}

/**
 * Remove a connection from the cache (e.g., connection deleted).
 */
export function removeCredentialHealth(connectionId: string): void {
  forgetGateSuppression(connectionId);
  const state = getCacheState();
  state.cache.delete(connectionId);
}

/**
 * Get all cached credential health statuses (for monitoring API).
 */
export function getAllCredentialHealth(): Record<string, CredentialHealthStatus> {
  const state = getCacheState();
  const result: Record<string, CredentialHealthStatus> = {};

  for (const [id, entry] of state.cache.entries()) {
    if (Date.now() <= entry.expiresAt) {
      result[id] = entry.status;
    } else {
      state.cache.delete(id); // Clean expired on read
    }
  }

  return result;
}

/**
 * Get cache summary stats for health API.
 */
export function getCredentialHealthSummary(): {
  total: number;
  healthy: number;
  failed: number;
  unknown: number;
  stale: number;
} {
  const all = getAllCredentialHealth();
  const entries = Object.values(all);
  const now = Date.now();

  return {
    total: entries.length,
    healthy: entries.filter((e) => e.status === "active").length,
    failed: entries.filter((e) => e.status === "error").length,
    unknown: entries.filter((e) => e.status === "unknown").length,
    stale: entries.filter((e) => now - e.lastTested.getTime() > STALE_THRESHOLD_MS).length,
  };
}

/**
 * Mark cache as initialized (called by scheduler on startup).
 */
export function initCredentialCache(): void {
  getCacheState().initialized = true;
}
