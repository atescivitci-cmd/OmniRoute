/**
 * Equal-test profile (ROUTING_BENCH_PROFILE, default off).
 *
 * Owner rule (2026-12-27): selection must not be biased, must use nothing provider-specific, must
 * grade by task size (20/80, 40/60, 80/20) and must not depend on historical usage. The tier weights
 * already follow that rule; the speed they weigh did not. It was read from past traffic
 * (tieredSelection.computeSpeedEvidence), and past traffic is what a model gets by being chosen:
 *   - a model with n past answers keeps only n / (n + 10) of its speed credit, so the identical
 *     model at the identical speed loses to itself when one copy has been used more;
 *   - a model that was never used cannot score above the pool's median speed, however fast it is.
 *
 * With this profile every model takes the SAME number of the SAME timed tests, off the user path
 * (scripts/bench-profile.mjs), and the ranking reads speed only from there. What live traffic still
 * decides is AVAILABILITY right now (broken now, recent stall or empty answer, quota). Verdicts over
 * a day of traffic (slow lately, unreliable lately) are history and are not read.
 *
 * Rules per tier, identical for every model (owner, 2026-12-28 and 29):
 *   - tested: took exactly the number of tests the file declares. Same count for everyone, so there
 *     is no sample size to shrink by. Speed = median time / share answered.
 *   - quality (benchQuality): plain average of five public rankings and our own tests, one sixth
 *     each: (5 x public score + share answered correctly) / 6. The file brings the public score
 *     ready made (scripts/model-ranking.mjs): the plain mean over the rankings that list the model.
 *     A file without `rankings` (our tests alone): the share answered correctly, nothing else.
 *   - three groups, in this order, and nobody is dropped, so a request is still served when the
 *     first is empty:
 *       fit       answered at least BENCH_MIN_PASS_SHARE correctly and is on enough rankings
 *                 (benchMinRankings; not asked of a file without `rankings`)
 *       waiting   not tested yet ("untested"), or passed but on too few rankings ("unranked")
 *       unfit     tested and failed
 *   - inside waiting the same formula and weights hold, and what is not known gets a cautious
 *     stand-in: an untested model counts as if it had just passed (BENCH_MIN_PASS_SHARE) and has the
 *     median speed of the tested candidates. A model that no ranking lists goes after those that
 *     are listed; its listed capabilities (capabilityStrength: thinking, tools, context and answer
 *     size), times BENCH_MIN_PASS_SHARE, take the place of the public score.
 *   - an id is matched exactly (after provider aliases) or by an explicit alias. Another effort or
 *     thinking variant is another way to run the model with another speed, so it is untested until
 *     it is tested itself, and never goes before a variant of the same model that passed.
 *
 * These rules hold for every request while the flag is on. Few tested candidates, none, or no usable
 * file only means more waiting ones: the request never goes back to a ranking that reads past
 * traffic or the live leaderboard table. A file that becomes unreadable leaves the last good one in
 * use.
 *
 * Nothing here reads a provider, vendor or client name.
 */
import fs from "node:fs";
import { resolveCanonicalProviderModel } from "../model.ts";
import type { TaskTier } from "./tieredSelection.ts";

export const FLAG_BENCH_PROFILE = "ROUTING_BENCH_PROFILE";
export const ENV_BENCH_PROFILE_FILE = "ROUTING_BENCH_PROFILE_FILE";

export const BENCH_TIERS: readonly TaskTier[] = ["simple", "medium", "complex"];
/**
 * Times that score 1 and 0 per tier. The traffic scale (2 s to 60 s) belongs to a 200-token answer:
 * the medium and complex tests ask for answers of that size or more and keep it. A simple test is a
 * one-line answer, a quarter of that work or less, so its scale is a quarter; on the long scale every
 * model under 2 s scored 1 and the 80 % speed weight could not tell 0.5 s from 1.9 s. Same 30x width
 * in every tier: doubling the time costs the same everywhere.
 */
export const BENCH_SPEED_ANCHORS: Record<TaskTier, { fastMs: number; slowMs: number }> = {
  simple: { fastMs: 500, slowMs: 15_000 },
  medium: { fastMs: 2_000, slowMs: 60_000 },
  complex: { fastMs: 2_000, slowMs: 60_000 },
};
/** Fewest timed tests per tier a profile may declare; fewer is not a measurement. */
export const BENCH_MIN_TESTS = 5;
/** Share of the tier's tests a model must answer correctly to be fit for it. */
export const BENCH_MIN_PASS_SHARE = 0.8;
/** A model needs a place in this many of the five public rankings (owner, 2026-12-29). */
export const BENCH_MIN_RANKINGS = 2;
export const ENV_BENCH_MIN_RANKINGS = "ROUTING_BENCH_MIN_RANKINGS";
/** Each public ranking weighs as much as our own tests. */
const PUBLIC_RANKINGS = 5;
/**
 * An older profile stays in use (it is still equal for everyone) and logs a warning. Rounds are
 * monthly: 31 days and a few to finish one.
 */
export const BENCH_STALE_MS = 35 * 24 * 3_600_000;
export const BENCH_RECHECK_MS = 60_000;
export const MAX_BENCH_FILE_BYTES = 1024 * 1024;
const MAX_MODELS = 5_000;
const MAX_ALIASES = 16;
const MAX_ID_LENGTH = 512;

export interface BenchCell {
  /** Median time of a full answer; 0 when none was given. */
  p50Ms: number;
  /** Tests taken, answered, and answered correctly. */
  n: number;
  ok: number;
  passed: number;
}
/** Plain mean (0 to 100) over the public rankings that list the model, and how many do. */
export interface BenchPublic {
  score: number;
  rankings: number;
}
export type BenchModel = Partial<Record<TaskTier, BenchCell>> & { public?: BenchPublic };
export interface BenchProfile {
  generatedAt: number;
  tests: Record<TaskTier, number>;
  /** The file carries the public rankings, so they count. */
  ranked: boolean;
  models: Map<string, BenchModel>;
  /** The model's tests under this exact id or an explicit alias. Null: not in the file. */
  resolve(provider: string, model: string): BenchModel | null;
}
export type BenchParse = { ok: true; profile: BenchProfile } | { ok: false; reason: string };

/** Best first. "unranked": passed our tests, but is on too few public rankings. */
export const BENCH_GROUPS = ["fit", "unranked", "untested", "unfit"] as const;
export type BenchGroup = (typeof BENCH_GROUPS)[number];
/**
 * One candidate's standing in one tier. `expectedMs` only when tested; untested: 0 of 0 tests.
 * `public` only when the file carries the rankings and at least one lists the model.
 */
export type BenchStanding = { n: number; passed: number; public?: BenchPublic } & (
  | { group: Exclude<BenchGroup, "untested">; expectedMs: number }
  | { group: "untested"; expectedMs: null }
);

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * Canonical lower-case `provider/model`: provider alias resolved the way the ranker does it, and
 * connection, service-tier and context decorations dropped (they do not change which model runs or
 * how). Effort and thinking words are kept. Null when it is not a usable id.
 */
export function benchKey(provider: string, model: string): string | null {
  const id = `${provider}/${model}`.trim();
  if (id.length > MAX_ID_LENGTH || !provider.trim() || !model.trim() || id.endsWith("/"))
    return null;
  let canonical = { provider, model } as { provider?: string | null; model?: string | null };
  try {
    canonical = resolveCanonicalProviderModel(provider, model);
  } catch {
    /* keep the given id */
  }
  return `${canonical.provider || provider}/${canonical.model || model}`
    .toLowerCase()
    .replace(/@[^/@]*$/, "")
    .replace(/__tier_[a-z0-9]{1,16}$/, "")
    .replace(/\[[^[\]/]{0,16}\]$/, "");
}

function fileKey(value: unknown): string | null {
  const id = typeof value === "string" ? value.trim() : "";
  const slash = id.indexOf("/");
  return slash > 0 ? benchKey(id.slice(0, slash), id.slice(slash + 1)) : null;
}

function parseCells(raw: unknown): BenchModel | string {
  if (!isObject(raw)) return "tiers is not an object";
  const cells: BenchModel = {};
  for (const [tier, cell] of Object.entries(raw)) {
    if (!(BENCH_TIERS as readonly string[]).includes(tier)) return `unknown tier "${tier}"`;
    if (!isObject(cell)) return `${tier} is not an object`;
    const { n, ok, passed, p50_ms: p50 } = cell;
    if (!isCount(n) || !isCount(ok) || !isCount(passed) || ok > n || passed > ok)
      return `${tier} counts invalid`;
    if (ok > 0 && !(typeof p50 === "number" && Number.isFinite(p50) && p50 > 0))
      return `${tier}.p50_ms invalid`;
    cells[tier as TaskTier] = { p50Ms: ok > 0 ? (p50 as number) : 0, n, ok, passed };
  }
  return cells;
}

function parsePublic(raw: unknown): BenchPublic | null {
  if (!isObject(raw)) return null;
  const { score, rankings } = raw;
  if (typeof score !== "number" || !(score >= 0 && score <= 100)) return null;
  if (!isCount(rankings) || rankings < 1 || rankings > PUBLIC_RANKINGS) return null;
  return { score, rankings };
}

/** Strict validation of the profile text. One bad entry rejects the file. Never throws. */
export function parseBenchProfile(text: string): BenchParse {
  const bad = (reason: string): BenchParse => ({ ok: false, reason });
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return bad("not valid JSON");
  }
  if (!isObject(data) || data.version !== 1) return bad("version is not 1");
  const generatedAt = Date.parse(String(data.generated ?? ""));
  if (!Number.isFinite(generatedAt)) return bad("generated is not a date");
  if (!isObject(data.tests)) return bad("tests is not an object");
  const tests = {} as Record<TaskTier, number>;
  for (const tier of BENCH_TIERS) {
    const count = data.tests[tier];
    if (!isCount(count) || count < BENCH_MIN_TESTS)
      return bad(`tests.${tier} must be at least ${BENCH_MIN_TESTS}`);
    tests[tier] = count;
  }
  if (data.rankings !== undefined && !isObject(data.rankings))
    return bad("rankings is not an object");
  if (!isObject(data.models)) return bad("models is not an object");
  const entries = Object.entries(data.models);
  if (entries.length === 0) return bad("no models");
  if (entries.length > MAX_MODELS) return bad("too many models");
  const models = new Map<string, BenchModel>();
  const claimed: Array<[string, string]> = [];
  for (const [rawKey, value] of entries) {
    const label = rawKey.slice(0, 80);
    const key = fileKey(rawKey);
    if (!key) return bad(`model key "${label}" is not provider/model`);
    if (models.has(key)) return bad(`"${label}" names a model that is already listed`);
    if (!isObject(value)) return bad(`model "${label}" is not an object`);
    const cells = parseCells(value.tiers);
    if (typeof cells === "string") return bad(`model "${label}": ${cells}`);
    if (value.public !== undefined) {
      const rating = parsePublic(value.public);
      if (!rating) return bad(`model "${label}": public score invalid`);
      cells.public = rating;
    }
    const list = value.aliases ?? [];
    if (!Array.isArray(list) || list.length > MAX_ALIASES)
      return bad(`model "${label}": aliases invalid`);
    for (const raw of list) {
      const alias = fileKey(raw);
      if (!alias) return bad(`model "${label}": aliases invalid`);
      if (alias !== key) claimed.push([alias, key]);
    }
    models.set(key, cells);
  }
  const aliases = new Map<string, string>();
  for (const [alias, key] of claimed) {
    if (models.has(alias) || (aliases.has(alias) && aliases.get(alias) !== key))
      return bad(`alias "${alias.slice(0, 80)}" is ambiguous`);
    aliases.set(alias, key);
  }
  const resolve = (provider: string, model: string): BenchModel | null => {
    const key = benchKey(provider, model);
    return key ? (models.get(key) ?? models.get(aliases.get(key) ?? "") ?? null) : null;
  };
  const ranked = data.rankings !== undefined;
  return { ok: true, profile: { generatedAt, tests, ranked, models, resolve } };
}

/** Whole number from 0 to 5; anything else, or nothing: BENCH_MIN_RANKINGS. */
export function benchMinRankings(env: NodeJS.ProcessEnv = process.env): number {
  const text = String(env[ENV_BENCH_MIN_RANKINGS] ?? "").trim();
  return /^[0-5]$/.test(text) ? Number(text) : BENCH_MIN_RANKINGS;
}

export function benchStanding(
  profile: BenchProfile,
  candidate: { provider: string; model: string },
  tier: TaskTier,
  minRankings = benchMinRankings()
): BenchStanding {
  const model = profile.resolve(candidate.provider, candidate.model);
  const cell = model?.[tier];
  const rating = (profile.ranked && model?.public) || undefined;
  const listed = rating ? { public: rating } : {};
  if (!cell || cell.n !== profile.tests[tier])
    return { group: "untested", expectedMs: null, n: 0, passed: 0, ...listed };
  const passed = cell.passed / cell.n >= BENCH_MIN_PASS_SHARE - 1e-9;
  const onEnough = !profile.ranked || (rating?.rankings ?? 0) >= minRankings;
  return {
    n: cell.n,
    passed: cell.passed,
    group: !passed ? "unfit" : onEnough ? "fit" : "unranked",
    expectedMs: cell.ok === 0 ? Number.POSITIVE_INFINITY : cell.p50Ms / (cell.ok / cell.n),
    ...listed,
  };
}

/**
 * Quality credit in [0, 1], see the rules above. `ranked`: the profile carries the public rankings.
 * `listedStrength`: listed capabilities (0 to 1), used only where a public score or, in a file
 * without rankings, any result is missing.
 */
export function benchQuality(
  standing: BenchStanding,
  listedStrength: number,
  ranked: boolean
): number {
  const tested = standing.group !== "untested";
  const own = tested ? standing.passed / standing.n : BENCH_MIN_PASS_SHARE;
  const listed = BENCH_MIN_PASS_SHARE * Math.max(0, Math.min(1, listedStrength || 0));
  if (!ranked) return tested ? own : listed;
  const rating = standing.public ? standing.public.score / 100 : listed;
  return (PUBLIC_RANKINGS * rating + own) / (PUBLIC_RANKINGS + 1);
}

/** Place of a candidate's group: fit, waiting on a public ranking, waiting on none, unfit. */
export const benchOrder = (standing: BenchStanding | undefined): number => {
  if (!standing || standing.group === "fit") return 0;
  return standing.group === "unfit" ? 3 : standing.public ? 1 : 2;
};

/** Which effort variants of one model may stand for it: one that passed before an untested one. */
export const benchVariantOrder = (standing: BenchStanding): number =>
  BENCH_GROUPS.indexOf(standing.group);

export function benchProfileEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ["1", "true", "yes", "on"].includes(
    String(env[FLAG_BENCH_PROFILE] ?? "")
      .trim()
      .toLowerCase()
  );
}

/** Stands in while there is no usable file: every model is untested. */
export const EMPTY_BENCH_PROFILE: BenchProfile = {
  generatedAt: 0,
  tests: { simple: BENCH_MIN_TESTS, medium: BENCH_MIN_TESTS, complex: BENCH_MIN_TESTS },
  ranked: false,
  models: new Map(),
  resolve: () => null,
};

let cache: { file: string; at: number; state: string; profile: BenchProfile | null } | null = null;

/**
 * The loaded profile, or null when no usable file was ever read. Re-checked at most once a minute.
 * A file that turns missing or invalid while the gateway runs leaves its last good content in use.
 */
export function loadBenchProfile(
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now()
): BenchProfile | null {
  const file = String(env[ENV_BENCH_PROFILE_FILE] ?? "").trim();
  const last = cache?.file === file ? cache : null;
  if (last && now >= last.at && now - last.at < BENCH_RECHECK_MS) return last.profile;
  let state = "unset";
  let fresh: BenchProfile | null = null;
  let problem = `${ENV_BENCH_PROFILE_FILE} is not set`;
  if (file) {
    try {
      const stat = fs.statSync(file);
      state = `${stat.mtimeMs}:${stat.size}`;
      if (state !== last?.state) {
        if (!stat.isFile() || stat.size > MAX_BENCH_FILE_BYTES)
          problem = "not a readable small file";
        else {
          const parsed = parseBenchProfile(fs.readFileSync(file, "utf8"));
          if (parsed.ok === true) fresh = parsed.profile;
          else problem = parsed.reason;
        }
      }
    } catch {
      state = "missing";
      problem = "file missing or unreadable";
    }
  }
  if (last && last.state === state) {
    last.at = now;
    return last.profile;
  }
  const profile = fresh ?? last?.profile ?? null;
  if (!fresh)
    console.warn(
      `[bench-profile] ${problem}; ${profile ? "the last good results stay in use" : "every model counts as untested"}`
    );
  else if (now - fresh.generatedAt > BENCH_STALE_MS)
    console.warn(
      `[bench-profile] the results are more than ${BENCH_STALE_MS / 86_400_000} days old; run them again`
    );
  cache = { file, at: now, state, profile };
  return profile;
}

export function resetBenchProfileForTests(): void {
  cache = null;
}
