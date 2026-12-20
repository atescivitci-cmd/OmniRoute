/**
 * V3 evidence SHADOW mode (ROUTING_V3_EVIDENCE_SHADOW, default off). Observation only.
 *
 * Why: the V3 model profile measures, per model, how often its answers pass a fixed check. Before
 * that evidence is allowed anywhere near the real ranking we want to see, on live decisions, what
 * a small bounded nudge from it WOULD change. This module computes that next to each real tiered
 * selection and writes one JSON line per decision where the pick would differ. It never changes
 * the real pick, headers, latency or errors: the caller wraps it in try/catch, every IO failure is
 * swallowed here, and nothing here is awaited by the request.
 *
 * Fairness (same rules for every model; share is an output, never tuned):
 *   delta(model) = clamp(K * (shrunk_rate(model) - mean_shrunk_rate), -CLAMP, +CLAMP)
 * for models present in the evidence file with banded=true; delta = 0 for every other model (no
 * evidence is never a penalty and never a bonus). shrunk = w*rate + (1-w)*mean_rate with
 * w = n/(n+shrink_ks). Both means are taken over ALL banded models in the file, so a model's
 * delta does not depend on which other models happen to be in a request's pool.
 *
 * Evidence file (env ROUTING_V3_EVIDENCE_FILE):
 *   {"version":1,"source":"...","generated":"...","params":{"k":0.3,"clamp":0.03,"shrink_ks":40},
 *    "models":{"provider/model":{"rate":0.978,"n":45,"banded":true,"ci":[lo,hi],"v3_id":"..."}}}
 * Keys are BASE ids. The hook keys each live candidate by its canonical `provider/model` (provider
 * aliases such as cx/cc resolved by resolveCanonicalProviderModel, the same call tieIdentity() uses),
 * falling back to the raw combo string. A key is matched to an entry in this order: exact
 * lower-cased key, the entry's `v3_id` or one of its optional explicit `aliases` (an array of
 * provider/model strings, validated like v3_id: an alias that is another entry's key or alias, or
 * is repeated, rejects the whole file), then progressively shortened forms of the key: with a
 * trailing `@suffix` removed, then a trailing `__tier_<word>`, then a trailing `[..]` bracket suffix
 * (e.g. `[1m]`), then a trailing `-thinking`, then a trailing effort word (effortVariant, the same
 * rule that collapses effort variants in the ranking). Each step is tried once, in that order, and
 * only at the END of the id, so `__tier_` in the middle of an id is never stripped. No fuzzy or
 * prefix matching exists. Every candidate that resolves to the same entry gets the same delta.
 * Validated strictly; invalid or missing = shadow does nothing, with ONE warning per distinct file
 * state. Loaded at first use; mtime and size are re-checked at most every 60 s (one stat per
 * minute, one read only when either changed). Never read per request.
 *
 * Log (env ROUTING_V3_EVIDENCE_SHADOW_LOG, default <data dir>/v3_evidence_shadow.jsonl): lines
 * are buffered in memory and appended by a short unref'd timer (async, non-blocking). 20 MB cap
 * with a single rollover file (`<log>.1`). Every failure is swallowed and counted.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { effortVariant } from "./tieredSelection.ts";
import { resolveDataDir } from "../../../src/lib/dataPaths.ts";

export const FLAG_V3_EVIDENCE_SHADOW = "ROUTING_V3_EVIDENCE_SHADOW";
export const ENV_V3_EVIDENCE_FILE = "ROUTING_V3_EVIDENCE_FILE";
export const ENV_V3_EVIDENCE_SHADOW_LOG = "ROUTING_V3_EVIDENCE_SHADOW_LOG";

export const DEFAULT_V3_K = 0.3;
export const DEFAULT_V3_CLAMP = 0.03;
export const DEFAULT_V3_SHRINK_KS = 40;
/** Hard ceilings: a typo in the file cannot turn the shadow nudge into something large. */
export const MAX_V3_K = 1;
export const MAX_V3_CLAMP = 0.1;
export const MAX_V3_SHRINK_KS = 10_000;
export const MAX_V3_MODELS = 5_000;
export const MAX_V3_ALIASES_PER_MODEL = 16;
/** Live ids longer than this never match (and never cost regex time); real model ids are far shorter. */
export const MAX_RESOLVE_ID_LENGTH = 512;
export const MAX_EVIDENCE_FILE_BYTES = 1024 * 1024;
/** After this many decisions with evidence loaded, log once which file keys matched no candidate. */
export const UNMATCHED_REPORT_AFTER_DECISIONS = 200;
export const EVIDENCE_RECHECK_MS = 60_000;
export const LOG_CAP_BYTES = 20 * 1024 * 1024;
export const LOG_FLUSH_MS = 2_000;
export const LOG_BUFFER_MAX_LINES = 1_000;
export const COUNTER_LINE_EVERY_MS = 5 * 60_000;
const MAX_CANDIDATE_KEYS_LOGGED = 20;

export interface V3Params {
  k: number;
  clamp: number;
  shrinkKs: number;
}

export interface V3ModelEvidence {
  rate: number;
  n: number;
  banded: boolean;
  ci?: [number, number];
  /** Optional alias (lower-cased): the id V3 measured, when it differs from the base key. */
  v3Id?: string;
  /** Optional extra aliases (lower-cased provider/model ids) that map to this entry. */
  aliases?: string[];
}

export interface V3Evidence {
  version: 1;
  source: string | null;
  generated: string | null;
  params: V3Params;
  models: Map<string, V3ModelEvidence>;
}

export type V3Parse = { ok: true; evidence: V3Evidence } | { ok: false; reason: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** Flag read: the only work flag-off adds to the hot path (one env read). */
export function v3ShadowEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[FLAG_V3_EVIDENCE_SHADOW];
  if (!raw) return false;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

function parseParams(raw: unknown): V3Params | string {
  const params: V3Params = {
    k: DEFAULT_V3_K,
    clamp: DEFAULT_V3_CLAMP,
    shrinkKs: DEFAULT_V3_SHRINK_KS,
  };
  if (raw === undefined) return params;
  if (!isObject(raw)) return "params is not an object";
  if (raw.k !== undefined) {
    if (!isFiniteNumber(raw.k) || raw.k < 0 || raw.k > MAX_V3_K) return "params.k out of range";
    params.k = raw.k;
  }
  if (raw.clamp !== undefined) {
    if (!isFiniteNumber(raw.clamp) || raw.clamp < 0 || raw.clamp > MAX_V3_CLAMP)
      return "params.clamp out of range";
    params.clamp = raw.clamp;
  }
  if (raw.shrink_ks !== undefined) {
    if (!isFiniteNumber(raw.shrink_ks) || raw.shrink_ks < 0 || raw.shrink_ks > MAX_V3_SHRINK_KS)
      return "params.shrink_ks out of range";
    params.shrinkKs = raw.shrink_ks;
  }
  return params;
}

/** Strict validation of the evidence file text. Never throws. */
export function parseEvidenceFile(text: string): V3Parse {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, reason: "not valid JSON" };
  }
  if (!isObject(data)) return { ok: false, reason: "top level is not an object" };
  if (data.version !== 1) return { ok: false, reason: "version is not 1" };
  const params = parseParams(data.params);
  if (typeof params === "string") return { ok: false, reason: params };
  if (!isObject(data.models)) return { ok: false, reason: "models is not an object" };
  const entries = Object.entries(data.models);
  if (entries.length > MAX_V3_MODELS) return { ok: false, reason: "too many models" };
  const models = new Map<string, V3ModelEvidence>();
  for (const [rawKey, value] of entries) {
    const key = rawKey.trim().toLowerCase();
    if (!key.includes("/") || key.startsWith("/") || key.endsWith("/"))
      return { ok: false, reason: `model key "${rawKey.slice(0, 80)}" is not provider/model` };
    if (models.has(key)) return { ok: false, reason: `duplicate model key "${key.slice(0, 80)}"` };
    if (!isObject(value)) return { ok: false, reason: `model "${key.slice(0, 80)}" not an object` };
    const { rate, n, banded, ci } = value;
    const rawAlias = value.v3_id;
    if (rawAlias !== undefined && (typeof rawAlias !== "string" || !rawAlias.includes("/")))
      return { ok: false, reason: `model "${key.slice(0, 80)}" v3_id invalid` };
    const rawAliases = value.aliases;
    let extraAliases: string[] | undefined;
    if (rawAliases !== undefined) {
      if (!Array.isArray(rawAliases) || rawAliases.length > MAX_V3_ALIASES_PER_MODEL)
        return { ok: false, reason: `model "${key.slice(0, 80)}" aliases invalid` };
      extraAliases = [];
      for (const alias of rawAliases) {
        const normalized = typeof alias === "string" ? alias.trim().toLowerCase() : "";
        if (
          !normalized ||
          normalized.length > MAX_RESOLVE_ID_LENGTH ||
          !normalized.includes("/") ||
          normalized.startsWith("/") ||
          normalized.endsWith("/")
        )
          return { ok: false, reason: `model "${key.slice(0, 80)}" aliases invalid` };
        extraAliases.push(normalized);
      }
    }
    if (!isFiniteNumber(rate) || rate < 0 || rate > 1)
      return { ok: false, reason: `model "${key.slice(0, 80)}" rate not in [0,1]` };
    if (!isFiniteNumber(n) || n < 0 || !Number.isInteger(n))
      return { ok: false, reason: `model "${key.slice(0, 80)}" n not a non-negative integer` };
    if (typeof banded !== "boolean")
      return { ok: false, reason: `model "${key.slice(0, 80)}" banded not boolean` };
    let interval: [number, number] | undefined;
    if (ci !== undefined) {
      if (
        !Array.isArray(ci) ||
        ci.length !== 2 ||
        !isFiniteNumber(ci[0]) ||
        !isFiniteNumber(ci[1]) ||
        ci[0] > ci[1] ||
        ci[0] < 0 ||
        ci[1] > 1
      )
        return { ok: false, reason: `model "${key.slice(0, 80)}" ci invalid` };
      interval = [ci[0], ci[1]];
    }
    models.set(key, {
      rate,
      n,
      banded,
      ...(interval && { ci: interval }),
      ...(typeof rawAlias === "string" && { v3Id: rawAlias.trim().toLowerCase() }),
      ...(extraAliases && extraAliases.length > 0 && { aliases: extraAliases }),
    });
  }
  // An alias (v3_id or aliases[]) must be unambiguous: not another entry's key and not claimed twice.
  // An alias equal to its own entry's key is a harmless no-op and is skipped.
  const aliasOwner = new Map<string, string>();
  for (const [key, value] of models) {
    for (const alias of [value.v3Id, ...(value.aliases ?? [])]) {
      if (!alias || alias === key) continue;
      if (models.has(alias) || aliasOwner.has(alias))
        return { ok: false, reason: `alias "${alias.slice(0, 80)}" is ambiguous` };
      aliasOwner.set(alias, key);
    }
  }
  const str = (value: unknown) => (typeof value === "string" ? value.slice(0, 200) : null);
  return {
    ok: true,
    evidence: {
      version: 1,
      source: str(data.source),
      generated: str(data.generated),
      params,
      models,
    },
  };
}

/** shrunk = w*rate + (1-w)*meanRate, w = n/(n+ks). Pure. */
export function shrunkRate(rate: number, n: number, meanRate: number, shrinkKs: number): number {
  if (!isFiniteNumber(rate) || !isFiniteNumber(meanRate)) return meanRate;
  const count = isFiniteNumber(n) && n > 0 ? n : 0;
  const denom = count + Math.max(0, shrinkKs);
  const w = denom > 0 ? count / denom : 0;
  return w * rate + (1 - w) * meanRate;
}

/** clamp(K * (shrunk - mean), -CLAMP, +CLAMP). Pure. */
export function nudgeDelta(shrunk: number, meanShrunk: number, k: number, clamp: number): number {
  const raw = k * (shrunk - meanShrunk);
  if (!Number.isFinite(raw)) return 0;
  const limit = Math.max(0, clamp);
  const delta = Math.max(-limit, Math.min(limit, raw));
  return delta === 0 ? 0 : delta; // never -0
}

export type MatchVia = "exact" | "v3_id" | "alias" | "base";

export interface V3Resolution {
  /** The evidence file key this candidate resolved to. */
  fileKey: string;
  via: MatchVia;
  /** 0 for banded=false entries and for entries whose clamped delta is exactly 0. */
  delta: number;
}

export interface V3DeltaTable {
  /** Delta per FILE key (base id) for every banded model whose delta is not 0. */
  deltas: Map<string, number>;
  meanRate: number | null;
  meanShrunk: number | null;
  banded: number;
  /** Every key in the file, scored or not. */
  fileKeys: string[];
  /** Every key whose entry has banded=true, whether or not its delta is exactly 0. */
  bandedKeys: string[];
  /**
   * Match a live candidate id to a file entry: exact, then v3_id / aliases, then progressively
   * shortened forms (see the header). Never throws; anything that is not a short string is null.
   */
  resolve(candidateKey: string): V3Resolution | null;
}

const MAX_RESOLVE_CACHE = 10_000;
const CONNECTION_SUFFIX = /@[^/@]*$/;
const TIER_SUFFIX = /__tier_[a-z0-9]{1,16}$/;
const BRACKET_SUFFIX = /\[[^[\]/]{0,16}\]$/;
const THINKING_SUFFIX = /-thinking$/;

/**
 * The id with its trailing decorations removed one kind at a time, each tried once and only at the
 * end of the id, most specific form first: the id itself, then without `@connection`, without
 * `__tier_<word>`, without `[..]`, without `-thinking`, without the effort word. Pure; the input is
 * already lower-cased and short (see MAX_RESOLVE_ID_LENGTH).
 */
function shortenedForms(id: string): string[] {
  const forms = [id];
  let current = id;
  for (const step of [
    (value: string) => value.replace(CONNECTION_SUFFIX, ""),
    (value: string) => value.replace(TIER_SUFFIX, ""),
    (value: string) => value.replace(BRACKET_SUFFIX, ""),
    (value: string) => value.replace(THINKING_SUFFIX, ""),
    (value: string) => effortVariant(value).base.toLowerCase(),
  ]) {
    const next = step(current);
    if (next !== current && next) {
      forms.push(next);
      current = next;
    }
  }
  return forms;
}

/** Per-model deltas for every banded model in the file; every other model is absent (delta 0). */
export function buildDeltaTable(evidence: V3Evidence): V3DeltaTable {
  const banded = [...evidence.models.entries()].filter(([, value]) => value.banded);
  const deltas = new Map<string, number>();
  // v3_id first, then aliases[]; parseEvidenceFile guarantees no alias is claimed twice.
  const aliases = new Map<string, { fileKey: string; via: "v3_id" | "alias" }>();
  for (const [key, value] of evidence.models) {
    if (value.v3Id && value.v3Id !== key) aliases.set(value.v3Id, { fileKey: key, via: "v3_id" });
    for (const alias of value.aliases ?? [])
      if (alias !== key && !aliases.has(alias)) aliases.set(alias, { fileKey: key, via: "alias" });
  }
  const cache = new Map<string, V3Resolution | null>();
  const resolveUncached = (candidateKey: string): { fileKey: string; via: MatchVia } | null => {
    const forms = shortenedForms(candidateKey);
    for (let i = 0; i < forms.length; i++) {
      const form = forms[i];
      if (evidence.models.has(form)) return { fileKey: form, via: i === 0 ? "exact" : "base" };
      const alias = aliases.get(form);
      if (alias) return alias;
    }
    return null;
  };
  const resolve = (candidateKey: string): V3Resolution | null => {
    if (typeof candidateKey !== "string") return null;
    const key = candidateKey.trim().toLowerCase();
    if (!key || key.length > MAX_RESOLVE_ID_LENGTH) return null;
    if (cache.has(key)) return cache.get(key)!;
    const hit = resolveUncached(key);
    const resolution = hit ? { ...hit, delta: deltas.get(hit.fileKey) ?? 0 } : null;
    if (cache.size >= MAX_RESOLVE_CACHE) cache.clear();
    cache.set(key, resolution);
    return resolution;
  };
  const fileKeys = [...evidence.models.keys()];
  const bandedKeys = banded.map(([key]) => key);
  if (!banded.length)
    return { deltas, meanRate: null, meanShrunk: null, banded: 0, fileKeys, bandedKeys, resolve };
  const meanRate = banded.reduce((sum, [, v]) => sum + v.rate, 0) / banded.length;
  const shrunk = banded.map(
    ([key, v]) => [key, shrunkRate(v.rate, v.n, meanRate, evidence.params.shrinkKs)] as const
  );
  const meanShrunk = shrunk.reduce((sum, [, s]) => sum + s, 0) / shrunk.length;
  for (const [key, s] of shrunk) {
    const delta = nudgeDelta(s, meanShrunk, evidence.params.k, evidence.params.clamp);
    if (delta !== 0) deltas.set(key, delta);
  }
  return { deltas, meanRate, meanShrunk, banded: banded.length, fileKeys, bandedKeys, resolve };
}

/** One ranked candidate as the comparator sees it. `group` is the lexicographic prefix. */
export interface ShadowEntry {
  key: string;
  group: readonly number[];
  score: number;
  tieBreaker: string;
}

function compareEntries(
  a: ShadowEntry,
  b: ShadowEntry,
  scoreOf: (entry: ShadowEntry) => number
): number {
  const length = Math.max(a.group.length, b.group.length);
  for (let i = 0; i < length; i++) {
    const diff = (a.group[i] ?? 0) - (b.group[i] ?? 0);
    if (diff) return diff;
  }
  return scoreOf(b) - scoreOf(a) || a.tieBreaker.localeCompare(b.tieBreaker);
}

/** Head of the tiered comparator (group, score desc, tie-break) under `scoreOf`. Pure, O(n). */
export function pickBy(
  entries: readonly ShadowEntry[],
  scoreOf: (entry: ShadowEntry) => number
): ShadowEntry | null {
  let best: ShadowEntry | null = null;
  for (const entry of entries) {
    if (!best || compareEntries(entry, best, scoreOf) < 0) best = entry;
  }
  return best;
}

export interface ShadowComparison {
  actualPick: string;
  baselinePick: string;
  shadowPick: string;
  /** The real head differs from the pure tiered-score head (band, exploration, continuity). */
  realPickOverridden: boolean;
  flipped: boolean;
  scoreGapActual: number;
  scoreGapShadow: number;
  deltasUsed: Record<string, number>;
}

const round6 = (value: number) => Math.round(value * 1e6) / 1e6;

/**
 * Pure comparison. `actualKey` is the real head of the final ranking. The shadow pick is the head
 * of the same tiered comparator after adding each model's delta to its score. A flip is shadow !=
 * baseline: the effect of the nudge alone, whatever later rules did to the real head.
 */
export function compareShadow(
  entries: readonly ShadowEntry[],
  actualKey: string,
  deltas: ReadonlyMap<string, number>
): ShadowComparison | null {
  const deltaOf = (entry: ShadowEntry) => deltas.get(entry.key) ?? 0;
  const baseline = pickBy(entries, (e) => e.score);
  const shadow = pickBy(entries, (e) => e.score + deltaOf(e));
  const actual = entries.find((e) => e.key === actualKey);
  if (!baseline || !shadow || !actual) return null;
  const used: Record<string, number> = {};
  for (const entry of entries) {
    const delta = deltaOf(entry);
    if (delta !== 0) used[entry.key] = round6(delta);
  }
  return {
    actualPick: actual.key,
    baselinePick: baseline.key,
    shadowPick: shadow.key,
    realPickOverridden: baseline.key !== actual.key,
    flipped: shadow.key !== baseline.key,
    scoreGapActual: round6(actual.score - shadow.score),
    scoreGapShadow: round6(shadow.score + deltaOf(shadow) - (actual.score + deltaOf(actual))),
    deltasUsed: used,
  };
}

export interface ShadowCounters {
  decisions: number;
  same: number;
  flips: number;
  overridden: number;
  /** Decisions where at least one candidate had a nonzero delta (the flip-rate denominator). */
  touched: number;
  /** Decisions where NO candidate resolved to any evidence file entry. */
  noMatchDecisions: number;
  noEvidence: number;
  logLinesWritten: number;
  logLinesDropped: number;
  ioErrors: number;
  hookErrors: number;
  evidenceLoads: number;
}

const emptyCounters = (): ShadowCounters => ({
  decisions: 0,
  same: 0,
  flips: 0,
  overridden: 0,
  touched: 0,
  noMatchDecisions: 0,
  noEvidence: 0,
  logLinesWritten: 0,
  logLinesDropped: 0,
  ioErrors: 0,
  hookErrors: 0,
  evidenceLoads: 0,
});

export interface ShadowFs {
  /** `isFile` is optional so test doubles stay valid; fs.statSync always provides it. */
  statSync(file: string): { mtimeMs: number; size: number; isFile?: () => boolean };
  readFileSync(file: string, enc: "utf8"): string;
  promises: {
    appendFile(file: string, data: string): Promise<void>;
    stat(file: string): Promise<{ size: number }>;
    rename(from: string, to: string): Promise<void>;
    mkdir(dir: string, opts: { recursive: true }): Promise<unknown>;
  };
}

export interface ShadowRuntimeDeps {
  fs?: ShadowFs;
  now?: () => number;
  warn?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
  /** Test hook: when false the flush timer is not armed; call `flush()` yourself. */
  autoFlush?: boolean;
}

export interface ShadowInput {
  entries: readonly ShadowEntry[];
  actualKey: string;
  tier: string;
  requestClass: string | null;
  decisionKey: string | null;
}

export interface ShadowRuntime {
  observe(input: ShadowInput): void;
  flush(): Promise<void>;
  counters(): ShadowCounters;
  /** Forget the loaded evidence and the buffer (tests). */
  reset(): void;
}

export function createShadowRuntime(deps: ShadowRuntimeDeps = {}): ShadowRuntime {
  const fsImpl = deps.fs ?? (fs as unknown as ShadowFs);
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  const envOf = () => deps.env ?? process.env;
  const autoFlush = deps.autoFlush !== false;

  let counters = emptyCounters();
  // Evidence cache.
  let evidenceFile: string | null = null;
  let lastCheckAt = Number.NEGATIVE_INFINITY;
  let lastMtime: number | null = null;
  let lastSize: number | null = null;
  let lastFailureKey: string | null = null;
  let table: V3DeltaTable | null = null;
  let evidence: V3Evidence | null = null;
  let evidenceVersionLabel = "";
  // File keys that resolved to at least one live candidate since the last load.
  let seenFileKeys = new Set<string>();
  let decisionsSinceLoad = 0;
  let unmatchedReported = false;
  // Log buffer.
  let buffer: string[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let flushing: Promise<void> | null = null;
  let logSize: number | null = null;
  let lastCounterLineAt = now();
  let lastCounterDecisions = 0;

  const warnOnce = (failureKey: string, message: string) => {
    if (lastFailureKey === failureKey) return;
    lastFailureKey = failureKey;
    try {
      warn(`[v3-evidence-shadow] ${message}; shadow disabled until the file changes`);
    } catch {
      /* a failing logger must not matter */
    }
  };

  const refreshEvidence = () => {
    const env = envOf();
    const file = (env[ENV_V3_EVIDENCE_FILE] ?? "").trim();
    const t = now();
    // A clock step backwards (t < lastCheckAt) counts as due, so the re-check never stalls.
    if (file === evidenceFile && t >= lastCheckAt && t - lastCheckAt < EVIDENCE_RECHECK_MS) return;
    if (file !== evidenceFile) {
      evidenceFile = file;
      lastMtime = null;
      lastSize = null;
      lastFailureKey = null;
      table = null;
      evidence = null;
    }
    lastCheckAt = t;
    if (!file) {
      table = null;
      evidence = null;
      warnOnce("unset", `${ENV_V3_EVIDENCE_FILE} is not set`);
      return;
    }
    let stat: { mtimeMs: number; size: number; isFile?: () => boolean };
    try {
      stat = fsImpl.statSync(file);
      // A FIFO or device reports size 0 and readFileSync would block the request on it. Only a
      // regular file may be read; anything else is treated like a missing file. Regular files
      // behave exactly as before.
      if (typeof stat.isFile === "function" && !stat.isFile())
        throw new Error("not_a_regular_file");
    } catch {
      table = null;
      evidence = null;
      lastMtime = null;
      lastSize = null;
      warnOnce(`missing:${file}`, `evidence file missing or unreadable (${path.basename(file)})`);
      return;
    }
    // Unchanged since the last load attempt (mtime AND size): nothing to do.
    if (stat.mtimeMs === lastMtime && stat.size === lastSize && (table || lastFailureKey)) return;
    lastMtime = stat.mtimeMs;
    lastSize = stat.size;
    lastFailureKey = null;
    if (stat.size > MAX_EVIDENCE_FILE_BYTES) {
      table = null;
      evidence = null;
      warnOnce(`big:${stat.mtimeMs}:${stat.size}`, "evidence file too large");
      return;
    }
    let text: string;
    try {
      text = fsImpl.readFileSync(file, "utf8");
    } catch {
      table = null;
      evidence = null;
      warnOnce(`read:${stat.mtimeMs}:${stat.size}`, "evidence file could not be read");
      return;
    }
    const parsed = parseEvidenceFile(text);
    if (!parsed.ok) {
      table = null;
      evidence = null;
      warnOnce(`invalid:${stat.mtimeMs}:${stat.size}`, `evidence file invalid: ${parsed.reason}`);
      return;
    }
    evidence = parsed.evidence;
    table = buildDeltaTable(parsed.evidence);
    evidenceVersionLabel = `${parsed.evidence.version}:${parsed.evidence.generated ?? ""}`;
    seenFileKeys = new Set();
    decisionsSinceLoad = 0;
    unmatchedReported = false;
    counters.evidenceLoads += 1;
  };

  const armTimer = () => {
    if (!autoFlush || timer) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, LOG_FLUSH_MS);
    if (typeof timer === "object" && timer && "unref" in timer) timer.unref();
  };

  const enqueue = (line: string) => {
    if (buffer.length >= LOG_BUFFER_MAX_LINES) {
      buffer.shift();
      counters.logLinesDropped += 1;
    }
    buffer.push(line);
    armTimer();
  };

  const logPath = () => {
    const configured = (envOf()[ENV_V3_EVIDENCE_SHADOW_LOG] ?? "").trim();
    if (configured) return configured;
    try {
      // The gateway's own data dir (DATA_DIR, else the default); a pure path resolver, no IO.
      return path.join(resolveDataDir(), "v3_evidence_shadow.jsonl");
    } catch {
      return path.join(os.homedir(), ".omniroute", "v3_evidence_shadow.jsonl");
    }
  };

  async function doFlush(): Promise<void> {
    if (!buffer.length) return;
    const lines = buffer;
    buffer = [];
    const file = logPath();
    const chunk = lines.join("\n") + "\n";
    const bytes = Buffer.byteLength(chunk);
    try {
      await fsImpl.promises.mkdir(path.dirname(file), { recursive: true });
      if (logSize === null) {
        try {
          logSize = (await fsImpl.promises.stat(file)).size;
        } catch {
          logSize = 0;
        }
      }
      if (logSize + bytes > LOG_CAP_BYTES) {
        // Single rollover file: the previous `.1` is replaced.
        await fsImpl.promises.rename(file, `${file}.1`);
        logSize = 0;
      }
      await fsImpl.promises.appendFile(file, chunk);
      logSize += bytes;
      counters.logLinesWritten += lines.length;
    } catch {
      counters.ioErrors += 1;
      counters.logLinesDropped += lines.length;
      logSize = null; // re-stat next time
    }
  }

  function flush(): Promise<void> {
    // Serialise flushes so two timers cannot interleave a rollover.
    flushing = (flushing ?? Promise.resolve()).then(doFlush, doFlush);
    return flushing.catch(() => undefined);
  }

  const maybeCounterLine = () => {
    const t = now();
    if (t - lastCounterLineAt < COUNTER_LINE_EVERY_MS) return;
    lastCounterLineAt = t;
    if (counters.decisions === lastCounterDecisions) return;
    lastCounterDecisions = counters.decisions;
    enqueue(JSON.stringify({ type: "counters", ts: new Date(t).toISOString(), ...counters }));
  };

  return {
    observe(input: ShadowInput): void {
      try {
        refreshEvidence();
        if (!table || !evidence) {
          counters.noEvidence += 1;
          return;
        }
        // Resolve every live candidate to an evidence entry (exact, v3_id, effort-stripped base).
        const deltas = new Map<string, number>();
        const via: Record<string, MatchVia> = {};
        let resolved = 0;
        for (const entry of input.entries) {
          const hit = table.resolve(entry.key);
          if (!hit) continue;
          resolved += 1;
          seenFileKeys.add(hit.fileKey);
          if (hit.delta !== 0) {
            deltas.set(entry.key, hit.delta);
            via[entry.key] = hit.via;
          }
        }
        const comparison = compareShadow(input.entries, input.actualKey, deltas);
        if (!comparison) return;
        counters.decisions += 1;
        decisionsSinceLoad += 1;
        if (resolved === 0) counters.noMatchDecisions += 1;
        if (deltas.size > 0) counters.touched += 1;
        if (comparison.realPickOverridden) counters.overridden += 1;
        if (!unmatchedReported && decisionsSinceLoad >= UNMATCHED_REPORT_AFTER_DECISIONS) {
          unmatchedReported = true;
          const missing = table.fileKeys.filter((key) => !seenFileKeys.has(key));
          const bandedKeySet = new Set(table.bandedKeys);
          enqueue(
            JSON.stringify({
              type: "unmatched",
              ts: new Date(now()).toISOString(),
              afterDecisions: decisionsSinceLoad,
              evidenceVersion: evidenceVersionLabel,
              fileKeys: table.fileKeys.length,
              unmatchedFileKeys: missing.slice(0, 200),
              // Banded models with no matching live candidate, whatever their delta (a banded model
              // with delta exactly 0 that went unmatched is still unmatched); the nonzero-delta
              // subset is kept separately for the old view.
              unmatchedBanded: missing.filter((key) => bandedKeySet.has(key)).slice(0, 200),
              unmatchedBandedNonzero: missing.filter((key) => table!.deltas.has(key)).slice(0, 200),
            })
          );
        }
        if (!comparison.flipped) {
          counters.same += 1;
          maybeCounterLine();
          return;
        }
        counters.flips += 1;
        const t = now();
        const keys = input.entries.map((e) => e.key);
        enqueue(
          JSON.stringify({
            type: "flip",
            ts: new Date(t).toISOString(),
            decisionKey: input.decisionKey,
            tier: input.tier,
            requestClass: input.requestClass,
            candidates: keys.length,
            candidateKeys: keys.slice(0, MAX_CANDIDATE_KEYS_LOGGED),
            actualPick: comparison.actualPick,
            baselinePick: comparison.baselinePick,
            shadowPick: comparison.shadowPick,
            realPickOverridden: comparison.realPickOverridden,
            scoreGapActual: comparison.scoreGapActual,
            scoreGapShadow: comparison.scoreGapShadow,
            matched: deltas.size,
            matchedVia: via,
            deltas: comparison.deltasUsed,
            params: {
              k: evidence.params.k,
              clamp: evidence.params.clamp,
              shrink_ks: evidence.params.shrinkKs,
            },
            evidenceVersion: evidenceVersionLabel,
            evidenceSource: evidence.source,
          })
        );
        maybeCounterLine();
      } catch {
        counters.hookErrors += 1;
      }
    },
    flush,
    counters: () => ({ ...counters }),
    reset(): void {
      counters = emptyCounters();
      evidenceFile = null;
      lastCheckAt = Number.NEGATIVE_INFINITY;
      lastMtime = null;
      lastSize = null;
      lastFailureKey = null;
      table = null;
      evidence = null;
      seenFileKeys = new Set();
      decisionsSinceLoad = 0;
      unmatchedReported = false;
      buffer = [];
      logSize = null;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

let sharedRuntime: ShadowRuntime | null = null;

/** The process-wide runtime (created lazily, only after the flag is on). */
export function v3ShadowRuntime(): ShadowRuntime {
  if (!sharedRuntime) sharedRuntime = createShadowRuntime();
  return sharedRuntime;
}

/** Test helper: drop the process-wide runtime. */
export function resetV3ShadowRuntimeForTests(): void {
  sharedRuntime?.reset();
  sharedRuntime = null;
}
