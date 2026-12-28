/**
 * qualityScoreSync.ts — per-task model quality scores from the official LMArena leaderboard.
 *
 * Why: the Arena feed in arenaEloSync.ts (api.wulong.dev) returns HTTP 404 for every leaderboard
 * since at least 2026-11-18 (its index lists no leaderboards), so `model_intelligence` emptied as
 * its 7-day rows expired and every routing candidate fell back to the same capability-derived
 * fitness. This feed replaces it as the quality source for ROUTING_QUALITY_FIRST.
 *
 * Source (verified 2026-11-26 with keyless GET requests):
 *   https://datasets-server.huggingface.co/filter
 *     ?dataset=lmarena-ai/leaderboard-dataset&config=text&split=latest
 *     &where="category"='<category>'&offset=<n>&length=100
 *   No orderby: rows come in the dataset's own row order (row_idx), which is fixed for a snapshot,
 *   so pages cannot shuffle tied ranks between requests (a two-column orderby is rejected by the
 *   API). The sync checks that row_idx strictly increases. A name listed twice with different
 *   ratings is an upstream double entry (2026-12-24: "Qwen3.8-27B" with 559 and 40,955 votes): the
 *   entry with more votes counts. The same row twice is still refused.
 *   Response: { features, rows: [{ row_idx, row, truncated_cells }], num_rows_total,
 *               num_rows_per_page, partial }
 *   row fields used: model_name (display name, e.g. "Claude Opus 4.7", "GPT-5.6 Sol (xHigh)"),
 *   organization, rating (Bradley-Terry Elo), vote_count, rank, category,
 *   leaderboard_publish_date. Also present and unused: license, rating_lower, rating_upper,
 *   variance. The dataset is the LMArena team's own published export of arena.ai/leaderboard;
 *   anonymous access is rate limited by Hugging Face, so one sync makes about 30 page requests
 *   sequentially, once a day.
 *
 * Leaderboard category -> routing task category (rows are stored under the task category):
 *   overall               -> default (the ranker's "general" task)
 *   coding                -> coding, debugging
 *   hard_prompts          -> analysis, planning, review
 *   math                  -> math
 *   creative_writing      -> creative
 *   instruction_following -> documentation
 *
 * Normalisation (unchanged from arenaEloSync): per category, score = 0.4 + 0.58 x
 * (rating - min) / (max - min), so 0.4 is the weakest listed model and 0.98 the strongest.
 * Rows are written under source "lmarena" with no expiry. The base ranker (flag off) reads only
 * the "arena_elo" source, so this feed changes nothing unless ROUTING_QUALITY_FIRST is on.
 *
 * Keys: each leaderboard row is stored under the normalised keys of qualityModelKey.ts (exact,
 * canonical, dated, without organisation). Several rows on one key (effort variants of one
 * model) are averaged; when any of them names the plain model (no variant), only those count.
 *
 * Failure handling: a sync replaces the source's rows in one transaction only after every
 * category was fetched and validated. A failed sync keeps the last good rows (never expires them),
 * logs at error level and is visible in getQualityScoreSyncStatus() (state "failing"/"stale",
 * data age in hours) and in each routing decision (qualityAgeHours / qualityStale).
 *
 * Reliability (2026-12-01): the /filter endpoint answers a page in 8-43 s and returns sporadic
 * HTTP 500/502, so one try per page under a 30 s limit failed 9 syncs in a row from 2026-11-29
 * 19:52Z, each throwing away up to 29 good pages.
 *   R1: each page gets up to 3 tries (timeouts, network errors, HTTP 408/429/5xx), waits of about
 *       2 s and 8 s plus jitter or the server's Retry-After (max 60 s), a 60 s limit per try and
 *       a 12 min limit for the whole sync. Validation stays all-or-nothing.
 *   R2: after the 5/15/60 min retries a failing feed retries every 6 h, not once a day.
 *   R3: the publish date and "overall" row total of the last stored snapshot are persisted. While
 *       a full fetch is under 7 days old, a sync first reads one page; the same date and total
 *       prove the snapshot is unchanged, so the rows are kept and marked verified now (synced_at)
 *       instead of refetching about 30 pages. A boot within 24 h of a success waits for the
 *       daily slot instead of syncing on every restart.
 */

import { isArenaEloSyncEnabled } from "@/shared/utils/featureFlags";

import {
  ageHours,
  QUALITY_STALE_AFTER_HOURS,
} from "../../open-sse/services/autoCombo/qualityAge.ts";
import { leaderboardRowKeys } from "../../open-sse/services/autoCombo/qualityModelKey.ts";
import {
  getModelIntelligenceSourceSummary,
  readQualitySyncState,
  replaceModelIntelligenceBySource,
  touchModelIntelligenceSource,
  writeQualitySyncState,
  type ModelIntelligenceEntry,
} from "./db/modelIntelligence";

// ─── Configuration ───────────────────────────────────────

export const QUALITY_SOURCE = "lmarena";
export const LMARENA_DATASET = "lmarena-ai/leaderboard-dataset";
export const LMARENA_FILTER_URL = "https://datasets-server.huggingface.co/filter";
const PAGE_SIZE = 100;
const MAX_PAGES_PER_CATEGORY = 20;
const MIN_ROWS_PER_CATEGORY = 20;
/** R1: limit for one try of one page. */
export const PAGE_TIMEOUT_MS = 60_000;
/** R1: tries per page, and the base waits between them (plus up to 25% jitter). */
export const PAGE_ATTEMPTS = 3;
export const PAGE_RETRY_DELAYS_MS = [2_000, 8_000];
/** R1: a Retry-After longer than this is capped (and no wait passes the sync deadline). */
export const MAX_PAGE_RETRY_WAIT_MS = 60_000;
/** R1: the whole sync, every page and wait included, must finish within this. */
export const SYNC_DEADLINE_MS = 12 * 60_000;
/** R3: the one-page unchanged check is trusted only while the last full fetch is this recent. */
export const UNCHANGED_CHECK_MAX_AGE_MS = 7 * 86_400_000;
export { ageHours, QUALITY_STALE_AFTER_HOURS };

/** A snapshot this much smaller than the stored table is refused (the old rows are kept). */
export const MAX_SNAPSHOT_SHRINK = 0.3;
/** Kept data older than this logs at error level on every sync attempt. */
export const QUALITY_LOUD_STALE_HOURS = 72;
/** Retry delays after a failed sync; after these, QUALITY_RETRY_STEADY_MS until a success. */
export const QUALITY_RETRY_DELAYS_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000];
/** R2: retry interval for a feed that is still failing after the quick retries. */
export const QUALITY_RETRY_STEADY_MS = 6 * 60 * 60_000;

export const QUALITY_CATEGORY_PLAN: ReadonlyArray<{ category: string; tasks: string[] }> = [
  { category: "overall", tasks: ["default"] },
  { category: "coding", tasks: ["coding", "debugging"] },
  { category: "hard_prompts", tasks: ["analysis", "planning", "review"] },
  { category: "math", tasks: ["math"] },
  { category: "creative_writing", tasks: ["creative"] },
  { category: "instruction_following", tasks: ["documentation"] },
];

const HIGH_CONFIDENCE_VOTES = 5000;
const MEDIUM_CONFIDENCE_VOTES = 1000;

const parsedInterval = parseInt(process.env.QUALITY_SCORE_SYNC_INTERVAL || "86400", 10);
const SYNC_INTERVAL_MS =
  Number.isFinite(parsedInterval) && parsedInterval > 0 ? parsedInterval * 1000 : 86_400_000;

// ─── Types ───────────────────────────────────────────────

export interface LeaderboardRow {
  modelName: string;
  organization: string | null;
  rating: number;
  voteCount: number;
  rank: number;
  category: string;
  publishDate: string;
  /** Dataset row index (paging order check). */
  rowIdx?: number;
}

export type LeaderboardSnapshot = Record<string, LeaderboardRow[]>;

export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal }
) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  headers?: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/** R1 seams: the whole-sync deadline and injectable time for tests. */
export interface PageFetchOptions {
  /** Epoch ms by which the whole sync must finish. */
  deadlineAt?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** 0..1, for the retry jitter. */
  random?: () => number;
}

export interface QualitySyncResult {
  success: boolean;
  source: typeof QUALITY_SOURCE;
  modelCount: number;
  rowCount: number;
  leaderboardPublishDate?: string;
  error?: string;
  /** On failure: rows kept from the last good sync. */
  keptRows?: number;
  keptSyncedAt?: string | null;
  /** R3: the upstream snapshot was verified unchanged; stored rows kept and marked verified now. */
  unchanged?: boolean;
}

export interface QualitySyncStatus {
  source: typeof QUALITY_SOURCE;
  sourceUrl: string;
  enabled: boolean;
  /** never_synced: no rows and no success; fresh; stale: data too old; failing: last attempt failed. */
  state: "never_synced" | "fresh" | "stale" | "failing";
  stale: boolean;
  storedRows: number;
  dataSyncedAt: string | null;
  dataAgeHours: number | null;
  leaderboardPublishDate: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  intervalMs: number;
  nextSync: string | null;
}

// ─── State ───────────────────────────────────────────────

let syncTimer: ReturnType<typeof setTimeout> | null = null;
let syncInProgress = false;
let syncActive = false;
let lastAttemptAt: string | null = null;
let lastSuccessAt: string | null = null;
let lastError: string | null = null;
let consecutiveFailures = 0;
let leaderboardPublishDate: string | null = null;
let overallRowTotal: number | null = null;
let lastFullSyncAt: string | null = null;
let nextSyncAt: string | null = null;

/** Test seam: reset module state. */
export function _resetQualityScoreSyncState(): void {
  stopQualityScoreSync();
  syncInProgress = false;
  persistedLoaded = true;
  lastAttemptAt = null;
  lastSuccessAt = null;
  lastError = null;
  consecutiveFailures = 0;
  leaderboardPublishDate = null;
  overallRowTotal = null;
  lastFullSyncAt = null;
  nextSyncAt = null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ─── Fetch + parse ───────────────────────────────────────

export function leaderboardPageUrl(category: string, offset: number): string {
  const params = new URLSearchParams({
    dataset: LMARENA_DATASET,
    config: "text",
    split: "latest",
    where: `"category"='${category}'`,
    offset: String(offset),
    length: String(PAGE_SIZE),
  });
  return `${LMARENA_FILTER_URL}?${params.toString()}`;
}

/**
 * Parse one /filter page. Throws on any shape the sync cannot trust: a missing rows array, a row
 * of another category, a non-finite rating, an empty model name.
 */
export function parseLeaderboardPage(
  json: unknown,
  category: string
): { rows: LeaderboardRow[]; total: number } {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw new Error(`leaderboard page for "${category}" is not an object`);
  }
  const page = json as { rows?: unknown; num_rows_total?: unknown; partial?: unknown };
  if (!Array.isArray(page.rows)) throw new Error(`leaderboard page for "${category}" has no rows`);
  if (page.partial === true) {
    throw new Error(`leaderboard page for "${category}" is partial (server scanned a subset)`);
  }
  const total = Number(page.num_rows_total);
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new Error(`leaderboard page for "${category}" has no num_rows_total`);
  }
  const rows = page.rows.map((wrapper, index) => {
    const row = (wrapper as { row?: Record<string, unknown> } | null)?.row;
    const rowIdx = Number((wrapper as { row_idx?: unknown } | null)?.row_idx);
    if (!row || typeof row !== "object") {
      throw new Error(`leaderboard row ${index} for "${category}" has no row object`);
    }
    const modelName = typeof row.model_name === "string" ? row.model_name.trim() : "";
    const rating = Number(row.rating);
    const voteCount = Number(row.vote_count);
    const rank = Number(row.rank);
    if (!modelName) throw new Error(`leaderboard row ${index} for "${category}" has no model_name`);
    if (row.category !== category) {
      throw new Error(
        `leaderboard row "${modelName}" is category ${String(row.category)}, not ${category}`
      );
    }
    if (!Number.isFinite(rating) || !Number.isFinite(voteCount) || !Number.isFinite(rank)) {
      throw new Error(`leaderboard row "${modelName}" (${category}) has a non-numeric rating`);
    }
    return {
      modelName,
      organization: typeof row.organization === "string" ? row.organization : null,
      rating,
      voteCount,
      rank,
      category,
      publishDate: String(row.leaderboard_publish_date ?? "").slice(0, 10),
      ...(Number.isSafeInteger(rowIdx) && { rowIdx }),
    };
  });
  return { rows, total };
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** HTTP statuses worth another try: request timeout, rate limit, server-side errors. */
export function isRetryablePageStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/** Retry-After as milliseconds (delta-seconds or an HTTP date), or null when absent/invalid. */
export function parseRetryAfterMs(
  value: string | null | undefined,
  now = Date.now()
): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/**
 * R1: one leaderboard page with up to PAGE_ATTEMPTS tries. Timeouts, network errors and HTTP
 * 408/429/5xx are retried; any other status and every shape error (not JSON, partial, wrong
 * category...) fails at once, because a retry cannot fix a page the sync must not trust.
 */
export async function fetchLeaderboardPage(
  category: string,
  offset: number,
  page: number,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
  options: PageFetchOptions = {}
): Promise<{ rows: LeaderboardRow[]; total: number }> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const deadlineAt = options.deadlineAt ?? Number.POSITIVE_INFINITY;
  const url = leaderboardPageUrl(category, offset);
  const label = `LMArena leaderboard "${category}" page ${page}`;
  let lastError: Error | null = null;
  let attempt = 0;
  while (attempt < PAGE_ATTEMPTS) {
    attempt += 1;
    const remaining = deadlineAt - now();
    if (remaining <= 0) {
      throw new Error(
        `${label}: the quality sync deadline passed` +
          (lastError ? ` (last error: ${lastError.message})` : "")
      );
    }
    let retryAfterMs: number | null = null;
    try {
      const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(Math.min(PAGE_TIMEOUT_MS, remaining)),
      });
      if (response.ok) {
        const text = await response.text();
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          throw Object.assign(new Error(`${label} is not JSON`), { final: true });
        }
        try {
          return parseLeaderboardPage(json, category);
        } catch (error) {
          throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
            final: true,
          });
        }
      }
      const httpError = new Error(
        `${label} returned HTTP ${response.status}${
          response.statusText ? ` ${response.statusText}` : ""
        }`
      );
      if (!isRetryablePageStatus(response.status)) {
        throw Object.assign(httpError, { final: true });
      }
      lastError = httpError;
      retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after") ?? null, now());
    } catch (error) {
      if ((error as { final?: boolean } | null)?.final) throw error;
      // Timeout, network error or an aborted body read: retryable.
      lastError = new Error(`${label} failed: ${errorMessage(error)}`);
    }
    if (attempt >= PAGE_ATTEMPTS) break;
    const base = PAGE_RETRY_DELAYS_MS[attempt - 1] ?? PAGE_RETRY_DELAYS_MS.at(-1)!;
    const wait = Math.min(
      retryAfterMs ?? base + Math.floor(base * 0.25 * random()),
      MAX_PAGE_RETRY_WAIT_MS
    );
    if (wait >= deadlineAt - now()) break;
    console.warn(
      `[QUALITY_SYNC] ${lastError!.message}; try ${attempt + 1} of ${PAGE_ATTEMPTS} in ${Math.round(
        wait / 1000
      )} s`
    );
    await sleep(wait);
  }
  throw new Error(`${lastError?.message ?? `${label} failed`} (after ${attempt} tries)`);
}

export async function fetchLeaderboardCategory(
  category: string,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
  options: PageFetchOptions & { onTotal?: (category: string, total: number) => void } = {}
): Promise<LeaderboardRow[]> {
  const rows: LeaderboardRow[] = [];
  let total = Infinity;
  for (let page = 0; page < MAX_PAGES_PER_CATEGORY && rows.length < total; page++) {
    const parsed = await fetchLeaderboardPage(category, rows.length, page, fetchImpl, options);
    total = parsed.total;
    if (parsed.rows.length === 0) break;
    rows.push(...parsed.rows);
  }
  const byName = new Map<string, LeaderboardRow>();
  let lastIdx = -1;
  for (const row of rows) {
    const twin = byName.get(row.modelName);
    if (twin && twin.rating === row.rating && twin.voteCount === row.voteCount) {
      throw new Error(`LMArena leaderboard "${category}" repeats "${row.modelName}" across pages`);
    }
    if (!twin || row.voteCount > twin.voteCount) byName.set(row.modelName, row);
    if (row.rowIdx !== undefined) {
      if (row.rowIdx <= lastIdx) {
        throw new Error(`LMArena leaderboard "${category}" pages are out of row order`);
      }
      lastIdx = row.rowIdx;
    }
  }
  if (rows.length !== total) {
    throw new Error(`LMArena leaderboard "${category}" returned ${rows.length} of ${total} rows`);
  }
  if (rows.length < MIN_ROWS_PER_CATEGORY) {
    throw new Error(`LMArena leaderboard "${category}" has only ${rows.length} rows`);
  }
  const dates = new Set(rows.map((row) => row.publishDate));
  if (dates.size !== 1) {
    throw new Error(
      `LMArena leaderboard "${category}" mixes publish dates ${[...dates].join(", ")}`
    );
  }
  options.onTotal?.(category, total);
  return rows.filter((row) => byName.get(row.modelName) === row);
}

/** Every category of the plan, or an error: a sync never replaces data with a partial snapshot. */
export async function fetchQualityLeaderboards(
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
  options: Parameters<typeof fetchLeaderboardCategory>[2] = {}
): Promise<LeaderboardSnapshot> {
  const snapshot: LeaderboardSnapshot = {};
  // Sequential on purpose: anonymous Hugging Face access is rate limited.
  for (const { category } of QUALITY_CATEGORY_PLAN) {
    snapshot[category] = await fetchLeaderboardCategory(category, fetchImpl, options);
  }
  return snapshot;
}

// ─── Transform ───────────────────────────────────────────

function confidenceFor(votes: number): "high" | "medium" | "low" {
  if (votes >= HIGH_CONFIDENCE_VOTES) return "high";
  if (votes >= MEDIUM_CONFIDENCE_VOTES) return "medium";
  return "low";
}

/**
 * Normalise one category's ratings and fold them onto model keys. Returns key -> {score, rating,
 * votes}. A key's value is the mean of its plain rows when it has any, else of all its rows.
 */
export function scoreLeaderboardCategory(
  rows: LeaderboardRow[]
): Map<string, { score: number; rating: number; votes: number }> {
  const ratings = rows.map((row) => row.rating);
  const min = Math.min(...ratings);
  const range = Math.max(...ratings) - min || 1;
  const groups = new Map<
    string,
    {
      plain: Array<{ score: number; rating: number; votes: number }>;
      all: Array<{ score: number; rating: number; votes: number }>;
    }
  >();
  const add = (
    key: string | null,
    plain: boolean,
    value: { score: number; rating: number; votes: number }
  ) => {
    if (!key) return;
    const group = groups.get(key) ?? { plain: [], all: [] };
    group.all.push(value);
    if (plain) group.plain.push(value);
    groups.set(key, group);
  };
  for (const row of rows) {
    const value = {
      score: 0.4 + 0.58 * ((row.rating - min) / range),
      rating: row.rating,
      votes: row.voteCount,
    };
    const keys = leaderboardRowKeys(row.modelName, row.organization);
    add(keys.exact, true, value);
    add(keys.canonical, keys.plain, value);
    add(keys.dated, keys.plain, value);
    for (const key of keys.withoutOrganization) add(key, keys.plain, value);
  }
  const result = new Map<string, { score: number; rating: number; votes: number }>();
  for (const [key, group] of groups) {
    const used = group.plain.length > 0 ? group.plain : group.all;
    const mean = (pick: (v: { score: number; rating: number; votes: number }) => number) =>
      used.reduce((sum, value) => sum + pick(value), 0) / used.length;
    result.set(key, {
      score: Math.round(mean((v) => v.score) * 10000) / 10000,
      rating: Math.round(mean((v) => v.rating)),
      votes: Math.min(...used.map((v) => v.votes)),
    });
  }
  return result;
}

export function transformQualitySnapshot(
  snapshot: LeaderboardSnapshot
): Array<Omit<ModelIntelligenceEntry, "syncedAt">> {
  const entries: Array<Omit<ModelIntelligenceEntry, "syncedAt">> = [];
  for (const { category, tasks } of QUALITY_CATEGORY_PLAN) {
    const rows = snapshot[category];
    if (!rows || rows.length === 0) continue;
    for (const [key, value] of scoreLeaderboardCategory(rows)) {
      for (const task of tasks) {
        entries.push({
          model: key,
          source: QUALITY_SOURCE,
          category: task,
          score: value.score,
          eloRaw: value.rating,
          confidence: confidenceFor(value.votes),
          expiresAt: null,
        });
      }
    }
  }
  return entries;
}

// ─── Sync ────────────────────────────────────────────────

/**
 * Fetch, validate, transform and atomically replace the "lmarena" rows. On any failure the last
 * good rows stay in place and the failure is logged at error level with their age.
 */
export type QualitySyncOptions = {
  dryRun?: boolean;
  fetchImpl?: FetchLike;
  /** Whole-sync limit (default SYNC_DEADLINE_MS). */
  deadlineMs?: number;
  /** Skip the R3 unchanged check and always fetch and validate every category. */
  force?: boolean;
} & Omit<PageFetchOptions, "deadlineAt">;

/**
 * R3: one page of "overall" proves the stored snapshot is still the upstream one when its publish
 * date and row total match what the last full fetch stored, and that fetch is under
 * UNCHANGED_CHECK_MAX_AGE_MS old. Returns false (do a full fetch) when any of that is unknown.
 */
async function upstreamUnchanged(
  fetchImpl: FetchLike | undefined,
  pageOptions: PageFetchOptions,
  storedRows: number
): Promise<boolean> {
  const nowMs = (pageOptions.now ?? Date.now)();
  const fullAt = lastFullSyncAt ? Date.parse(lastFullSyncAt) : NaN;
  if (
    storedRows === 0 ||
    !leaderboardPublishDate ||
    overallRowTotal === null ||
    !Number.isFinite(fullAt) ||
    nowMs - fullAt > UNCHANGED_CHECK_MAX_AGE_MS
  ) {
    return false;
  }
  const category = QUALITY_CATEGORY_PLAN[0].category;
  const probe = await fetchLeaderboardPage(category, 0, 0, fetchImpl, pageOptions);
  if (probe.rows.length === 0) return false;
  const dates = new Set(probe.rows.map((row) => row.publishDate));
  return dates.size === 1 && dates.has(leaderboardPublishDate) && probe.total === overallRowTotal;
}

export async function syncQualityScores(
  options: QualitySyncOptions = {}
): Promise<QualitySyncResult> {
  if (syncInProgress) {
    return {
      success: false,
      source: QUALITY_SOURCE,
      modelCount: 0,
      rowCount: 0,
      error: "Quality score sync already in progress",
    };
  }
  syncInProgress = true;
  lastAttemptAt = new Date().toISOString();
  loadPersistedState();
  logIfLoudStale();
  const pageOptions: PageFetchOptions = {
    sleep: options.sleep,
    now: options.now,
    random: options.random,
    deadlineAt: (options.now ?? Date.now)() + (options.deadlineMs ?? SYNC_DEADLINE_MS),
  };
  try {
    const stored = getModelIntelligenceSourceSummary(QUALITY_SOURCE);
    if (!options.force && (await upstreamUnchanged(options.fetchImpl, pageOptions, stored.rows))) {
      if (!options.dryRun) {
        touchModelIntelligenceSource(QUALITY_SOURCE);
        lastSuccessAt = new Date().toISOString();
        lastError = null;
        consecutiveFailures = 0;
        persistState();
      }
      console.log(
        `[QUALITY_SYNC] ${options.dryRun ? "would keep" : "verified unchanged, kept"} ${stored.rows} quality rows for ${stored.models} model keys (LMArena leaderboard ${leaderboardPublishDate})`
      );
      return {
        success: true,
        source: QUALITY_SOURCE,
        modelCount: stored.models,
        rowCount: stored.rows,
        ...(leaderboardPublishDate && { leaderboardPublishDate }),
        unchanged: true,
      };
    }
    // Upstream's own row count: a name listed twice is stored once, so the rows kept can be fewer.
    let overallTotal: number | null = null;
    const snapshot = await fetchQualityLeaderboards(options.fetchImpl, {
      ...pageOptions,
      onTotal: (category, total) => {
        if (category === QUALITY_CATEGORY_PLAN[0].category) overallTotal = total;
      },
    });
    const entries = transformQualitySnapshot(snapshot);
    if (entries.length === 0) throw new Error("LMArena snapshot produced no quality rows");
    const current = stored.rows;
    if (current > 0 && entries.length < current * (1 - MAX_SNAPSHOT_SHRINK)) {
      throw new Error(
        `LMArena snapshot has ${entries.length} rows, more than ${MAX_SNAPSHOT_SHRINK * 100}% below the stored ${current}; refusing it`
      );
    }
    const publishDate = snapshot[QUALITY_CATEGORY_PLAN[0].category]?.[0]?.publishDate ?? null;
    const modelCount = new Set(entries.map((entry) => entry.model)).size;
    if (!options.dryRun) {
      replaceModelIntelligenceBySource(QUALITY_SOURCE, entries);
      lastSuccessAt = new Date().toISOString();
      lastFullSyncAt = lastSuccessAt;
      lastError = null;
      consecutiveFailures = 0;
      leaderboardPublishDate = publishDate;
      overallRowTotal = overallTotal;
      persistState();
    }
    console.log(
      `[QUALITY_SYNC] ${options.dryRun ? "would store" : "stored"} ${entries.length} quality rows for ${modelCount} model keys (LMArena leaderboard ${publishDate ?? "unknown date"})`
    );
    return {
      success: true,
      source: QUALITY_SOURCE,
      modelCount,
      rowCount: entries.length,
      ...(publishDate && { leaderboardPublishDate: publishDate }),
    };
  } catch (error) {
    const message = errorMessage(error);
    if (!options.dryRun) {
      lastError = message;
      consecutiveFailures += 1;
      persistState();
    }
    let kept = { rows: 0, newestSyncedAt: null as string | null };
    try {
      kept = getModelIntelligenceSourceSummary(QUALITY_SOURCE);
    } catch (summaryError) {
      console.error(`[QUALITY_SYNC] could not read the kept rows: ${errorMessage(summaryError)}`);
    }
    console.error(
      `[QUALITY_SYNC] FAILED (${consecutiveFailures} in a row): ${message}. ` +
        (kept.rows > 0
          ? `Keeping ${kept.rows} last-good quality rows synced at ${kept.newestSyncedAt} (age ${ageHours(kept.newestSyncedAt)?.toFixed(1)} h).`
          : "No quality rows are stored: every candidate ranks on the neutral quality score.")
    );
    return {
      success: false,
      source: QUALITY_SOURCE,
      modelCount: 0,
      rowCount: 0,
      error: message,
      keptRows: kept.rows,
      keptSyncedAt: kept.newestSyncedAt,
    };
  } finally {
    syncInProgress = false;
  }
}

let persistedLoaded = false;
/** Restore the failure count and times persisted by an earlier process (once per process). */
function loadPersistedState(): void {
  if (persistedLoaded) return;
  persistedLoaded = true;
  try {
    const state = readQualitySyncState();
    if (!state) return;
    consecutiveFailures = Math.max(consecutiveFailures, state.consecutiveFailures);
    lastError = lastError ?? state.lastError;
    lastSuccessAt = lastSuccessAt ?? state.lastSuccessAt;
    leaderboardPublishDate = leaderboardPublishDate ?? state.leaderboardPublishDate ?? null;
    overallRowTotal = overallRowTotal ?? state.overallRowTotal ?? null;
    lastFullSyncAt = lastFullSyncAt ?? state.lastFullSyncAt ?? null;
  } catch (error) {
    console.error(`[QUALITY_SYNC] could not read the persisted sync state: ${errorMessage(error)}`);
  }
}

/** Test seam: let the next read restore the persisted state, as a fresh process would. */
export function _reloadPersistedForTest(): void {
  persistedLoaded = false;
}

function persistState(): void {
  try {
    writeQualitySyncState({
      consecutiveFailures,
      lastError,
      lastAttemptAt,
      lastSuccessAt,
      leaderboardPublishDate,
      overallRowTotal,
      lastFullSyncAt,
    });
  } catch (error) {
    console.error(`[QUALITY_SYNC] could not persist the sync state: ${errorMessage(error)}`);
  }
}

/** Every attempt while the kept data is older than QUALITY_LOUD_STALE_HOURS logs at error level. */
function logIfLoudStale(now = Date.now()): void {
  try {
    const kept = getModelIntelligenceSourceSummary(QUALITY_SOURCE);
    const age = ageHours(kept.newestSyncedAt, now);
    if (kept.rows > 0 && age !== null && age > QUALITY_LOUD_STALE_HOURS) {
      console.error(
        `[QUALITY_SYNC] STALE: quality scores are ${age.toFixed(1)} h old (synced ${kept.newestSyncedAt}); routing ranks on stale data until a sync succeeds`
      );
    }
  } catch (error) {
    console.error(`[QUALITY_SYNC] could not check data age: ${errorMessage(error)}`);
  }
}

export function isQualityScoreSyncInProgress(): boolean {
  return syncInProgress;
}

/**
 * Manual sync for POST /api/intelligence/sync: 409 while a sync (for example the boot sync) is
 * running, 200 on success, 502 on failure. Independent of the Arena feed.
 */
export async function manualQualitySync(
  options: QualitySyncOptions = {}
): Promise<{ httpStatus: 200 | 409 | 502; result: QualitySyncResult | { inProgress: true } }> {
  if (syncInProgress) return { httpStatus: 409, result: { inProgress: true } };
  const result = await syncQualityScores(options);
  return { httpStatus: result.success ? 200 : 502, result };
}

/**
 * Delay before the next attempt: the daily interval after a success; after failures 5, 15 and
 * 60 min, then (R2) every 6 h until a sync succeeds (never longer than the daily interval).
 */
export function nextQualitySyncDelayMs(failures = consecutiveFailures): number {
  if (failures <= 0) return SYNC_INTERVAL_MS;
  return (
    QUALITY_RETRY_DELAYS_MS[failures - 1] ?? Math.min(QUALITY_RETRY_STEADY_MS, SYNC_INTERVAL_MS)
  );
}

/**
 * R3: delay of the first sync after a (re)start. Within one interval of a persisted success, with
 * no failure since and rows stored, wait for that success's next daily slot instead of fetching
 * again on every restart. Otherwise (failing, never synced, no rows, unreadable state) sync now.
 */
export function initialQualitySyncDelayMs(now = Date.now()): number {
  loadPersistedState();
  if (consecutiveFailures > 0 || !lastSuccessAt) return 0;
  const last = Date.parse(lastSuccessAt);
  if (!Number.isFinite(last)) return 0;
  try {
    if (getModelIntelligenceSourceSummary(QUALITY_SOURCE).rows === 0) return 0;
  } catch {
    return 0;
  }
  return Math.max(0, Math.min(SYNC_INTERVAL_MS, last + SYNC_INTERVAL_MS - now));
}

function syncEnabled(): boolean {
  try {
    return isArenaEloSyncEnabled();
  } catch (error) {
    console.error(
      `[QUALITY_SYNC] could not resolve ARENA_ELO_SYNC_ENABLED: ${errorMessage(error)}`
    );
    return process.env.ARENA_ELO_SYNC_ENABLED !== "false";
  }
}

export function getQualityScoreSyncStatus(now = Date.now()): QualitySyncStatus {
  loadPersistedState();
  let summary = { rows: 0, newestSyncedAt: null as string | null };
  let summaryError: string | null = null;
  try {
    summary = getModelIntelligenceSourceSummary(QUALITY_SOURCE);
  } catch (error) {
    summaryError = errorMessage(error);
  }
  const age = ageHours(summary.newestSyncedAt, now);
  const tooOld = age === null || age > QUALITY_STALE_AFTER_HOURS;
  const state: QualitySyncStatus["state"] =
    consecutiveFailures > 0 || summaryError
      ? "failing"
      : summary.rows === 0
        ? "never_synced"
        : tooOld
          ? "stale"
          : "fresh";
  return {
    source: QUALITY_SOURCE,
    sourceUrl: `${LMARENA_FILTER_URL}?dataset=${LMARENA_DATASET}&config=text&split=latest`,
    enabled: syncEnabled(),
    state,
    stale: state !== "fresh",
    storedRows: summary.rows,
    dataSyncedAt: summary.newestSyncedAt,
    dataAgeHours: age === null ? null : Math.round(age * 10) / 10,
    leaderboardPublishDate,
    lastAttemptAt,
    lastSuccessAt,
    lastError: summaryError ?? lastError,
    consecutiveFailures,
    intervalMs: SYNC_INTERVAL_MS,
    nextSync: syncTimer ? nextSyncAt : null,
  };
}

// ─── Periodic sync ───────────────────────────────────────

export function stopQualityScoreSync(): void {
  syncActive = false;
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
}

/**
 * Start the daily sync (first run immediately, non-blocking). Gated by the same feature flag as
 * the Arena sync (ARENA_ELO_SYNC_ENABLED, on by default). Idempotent.
 */
export async function initQualityScoreSync(): Promise<boolean> {
  if (!syncEnabled()) {
    console.log("[QUALITY_SYNC] Disabled by the ARENA_ELO_SYNC_ENABLED feature flag.");
    return false;
  }
  if (syncTimer) return true;
  // Self-rescheduling: after a failure retry in 5 min, 15 min, 60 min, then every 6 h; after a
  // success, daily. The failure count survives restarts (key_value qualityScoreSync/state).
  const schedule = (delayMs: number) => {
    nextSyncAt = new Date(Date.now() + delayMs).toISOString();
    syncTimer = setTimeout(run, delayMs);
    (syncTimer as { unref?: () => void }).unref?.();
  };
  const run = () => {
    syncQualityScores()
      .catch((error) => {
        console.error(`[QUALITY_SYNC] sync threw: ${errorMessage(error)}`);
      })
      .finally(() => {
        if (!syncActive) return;
        schedule(nextQualitySyncDelayMs());
      });
  };
  syncActive = true;
  const initialDelay = initialQualitySyncDelayMs();
  if (initialDelay > 0) {
    console.log(
      `[QUALITY_SYNC] last success ${lastSuccessAt}; next sync in ${(initialDelay / 3_600_000).toFixed(1)} h (no sync on restart)`
    );
  }
  schedule(initialDelay);
  return true;
}
