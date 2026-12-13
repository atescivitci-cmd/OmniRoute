/**
 * Stateful + async reset-aware / reset-window quota strategies for combo routing.
 *
 * Holds the two mutable module-level caches that back reset-aware routing
 * (`resetAwareConnectionCache` for per-provider active connections and
 * `resetAwareQuotaCache` for per-connection quota snapshots), plus the helpers
 * that read/write them and the strategy orderers. Extracted byte-identically
 * from combo.ts (QG v2 Fase 9 T5 D7b) — the larger, stateful half of the
 * reset-aware quota block. The pure scoring/window-math half lives in
 * ./quotaScoring.ts and is imported here.
 *
 * State cohesion: `resetAwareConnectionCache`, `resetAwareQuotaCache`, and
 * `MAX_RESET_AWARE_CACHE` MUST remain single instances defined once here,
 * alongside their only readers/writers (getQuotaAwareConnectionsForTarget,
 * fetchResetAwareQuotaWithCache) — never duplicate a Map.
 *
 * Cross-module state: the tie-band round-robin in orderTargetsByResetAwareQuota
 * and orderTargetsByResetWindow shares the same rrCounters Map from ./rrState.ts
 * (D7a) so reset-aware tie rotation stays consistent with round-robin routing.
 *
 * Pure leaf: this module never imports from the combo barrel.
 */

import { getRuntimeProviderProfile, type ProviderProfile } from "../accountFallback.ts";
import { PRE_SCREEN_CONCURRENCY } from "../comboConfig.ts";
import { getQuotaFetcher } from "../quotaPreflight.ts";
import { logger } from "../../utils/logger.ts";
import { getCircuitBreaker } from "../../../src/shared/utils/circuitBreaker";
import { getCachedProviderConnections } from "../../../src/lib/db/readCache";
import { MAX_RR_COUNTERS, rrCounters } from "./rrState.ts";
import type { ResolvedComboTarget, IsModelAvailable } from "./types.ts";
import {
  resolveResetAwareConfig,
  resolveResetWindowConfig,
  getResetAwareProvider,
  scoreResetAwareQuota,
  getResetWindowTimestampMs,
  type QuotaFetchCacheConfig,
} from "./quotaScoring.ts";
import { rankByHeadroom, type HeadroomSaturation } from "./headroomRanking.ts";

const RESET_AWARE_CONNECTION_CACHE_TTL_MS = 30_000;
const RESET_AWARE_QUOTA_FETCH_CONCURRENCY = 5;
const HEADROOM_SATURATION_FETCH_CONCURRENCY = 5;

const MAX_RESET_AWARE_CACHE = 200;

const resetAwareConnectionCache = new Map<
  string,
  { fetchedAt: number; connections: Array<Record<string, unknown>> }
>();
const resetAwareQuotaCache = new Map<
  string,
  { fetchedAt: number; quota: unknown; refreshPromise: Promise<unknown> | null }
>();

async function getQuotaAwareConnectionsForTarget(
  target: ResolvedComboTarget,
  connectionCache: Map<string, Array<Record<string, unknown>>>,
  connectionLoadPromises: Map<string, Promise<Array<Record<string, unknown>>>>,
  comboName: string,
  log: { warn?: (...args: unknown[]) => void }
) {
  const provider = getResetAwareProvider(target);
  if (!provider || !getQuotaFetcher(provider)) return [];
  if (!connectionCache.has(provider)) {
    const cached = resetAwareConnectionCache.get(provider);
    if (cached && Date.now() - cached.fetchedAt < RESET_AWARE_CONNECTION_CACHE_TTL_MS) {
      connectionCache.set(provider, cached.connections);
      return cached.connections;
    }

    if (!connectionLoadPromises.has(provider)) {
      connectionLoadPromises.set(
        provider,
        (async () => {
          try {
            const connections = await getCachedProviderConnections({ provider, isActive: true });
            const activeConnections = Array.isArray(connections)
              ? (connections as Array<Record<string, unknown>>)
              : [];
            if (
              !resetAwareConnectionCache.has(provider) &&
              resetAwareConnectionCache.size >= MAX_RESET_AWARE_CACHE
            ) {
              const oldest = resetAwareConnectionCache.keys().next().value;
              if (oldest !== undefined) resetAwareConnectionCache.delete(oldest);
            }
            resetAwareConnectionCache.set(provider, {
              connections: activeConnections,
              fetchedAt: Date.now(),
            });
            return activeConnections;
          } catch (error) {
            log.warn?.("COMBO", "Reset-aware failed to load quota-aware connections.", {
              comboName,
              err: error,
              operation: "getProviderConnections",
              provider,
            });
            return [];
          }
        })()
      );
    }

    const connections = await connectionLoadPromises.get(provider)!;
    connectionCache.set(provider, connections);
  }
  return connectionCache.get(provider) || [];
}

function normalizeConnectionIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids = value.filter(
    (connectionId): connectionId is string =>
      typeof connectionId === "string" && connectionId.trim().length > 0
  );
  return ids.length > 0 ? ids : null;
}

function filterAllowedConnectionIds(
  connectionIds: string[],
  apiKeyAllowedConnectionIds: string[] | null | undefined
): string[] {
  const allowedIds = normalizeConnectionIds(apiKeyAllowedConnectionIds);
  if (!allowedIds) return connectionIds;
  const allowedSet = new Set(allowedIds);
  return connectionIds.filter((connectionId) => allowedSet.has(connectionId));
}

function getTargetConnectionIds(
  target: ResolvedComboTarget,
  connections: Array<Record<string, unknown>>
): string[] {
  let connectionIds: string[];
  if (target.connectionId) {
    return [target.connectionId];
  }

  if (Array.isArray(target.allowedConnectionIds) && target.allowedConnectionIds.length > 0) {
    return target.allowedConnectionIds.filter(
      (connectionId): connectionId is string =>
        typeof connectionId === "string" && connectionId.trim().length > 0
    );
  }

  connectionIds = connections
    .map((connection) => (typeof connection.id === "string" ? connection.id : null))
    .filter((connectionId): connectionId is string => !!connectionId);
  return connectionIds;
}

async function expandTargetsByQuotaAwareConnections(
  targets: ResolvedComboTarget[],
  comboName: string,
  log: { warn?: (...args: unknown[]) => void },
  apiKeyAllowedConnectionIds?: string[] | null
): Promise<{
  connectionById: Map<string, Record<string, unknown>>;
  expandedTargets: ResolvedComboTarget[];
}> {
  const connectionCache = new Map<string, Array<Record<string, unknown>>>();
  const connectionLoadPromises = new Map<string, Promise<Array<Record<string, unknown>>>>();
  const connectionById = new Map<string, Record<string, unknown>>();
  const expandedTargets: ResolvedComboTarget[] = [];

  const targetsWithConnections = await Promise.all(
    targets.map(async (target) => ({
      connections: await getQuotaAwareConnectionsForTarget(
        target,
        connectionCache,
        connectionLoadPromises,
        comboName,
        log
      ),
      target,
    }))
  );

  for (const { target, connections } of targetsWithConnections) {
    for (const connection of connections) {
      if (typeof connection.id === "string") connectionById.set(connection.id, connection);
    }

    const unrestrictedConnectionIds = getTargetConnectionIds(target, connections);
    const connectionIds = filterAllowedConnectionIds(
      unrestrictedConnectionIds,
      apiKeyAllowedConnectionIds
    );
    if (connectionIds.length === 0) {
      if (
        unrestrictedConnectionIds.length > 0 &&
        normalizeConnectionIds(apiKeyAllowedConnectionIds)
      ) {
        continue;
      }
      expandedTargets.push(target);
      continue;
    }

    for (const connectionId of connectionIds) {
      expandedTargets.push({
        ...target,
        connectionId,
        executionKey:
          target.connectionId === connectionId
            ? target.executionKey
            : `${target.executionKey}@${connectionId}`,
      });
    }
  }

  return { connectionById, expandedTargets };
}

async function scoreQuotaAwareTargets<TScore extends object>({
  comboName,
  config,
  connectionById,
  expandedTargets,
  log,
  scoreQuota,
}: {
  comboName: string;
  config: QuotaFetchCacheConfig;
  connectionById: Map<string, Record<string, unknown>>;
  expandedTargets: ResolvedComboTarget[];
  log: { warn?: (...args: unknown[]) => void };
  scoreQuota: (quota: unknown) => TScore;
}): Promise<Array<{ target: ResolvedComboTarget; index: number } & TScore>> {
  const quotaPromises = new Map<string, Promise<unknown>>();

  return mapWithConcurrency(
    expandedTargets,
    RESET_AWARE_QUOTA_FETCH_CONCURRENCY,
    async (target, index) => {
      let quota: unknown = null;
      const provider = getResetAwareProvider(target);
      const fetcher = provider ? getQuotaFetcher(provider) : null;
      if (fetcher && provider && target.connectionId) {
        const quotaKey = `${provider}:${target.connectionId}`;
        if (!quotaPromises.has(quotaKey)) {
          quotaPromises.set(
            quotaKey,
            fetchResetAwareQuotaWithCache({
              provider,
              connectionId: target.connectionId,
              connection: connectionById.get(target.connectionId),
              fetcher,
              config,
              log,
              comboName,
            })
          );
        }
        quota = await quotaPromises.get(quotaKey)!;
      }

      return { target, index, ...scoreQuota(quota) };
    }
  );
}

function rotateLeadingTies<T extends { target: ResolvedComboTarget }>(
  sortedTargets: T[],
  tiedTargets: T[],
  key: string
): T[] {
  let orderedTiedTargets = tiedTargets;
  if (tiedTargets.length > 1) {
    const counter = rrCounters.get(key) || 0;
    if (!rrCounters.has(key) && rrCounters.size >= MAX_RR_COUNTERS) {
      const oldest = rrCounters.keys().next().value;
      if (oldest !== undefined) rrCounters.delete(oldest);
    }
    rrCounters.set(key, counter + 1);
    const startIndex = counter % tiedTargets.length;
    orderedTiedTargets = [...tiedTargets.slice(startIndex), ...tiedTargets.slice(0, startIndex)];
  }

  const tiedExecutionKeys = new Set(orderedTiedTargets.map((entry) => entry.target.executionKey));
  return [
    ...orderedTiedTargets,
    ...sortedTargets.filter((entry) => !tiedExecutionKeys.has(entry.target.executionKey)),
  ];
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex++;
        results[currentIndex] = await mapper(items[currentIndex], currentIndex);
      }
    })
  );

  return results;
}

export async function fetchResetAwareQuotaWithCache({
  provider,
  connectionId,
  connection,
  fetcher,
  config,
  log,
  comboName,
}: {
  provider: string;
  connectionId: string;
  connection?: Record<string, unknown>;
  fetcher: (connectionId: string, connection?: Record<string, unknown>) => Promise<unknown>;
  config: QuotaFetchCacheConfig;
  log: { debug?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void };
  comboName: string;
}): Promise<unknown> {
  const cacheKey = `${provider}:${connectionId}`;
  const ttlMs = config.quotaCacheTtlMs;
  const maxStaleMs = config.quotaCacheMaxStaleMs;
  const now = Date.now();
  const cached = resetAwareQuotaCache.get(cacheKey);

  if (ttlMs <= 0 && maxStaleMs <= 0) {
    try {
      return await fetcher(connectionId, connection);
    } catch (error) {
      log.warn?.("COMBO", "Reset-aware quota fetch failed.", {
        comboName,
        connectionId,
        err: error,
        operation: "quotaFetch",
        provider,
      });
      return null;
    }
  }

  const refresh = () => {
    const existing = resetAwareQuotaCache.get(cacheKey);
    if (existing?.refreshPromise != null) return existing.refreshPromise;

    const refreshPromise = fetcher(connectionId, connection)
      .then((quota) => {
        if (quota) {
          if (
            !resetAwareQuotaCache.has(cacheKey) &&
            resetAwareQuotaCache.size >= MAX_RESET_AWARE_CACHE
          ) {
            const oldest = resetAwareQuotaCache.keys().next().value;
            if (oldest !== undefined) resetAwareQuotaCache.delete(oldest);
          }
          resetAwareQuotaCache.set(cacheKey, {
            quota,
            fetchedAt: Date.now(),
            refreshPromise: null,
          });
        } else {
          resetAwareQuotaCache.delete(cacheKey);
        }
        return quota;
      })
      .catch((error) => {
        const previous = resetAwareQuotaCache.get(cacheKey);
        if (previous) {
          if (
            !resetAwareQuotaCache.has(cacheKey) &&
            resetAwareQuotaCache.size >= MAX_RESET_AWARE_CACHE
          ) {
            const oldest = resetAwareQuotaCache.keys().next().value;
            if (oldest !== undefined) resetAwareQuotaCache.delete(oldest);
          }
          resetAwareQuotaCache.set(cacheKey, { ...previous, refreshPromise: null });
        }
        log.warn?.("COMBO", "Reset-aware quota fetch failed.", {
          comboName,
          connectionId,
          err: error,
          operation: "quotaFetch",
          provider,
        });
        return null;
      });

    if (!resetAwareQuotaCache.has(cacheKey) && resetAwareQuotaCache.size >= MAX_RESET_AWARE_CACHE) {
      const oldest = resetAwareQuotaCache.keys().next().value;
      if (oldest !== undefined) resetAwareQuotaCache.delete(oldest);
    }
    resetAwareQuotaCache.set(cacheKey, {
      quota: existing?.quota ?? cached?.quota ?? null,
      fetchedAt: existing?.fetchedAt ?? cached?.fetchedAt ?? 0,
      refreshPromise,
    });
    return refreshPromise;
  };

  if (ttlMs > 0 && cached) {
    const age = now - cached.fetchedAt;
    if (age <= ttlMs) return cached.quota;
    if (maxStaleMs > 0 && age <= ttlMs + maxStaleMs) {
      void refresh();
      return cached.quota;
    }
  }

  return refresh();
}

// ── ROUTING_QUOTA_SWR (default off) ─────────────────────────────────────────────────────────────
// Live 2026-12: the auto candidate build awaited one live quota fetch per connection on the request
// path (resetWindowQuotaCacheTtlMs/MaxStale default to 0, so fetchResetAwareQuotaWithCache bypasses
// its own cache; only each fetcher's 45-60 s TTL helps). After an idle minute every entry expired
// at once and one Busola request spent 9015 ms in the "candidates" phase.
//
// With the flag on, `quotaForSelection` replaces that blocking await:
//   - a last-known quota younger than the cap is returned at once, and the refresh continues in
//     the background (at most one in flight per key; errors are logged and swallowed);
//   - with no usable last-known value, the fetch is raced against QUOTA_SWR_COLD_RACE_MS and a
//     timeout yields null, which is exactly today's fail-open "quota unknown" result
//     (quotaRemaining 100, resetWindowAffinity 0.5, evaluateQuotaCutoff proceeds, provenance null).
//     The fetch that lost the race still completes and fills the last-known map.
// Scoring, the candidate set and every pin or exclusion are untouched: only WHEN the quota value is
// read changes, never what is done with it.
//
// Staleness cap: QUOTA_SWR_LAST_KNOWN_TTL_MS (10 min) normally. When the combo has the hard quota
// cutoff on (resilience quotaPreflight.enabled), a stale "has headroom" reading could let a request
// reach an exhausted connection, so the cap drops to QUOTA_SWR_CUTOFF_TTL_MS (60 s). The cutoff
// stays in force on whatever value is used; SWR is never skipped silently, only its age is capped.
// Behaviour by reading age (cap = 60 s with the cutoff on, else 10 min):
//   - younger than the cap: returned at once, refresh continues in the background;
//   - older than the cap, younger than 10 min: not returned up front; the fetch is raced against
//     1500 ms. On timeout an EXHAUSTED reading (limitReached, or percentUsed at 100% overall or in
//     any window) is still returned, because a stale "blocked" is the conservative direction and
//     matches what flag-off does (it waits and blocks). A stale HEADROOM reading is NOT returned:
//     it resolves null (today's fail-open "unknown");
//   - 10 min or older, or never seen: the race ends in null.
// A refresh that was replaced after 30 s (superseded) never writes the last-known map.
export const ROUTING_QUOTA_SWR_ENV = "ROUTING_QUOTA_SWR";
export const QUOTA_SWR_LAST_KNOWN_TTL_MS = 600_000;
export const QUOTA_SWR_CUTOFF_TTL_MS = 60_000;
export const QUOTA_SWR_COLD_RACE_MS = 1500;
export const QUOTA_SWR_MAX_ENTRIES = 512;
// A refresh that has not settled after this long (a fetcher with no timeout) is replaced, so one
// hung fetch cannot pin a key forever.
const QUOTA_SWR_INFLIGHT_MAX_AGE_MS = 30_000;

export function isQuotaSwrEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = (env[ROUTING_QUOTA_SWR_ENV] ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

const swrLogger = logger("COMBO");
const swrDefaultLog = {
  warn: (_tag: string, message: string, meta?: Record<string, unknown>) =>
    swrLogger.warn(message, meta),
};
const lastKnownQuota = new Map<string, { quota: unknown; at: number; startedAt: number }>();
const inflightQuotaRefresh = new Map<string, { promise: Promise<unknown>; startedAt: number }>();

/** Test-only: clear the SWR state between tests. */
export function __resetQuotaSwrForTests(): void {
  lastKnownQuota.clear();
  inflightQuotaRefresh.clear();
}

/** Test-only: sizes of the two SWR maps. */
export function __quotaSwrSizesForTests(): { lastKnown: number; inflight: number } {
  return { lastKnown: lastKnownQuota.size, inflight: inflightQuotaRefresh.size };
}

function boundedSet<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.has(key))
    map.delete(key); // re-insert so the oldest entry is the least recently written
  else if (map.size >= QUOTA_SWR_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** True for a reading that says the connection is out of quota (the conservative direction). */
function isExhaustedQuota(quota: unknown): boolean {
  if (!quota || typeof quota !== "object") return false;
  const record = quota as Record<string, unknown>;
  if (record.limitReached === true) return true;
  if (Number(record.percentUsed) >= 1) return true;
  const windows = record.windows;
  if (windows && typeof windows === "object" && !Array.isArray(windows)) {
    for (const info of Object.values(windows as Record<string, unknown>)) {
      if (
        info &&
        typeof info === "object" &&
        Number((info as Record<string, unknown>).percentUsed) >= 1
      )
        return true;
    }
  }
  return false;
}

export function quotaForSelection({
  key,
  fetch: fetchQuota,
  quotaCutoffEnabled,
  log,
  now = Date.now,
  coldRaceMs = QUOTA_SWR_COLD_RACE_MS,
}: {
  key: string;
  /** Starts the real fetch (normally fetchResetAwareQuotaWithCache). Called at most once per key at a time. */
  fetch: () => Promise<unknown>;
  quotaCutoffEnabled: boolean;
  log?: { warn?: (...args: unknown[]) => void };
  now?: () => number;
  coldRaceMs?: number;
}): Promise<unknown> {
  const startedNow = now();

  let refresh: Promise<unknown>;
  const existing = inflightQuotaRefresh.get(key);
  if (existing && startedNow - existing.startedAt < QUOTA_SWR_INFLIGHT_MAX_AGE_MS) {
    refresh = existing.promise;
  } else {
    let started: Promise<unknown>;
    try {
      started = Promise.resolve(fetchQuota());
    } catch (error) {
      started = Promise.reject(error);
    }
    refresh = started
      .then((quota) => {
        // A null/empty result is never remembered: it would turn "unknown" into a stale value.
        // A superseded refresh (replaced after 30 s, so another refresh now owns the key) never
        // writes (it also does not when no entry is left for the key: the newer refresh already
        // finished or failed, or this key was evicted from the 512-entry in-flight map), and
        // neither does one that started before the stored value's fetch.
        const current = inflightQuotaRefresh.get(key);
        const superseded = current?.promise !== refresh;
        const stored = lastKnownQuota.get(key);
        if (quota && !superseded && (!stored || startedNow >= stored.startedAt)) {
          boundedSet(lastKnownQuota, key, { quota, at: now(), startedAt: startedNow });
        }
        return quota ?? null;
      })
      .catch((error) => {
        try {
          // Key is provider:connectionId (no secrets); the message is cut so a long upstream
          // body cannot reach the log.
          (log ?? swrDefaultLog).warn?.("COMBO", "Quota SWR refresh failed.", {
            operation: "quotaSwrRefresh",
            key,
            err: String((error as Error)?.message ?? error).slice(0, 200),
          });
        } catch {
          // logging must never produce an unhandled rejection
        }
        return null;
      })
      .finally(() => {
        if (inflightQuotaRefresh.get(key)?.promise === refresh) inflightQuotaRefresh.delete(key);
      });
    boundedSet(inflightQuotaRefresh, key, { promise: refresh, startedAt: startedNow });
  }

  const maxAgeMs = quotaCutoffEnabled ? QUOTA_SWR_CUTOFF_TTL_MS : QUOTA_SWR_LAST_KNOWN_TTL_MS;
  const last = lastKnownQuota.get(key);
  let timeoutFallback: unknown = null;
  if (last) {
    const ageMs = startedNow - last.at;
    if (ageMs < maxAgeMs) return Promise.resolve(last.quota);
    if (ageMs >= QUOTA_SWR_LAST_KNOWN_TTL_MS) lastKnownQuota.delete(key);
    // Past the cap but under 10 min: not served up front. On a slow refresh only an EXHAUSTED
    // reading is returned (flag off would have waited and cut the connection off, so a known
    // limitReached must not turn into fail-open null). A stale headroom reading resolves null.
    else if (isExhaustedQuota(last.quota)) timeoutFallback = last.quota;
  }

  return new Promise<unknown>((resolve) => {
    const timer = setTimeout(() => resolve(timeoutFallback), coldRaceMs);
    timer.unref?.();
    refresh.then((quota) => {
      clearTimeout(timer);
      resolve(quota);
    });
  });
}

export type PreScreenResult = { profile: ProviderProfile | null; available: boolean };

export async function preScreenTargets(
  targets: ResolvedComboTarget[],
  isModelAvailable?: IsModelAvailable | null
): Promise<Map<string, PreScreenResult>> {
  if (targets.length === 0) {
    return new Map();
  }

  const results = await mapWithConcurrency(
    targets,
    PRE_SCREEN_CONCURRENCY,
    async (target): Promise<{ key: string; result: PreScreenResult }> => {
      const profile = await getRuntimeProviderProfile(target.provider).catch(() => null);

      const breaker = getCircuitBreaker(target.provider);
      if (breaker.getStatus().state === "OPEN") {
        return { key: target.executionKey, result: { profile, available: false } };
      }

      let available = true;
      if (isModelAvailable) {
        // IsModelAvailable may return a sync boolean or a Promise; Promise.resolve
        // normalizes both so the .catch() never runs against a bare boolean.
        available = await Promise.resolve(isModelAvailable(target.modelStr, target)).catch(
          () => true
        );
      }
      return { key: target.executionKey, result: { profile, available } };
    }
  );

  const map = new Map<string, PreScreenResult>();
  for (const { key, result } of results) {
    map.set(key, result);
  }
  return map;
}

export async function orderTargetsByResetAwareQuota(
  targets: ResolvedComboTarget[],
  comboName: string,
  configSource: Record<string, unknown> | null | undefined,
  log: { warn?: (...args: unknown[]) => void },
  apiKeyAllowedConnectionIds?: string[] | null
) {
  if (targets.length === 0) return targets;

  const config = resolveResetAwareConfig(configSource);
  const { connectionById, expandedTargets } = await expandTargetsByQuotaAwareConnections(
    targets,
    comboName,
    log,
    apiKeyAllowedConnectionIds
  );

  const scoredTargets = await scoreQuotaAwareTargets({
    comboName,
    config,
    connectionById,
    expandedTargets,
    log,
    scoreQuota: (quota) => ({ score: scoreResetAwareQuota(quota, config).score }),
  });

  scoredTargets.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.index - b.index;
  });

  const bestScore = scoredTargets[0]?.score ?? 0;
  const tiedTargets = scoredTargets.filter((entry) => bestScore - entry.score <= config.tieBand);
  return rotateLeadingTies(scoredTargets, tiedTargets, `reset-aware:${comboName}`).map(
    (entry) => entry.target
  );
}

export async function orderTargetsByResetWindow(
  targets: ResolvedComboTarget[],
  comboName: string,
  configSource: Record<string, unknown> | null | undefined,
  log: { warn?: (...args: unknown[]) => void },
  apiKeyAllowedConnectionIds?: string[] | null
) {
  if (targets.length === 0) return targets;

  const config = resolveResetWindowConfig(configSource);
  const { connectionById, expandedTargets } = await expandTargetsByQuotaAwareConnections(
    targets,
    comboName,
    log,
    apiKeyAllowedConnectionIds
  );

  const scoredTargets = await scoreQuotaAwareTargets({
    comboName,
    config,
    connectionById,
    expandedTargets,
    log,
    scoreQuota: (quota) => ({ resetMs: getResetWindowTimestampMs(quota, config.windows) }),
  });

  scoredTargets.sort((a, b) => {
    if (a.resetMs !== b.resetMs) return a.resetMs - b.resetMs;
    return a.index - b.index;
  });

  const bestResetMs = scoredTargets[0]?.resetMs ?? Infinity;
  if (!Number.isFinite(bestResetMs) || config.tieBandMs <= 0) {
    return scoredTargets.map((entry) => entry.target);
  }

  const tiedTargets = scoredTargets.filter(
    (entry) => entry.resetMs - bestResetMs <= config.tieBandMs
  );
  if (tiedTargets.length <= 1) return scoredTargets.map((entry) => entry.target);

  return rotateLeadingTies(scoredTargets, tiedTargets, `reset-window:${comboName}`).map(
    (entry) => entry.target
  );
}

/**
 * Lazily resolve getSaturation from the cross-workspace quota module. Kept as a
 * dynamic import (matching chatCore's `@/lib/quota/saturationSignals` import) so
 * this open-sse leaf has no static edge into `src/lib/quota`, and so the seam
 * stays injectable for tests via __setHeadroomSaturationFetcherForTests.
 */
type SaturationFetcher = (
  connectionId: string,
  provider: string,
  dim: { unit: "percent"; window: "5h" | "weekly" },
  connection?: Record<string, unknown>
) => Promise<number>;

let _headroomSaturationFetcherOverride: SaturationFetcher | null = null;

/** Test-only: inject the getSaturation fetcher; pass null to restore default. */
export function __setHeadroomSaturationFetcherForTests(fetcher: SaturationFetcher | null): void {
  _headroomSaturationFetcherOverride = fetcher;
}

async function resolveHeadroomSaturationFetcher(): Promise<SaturationFetcher> {
  if (_headroomSaturationFetcherOverride) return _headroomSaturationFetcherOverride;
  const mod = await import("../../../src/lib/quota/saturationSignals");
  return mod.getSaturation as SaturationFetcher;
}

/**
 * Headroom-aware ordering: prefer the connection with the MOST free capacity,
 * where headroom = 1 − max(util_5h, util_7d). The per-connection 5h / weekly
 * saturation comes from getSaturation (src/lib/quota/saturationSignals.ts); the
 * pure ranking is delegated to rankByHeadroom (./headroomRanking.ts).
 *
 * Targets are first expanded across their candidate connections (same machinery
 * as reset-aware / reset-window), saturation is fetched once per unique
 * connection with bounded concurrency, and the resulting order puts the freest
 * connection first. Fail-open throughout: getSaturation already returns 0 on
 * error (full headroom), and any unexpected failure leaves the target order
 * unchanged. Ties preserve priority order (stable).
 */
export async function orderTargetsByHeadroom(
  targets: ResolvedComboTarget[],
  comboName: string,
  log: { warn?: (...args: unknown[]) => void },
  apiKeyAllowedConnectionIds?: string[] | null
): Promise<ResolvedComboTarget[]> {
  if (targets.length <= 1) return targets;

  try {
    const { expandedTargets, connectionById } = await expandTargetsByQuotaAwareConnections(
      targets,
      comboName,
      log,
      apiKeyAllowedConnectionIds
    );

    if (expandedTargets.length <= 1) return expandedTargets;

    const getSaturation = await resolveHeadroomSaturationFetcher();

    // Fetch saturation once per unique provider:connection (5h + weekly).
    const satByConnection = new Map<string, Promise<HeadroomSaturation>>();
    const connKey = (target: ResolvedComboTarget) => `${target.provider}:${target.connectionId}`;

    await mapWithConcurrency(
      expandedTargets,
      HEADROOM_SATURATION_FETCH_CONCURRENCY,
      async (target) => {
        if (!target.connectionId) return;
        const key = connKey(target);
        if (satByConnection.has(key)) return;
        // #6379: thread the loaded connection snapshot (with decrypted
        // credentials) through to getSaturation so provider-specific fetchers
        // that need credentials (e.g. Codex's fetchCodexQuota) can actually
        // read them, instead of failing open to 0 for every candidate and
        // leaving headroom ranking unable to tell accounts apart.
        const connection = connectionById.get(target.connectionId);
        const connectionId = target.connectionId;
        const provider = target.provider;
        satByConnection.set(
          key,
          (async () => {
            const [util5h, util7d] = await Promise.all([
              getSaturation(connectionId, provider, { unit: "percent", window: "5h" }, connection),
              getSaturation(
                connectionId,
                provider,
                { unit: "percent", window: "weekly" },
                connection
              ),
            ]);
            return { util5h, util7d } satisfies HeadroomSaturation;
          })()
        );
        await satByConnection.get(key);
      }
    );

    // Resolve the per-connection saturation, keyed by the per-target executionKey
    // for the pure ranker. Targets without a connection get full headroom.
    const satByExecutionKey = new Map<string, HeadroomSaturation>();
    for (const target of expandedTargets) {
      if (!target.connectionId) continue;
      const sat = await satByConnection.get(connKey(target));
      if (sat) satByExecutionKey.set(target.executionKey, sat);
    }

    return rankByHeadroom(expandedTargets, satByExecutionKey, (target) => target.executionKey);
  } catch (err) {
    log.warn?.(
      { err: (err as Error)?.message, comboName },
      "headroom ordering failed — keeping target order"
    );
    return targets;
  }
}
