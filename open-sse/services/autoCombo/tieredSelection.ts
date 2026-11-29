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
 * Sn: speed from measured evidence, the p50 of SUCCESSFUL end-to-end latencies of the model
 *     (usage_history.latency_ms; ttft_ms is written equal to latency_ms today so it adds nothing),
 *     for the request's own class in the last 24 h, else 7 d, else the class tier (light or heavy,
 *     requestClass.ts) in 24 h, else 7 d, with at least SPEED_MIN_SAMPLES rows. Normalised inside
 *     the pool on a log scale (fastest 1, slowest 0): twice as fast is the same gain at 1 s as at
 *     20 s. A model with no such evidence gets the MEDIAN Sn of the measured pool: it is neither
 *     rewarded nor punished for being unmeasured.
 *
 * Simple tier only:
 *  - quality floor: a candidate whose measured quality is below the floor (or that has no quality
 *    data) is ordered after every candidate that clears it, so a weak model cannot win a simple
 *    request, tool-using or not, on speed alone. Never excluded: it still serves when nothing else
 *    is eligible. Hard capability gates (tools, vision, context) stay where they are.
 *  - exploration: a deterministic share of simple requests (hash of the request id, else the
 *    conversation) goes to an eligible candidate that clears the floor but has no speed evidence,
 *    so a fast model earns measurements instead of staying neutral forever.
 *  - escalation: after the simple winner, the fallback order is the MEDIUM ranking (floor first),
 *    so a failed or empty simple pick is retried on a quality-leaning model, not on the next
 *    speed-first one.
 *
 * Nothing here reads a provider, model, route or client name.
 */
import { createHash } from "node:crypto";
import { USAGE_SOURCE_ROUTING_CANARY } from "../../../src/shared/constants/usageSource.ts";
import { requestClassTier } from "./requestClass.ts";

export type TaskTier = "simple" | "medium" | "complex";

export const TIER_WEIGHTS: Record<TaskTier, { quality: number; speed: number }> = {
  simple: { quality: 0.2, speed: 0.8 },
  medium: { quality: 0.4, speed: 0.6 },
  complex: { quality: 0.8, speed: 0.2 },
};

/** Quality this far or more below the pool's best measured quality earns no quality credit. */
export const QUALITY_SPAN = 0.2;
/** Successful latency rows a model needs, in one scope, before its speed counts as measured. */
export const SPEED_MIN_SAMPLES = 3;
export const SPEED_SHORT_WINDOW_MS = 24 * 3_600_000;
export const SPEED_LONG_WINDOW_MS = 7 * 24 * 3_600_000;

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
  /** Median successful end-to-end latency in the scope below. */
  p50Ms: number;
  samples: number;
  scope: SpeedScope;
}

export interface SpeedEvidenceRow {
  provider: string;
  model: string;
  success: boolean;
  latencyMs?: number | null;
  source?: string | null;
  requestClass?: string | null;
  timestamp: string;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Speed evidence per `provider/model` for one request class. Only successful rows with a positive
 * latency count (the readers already turn an empty 200 into a failure). Unclassified rows are not
 * evidence of any class. Routing-canary rows are skipped when asked (ROUTING_CANARY_NOT_EVIDENCE).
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
  const now = options.now ?? Date.now();
  const minSamples = options.minSamples ?? SPEED_MIN_SAMPLES;
  const requestClass = options.requestClass ?? null;
  const tier = requestClass ? requestClassTier(requestClass) : null;
  // Per model, per scope: latencies.
  const cells = new Map<string, Record<SpeedScope, number[]>>();
  for (const row of rows) {
    if (!row.provider || !row.model || !row.success) continue;
    if (options.excludeRoutingCanary && row.source === USAGE_SOURCE_ROUTING_CANARY) continue;
    const latency = Number(row.latencyMs);
    if (!Number.isFinite(latency) || latency <= 0) continue;
    const at = Date.parse(row.timestamp);
    if (!Number.isFinite(at) || at > now || now - at > SPEED_LONG_WINDOW_MS) continue;
    const short = now - at <= SPEED_SHORT_WINDOW_MS;
    const key = `${row.provider}/${row.model}`;
    let cell = cells.get(key);
    if (!cell) {
      cell = { class_24h: [], class_7d: [], tier_24h: [], tier_7d: [], any_24h: [], any_7d: [] };
      cells.set(key, cell);
    }
    if (!requestClass) {
      if (short) cell.any_24h.push(latency);
      cell.any_7d.push(latency);
      continue;
    }
    const rowClass = typeof row.requestClass === "string" ? row.requestClass : null;
    if (!rowClass) continue;
    if (rowClass === requestClass) {
      if (short) cell.class_24h.push(latency);
      cell.class_7d.push(latency);
    }
    if (tier && requestClassTier(rowClass) === tier) {
      if (short) cell.tier_24h.push(latency);
      cell.tier_7d.push(latency);
    }
  }
  const order: SpeedScope[] = requestClass
    ? ["class_24h", "class_7d", "tier_24h", "tier_7d"]
    : ["any_24h", "any_7d"];
  const result = new Map<string, SpeedEvidence>();
  for (const [key, cell] of cells) {
    for (const scope of order) {
      const values = cell[scope];
      if (values.length >= minSamples) {
        result.set(key, { p50Ms: Math.round(median(values)), samples: values.length, scope });
        break;
      }
    }
  }
  return result;
}

/** Top-anchored quality normalisation (see the module comment). */
export function normalizeQuality(score: number, poolBest: number, span = QUALITY_SPAN): number {
  if (!Number.isFinite(score) || !Number.isFinite(poolBest) || span <= 0) return 0;
  return Math.max(0, Math.min(1, (score - (poolBest - span)) / span));
}

/**
 * Log-scale speed normalisation inside the pool: fastest measured p50 1, slowest 0. Unknown speed
 * (null) gets the median of the measured values; with fewer than two distinct measured values
 * every candidate gets 0.5 (nothing to compare).
 */
export function normalizeSpeeds(p50s: Array<number | null>): number[] {
  const known = p50s.filter((v): v is number => typeof v === "number" && v > 0);
  if (known.length === 0) return p50s.map(() => 0.5);
  const logs = known.map((v) => Math.log(v));
  const lo = Math.min(...logs);
  const hi = Math.max(...logs);
  if (hi - lo < 1e-9) return p50s.map(() => 0.5);
  const norm = (v: number) => (hi - Math.log(v)) / (hi - lo);
  const neutral = median(known.map(norm));
  return p50s.map((v) => (typeof v === "number" && v > 0 ? norm(v) : neutral));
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

export interface TieredSettings {
  enabled: boolean;
  simpleQualityFloor: number;
  explorationShare: number;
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

export function tieredSettings(env: NodeJS.ProcessEnv = process.env): TieredSettings {
  const raw = String(env[FLAG_TIERED_WEIGHTS] ?? "")
    .trim()
    .toLowerCase();
  return {
    enabled: raw === "1" || raw === "true" || raw === "yes" || raw === "on",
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
  };
}

/** What the decision record and the response headers carry for one ranked candidate. */
export interface TieredFactors {
  tier: TaskTier;
  weights: { quality: number; speed: number };
  qualityNorm: number;
  speedNorm: number;
  /** p50 of measured successful latency, or null when the model has no speed evidence. */
  expectedMs: number | null;
  speedSamples: number;
  speedScope: SpeedScope | null;
  /** Simple tier only. */
  qualityFloor?: number;
  belowFloor?: boolean;
  /** Simple tier only: the MEDIUM-weight score that orders the fallback tail. */
  escalationScore?: number;
  /** Set on the winner when this request was an exploration. */
  exploration?: {
    share: number;
    bucket: number;
    key: "request" | "conversation";
    unmeasuredEligible: number;
    displaced: string;
  };
}
