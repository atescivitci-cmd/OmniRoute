/**
 * Per-session combo consecutive-failure tracker.
 *
 * Purpose: stop the silent-stop pattern where a combo cascade fails, the session
 * keeps re-picking the same combo, and every retry hits the same dead/stale pin
 * (the user has no visible signal to switch). After N consecutive failures for a
 * (sessionId, comboName) pair we drop the session pin so the next request is
 * forced to re-resolve targets from scratch — and we surface an
 * `X-OmniRoute-Recovery-Action: try-auto` (or `switch-combo`) hint so the client
 * (e.g. the OpenCode plugin) can render an actionable error instead of the
 * previous opaque "model stopped producing output" loop.
 *
 * Design constraints
 * ──────────────────
 *  - In-memory Map (no DB) — failures are a per-process hot-path signal, the
 *    pin that gets cleared is the same in-memory + DB record managed by
 *    recordSessionModelUsage / deleteSessionModelHistory. Losing the
 *    counter on process restart is acceptable: worst case the user takes N
 *    retries before we clear the pin again.
 *  - TTL eviction (default 5 min, matching sessionManager session stickiness)
 *    prevents unbounded growth across long-lived sessions.
 *  - Fail-open: every public function catches its own throws and returns a safe
 *    default — a bug in the tracker must never block a request.
 *  - Pinned to a counter threshold (default 3) so a single transient 5xx does
 *    not destroy the prompt-cache pinning benefit.
 *
 * No barrel import — consistent with the other combo/* leaves.
 */

import { deleteSessionModelHistory } from "@/lib/db/contextHandoffs";
import { plainSessionIdOf } from "./contextPinKey.ts";

/** Default threshold — after this many consecutive failures the pin is cleared. */
export const COMBO_FAILURE_THRESHOLD = 3 as const;

/** TTL for the in-memory counter (matches the sessionManager SESSION_TTL_MS). */
const COUNTER_TTL_MS = 5 * 60 * 1000;

/** Hard cap to prevent unbounded growth in pathological traffic patterns. */
const MAX_ENTRIES = 2_000;

interface FailureEntry {
  /** Consecutive failure count (resets on success). */
  count: number;
  /** Last failure timestamp — used for TTL eviction. */
  lastFailureAt: number;
  /** Whether we have already auto-cleared the pin for this streak. */
  pinClearedThisStreak: boolean;
}

const failureMap = new Map<string, FailureEntry>();

/** Pure keying helper — keeps the lookup format in one place. */
function keyOf(sessionId: string, comboName: string): string {
  return `${sessionId}::${comboName}`;
}

/**
 * Evict expired entries + enforce the hard cap. Called lazily on every mutation
 * so we never need a background timer.
 */
function evict(now: number): void {
  for (const [k, entry] of failureMap) {
    if (now - entry.lastFailureAt > COUNTER_TTL_MS) failureMap.delete(k);
  }
  while (failureMap.size > MAX_ENTRIES) {
    // Drop the oldest entry by lastFailureAt — Map iteration order is insertion
    // order which approximates recency, but we still walk to find the true min.
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [k, entry] of failureMap) {
      if (entry.lastFailureAt < oldestTime) {
        oldestTime = entry.lastFailureAt;
        oldestKey = k;
      }
    }
    if (oldestKey === null) break;
    failureMap.delete(oldestKey);
  }
}

/**
 * Increment the consecutive-failure count for a (session, combo) pair. When the
 * counter first crosses the threshold (default 3) we additionally clear the
 * session pin so the next request re-resolves targets instead of re-routing to
 * the stale one. Returns the new count + a flag indicating whether we just
 * auto-cleared the pin.
 *
 * Pure read with side-effect: NEVER throws — a thrown deleteSessionModelHistory
 * must not propagate into the combo terminal-failure response path. Catches
 * and returns pinClearedNow=false so the caller can log the failure without
 * pretending the cleanup succeeded.
 */
export function recordComboFailure(
  sessionId: string | null | undefined,
  comboName: string
): { count: number; pinClearedNow: boolean } {
  if (!sessionId) return { count: 0, pinClearedNow: false };
  try {
    const now = Date.now();
    evict(now);
    const key = keyOf(sessionId, comboName);
    const existing = failureMap.get(key);
    const count = (existing?.count ?? 0) + 1;
    const pinClearedBefore = existing?.pinClearedThisStreak ?? false;
    const shouldClearNow = count >= COMBO_FAILURE_THRESHOLD && !pinClearedBefore;
    failureMap.set(key, {
      count,
      lastFailureAt: now,
      pinClearedThisStreak: shouldClearNow || pinClearedBefore,
    });
    if (shouldClearNow) {
      try {
        // Session-scoped: clears ONLY this session's pin on this combo. Other
        // sessions sharing the same combo keep their own pin (see
        // deleteSessionModelHistory's docstring in contextHandoffs.ts).
        deleteSessionModelHistory(sessionId, comboName);
        // PIN_LEGACY_FALLBACK_V1: a family pin key also clears the plain session record, as the
        // pre-R4-P3 clear did, so continuity and the legacy pin fallback stop seeing the model.
        const plainSessionId = plainSessionIdOf(sessionId);
        if (plainSessionId) deleteSessionModelHistory(plainSessionId, comboName);
      } catch {
        // Best effort — the counter still records the streak, future clears will
        // retry on the next threshold-cross.
      }
    }
    return { count, pinClearedNow: shouldClearNow };
  } catch {
    return { count: 0, pinClearedNow: false };
  }
}

/**
 * Reset the consecutive-failure counter for a (session, combo) pair on a
 * successful dispatch. Cheap Map.delete — no logging, no DB write.
 */
export function clearComboFailureTracking(
  sessionId: string | null | undefined,
  comboName: string
): void {
  if (!sessionId) return;
  try {
    failureMap.delete(keyOf(sessionId, comboName));
  } catch {
    /* fail-open */
  }
}

/** Read-only peek — used by tests + log messages ("3rd failure in a row"). */
export function getComboFailureCount(
  sessionId: string | null | undefined,
  comboName: string
): number {
  if (!sessionId) return 0;
  try {
    const entry = failureMap.get(keyOf(sessionId, comboName));
    if (!entry) return 0;
    if (Date.now() - entry.lastFailureAt > COUNTER_TTL_MS) return 0;
    return entry.count;
  } catch {
    return 0;
  }
}

/** Test-only — wipe all state. Not exported under a stable name (prefixed `__`). */
export function __resetComboFailureTrackerForTests(): void {
  failureMap.clear();
}

/**
 * ROUTING_PIN_FAILURE_DROP (2026-11-30, stage 0 of the agreed per-turn routing plan).
 *
 * Incident 2026-11-29 17:41-17:50Z: one Claude Code terminal conversation on a
 * context-cache-protected combo hit 49 consecutive upstream 502s
 * (malformed_translated_response) from its pinned model. Every failure came back
 * through the pinned-dispatch return in handleComboChat, which never called
 * recordComboFailure, so the threshold-3 clear above was unreachable on that path
 * and the pin was never dropped.
 *
 * With the flag on, a server-side failure (HTTP 5xx) of a PINNED dispatch drops the
 * pin immediately and records the failed model as "avoid" for THIS conversation only.
 * The next turn skips the pin and the strategy ranks that model last for the
 * conversation, so the loop ends after one failed turn. Other conversations keep the
 * model: the failure can be specific to one conversation's history or protocol path.
 *
 * Off by default. In memory only (lost on restart, like the counter above).
 */
export const ROUTING_PIN_FAILURE_DROP_ENV = "ROUTING_PIN_FAILURE_DROP";

/** How long a conversation avoids a model that failed it (matches the 30-minute idle expiry). */
export const PIN_FAILURE_AVOID_TTL_MS = 30 * 60 * 1000;

export function isPinFailureDropEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env[ROUTING_PIN_FAILURE_DROP_ENV] ?? "")
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

/** Only a server-side failure says the model (or its path) is broken for this conversation. */
export function isPinFailureStatus(status: number): boolean {
  return Number.isFinite(status) && status >= 500 && status <= 599;
}

const avoidMap = new Map<string, Map<string, number>>();

function evictAvoid(now: number): void {
  for (const [k, models] of avoidMap) {
    for (const [model, until] of models) if (until <= now) models.delete(model);
    if (models.size === 0) avoidMap.delete(k);
  }
  while (avoidMap.size > MAX_ENTRIES) {
    const first = avoidMap.keys().next().value;
    if (first === undefined) break;
    avoidMap.delete(first);
  }
}

/**
 * Record that the pinned model failed this conversation: clear its pin now (no
 * threshold) and avoid the model for this conversation for PIN_FAILURE_AVOID_TTL_MS.
 * Never throws.
 */
export function recordPinnedModelFailure(
  sessionId: string | null | undefined,
  comboName: string,
  model: string,
  now: number = Date.now()
): { pinCleared: boolean } {
  if (!sessionId || !model) return { pinCleared: false };
  try {
    evictAvoid(now);
    const key = keyOf(sessionId, comboName);
    const models = avoidMap.get(key) ?? new Map<string, number>();
    models.set(model, now + PIN_FAILURE_AVOID_TTL_MS);
    avoidMap.set(key, models);
    // Keep the consecutive counter honest for diagnostics on this path too.
    recordComboFailure(sessionId, comboName);
    try {
      deleteSessionModelHistory(sessionId, comboName);
      const plainSessionId = plainSessionIdOf(sessionId);
      if (plainSessionId) deleteSessionModelHistory(plainSessionId, comboName);
      return { pinCleared: true };
    } catch {
      return { pinCleared: false };
    }
  } catch {
    return { pinCleared: false };
  }
}

/** Models this conversation must not be pinned to, and should try last. Never throws. */
export function getAvoidedModels(
  sessionId: string | null | undefined,
  comboName: string,
  now: number = Date.now()
): Set<string> {
  if (!sessionId) return new Set();
  try {
    const models = avoidMap.get(keyOf(sessionId, comboName));
    if (!models) return new Set();
    const live = new Set<string>();
    for (const [model, until] of models) if (until > now) live.add(model);
    return live;
  } catch {
    return new Set();
  }
}

/**
 * Move this conversation's avoided models to the end of the order, keeping every other
 * relative position. Never removes a target: when every option was avoided, the order
 * is unchanged in effect and the request still runs.
 */
export function demoteAvoidedTargets<T extends { modelStr: string }>(
  targets: T[],
  avoided: Set<string>
): T[] {
  if (avoided.size === 0 || targets.length < 2) return targets;
  const keep: T[] = [];
  const last: T[] = [];
  for (const t of targets) (avoided.has(t.modelStr) ? last : keep).push(t);
  return last.length === 0 ? targets : [...keep, ...last];
}

/** Test-only. */
export function __resetPinFailureAvoidForTests(): void {
  avoidMap.clear();
}
