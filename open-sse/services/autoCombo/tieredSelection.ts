/**
 * Tiered quality/speed selection (ROUTING_TIERED_WEIGHTS, pure, DB-free).
 *
 * Owner decision (2026-11-29): ranking every request linearly on quality is wrong. The weight of
 * quality against speed depends on how hard the request is:
 *
 *   tier      task level (taskAwareRouting.classifyTask)   quality   speed
 *   simple    light                                         0.20      0.80
 *   medium    standard                                      0.40      0.60
 *   complex   heavy, critical                               0.80      0.20
 *
 *   score = wq * Qn + ws * Sn
 *
 * Qn: task quality (the same LMArena score quality-first ranks on) normalised inside the eligible
 *     pool, anchored at the top: the best measured quality maps to 1 and anything QUALITY_SPAN or
 *     more below it maps to 0. Plain min-max lets one weak candidate (0.4 on the scale) squeeze the
 *     leaders into the top tenth of the range, so 20 % of quality could no longer tell them apart;
 *     ranks would turn a 0.001 difference into a full step. A fixed span keeps real gaps real.
 * Sn: speed from measured evidence: the expected time to a SUCCESSFUL answer of the request's
 *     class, p50 of the size-normalised successful latencies divided by the smoothed success rate
 *     of the same rows (a model that is quick only because it fails earns nothing for it).
 *     - Size: each successful latency is scaled to a reference answer of REFERENCE_OUTPUT_TOKENS
 *       with a fixed overhead of OVERHEAD_TOKENS (latency * (overhead + ref) / (overhead + out)),
 *       so a one-line answer does not look fast next to a page-long one, and a page-long answer is
 *       not punished for its length. ttft_ms is written equal to latency_ms today: not used.
 *     - Scope: own request class 24 h, else 7 d, else the class tier (light or heavy,
 *       requestClass.ts) 24 h, else 7 d, with at least `minSamples` real outcomes (default 10).
 *     - Scale: FIXED anchors, not the pool: log(time) between `fastMs` (1) and `slowMs` (0), so
 *       adding or removing a slow candidate can never change who wins among the others.
 *     - Shrink: Sn = 0.5 + n/(n + minSamples) * (raw - 0.5); a thin record stays near neutral.
 *     - Unknown speed is 0.5 (the anchor midpoint, about 11 s by default): neither rewarded nor
 *       punished.
 *
 * Simple tier only:
 *  - quality floor: a candidate whose measured quality is below the floor (or that has no quality
 *    data) is ordered after every candidate that clears it, so a weak model cannot win a simple
 *    request, tool-using or not, on speed alone. Never excluded: it still serves when nothing else
 *    is eligible. Hard capability gates (tools, vision, context) stay where they are.
 *  - exploration: a deterministic share of simple CONVERSATIONS (hash of the conversation key) goes
 *    to an eligible candidate that clears the floor but has no speed evidence for this class, so a
 *    fast model earns measurements. Never when the conversation's prior model is still eligible
 *    (no hopping mid-conversation), and never to a model whose record in any other class is
 *    already slower than neutral (the any-class expected time is the prior).
 *  - escalation: after the simple winner, the fallback order is the MEDIUM ranking (floor first),
 *    so a failed or empty simple pick is retried on a quality-leaning model, not on the next
 *    speed-first one.
 *
 * Nothing here reads a provider, model, route or client name.
 */
import { createHash } from "node:crypto";
import { USAGE_SOURCE_ROUTING_CANARY } from "../../../src/shared/constants/usageSource.ts";
import { requestClassTier } from "./requestClass.ts";
import { modelOutcome } from "./failureEvidence.ts";
import { failureScopeSettings, type FailureScopeSettings } from "../failureScope.ts";

export type TaskTier = "simple" | "medium" | "complex";

export const TIER_WEIGHTS: Record<TaskTier, { quality: number; speed: number }> = {
  simple: { quality: 0.2, speed: 0.8 },
  medium: { quality: 0.4, speed: 0.6 },
  complex: { quality: 0.8, speed: 0.2 },
};

/** Quality this far or more below the pool's best measured quality earns no quality credit. */
export const QUALITY_SPAN = 0.2;
/** Real outcomes a model needs, in one scope, before its speed counts as measured. */
export const SPEED_MIN_SAMPLES = 10;
/** Outcomes (any class) a model needs before its any-class record can keep it out of exploration. */
export const SPEED_PRIOR_MIN_SAMPLES = 3;
export const SPEED_SHORT_WINDOW_MS = 24 * 3_600_000;
export const SPEED_LONG_WINDOW_MS = 7 * 24 * 3_600_000;
/** Size normalisation: fixed per-answer overhead and the reference answer, in output tokens. */
export const OVERHEAD_TOKENS = 200;
export const REFERENCE_OUTPUT_TOKENS = 200;
/** Speed anchors (expected ms to a successful answer): at or below fast = 1, at or above slow = 0. */
export const DEFAULT_SPEED_FAST_MS = 2_000;
export const DEFAULT_SPEED_SLOW_MS = 60_000;

/** Defaults used while the settings below are unset. */
export const DEFAULT_SIMPLE_QUALITY_FLOOR = 0.83;
export const DEFAULT_EXPLORATION_SHARE = 0.05;
/** Hard ceiling for the exploration share: a typo cannot make exploration the main behaviour. */
export const MAX_EXPLORATION_SHARE = 0.2;

export function taskTierForLevel(level: string): TaskTier {
  if (level === "light") return "simple";
  if (level === "heavy" || level === "critical") return "complex";
  return "medium";
}

export type SpeedScope = "class_24h" | "class_7d" | "tier_24h" | "tier_7d" | "any_24h" | "any_7d";

export interface SpeedEvidence {
  /** Median raw successful end-to-end latency in the scope. */
  p50Ms: number;
  /** Real outcomes (successes and model failures) in the scope. */
  samples: number;
  successes: number;
  /** (successes + 1) / (samples + 2). */
  successRate: number;
  /** p50Ms / successRate: expected time to a successful answer of this class (the header value). */
  expectedMs: number;
  /** Size-normalised p50 / successRate: what the ranking compares. */
  normalizedMs: number;
  scope: SpeedScope;
}

export interface SpeedEvidenceRow {
  provider: string;
  model: string;
  success: boolean;
  latencyMs?: number | null;
  tokensOutput?: number | null;
  errorCode?: string | null;
  status?: string | number | null;
  source?: string | null;
  requestClass?: string | null;
  timestamp: string;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

interface Cell {
  n: number;
  ok: number;
  raw: number[];
  normalized: number[];
}
const emptyCell = (): Cell => ({ n: 0, ok: 0, raw: [], normalized: [] });

function sizeNormalized(latency: number, tokensOutput: number | null | undefined): number {
  const out = Number.isFinite(Number(tokensOutput)) ? Math.max(0, Number(tokensOutput)) : 0;
  return (latency * (OVERHEAD_TOKENS + REFERENCE_OUTPUT_TOKENS)) / (OVERHEAD_TOKENS + out);
}

/** Outcome of one row as speed evidence: "ok" with a latency, "fail", or null (says nothing). */
function speedOutcome(
  row: SpeedEvidenceRow,
  scope: FailureScopeSettings
): { ok: boolean; latency: number } | null {
  const outcome = modelOutcome(
    {
      provider: row.provider,
      model: row.model,
      success: row.success,
      errorCode: row.errorCode ?? null,
      status: row.status ?? null,
      latencyMs: row.latencyMs ?? null,
      timestamp: row.timestamp,
    },
    scope
  );
  if (outcome === null) return null;
  const latency = Number(row.latencyMs);
  if (outcome && (!Number.isFinite(latency) || latency <= 0)) return null;
  return { ok: outcome, latency };
}

function evidenceOf(cell: Cell, scope: SpeedScope): SpeedEvidence {
  const successRate = (cell.ok + 1) / (cell.n + 2);
  const p50 = cell.raw.length ? median(cell.raw) : Number.POSITIVE_INFINITY;
  const norm = cell.normalized.length ? median(cell.normalized) : Number.POSITIVE_INFINITY;
  return {
    p50Ms: Number.isFinite(p50) ? Math.round(p50) : 0,
    samples: cell.n,
    successes: cell.ok,
    successRate: Math.round(successRate * 1000) / 1000,
    expectedMs: Number.isFinite(p50) ? Math.round(p50 / successRate) : Number.POSITIVE_INFINITY,
    normalizedMs: Number.isFinite(norm) ? Math.round(norm / successRate) : Number.POSITIVE_INFINITY,
    scope,
  };
}

function collect(
  rows: Iterable<SpeedEvidenceRow>,
  options: { now?: number; excludeRoutingCanary?: boolean },
  bucket: (row: SpeedEvidenceRow, short: boolean) => SpeedScope[]
): Map<string, Partial<Record<SpeedScope, Cell>>> {
  const now = options.now ?? Date.now();
  const cells = new Map<string, Partial<Record<SpeedScope, Cell>>>();
  const failureScope = failureScopeSettings();
  for (const row of rows) {
    if (!row.provider || !row.model) continue;
    if (options.excludeRoutingCanary && row.source === USAGE_SOURCE_ROUTING_CANARY) continue;
    const at = Date.parse(row.timestamp);
    if (!Number.isFinite(at) || at > now || now - at > SPEED_LONG_WINDOW_MS) continue;
    const outcome = speedOutcome(row, failureScope);
    if (!outcome) continue;
    const scopes = bucket(row, now - at <= SPEED_SHORT_WINDOW_MS);
    if (scopes.length === 0) continue;
    const key = `${row.provider}/${row.model}`;
    let byScope = cells.get(key);
    if (!byScope) {
      byScope = {};
      cells.set(key, byScope);
    }
    for (const scope of scopes) {
      const cell = (byScope[scope] ??= emptyCell());
      cell.n += 1;
      if (outcome.ok) {
        cell.ok += 1;
        cell.raw.push(outcome.latency);
        cell.normalized.push(sizeNormalized(outcome.latency, row.tokensOutput));
      }
    }
  }
  return cells;
}

/**
 * Which speed scopes one outcome row counts toward for a request class (null = any class): its own
 * class (24 h and 7 d) and its class tier (24 h and 7 d). Unclassified rows are evidence of no class.
 */
function classScopeBucket(
  requestClass: string | null
): (row: SpeedEvidenceRow, short: boolean) => SpeedScope[] {
  const tier = requestClass ? requestClassTier(requestClass) : null;
  return (row, short) => {
    if (!requestClass) return short ? ["any_24h", "any_7d"] : ["any_7d"];
    const rowClass =
      typeof row.requestClass === "string" && row.requestClass ? row.requestClass : null;
    if (!rowClass) return [];
    const scopes: SpeedScope[] = [];
    if (rowClass === requestClass)
      scopes.push(...(short ? (["class_24h", "class_7d"] as const) : (["class_7d"] as const)));
    if (tier && requestClassTier(rowClass) === tier) {
      scopes.push(...(short ? (["tier_24h", "tier_7d"] as const) : (["tier_7d"] as const)));
    }
    return scopes;
  };
}

/**
 * Speed evidence per `provider/model` for one request class (see the module comment). Only models
 * with at least `minSamples` real outcomes in one scope are returned. Unclassified rows are not
 * evidence of any class; routing-canary rows are skipped when asked (ROUTING_CANARY_NOT_EVIDENCE).
 */
export function computeSpeedEvidence(
  rows: Iterable<SpeedEvidenceRow>,
  options: {
    requestClass?: string | null;
    now?: number;
    minSamples?: number;
    excludeRoutingCanary?: boolean;
  } = {}
): Map<string, SpeedEvidence> {
  const minSamples = Math.max(1, options.minSamples ?? SPEED_MIN_SAMPLES);
  const requestClass = options.requestClass ?? null;
  const cells = collect(rows, options, classScopeBucket(requestClass));
  const order: SpeedScope[] = requestClass
    ? ["class_24h", "class_7d", "tier_24h", "tier_7d"]
    : ["any_24h", "any_7d"];
  const result = new Map<string, SpeedEvidence>();
  for (const [key, byScope] of cells) {
    for (const scope of order) {
      const cell = byScope[scope];
      if (cell && cell.n >= minSamples) {
        result.set(key, evidenceOf(cell, scope));
        break;
      }
    }
  }
  return result;
}

/**
 * How far each model is from a speed record for one request class: its outcome count in the scope
 * where it has the most (own class or class tier, 24 h or 7 d). A model counts as measured at
 * `minSamples` in one scope (computeSpeedEvidence); this is the progress toward it. Used only to
 * finish the model that is closest first, so a try-out lane completes records instead of spreading
 * thin and never reaching the threshold inside the 7 day window.
 */
export function computeSpeedSampleCounts(
  rows: Iterable<SpeedEvidenceRow>,
  options: { requestClass?: string | null; now?: number; excludeRoutingCanary?: boolean } = {}
): Map<string, number> {
  const cells = collect(rows, options, classScopeBucket(options.requestClass ?? null));
  const result = new Map<string, number>();
  for (const [key, byScope] of cells) {
    result.set(key, Math.max(0, ...Object.values(byScope).map((cell) => cell?.n ?? 0)));
  }
  return result;
}

/**
 * Any-class expected time to a successful answer (7 d, raw latency), per model with at least
 * SPEED_PRIOR_MIN_SAMPLES outcomes. Never ranks anything: it only keeps a model that is already
 * known to be slow out of exploration.
 */
export function computeSpeedPriors(
  rows: Iterable<SpeedEvidenceRow>,
  options: { now?: number; excludeRoutingCanary?: boolean } = {}
): Map<string, number> {
  const cells = collect(rows, options, () => ["any_7d"]);
  const result = new Map<string, number>();
  for (const [key, byScope] of cells) {
    const cell = byScope.any_7d;
    if (!cell || cell.n < SPEED_PRIOR_MIN_SAMPLES) continue;
    result.set(key, evidenceOf(cell, "any_7d").expectedMs);
  }
  return result;
}

/** Top-anchored quality normalisation (see the module comment). */
export function normalizeQuality(score: number, poolBest: number, span = QUALITY_SPAN): number {
  if (!Number.isFinite(score) || !Number.isFinite(poolBest) || span <= 0) return 0;
  return Math.max(0, Math.min(1, (score - (poolBest - span)) / span));
}

/**
 * Fixed-anchor log speed: expected ms at or below `fastMs` is 1, at or above `slowMs` is 0, log
 * linear between. Pool-independent, so a dominated candidate never changes the others' values.
 * Unknown, non-finite or non-positive input is the neutral 0.5.
 */
export function anchoredSpeed(
  expectedMs: number | null | undefined,
  fastMs = DEFAULT_SPEED_FAST_MS,
  slowMs = DEFAULT_SPEED_SLOW_MS
): number {
  if (typeof expectedMs !== "number" || Number.isNaN(expectedMs) || expectedMs <= 0) return 0.5;
  if (!(slowMs > fastMs) || fastMs <= 0) return 0.5;
  if (expectedMs === Number.POSITIVE_INFINITY) return 0;
  const raw = (Math.log(slowMs) - Math.log(expectedMs)) / (Math.log(slowMs) - Math.log(fastMs));
  return Math.max(0, Math.min(1, raw));
}

/** The expected time that maps to the neutral 0.5 (geometric midpoint of the anchors). */
export function neutralSpeedMs(fastMs = DEFAULT_SPEED_FAST_MS, slowMs = DEFAULT_SPEED_SLOW_MS) {
  return Math.sqrt(fastMs * slowMs);
}

/** Shrink a measured speed toward neutral by its sample count: n / (n + k). */
export function shrinkSpeed(anchored: number, samples: number, k = SPEED_MIN_SAMPLES): number {
  if (!Number.isFinite(anchored) || !(samples > 0)) return 0.5;
  const w = samples / (samples + Math.max(1, k));
  return 0.5 + w * (anchored - 0.5);
}

/** Speed values for a list of expected times (no shrink): the fixed-anchor scale, element-wise. */
export function normalizeSpeeds(
  expectedMs: Array<number | null>,
  fastMs = DEFAULT_SPEED_FAST_MS,
  slowMs = DEFAULT_SPEED_SLOW_MS
): number[] {
  return expectedMs.map((value) => anchoredSpeed(value, fastMs, slowMs));
}

export function tieredScore(tier: TaskTier, qualityNorm: number, speedNorm: number): number {
  const w = TIER_WEIGHTS[tier];
  return w.quality * qualityNorm + w.speed * speedNorm;
}

/**
 * Exploration bucket in [0, 1) from a stable key. The same key always lands in the same bucket,
 * so a replay of a decision reproduces it.
 */
export function explorationBucket(key: string): number {
  const hex = createHash("sha256").update(`tiered-exploration\0${key}`).digest("hex").slice(0, 8);
  return parseInt(hex, 16) / 0x1_0000_0000;
}

/** Index in [0, n) chosen by a stable key (which unmeasured candidate an exploration picks). */
export function explorationPick(key: string, n: number): number {
  if (n <= 1) return 0;
  const hex = createHash("sha256")
    .update(`tiered-exploration-pick\0${key}`)
    .digest("hex")
    .slice(0, 8);
  return parseInt(hex, 16) % n;
}

/**
 * Effort variants (2026-11-29): "gpt-5.6-sol-high" and "gpt-5.6-sol-xhigh" are one model run at
 * two reasoning efforts. Under tiered selection they are collapsed to ONE candidate per provider,
 * account and base model, and the tier picks the effort: simple low, medium medium, complex high
 * (the nearest the provider lists; an id without an effort word counts as medium). The provider's
 * own suffix handling then applies that effort. Only trailing effort words are read, never a
 * provider or model family.
 */
export const EFFORT_WORDS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const EFFORT_TARGET: Record<TaskTier, number> = { simple: 2, medium: 3, complex: 4 };
const EFFORT_RE = new RegExp(`^(.*?)-(${EFFORT_WORDS.join("|")})$`, "i");

export function effortVariant(model: string): { base: string; effort: string | null } {
  const match = EFFORT_RE.exec(String(model ?? ""));
  return match && match[1]
    ? { base: match[1], effort: match[2].toLowerCase() }
    : { base: String(model ?? ""), effort: null };
}

/** Index of the variant a tier runs (see EFFORT_WORDS); ties go to less effort except complex. */
export function pickEffortVariant(tier: TaskTier, efforts: Array<string | null>): number {
  const target = EFFORT_TARGET[tier];
  let best = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  let bestLevel = 0;
  efforts.forEach((effort, index) => {
    const level = effort === null ? 3 : EFFORT_WORDS.indexOf(effort);
    const distance = Math.abs(level - target);
    const better =
      distance < bestDistance ||
      (distance === bestDistance && (tier === "complex" ? level > bestLevel : level < bestLevel));
    if (better) {
      best = index;
      bestDistance = distance;
      bestLevel = level;
    }
  });
  return best;
}

export interface TieredSettings {
  enabled: boolean;
  /**
   * ROUTING_TIERED_EVIDENCE_FLOOR (default off): exploration as a per-candidate evidence floor.
   * Off: no exploration at all.
   */
  evidenceFloor?: boolean;
  simpleQualityFloor: number;
  explorationShare: number;
  /** Real outcomes needed before a speed counts as measured (also the shrink constant). */
  speedMinSamples?: number;
  /** Fixed speed anchors (expected ms to a successful answer). */
  speedFastMs?: number;
  speedSlowMs?: number;
}

function parseFraction(raw: unknown, fallback: number, max: number): number {
  const text = String(raw ?? "").trim();
  if (!text) return fallback;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.min(value, max);
}

export const FLAG_TIERED_WEIGHTS = "ROUTING_TIERED_WEIGHTS";
export const SETTING_TIERED_SIMPLE_FLOOR = "ROUTING_TIERED_SIMPLE_FLOOR";
export const SETTING_TIERED_EXPLORATION = "ROUTING_TIERED_EXPLORATION";
export const FLAG_TIERED_EVIDENCE_FLOOR = "ROUTING_TIERED_EVIDENCE_FLOOR";
export const SETTING_TIERED_SPEED_MIN_SAMPLES = "ROUTING_TIERED_SPEED_MIN_SAMPLES";
export const SETTING_TIERED_SPEED_FAST_MS = "ROUTING_TIERED_SPEED_FAST_MS";
export const SETTING_TIERED_SPEED_SLOW_MS = "ROUTING_TIERED_SPEED_SLOW_MS";

function parsePositive(raw: unknown, fallback: number, max: number): number {
  const value = Number(String(raw ?? "").trim());
  if (!String(raw ?? "").trim() || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(value, max);
}

export function tieredSettings(env: NodeJS.ProcessEnv = process.env): TieredSettings {
  const raw = String(env[FLAG_TIERED_WEIGHTS] ?? "")
    .trim()
    .toLowerCase();
  const floorRaw = String(env[FLAG_TIERED_EVIDENCE_FLOOR] ?? "")
    .trim()
    .toLowerCase();
  return {
    enabled: raw === "1" || raw === "true" || raw === "yes" || raw === "on",
    evidenceFloor:
      floorRaw === "1" || floorRaw === "true" || floorRaw === "yes" || floorRaw === "on",
    simpleQualityFloor: parseFraction(
      env[SETTING_TIERED_SIMPLE_FLOOR],
      DEFAULT_SIMPLE_QUALITY_FLOOR,
      1
    ),
    explorationShare: parseFraction(
      env[SETTING_TIERED_EXPLORATION],
      DEFAULT_EXPLORATION_SHARE,
      MAX_EXPLORATION_SHARE
    ),
    ...speedSettings(env),
  };
}

function speedSettings(env: NodeJS.ProcessEnv) {
  const speedMinSamples = Math.round(
    parsePositive(env[SETTING_TIERED_SPEED_MIN_SAMPLES], SPEED_MIN_SAMPLES, 1000)
  );
  let speedFastMs = parsePositive(
    env[SETTING_TIERED_SPEED_FAST_MS],
    DEFAULT_SPEED_FAST_MS,
    600_000
  );
  let speedSlowMs = parsePositive(
    env[SETTING_TIERED_SPEED_SLOW_MS],
    DEFAULT_SPEED_SLOW_MS,
    3_600_000
  );
  if (!(speedSlowMs > speedFastMs)) {
    speedFastMs = DEFAULT_SPEED_FAST_MS;
    speedSlowMs = DEFAULT_SPEED_SLOW_MS;
  }
  return { speedMinSamples, speedFastMs, speedSlowMs };
}

/** What the decision record and the response headers carry for one ranked candidate. */
export interface TieredFactors {
  tier: TaskTier;
  /** taskAwareRouting.tieredTaskTier reasons ("simple_ask", "complex_ask", "tool_loop_floor"...). */
  tierReasons?: string[];
  weights: { quality: number; speed: number };
  qualityNorm: number;
  speedNorm: number;
  /**
   * Expected time to a successful answer of this class (p50 / success rate), or null when the
   * model has no speed evidence for it. This is the X-OmniRoute-Expected-Ms value.
   */
  expectedMs: number | null;
  /** Size-normalised expected time the speed value was computed from (null when unknown). */
  normalizedMs?: number | null;
  successRate?: number | null;
  speedSamples: number;
  speedScope: SpeedScope | null;
  /** Any-class expected time (exploration prior only), when known. */
  priorMs?: number | null;
  /**
   * Where the speed value came from: the model's own class evidence, the median of the measured
   * candidates of this pool, the model's own any-class record, or neutral. Never the provider.
   * With ROUTING_BENCH_PROFILE: its equal tests ("bench"), or the median of the tested candidates.
   */
  speedSource?:
    "measured" | "pool_class_median" | "own_any_class" | "neutral" | "bench" | "bench_pool_median";
  /** ROUTING_BENCH_PROFILE only: whether any candidate of this request has test results. */
  benchStatus?: "active" | "no_results";
  /** ROUTING_BENCH_PROFILE only: fit for the tier, on too few rankings, untested, or not fit. */
  benchGroup?: "fit" | "unranked" | "untested" | "unfit";
  /** ROUTING_BENCH_PROFILE only: this tier's tests taken and passed. */
  benchTests?: { n: number; passed: number };
  /** ROUTING_BENCH_PROFILE only: share of those tests passed; absent when untested. */
  ownPassShare?: number;
  /** ROUTING_BENCH_PROFILE only: mean place (0 to 100) on the public rankings that list the model. */
  publicScore?: number;
  /** ROUTING_BENCH_PROFILE only: how many of the five public rankings list it. */
  publicRankings?: number;
  /** For an unmeasured model: the estimate the source above gives (raw ms to a successful answer). */
  estimateMs?: number | null;
  /** Effort variants of this base model that were folded into this candidate. */
  effortVariantsCollapsed?: number;
  /** Simple tier only. */
  qualityFloor?: number;
  belowFloor?: boolean;
  /** Simple tier only: the MEDIUM-weight score that orders the fallback tail. */
  escalationScore?: number;
  /** Set on the winner when this request was an exploration. */
  exploration?: {
    share: number;
    bucket: number;
    key: "conversation";
    unmeasuredEligible: number;
    displaced: string;
  };
}
