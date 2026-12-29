/**
 * Model Auto-Sync Scheduler (#488)
 *
 * Automatically refreshes model lists for provider connections that have
 * autoSync enabled in their providerSpecificData, at a configurable
 * interval (default: 24h). With MODEL_SYNC_DAILY_AT set, it instead refreshes
 * every active connection once a day at that local time.
 *
 * Pattern mirrors cloudSyncScheduler.ts for consistency.
 */

import { randomUUID } from "node:crypto";
import { Agent, buildConnector, fetch as undiciFetch, type Dispatcher } from "undici";
import { getSettings, updateSettings } from "@/lib/localDb";
import { getRuntimePorts } from "@/lib/runtime/ports";
import {
  mostRecentDueTime,
  parseDailySchedule,
  type DailySchedule,
} from "./modelSyncDailySchedule";

const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MODEL_SYNC_SETTING_KEY = "model_sync_last_run";
const HELD_SHRINKS_SETTING_KEY = "model_sync_held_shrinks";
const DAILY_CHECK_MS = 60_000;
const DAILY_RETRY_MS = 15 * 60_000;
const DAILY_MAX_RUNS = 5; // the scheduled run plus 4 retries
const DAILY_CONCURRENCY = 4;
const DAILY_REQUEST_TIMEOUT_MS = 3 * 60_000;
const DAILY_MAX_NAMES = 20;
// Shorter than a day so an early or late run still counts as "the next day".
const HELD_SHRINK_CONFIRM_MS = 12 * 60 * 60_000;
const MODEL_SYNC_INTERNAL_AUTH_HEADER = "x-model-sync-internal-auth";

function normalizeInternalBasePath(value: string | undefined): string {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === "/") return "";
  if (!trimmed.startsWith("/") || /[?#\\]/.test(trimmed)) return "";

  const segments = trimmed.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === "..")) return "";
  return `/${segments.join("/")}`;
}

/**
 * Trusted origin for server-internal self-fetches (model sync, auto-discovery).
 *
 * SECURITY: never derive this from the incoming request (`request.url` /
 * `Host` header) — that is client-controlled and lets a caller redirect an
 * internal, credential-bearing self-fetch to an arbitrary host (SSRF +
 * internal-auth-header exfiltration; CodeQL js/request-forgery). Always use
 * this loopback/env-pinned origin instead.
 */
export function getModelSyncInternalBaseUrl(): string {
  return resolveModelSyncInternalBaseUrl();
}

export function resolveModelSyncInternalBaseUrl(_candidate?: string): string {
  const { dashboardPort } = getRuntimePorts();
  const nativeTls = process.env.OMNIROUTE_INTERNAL_SCHEME === "https";
  const origin = nativeTls
    ? `https://localhost:${dashboardPort}`
    : `http://127.0.0.1:${dashboardPort}`;
  return `${origin}${normalizeInternalBasePath(process.env.OMNIROUTE_BASE_PATH)}`;
}

export function createPinnedModelSyncTlsConnector(
  connect: buildConnector.connector = buildConnector({ servername: "localhost" })
): buildConnector.connector {
  return (options, callback) =>
    connect(
      {
        ...options,
        host: "localhost",
        hostname: "127.0.0.1",
        servername: "localhost",
      },
      callback
    );
}

let pinnedModelSyncTlsDispatcher: Dispatcher | null = null;

function getPinnedModelSyncTlsDispatcher(): Dispatcher {
  if (!pinnedModelSyncTlsDispatcher) {
    pinnedModelSyncTlsDispatcher = new Agent({
      connect: createPinnedModelSyncTlsConnector(),
      connections: 8,
      pipelining: 0,
    });
  }
  return pinnedModelSyncTlsDispatcher;
}

const fetchWithDispatcher = undiciFetch as unknown as (
  input: RequestInfo | URL,
  init: RequestInit & { dispatcher: Dispatcher }
) => Promise<Response>;

export const fetchModelSyncInternal: typeof fetch = async (input, init = {}) => {
  const inputUrl =
    typeof input === "string" || input instanceof URL ? new URL(input) : new URL(input.url);
  const expectedBase = new URL(getModelSyncInternalBaseUrl());
  if (
    inputUrl.protocol !== expectedBase.protocol ||
    inputUrl.hostname !== expectedBase.hostname ||
    inputUrl.port !== expectedBase.port ||
    inputUrl.username ||
    inputUrl.password
  ) {
    throw new TypeError("model sync internal fetch must target the active dashboard listener");
  }

  const basePath = expectedBase.pathname === "/" ? "" : expectedBase.pathname;
  if (basePath && inputUrl.pathname !== basePath && !inputUrl.pathname.startsWith(`${basePath}/`)) {
    throw new TypeError("model sync internal fetch must stay under the configured base path");
  }

  const requestInit = { ...init, redirect: "error" as const };
  if (inputUrl.protocol === "https:") {
    return fetchWithDispatcher(inputUrl, {
      ...requestInit,
      dispatcher: getPinnedModelSyncTlsDispatcher(),
    });
  }
  return globalThis.fetch(inputUrl.href, requestInit);
};

const globalState = globalThis as typeof globalThis & {
  __omnirouteModelSyncInternalAuthToken?: string;
  // Shared because the bundler can load this module more than once in a process, and an
  // overlapping sync would compare the new list with a half-replaced stored one.
  __omnirouteDailyModelSyncRunning?: boolean;
};

let schedulerTimer: NodeJS.Timeout | null = null;
let isRunning = false;
let internalAuthToken: string | null = null;

function getInternalAuthToken(): string {
  if (!internalAuthToken) {
    internalAuthToken = globalState.__omnirouteModelSyncInternalAuthToken || randomUUID();
    globalState.__omnirouteModelSyncInternalAuthToken = internalAuthToken;
  }
  return internalAuthToken;
}

export function getModelSyncInternalAuthHeaderName(): string {
  return MODEL_SYNC_INTERNAL_AUTH_HEADER;
}

export function buildModelSyncInternalHeaders(): Record<string, string> {
  return { [MODEL_SYNC_INTERNAL_AUTH_HEADER]: getInternalAuthToken() };
}

export function isModelSyncInternalRequest(request: { headers: Headers }): boolean {
  if (!internalAuthToken && globalState.__omnirouteModelSyncInternalAuthToken) {
    internalAuthToken = globalState.__omnirouteModelSyncInternalAuthToken;
  }
  const headerToken = request.headers.get(MODEL_SYNC_INTERNAL_AUTH_HEADER);
  return Boolean(headerToken && internalAuthToken && headerToken === internalAuthToken);
}

type SyncConnection = { id: string; provider: string; name?: string };

/**
 * Fetch active provider connections: those with autoSync enabled, or all of them.
 */
async function getSyncConnections(allActive = false): Promise<SyncConnection[]> {
  try {
    const { getProviderConnections } = await import("@/lib/localDb");
    const connections = await getProviderConnections();
    const syncConnections: SyncConnection[] = [];
    for (const conn of connections) {
      if (!conn.isActive && conn.isActive !== undefined) continue;
      const psd =
        conn.providerSpecificData && typeof conn.providerSpecificData === "object"
          ? (conn.providerSpecificData as Record<string, unknown>)
          : {};
      if (!allActive && psd.autoSync !== true) continue;
      if (typeof conn.id !== "string" || typeof conn.provider !== "string") continue;
      syncConnections.push({
        id: conn.id,
        provider: conn.provider,
        ...(typeof conn.name === "string" ? { name: conn.name } : {}),
      });
    }
    return syncConnections;
  } catch (err) {
    console.warn("[ModelSync] Failed to load connections:", (err as Error).message);
    return [];
  }
}

/**
 * Sync models for a single connection via the internal sync-models endpoint.
 */
async function syncConnectionModels(
  connectionId: string,
  provider: string,
  baseUrl: string
): Promise<boolean> {
  try {
    const res = await fetchModelSyncInternal(
      `${baseUrl}/api/providers/${connectionId}/sync-models`,
      {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          ...buildModelSyncInternalHeaders(),
        },
      }
    );
    if (!res.ok) {
      console.warn(
        `[ModelSync] ${provider} (${connectionId.slice(0, 8)}): sync returned ${res.status}`
      );
      return false;
    }
    const data = await res.json();
    console.log(
      `[ModelSync] ${provider} (${connectionId.slice(0, 8)}): ✓ ${data.syncedModels || 0} models`
    );
    return true;
  } catch (err) {
    console.warn(
      `[ModelSync] ${provider} (${connectionId.slice(0, 8)}): fetch failed —`,
      (err as Error).message
    );
    return false;
  }
}

/**
 * Interval mode: run one full model-sync cycle across all auto-sync connections.
 */
async function runSyncCycle(apiBaseUrl: string): Promise<void> {
  if (isRunning) {
    console.log("[ModelSync] Skipping cycle — previous run still in progress");
    return;
  }
  isRunning = true;
  const start = Date.now();

  try {
    const connections = await getSyncConnections();

    if (connections.length === 0) {
      console.log("[ModelSync] No connections with autoSync enabled — skipping cycle");
      return;
    }

    console.log(`[ModelSync] Starting model sync cycle — ${connections.length} connection(s)`);

    const results = await Promise.allSettled(
      connections.map((conn) =>
        syncConnectionModels(conn.id, conn.name || conn.provider, apiBaseUrl)
      )
    );

    const succeeded = results.filter((r) => r.status === "fulfilled" && r.value === true).length;
    console.log(
      `[ModelSync] Cycle complete: ${succeeded}/${connections.length} synced in ${Date.now() - start}ms`
    );

    // Record last sync time
    try {
      await updateSettings({ [MODEL_SYNC_SETTING_KEY]: new Date().toISOString() });
    } catch {
      // Non-critical
    }
  } finally {
    isRunning = false;
  }
}

type DailyResult = "fresh" | "notFresh" | "noRemoteList";

function describeIds(ids: string[]): string {
  if (ids.length === 0) return "0";
  const more = ids.length > DAILY_MAX_NAMES ? `, +${ids.length - DAILY_MAX_NAMES} more` : "";
  return `${ids.length} (${ids.slice(0, DAILY_MAX_NAMES).join(", ")}${more})`;
}

/**
 * Daily mode: refresh every active connection, a few at a time.
 * Returns false when nothing could be refreshed, so the caller retries.
 */
async function runDailySyncCycle(apiBaseUrl: string): Promise<boolean> {
  const start = Date.now();
  const startedAt = new Date(start).toISOString();
  const connections = await getSyncConnections(true);
  if (connections.length === 0) {
    console.log("[ModelSync] Daily sync: no active connections");
    return false;
  }
  console.log(`[ModelSync] Starting daily model sync — ${connections.length} connection(s)`);

  // connection id -> when its list was first seen to shrink and was held back
  const settings = (await getSettings()) as Record<string, unknown>;
  const held = { ...((settings[HELD_SHRINKS_SETTING_KEY] ?? {}) as Record<string, string>) };
  const heldBefore = JSON.stringify(held);

  const counts: Record<DailyResult, number> = { fresh: 0, notFresh: 0, noRemoteList: 0 };
  const added = new Set<string>();
  const removed = new Set<string>();

  const syncOne = async ({ id, provider, name }: SyncConnection): Promise<DailyResult> => {
    const label = `${name || provider} (${id.slice(0, 8)})`;
    try {
      const acceptShrink = start - Date.parse(held[id] ?? "") >= HELD_SHRINK_CONFIRM_MS;
      const res = await fetchModelSyncInternal(
        `${apiBaseUrl}/api/providers/${id}/sync-models?protect=1${acceptShrink ? "&acceptShrink=1" : ""}`,
        {
          method: "POST",
          redirect: "error",
          headers: { "Content-Type": "application/json", ...buildModelSyncInternalHeaders() },
          signal: AbortSignal.timeout(DAILY_REQUEST_TIMEOUT_MS),
        }
      );
      const data = await res.json();
      if (!res.ok) {
        if (data.held) held[id] ??= startedAt;
        console.warn(`[ModelSync] ${label}: not refreshed (${res.status}) — ${data.error}`);
        return "notFresh";
      }
      delete held[id];
      for (const modelId of data.changedModelIds?.added ?? []) added.add(`${provider}/${modelId}`);
      for (const modelId of data.changedModelIds?.removed ?? [])
        removed.add(`${provider}/${modelId}`);
      if (data.skipped || data.source === "local_catalog") return "noRemoteList";
      if (data.warning) {
        console.warn(`[ModelSync] ${label}: refreshed with a warning — ${data.warning}`);
        return "notFresh";
      }
      return "fresh";
    } catch (err) {
      console.warn(`[ModelSync] ${label}: fetch failed —`, (err as Error).message);
      return "notFresh";
    }
  };

  const queue = [...connections];
  await Promise.all(
    Array.from({ length: DAILY_CONCURRENCY }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) counts[await syncOne(next)]++;
    })
  );

  // Lists that ship with the gateway always "work", so they do not make a cycle a success.
  const done = counts.fresh > 0 || counts.notFresh === 0;
  const addedIds = [...added].sort();
  const removedIds = [...removed].sort();
  console.log(
    `[ModelSync] Daily sync ${done ? "complete" : "failed"} in ${Date.now() - start}ms: ` +
      `${counts.fresh} fresh, ${counts.notFresh} not fresh, ${counts.noRemoteList} without a remote list; ` +
      `added ${describeIds(addedIds)}; removed ${describeIds(removedIds)}`
  );

  const heldChanged = JSON.stringify(held) !== heldBefore;
  if (done || heldChanged) {
    try {
      await updateSettings({
        // Start time, so a cycle that began before the due time never counts for it.
        ...(done ? { [MODEL_SYNC_SETTING_KEY]: startedAt } : {}),
        ...(heldChanged ? { [HELD_SHRINKS_SETTING_KEY]: held } : {}),
      });
    } catch {
      // Non-critical
    }
  }
  try {
    const { logAuditEvent } = await import("@/lib/compliance/index");
    logAuditEvent({
      action: "models.daily_sync",
      actor: "system",
      target: "model-catalog",
      resourceType: "maintenance",
      status: done ? "success" : "failed",
      details: {
        ...counts,
        addedCount: addedIds.length,
        removedCount: removedIds.length,
        added: addedIds.slice(0, DAILY_MAX_NAMES),
        removed: removedIds.slice(0, DAILY_MAX_NAMES),
      },
    });
  } catch {
    // Non-critical
  }
  return done;
}

/**
 * Builds the once-a-minute check for daily mode. Comparing against the wall
 * clock (instead of one long timer) is what lets a machine that was asleep or
 * off at the due time catch up.
 */
function createDailyCheck(schedule: DailySchedule, apiBaseUrl: string): () => Promise<void> {
  let doneFor = 0; // due time already served
  let attempt = { due: 0, runs: 0, notBefore: 0 };

  return async () => {
    const now = Date.now();
    const due = mostRecentDueTime(now, schedule);
    if (globalState.__omnirouteDailyModelSyncRunning || doneFor === due) return;
    if (attempt.due !== due) attempt = { due, runs: 0, notBefore: 0 };
    if (attempt.runs >= DAILY_MAX_RUNS || now < attempt.notBefore) return;

    globalState.__omnirouteDailyModelSyncRunning = true;
    try {
      const lastRun = Date.parse((await getLastModelSyncTime()) ?? "");
      if (lastRun >= due && lastRun <= now) {
        doneFor = due;
        return;
      }
      attempt.runs++;
      if (await runDailySyncCycle(apiBaseUrl)) doneFor = due;
    } catch (err) {
      console.warn("[ModelSync] Daily sync failed:", (err as Error).message);
    } finally {
      attempt.notBefore = Date.now() + DAILY_RETRY_MS;
      globalState.__omnirouteDailyModelSyncRunning = false;
    }
  };
}

/**
 * Start the model sync scheduler.
 * @param apiBaseUrl — internal base URL to call OmniRoute's own API
 * @param intervalMs — sync interval in milliseconds (default: 24h)
 */
export function startModelSyncScheduler(
  apiBaseUrl = getModelSyncInternalBaseUrl(),
  intervalMs = DEFAULT_INTERVAL_MS
): void {
  if (schedulerTimer) {
    console.log("[ModelSync] Scheduler already running — skipping start");
    return;
  }

  // Read MODEL_SYNC_INTERVAL_HOURS env override
  const envHours = parseInt(process.env.MODEL_SYNC_INTERVAL_HOURS ?? "", 10);
  const effectiveIntervalMs =
    !isNaN(envHours) && envHours > 0 ? envHours * 60 * 60 * 1000 : intervalMs;
  const trustedApiBaseUrl = resolveModelSyncInternalBaseUrl(apiBaseUrl);

  let daily: DailySchedule | null = null;
  try {
    daily = parseDailySchedule(process.env.MODEL_SYNC_DAILY_AT, process.env.MODEL_SYNC_TIME_ZONE);
  } catch (err) {
    console.warn(`[ModelSync] ${(err as Error).message} — using the interval schedule instead`);
  }
  const run = daily
    ? createDailyCheck(daily, trustedApiBaseUrl)
    : () => runSyncCycle(trustedApiBaseUrl);

  console.log(
    daily
      ? `[ModelSync] Scheduler started — daily at ${process.env.MODEL_SYNC_DAILY_AT?.trim()} ${daily.timeZone}, all active connections`
      : `[ModelSync] Scheduler started — interval: ${effectiveIntervalMs / 3_600_000}h`
  );

  // Run immediately on startup (staggered by 5s to avoid startup congestion).
  // In daily mode this only syncs when the most recent due time was missed.
  const startupDelay = setTimeout(run, 5_000);
  startupDelay.unref?.();

  // Codex-only: revalidate catalog only on first-start or app upgrade (not every boot).
  void import("./codexCatalogRevalidation")
    .then(({ scheduleCodexCatalogRevalidation }) => {
      scheduleCodexCatalogRevalidation({ apiBaseUrl: trustedApiBaseUrl });
    })
    .catch(() => {
      // silent
    });

  // Then run on the regular interval
  schedulerTimer = setInterval(run, daily ? DAILY_CHECK_MS : effectiveIntervalMs);
  schedulerTimer.unref?.();
}

/**
 * Stop the model sync scheduler.
 */
export function stopModelSyncScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
    console.log("[ModelSync] Scheduler stopped");
  }
}

/**
 * Get last sync timestamp from settings DB.
 */
export async function getLastModelSyncTime(): Promise<string | null> {
  try {
    const settings = await getSettings();
    return (settings as Record<string, string>)[MODEL_SYNC_SETTING_KEY] ?? null;
  } catch {
    return null;
  }
}
