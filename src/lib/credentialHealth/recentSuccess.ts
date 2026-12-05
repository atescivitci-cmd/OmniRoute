/**
 * Recent real-traffic success per connection (CREDENTIAL_GATE_RECENT_SUCCESS_V1).
 *
 * Written from the hot path when an upstream request is accepted (chatCore's
 * onRequestSuccess callback, wired in sse/handlers/chatHelpers.ts). Read by the credential
 * gate decision (gateDecision.ts) when ROUTING_CREDENTIAL_GATE_CONFIRM_FAILURES is on, so a
 * single failed background probe does not gate a connection that served real traffic
 * moments ago.
 *
 * In-memory only: a Map write per successful request, no DB access. Empty after a restart,
 * which fails safe (no recorded success means a single failure can gate, as before F2).
 */

const MAX_ENTRIES = 2000;

declare global {
  var __omnirouteConnectionLastSuccess: Map<string, number> | undefined;
}

function store(): Map<string, number> {
  if (!globalThis.__omnirouteConnectionLastSuccess) {
    globalThis.__omnirouteConnectionLastSuccess = new Map();
  }
  return globalThis.__omnirouteConnectionLastSuccess;
}

export function recordConnectionSuccess(
  connectionId: string | null | undefined,
  nowMs: number = Date.now()
): void {
  if (!connectionId) return;
  const map = store();
  if (!map.has(connectionId) && map.size >= MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  // delete + set keeps insertion order equal to recency, so eviction drops the stalest.
  map.delete(connectionId);
  map.set(connectionId, nowMs);
}

/** Epoch ms of the last accepted real request on this connection, or undefined. */
export function getLastConnectionSuccessMs(connectionId: string): number | undefined {
  return store().get(connectionId);
}

/** @internal tests */
export function clearConnectionSuccessForTests(): void {
  store().clear();
}
