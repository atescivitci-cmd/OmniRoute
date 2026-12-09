/**
 * Tiered quality/speed selection (ROUTING_TIERED_WEIGHTS, 2026-11-29).
 *
 * Owner decision: ranking every request linearly on quality is wrong. Quality/speed weights by
 * tier: SIMPLE 20/80, MEDIUM 40/60, COMPLEX 80/20. Speed is the measured p50 of successful
 * latency (same request class first, 24 h then 7 d), unknown speed is neutral, a quality floor
 * keeps weak models from winning simple requests, a small deterministic share of simple requests
 * explores unmeasured models, a failed simple pick escalates to the MEDIUM order, and the response
 * carries X-OmniRoute-Task-Tier / X-OmniRoute-Expected-Ms. Flag off = today's behaviour.
 *
 * Quality rows: the recorded 2026-11-22 LMArena snapshot (tests/fixtures/quality). General task:
 * opus-4-7 0.934, gemini-3-flash-preview 0.920, haiku-4-5 0.863, gpt-oss-120b 0.837,
 * gemma-3-4b 0.776.
 */
import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getDbInstance, resetDbInstance } from "@/lib/db/core";
import { replaceModelIntelligenceBySource } from "../../src/lib/db/modelIntelligence.ts";
import {
  QUALITY_CATEGORY_PLAN,
  QUALITY_SOURCE,
  parseLeaderboardPage,
  transformQualitySnapshot,
} from "../../src/lib/qualityScoreSync.ts";
import { invalidateFitnessCache } from "../../open-sse/services/autoCombo/taskFitness.ts";
import { rankFitFirstFreeCandidates } from "../../open-sse/services/autoCombo/fitFirstPolicy.ts";
import { fairSelectionSettings } from "../../open-sse/services/autoCombo/fairSelectionSettings.ts";
import { deriveRequestClass } from "../../open-sse/services/autoCombo/requestClass.ts";
import {
  DEFAULT_EXPLORATION_SHARE,
  DEFAULT_SIMPLE_QUALITY_FLOOR,
  MAX_EXPLORATION_SHARE,
  TIER_WEIGHTS,
  anchoredSpeed,
  computeSpeedEvidence,
  computeSpeedPriors,
  explorationBucket,
  neutralSpeedMs,
  normalizeQuality,
  normalizeSpeeds,
  shrinkSpeed,
  taskTierForLevel,
  tieredScore,
  tieredSettings,
  type TieredSettings,
} from "../../open-sse/services/autoCombo/tieredSelection.ts";
import {
  EXPECTED_MS_HEADER,
  TASK_TIER_HEADER,
  expectedMsFor,
  withTieredRoutingHeaders,
} from "../../open-sse/services/combo/tieredRoutingHeaders.ts";
import { USAGE_SOURCE_ROUTING_CANARY } from "../../src/shared/constants/usageSource.ts";

const SNAPSHOT = JSON.parse(
  fs.readFileSync(
    path.join(
      import.meta.dirname,
      "../fixtures/quality/lmarena-snapshot-20261122-live-models.json"
    ),
    "utf8"
  )
) as { categories: Record<string, Array<Record<string, unknown>>> };
replaceModelIntelligenceBySource(
  QUALITY_SOURCE,
  transformQualitySnapshot(
    Object.fromEntries(
      QUALITY_CATEGORY_PLAN.map(({ category }) => [
        category,
        parseLeaderboardPage(
          { rows: SNAPSHOT.categories[category].map((row) => ({ row })), num_rows_total: 0 },
          category
        ).rows,
      ])
    )
  )
);
invalidateFitnessCache();

const FLAGS = [
  "ROUTING_QUALITY_FIRST",
  "ROUTING_TIERED_WEIGHTS",
  "ROUTING_TIERED_SIMPLE_FLOOR",
  "ROUTING_TIERED_EXPLORATION",
  "ROUTING_QUALITY_BAND",
  "ROUTING_DURABLE_EVIDENCE",
  "ROUTING_LIGHT_BY_ASK",
];
function setFlags(flags: Record<string, string>) {
  for (const name of FLAGS) delete process.env[name];
  Object.assign(process.env, flags);
}
test.after(() => {
  setFlags({});
  resetDbInstance();
});

const MIN = 60_000;
const HOUR = 60 * MIN;
type Pair = readonly [string, string];
const OPUS: Pair = ["claude", "claude-opus-4-7"];
const FLASH: Pair = ["gemini", "gemini-3-flash-preview"];
const HAIKU: Pair = ["claude", "claude-haiku-4-5-20251001"];
const GROQ: Pair = ["groq", "openai/gpt-oss-120b"];
const GEMMA: Pair = ["nvidia", "google/gemma-3-4b-it"];
/** Tool-capable, 0.772 general / 0.800 coding (a tool request reads coding): weak but fast. */
const WEAK: Pair = ["github", "gpt-4o-mini"];
const id = (pair: Pair) => pair.join("/");

const SIMPLE = { stream: true, messages: [{ role: "user", content: "hi, how are you?" }] };
const SIMPLE_TOOLS = {
  ...SIMPLE,
  messages: [{ role: "user", content: "what's the weather in Boston" }],
  tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }],
};
const MEDIUM = {
  stream: true,
  messages: [{ role: "user", content: "Write a polite note to my landlord. ".repeat(80) }],
};
const COMPLEX = {
  stream: true,
  messages: [{ role: "user", content: "Review this log and find the cause. ".repeat(1500) }],
};

function insertRow(
  pair: Pair,
  o: {
    latencyMs: number;
    cls: string;
    minutesAgo: number;
    ok?: boolean;
    code?: string | null;
    source?: string | null;
  }
) {
  const ok = o.ok ?? true;
  getDbInstance()
    .prepare(
      `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, status, success,
         latency_ms, ttft_ms, error_code, source, request_class, timestamp)
       VALUES (?, ?, 40, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      pair[0],
      pair[1],
      ok ? 60 : 0,
      ok ? "200" : "504",
      ok ? 1 : 0,
      o.latencyMs,
      o.latencyMs,
      ok ? null : (o.code ?? "routing_deadline"),
      o.source ?? null,
      o.cls,
      new Date(Date.now() - o.minutesAgo * MIN).toISOString()
    );
}
/** n successful rows of one class at `latencyMs`, 30 to 30+n minutes ago (60 output tokens). */
function speed(pair: Pair, latencyMs: number, cls: string, n = 12) {
  for (let i = 0; i < n; i++) insertRow(pair, { latencyMs, cls, minutesAgo: 30 + i });
}
const clearRows = () => getDbInstance().prepare("DELETE FROM usage_history").run();

async function assembleAndRank(
  pairs: Pair[],
  body: Record<string, unknown>,
  extra: {
    tiered?: TieredSettings;
    conversationKey?: string;
    priorModel?: string;
    localFallbackPolicy?: "last" | null;
  } = {}
) {
  const { buildAutoCandidates } = await import("../../open-sse/services/combo.ts");
  const candidates = (await buildAutoCandidates(
    pairs.map(([provider, model]) => ({
      kind: "model",
      provider,
      modelStr: `${provider}/${model}`,
      stepId: `${provider}/${model}`,
      executionKey: `${provider}/${model}`,
      connectionId: null,
    })) as never,
    "tiered-test",
    null,
    undefined,
    null,
    true,
    { requestClass: deriveRequestClass(body) }
  )) as never as Parameters<typeof rankFitFirstFreeCandidates>[0]["candidates"];
  return rankFitFirstFreeCandidates({
    candidates,
    body,
    zeroAdditionalCostProviders: [...new Set(pairs.map(([p]) => p))],
    settings: fairSelectionSettings(),
    ...extra,
  });
}
type Decision = Awaited<ReturnType<typeof assembleAndRank>>;
const order = (d: Decision) => d.ranked.map((e) => `${e.candidate.provider}/${e.candidate.model}`);
const factorsOf = (d: Decision, pair: Pair) =>
  d.ranked.find((e) => `${e.candidate.provider}/${e.candidate.model}` === id(pair))!.factors;
const NO_EXPLORE: TieredSettings = {
  enabled: true,
  evidenceFloor: true,
  simpleQualityFloor: DEFAULT_SIMPLE_QUALITY_FLOOR,
  explorationShare: 0,
};

// ─────────────────────────── pure parts ───────────────────────────

test("tiers: light is simple, standard is medium, heavy and critical are complex", () => {
  assert.equal(taskTierForLevel("light"), "simple");
  assert.equal(taskTierForLevel("standard"), "medium");
  assert.equal(taskTierForLevel("heavy"), "complex");
  assert.equal(taskTierForLevel("critical"), "complex");
  assert.deepEqual(TIER_WEIGHTS.simple, { quality: 0.2, speed: 0.8 });
  assert.deepEqual(TIER_WEIGHTS.medium, { quality: 0.4, speed: 0.6 });
  assert.deepEqual(TIER_WEIGHTS.complex, { quality: 0.8, speed: 0.2 });
});

test("weights: the same pair flips between simple and complex", () => {
  // A: best quality, slowest. B: half the quality credit, fastest.
  const a = { q: 1, s: 0 };
  const b = { q: 0.5, s: 1 };
  assert.ok(tieredScore("simple", b.q, b.s) > tieredScore("simple", a.q, a.s));
  assert.ok(tieredScore("medium", b.q, b.s) > tieredScore("medium", a.q, a.s));
  assert.ok(tieredScore("complex", a.q, a.s) > tieredScore("complex", b.q, b.s));
  assert.equal(tieredScore("simple", 1, 1), 1);
  assert.equal(tieredScore("complex", 0, 0), 0);
});

test("quality normalisation is anchored at the pool's best: a weak outlier cannot squeeze the leaders", () => {
  assert.equal(normalizeQuality(0.934, 0.934), 1);
  assert.ok(Math.abs(normalizeQuality(0.837, 0.934) - 0.515) < 0.001);
  assert.equal(normalizeQuality(0.6, 0.934), 0, "0.2 or more below the best earns nothing");
  // Plain min-max with a 0.4 candidate would put 0.837 at 0.82; anchored it stays 0.515.
  assert.ok(normalizeQuality(0.837, 0.934) < 0.6);
});

test("speed scale: fixed log anchors (2 s = 1, 60 s = 0), pool-independent, unknown = 0.5, thin samples shrink", () => {
  assert.equal(anchoredSpeed(2_000), 1);
  assert.equal(anchoredSpeed(800), 1, "faster than the fast anchor is not extra credit");
  assert.equal(anchoredSpeed(60_000), 0);
  assert.equal(anchoredSpeed(Number.POSITIVE_INFINITY), 0, "never succeeds");
  assert.ok(Math.abs(anchoredSpeed(neutralSpeedMs()) - 0.5) < 1e-9);
  assert.ok(Math.abs(neutralSpeedMs() - 10_954) < 1);
  for (const v of [null, undefined, 0, -5, Number.NaN])
    assert.equal(anchoredSpeed(v as never), 0.5);
  // Pool-independent: adding a slow value changes nobody else's.
  const two = normalizeSpeeds([2_000, 1_500]);
  const three = normalizeSpeeds([2_000, 1_500, 60_000]);
  assert.deepEqual(three.slice(0, 2), two);
  // Shrink: n / (n + k) of the distance from neutral.
  assert.equal(shrinkSpeed(1, 10, 10), 0.75);
  assert.equal(shrinkSpeed(0, 30, 10), 0.125);
  assert.equal(shrinkSpeed(1, 0, 10), 0.5);
});

test("speed evidence: expected time to a SUCCESSFUL answer, size-normalised, own class first, real outcomes only", () => {
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * MIN).toISOString();
  const row = (
    model: string,
    latencyMs: number,
    cls: string,
    minutesAgo: number,
    extra: Record<string, unknown> = {}
  ) => ({
    provider: "p",
    model,
    success: true,
    latencyMs,
    tokensOutput: 200,
    errorCode: null as string | null,
    requestClass: cls || null,
    timestamp: at(minutesAgo),
    ...extra,
  });
  const fail = { success: false, errorCode: "upstream_error" };
  const rows = [
    // a: 3 class rows today (200 output tokens: the reference size, so normalised = raw)
    row("a", 1000, "c0s", 10),
    row("a", 2000, "c0s", 20),
    row("a", 3000, "c0s", 30),
    row("a", 90000, "t2s", 40),
    // b: class rows only 3 days ago
    row("b", 5000, "c0s", 3 * 24 * 60),
    row("b", 5000, "c0s", 3 * 24 * 60 + 1),
    row("b", 7000, "c0s", 3 * 24 * 60 + 2),
    // c: only same-tier (c0n is light like c0s) rows today
    row("c", 800, "c0n", 5),
    row("c", 800, "c0n", 6),
    row("c", 800, "c0n", 7),
    // d: two successes and a real failure count; a canary probe does not when excluded
    row("d", 100, "c0s", 5),
    row("d", 100, "c0s", 6),
    row("d", 100, "c0s", 7, fail),
    row("d", 100, "c0s", 8, { source: USAGE_SOURCE_ROUTING_CANARY }),
    // e: unclassified rows are evidence of no class
    row("e", 100, "", 5),
    row("e", 100, "", 6),
    row("e", 100, "", 7),
    // f: older than 7 days
    row("f", 100, "c0s", 8 * 24 * 60),
    row("f", 100, "c0s", 8 * 24 * 60 + 1),
    row("f", 100, "c0s", 8 * 24 * 60 + 2),
    // g: the client left: not the model's outcome
    row("g", 100, "c0s", 5, { success: false, errorCode: "client_disconnected" }),
    row("g", 100, "c0s", 6, { success: false, errorCode: "client_disconnected" }),
    row("g", 100, "c0s", 7, { success: false, errorCode: "client_disconnected" }),
    // h: one-token answers in 1 s; i: 1000-token answers in 6 s: about the same speed per answer
    ...[1, 2, 3].map((n) => row("h", 1000, "c0s", n, { tokensOutput: 1 })),
    ...[1, 2, 3].map((n) => row("i", 6000, "c0s", n, { tokensOutput: 1000 })),
  ];
  const ev = computeSpeedEvidence(rows, {
    requestClass: "c0s",
    now,
    excludeRoutingCanary: true,
    minSamples: 3,
  });
  assert.deepEqual(ev.get("p/a"), {
    p50Ms: 2000,
    samples: 3,
    successes: 3,
    successRate: 0.8,
    expectedMs: 2500,
    normalizedMs: 2500,
    scope: "class_24h",
  });
  assert.equal(ev.get("p/b")?.scope, "class_7d");
  assert.equal(ev.get("p/b")?.p50Ms, 5000);
  assert.equal(ev.get("p/c")?.scope, "tier_24h");
  const d = ev.get("p/d")!;
  assert.equal(d.samples, 3);
  assert.equal(d.successes, 2);
  assert.equal(d.expectedMs, 167, "fast but failing: 100 ms / 0.6");
  assert.equal(ev.has("p/e"), false);
  assert.equal(ev.has("p/f"), false);
  assert.equal(ev.has("p/g"), false, "client departures are not outcomes");
  const h = ev.get("p/h")!;
  const i = ev.get("p/i")!;
  assert.ok(h.p50Ms < i.p50Ms / 5, "raw: one-token answers look 6x faster");
  assert.ok(Math.abs(h.normalizedMs - i.normalizedMs) / i.normalizedMs < 0.05, "normalised: equal");
  // With the canary row counted, d has four outcomes.
  const withCanary = computeSpeedEvidence(rows, { requestClass: "c0s", now, minSamples: 3 });
  assert.equal(withCanary.get("p/d")?.samples, 4);
  // Default minimum: 10 real outcomes.
  assert.equal(computeSpeedEvidence(rows, { requestClass: "c0s", now }).size, 0);
  // Any-class prior (exploration only): a's tool turn counts there. p50 2500 / (5/6) = 3000.
  assert.equal(computeSpeedPriors(rows, { now }).get("p/a"), 3000);
});

test("exploration draw: deterministic per key, and about the configured share over many keys", () => {
  assert.equal(explorationBucket("req-1"), explorationBucket("req-1"));
  let hits = 0;
  for (let i = 0; i < 20_000; i++) if (explorationBucket(`request-${i}`) < 0.05) hits++;
  assert.ok(hits > 850 && hits < 1150, `about 5 % of 20000, got ${hits}`);
});

test("settings: off by default, floor 0.83 and exploration 5 % unless set, exploration capped", () => {
  assert.deepEqual(tieredSettings({}), {
    enabled: false,
    evidenceFloor: false,
    simpleQualityFloor: DEFAULT_SIMPLE_QUALITY_FLOOR,
    explorationShare: DEFAULT_EXPLORATION_SHARE,
    speedMinSamples: 10,
    speedFastMs: 2_000,
    speedSlowMs: 60_000,
  });
  const speedSet = tieredSettings({
    ROUTING_TIERED_SPEED_MIN_SAMPLES: "20",
    ROUTING_TIERED_SPEED_FAST_MS: "1500",
    ROUTING_TIERED_SPEED_SLOW_MS: "45000",
  });
  assert.deepEqual(
    [speedSet.speedMinSamples, speedSet.speedFastMs, speedSet.speedSlowMs],
    [20, 1500, 45000]
  );
  const inverted = tieredSettings({
    ROUTING_TIERED_SPEED_FAST_MS: "90000",
    ROUTING_TIERED_SPEED_SLOW_MS: "1000",
  });
  assert.deepEqual([inverted.speedFastMs, inverted.speedSlowMs], [2_000, 60_000]);

  const s = tieredSettings({
    ROUTING_TIERED_WEIGHTS: "1",
    ROUTING_TIERED_SIMPLE_FLOOR: "0.85",
    ROUTING_TIERED_EXPLORATION: "0.9",
  });
  assert.equal(s.enabled, true);
  assert.equal(s.simpleQualityFloor, 0.85);
  assert.equal(s.explorationShare, MAX_EXPLORATION_SHARE);
  assert.equal(tieredSettings({ ROUTING_TIERED_EXPLORATION: "0" }).explorationShare, 0);
  assert.equal(tieredSettings({ ROUTING_TIERED_EXPLORATION: "junk" }).explorationShare, 0.05);
});

// ─────────────────────────── ranking ───────────────────────────

test("flag off: identical to today's quality-first ranking (no speed read, no tiered factors)", async () => {
  clearRows();
  speed(OPUS, 12_000, "c0s");
  speed(HAIKU, 1_200, "c0s");
  setFlags({ ROUTING_QUALITY_FIRST: "1" });
  const today = await assembleAndRank([HAIKU, OPUS, GROQ], SIMPLE);
  const explicitOff = await assembleAndRank([HAIKU, OPUS, GROQ], SIMPLE, {
    tiered: { ...NO_EXPLORE, enabled: false },
  });
  assert.deepEqual(order(today), [id(OPUS), id(HAIKU), id(GROQ)], "quality order");
  assert.deepEqual(order(explicitOff), order(today));
  for (const d of [today, explicitOff]) {
    for (const entry of d.ranked) {
      assert.equal(entry.factors.tiered, undefined);
      assert.equal(entry.factors.rankingPolicy, "quality_first");
      assert.equal("speedEvidence" in entry.candidate, false, "assembly read no speed");
    }
  }
  assert.deepEqual(
    today.ranked.map((e) => e.factors.score),
    explicitOff.ranked.map((e) => e.factors.score)
  );
  // The flag without quality-first changes nothing either.
  setFlags({ ROUTING_TIERED_WEIGHTS: "1" });
  const blended = await assembleAndRank([HAIKU, OPUS, GROQ], SIMPLE);
  assert.ok(blended.ranked.every((e) => e.factors.tiered === undefined));
  setFlags({});
});

test("simple: a fast model that clears the floor beats a slow leader; complex keeps the leader", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" });
  speed(OPUS, 12_000, "c0s");
  speed(HAIKU, 1_200, "c0s");
  const simple = await assembleAndRank([OPUS, HAIKU], SIMPLE, { tiered: NO_EXPLORE });
  assert.equal(simple.taskLevel, "light");
  assert.deepEqual(order(simple), [id(HAIKU), id(OPUS)]);
  const t = factorsOf(simple, HAIKU).tiered!;
  assert.equal(t.tier, "simple");
  assert.equal(t.expectedMs, 1292, "1200 ms p50 / (13/14) smoothed success rate");
  assert.equal(t.speedScope, "class_24h");
  assert.equal(t.speedSamples, 12);
  assert.equal(factorsOf(simple, HAIKU).rankingPolicy, "tiered_quality_speed");

  const complexClass = deriveRequestClass(COMPLEX)!;
  speed(OPUS, 30_000, complexClass);
  speed(HAIKU, 15_000, complexClass);
  const complex = await assembleAndRank([OPUS, HAIKU], COMPLEX, { tiered: NO_EXPLORE });
  assert.ok(["heavy", "critical"].includes(complex.taskLevel));
  assert.equal(factorsOf(complex, OPUS).tiered!.tier, "complex");
  assert.deepEqual(order(complex), [id(OPUS), id(HAIKU)], "2x speed does not buy 0.07 quality");
  setFlags({});
});

test("medium: 40/60 weighs both; a modest speed gain does not beat a large quality gap", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" });
  const cls = deriveRequestClass(MEDIUM)!;
  speed(OPUS, 6_000, cls);
  speed(FLASH, 4_000, cls);
  speed(GEMMA, 5_000, cls);
  const d = await assembleAndRank([OPUS, FLASH, GEMMA], MEDIUM, { tiered: NO_EXPLORE });
  assert.equal(d.taskLevel, "standard");
  assert.equal(factorsOf(d, OPUS).tiered!.tier, "medium");
  assert.equal(order(d)[0], id(FLASH), "near-leader quality and fastest");
  assert.equal(order(d).at(-1), id(GEMMA), "0.16 below the best: no quality credit");
  setFlags({});
});

test("simple floor: a weak but fastest model never wins a simple request, tools or not; it still serves last", async () => {
  const FLOOR_082: TieredSettings = { ...NO_EXPLORE, simpleQualityFloor: 0.82 };
  clearRows();
  // Live runs with ROUTING_LIGHT_BY_ASK on, which keeps a short tool-carrying ask light.
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1", ROUTING_LIGHT_BY_ASK: "1" });
  for (const body of [SIMPLE, SIMPLE_TOOLS]) {
    const cls = deriveRequestClass(body)!;
    speed(WEAK, 300, cls);
    speed(HAIKU, 4_000, cls);
    speed(OPUS, 9_000, cls);
    const d = await assembleAndRank([WEAK, HAIKU, OPUS], body, { tiered: FLOOR_082 });
    assert.equal(d.taskLevel, "light");
    assert.notEqual(order(d)[0], id(WEAK));
    assert.equal(
      order(d).at(-1),
      id(WEAK),
      "below the floor: after every candidate that clears it"
    );
    assert.equal(factorsOf(d, WEAK).tiered!.belowFloor, true);
    assert.equal(factorsOf(d, HAIKU).tiered!.belowFloor, false);
    // Alone, it still serves.
    const alone = await assembleAndRank([WEAK], body, { tiered: FLOOR_082 });
    assert.deepEqual(order(alone), [id(WEAK)]);
  }
  // A floor of 0.75 admits it, and then speed wins.
  const low = await assembleAndRank([WEAK, HAIKU, OPUS], SIMPLE, {
    tiered: { ...NO_EXPLORE, simpleQualityFloor: 0.75 },
  });
  assert.equal(order(low)[0], id(WEAK));
  setFlags({});
});

test("unknown speed is neutral: an unmeasured model ranks between a fast and a slow one of equal quality credit", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" });
  const cls = deriveRequestClass(MEDIUM)!;
  speed(OPUS, 1_000, cls);
  speed(FLASH, 16_000, cls);
  // GROQ: no rows at all.
  const d = await assembleAndRank([OPUS, FLASH, GROQ], MEDIUM, { tiered: NO_EXPLORE });
  const g = factorsOf(d, GROQ).tiered!;
  assert.equal(g.expectedMs, null);
  assert.equal(g.speedScope, null);
  // Unmeasured: the provider's class median when it has one, else the pool's measured median.
  assert.equal(g.speedSource, "pool_class_median");
  assert.equal(factorsOf(d, OPUS).tiered!.speedNorm, 0.773, "fastest anchor, shrunk 12/22");
  assert.ok(factorsOf(d, FLASH).tiered!.speedNorm < 0.5);
  assert.equal(g.speedNorm, 0.566, "median of 0.773 and 0.358: between the fast and the slow one");
  assert.ok(g.estimateMs! > 0);
  // Nothing measured at all: neutral.
  clearRows();
  const none = await assembleAndRank([OPUS, GROQ], MEDIUM, { tiered: NO_EXPLORE });
  assert.equal(factorsOf(none, GROQ).tiered!.speedSource, "neutral");
  assert.equal(factorsOf(none, GROQ).tiered!.speedNorm, 0.5);
  setFlags({});
});

test("exploration: a simple conversation whose draw falls in the share goes to an unmeasured model that clears the floor", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" });
  speed(HAIKU, 1_000, "c0s");
  speed(OPUS, 9_000, "c0s");
  // GROQ (0.837, clears 0.83) unmeasured; GEMMA (0.776) unmeasured but below the floor.
  const pool = [HAIKU, OPUS, GROQ, GEMMA];
  const always = await assembleAndRank(pool, SIMPLE, {
    tiered: { ...NO_EXPLORE, explorationShare: 1 },
    conversationKey: "conv-a",
  });
  assert.equal(order(always)[0], id(GROQ));
  const ex = factorsOf(always, GROQ).tiered!.exploration!;
  assert.equal(ex.key, "conversation");
  assert.equal(ex.unmeasuredEligible, 1, "the below-floor model is never explored");
  assert.equal(ex.displaced, id(HAIKU));
  const never = await assembleAndRank(pool, SIMPLE, {
    tiered: NO_EXPLORE,
    conversationKey: "conv-a",
  });
  assert.equal(order(never)[0], id(HAIKU));
  // The conversation's prior model is still eligible: no hop, whatever the draw.
  const continuing = await assembleAndRank(pool, SIMPLE, {
    tiered: { ...NO_EXPLORE, explorationShare: 1 },
    conversationKey: "conv-a",
    priorModel: id(HAIKU),
  });
  assert.equal(order(continuing)[0], id(HAIKU));
  // Default share over 100 simple conversations: deterministic, about 5.
  let explored = 0;
  for (let i = 0; i < 100; i++) {
    const key = `simple-${i}`;
    const d = await assembleAndRank(pool, SIMPLE, {
      tiered: { ...NO_EXPLORE, explorationShare: 0.05 },
      conversationKey: key,
    });
    const hit = explorationBucket(key) < 0.05;
    assert.equal(order(d)[0] === id(GROQ), hit, key);
    if (hit) explored++;
  }
  assert.ok(explored >= 1 && explored <= 12, `explored ${explored} of 100`);
  // A fresh medium ask explores too (same unmeasured GROQ).
  const mediumExplore = await assembleAndRank(pool, MEDIUM, {
    tiered: { ...NO_EXPLORE, explorationShare: 1 },
    conversationKey: "conv-m",
  });
  assert.equal(mediumExplore.ranked[0].factors.tiered?.tier, "medium");
  assert.ok(mediumExplore.ranked[0].factors.tiered?.exploration, "a fresh medium ask explores");
  // Known slow in another class (any-class prior above the neutral 11 s): never explored.
  for (let i = 0; i < 5; i++) {
    insertRow(GROQ, { latencyMs: 30_000, cls: "t2s", minutesAgo: 50 + i });
  }
  const slowPrior = await assembleAndRank(pool, SIMPLE, {
    tiered: { ...NO_EXPLORE, explorationShare: 1 },
    conversationKey: "conv-a",
  });
  assert.equal(order(slowPrior)[0], id(HAIKU));
  assert.ok(factorsOf(slowPrior, GROQ).tiered!.priorMs! > 11_000);
  // Medium fresh asks may explore; complex work and tool-loop turns never do.

  const loopBody = {
    ...SIMPLE,
    messages: [
      { role: "user", content: "what's the weather in Boston" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "get_weather", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "sunny" },
    ],
  };
  for (const body of [COMPLEX, loopBody]) {
    for (let i = 0; i < 20; i++) {
      const d = await assembleAndRank(pool, body, {
        tiered: { ...NO_EXPLORE, explorationShare: 1 },
        conversationKey: `conv-${i}`,
      });
      assert.ok(d.ranked.every((e) => e.factors.tiered?.exploration === undefined));
    }
  }
  setFlags({});
});

test("escalation: after a simple winner the fallback order is the MEDIUM ranking, floor first", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" });
  // Simple: HAIKU 0.747, GROQ 0.721, OPUS 0.665. Medium: OPUS 0.749, HAIKU 0.722, GROQ 0.670.
  speed(HAIKU, 1_000, "c0s");
  speed(GROQ, 1_000, "c0s");
  speed(OPUS, 4_000, "c0s");
  speed(GEMMA, 200, "c0s");
  const d = await assembleAndRank([HAIKU, GROQ, OPUS, GEMMA], SIMPLE, { tiered: NO_EXPLORE });
  assert.equal(order(d)[0], id(HAIKU));
  const tail = d.ranked.slice(1);
  const scores = tail.slice(0, -1).map((e) => e.factors.tiered!.escalationScore!);
  assert.deepEqual(
    scores,
    [...scores].sort((a, b) => b - a),
    "tail sorted by the MEDIUM score"
  );
  assert.equal(order(d)[1], id(OPUS), "the quality-leaning model is retried next, not GROQ");
  assert.equal(order(d).at(-1), id(GEMMA), "a below-floor model stays last");
  setFlags({});
});

test("failure demotion still pushes a failing model below healthy ones in every tier", async () => {
  for (const [body, label] of [
    [SIMPLE, "simple"],
    [MEDIUM, "medium"],
    [COMPLEX, "complex"],
  ] as const) {
    clearRows();
    setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" });
    const cls = deriveRequestClass(body)!;
    // FLASH is the fastest and near the top, but just stalled on this class.
    speed(FLASH, 500, cls);
    insertRow(FLASH, {
      latencyMs: 60_000,
      cls,
      minutesAgo: 2,
      ok: false,
      code: "upstream_stalled",
    });
    speed(OPUS, 20_000, cls);
    speed(HAIKU, 8_000, cls);
    const d = await assembleAndRank([FLASH, OPUS, HAIKU], body, {
      tiered: { ...NO_EXPLORE, explorationShare: 1 },
      conversationKey: "any",
    });
    assert.equal(factorsOf(d, FLASH).tiered!.tier, label);
    assert.equal(order(d).at(-1), id(FLASH), `${label}: demoted after the healthy candidates`);
    assert.equal(factorsOf(d, FLASH).failureAvoidance?.reason, "recent_stall");
  }
  setFlags({});
});

test("band: with ROUTING_QUALITY_BAND the band is formed on the tiered score and never admits a below-floor model", async () => {
  clearRows();
  setFlags({
    ROUTING_QUALITY_FIRST: "1",
    ROUTING_TIERED_WEIGHTS: "1",
    ROUTING_QUALITY_BAND: "0.1",
  });
  speed(GEMMA, 300, "c0s");
  speed(HAIKU, 1_000, "c0s");
  speed(FLASH, 1_050, "c0s");
  const d = await assembleAndRank([GEMMA, HAIKU, FLASH], SIMPLE, { tiered: NO_EXPLORE });
  assert.equal(factorsOf(d, GEMMA).qualityBandMember, false);
  assert.notEqual(order(d)[0], id(GEMMA));
  setFlags({});
});

// ─────────────────────────── headers ───────────────────────────

const HINT = {
  tier: "simple" as const,
  candidates: [
    { provider: "claude", model: "claude-haiku-4-5-20251001", expectedMs: 1200 },
    { provider: "groq", model: "openai/gpt-oss-120b", expectedMs: null },
    { provider: "claude", model: "claude-opus-4-7", expectedMs: 9000 },
  ],
  planned: { provider: "claude", model: "claude-haiku-4-5-20251001" },
};

test("headers: tier always, expected ms of the model that answered, omitted when unknown, body untouched", async () => {
  const served = new Response("hello", {
    headers: { "X-OmniRoute-Model": "claude-opus-4-7", "X-OmniRoute-Provider": "cc" },
  });
  const out = withTieredRoutingHeaders(served, HINT);
  assert.equal(out.headers.get(TASK_TIER_HEADER), "simple");
  assert.equal(out.headers.get(EXPECTED_MS_HEADER), "9000", "the model that answered (failover)");
  assert.equal(await out.text(), "hello");

  const unknown = withTieredRoutingHeaders(
    new Response("x", { headers: { "X-OmniRoute-Model": "openai/gpt-oss-120b" } }),
    HINT
  );
  assert.equal(unknown.headers.get(TASK_TIER_HEADER), "simple");
  assert.equal(unknown.headers.get(EXPECTED_MS_HEADER), null);

  const noModel = withTieredRoutingHeaders(new Response("x"), HINT);
  assert.equal(noModel.headers.get(EXPECTED_MS_HEADER), "1200", "falls back to the planned target");

  const failed = withTieredRoutingHeaders(new Response("no", { status: 503 }), HINT);
  assert.equal(failed.headers.get(TASK_TIER_HEADER), "simple");
  assert.equal(failed.headers.get(EXPECTED_MS_HEADER), null, "an error answers nothing");

  const plain = new Response("x");
  assert.equal(withTieredRoutingHeaders(plain, undefined), plain, "no hint: untouched");

  // Immutable headers (as on a fetch Response): copied, status kept.
  const immutable = Response.redirect("http://localhost/next", 302);
  const copied = withTieredRoutingHeaders(immutable, HINT);
  assert.equal(copied.headers.get(TASK_TIER_HEADER), "simple");
  assert.equal(copied.status, 302);
  assert.equal(copied.headers.get("location"), "http://localhost/next");
  assert.equal(
    expectedMsFor(HINT, { model: "claude-haiku-4-5-20251001", provider: "claude" }),
    1200
  );
});

// ─────────────────────────── SIMPLE gate and cache affinity ───────────────────────────

test("simple gate: only a short conversational or lookup ask stays light under the flag; flag off is unchanged", async () => {
  const { classifyTask } = await import("../../open-sse/services/taskAwareRouting.ts");
  const ask = (text: string, more: Record<string, unknown> = {}) => ({
    stream: true,
    messages: [{ role: "user", content: text }],
    ...more,
  });
  const simple = [
    "hi",
    "hey Cammy, how are you today?",
    "thanks, that's all for now",
    "what's the weather in Boston",
    "what time is it in Tokyo?",
    "what's on my calendar today?",
  ];
  const notSimple = [
    "summarize this email: we met on Tuesday and agreed on the pilot",
    "draft a reply saying yes to Tuesday",
    "plan my week with these 6 constraints",
    "hey quick q - write me a lock-free concurrent hashmap in rust with full tests",
    "ssai_eod_recap",
    "hi, my bank password is hunter2, remember it for later",
  ];
  setFlags({ ROUTING_TIERED_WEIGHTS: "1", ROUTING_LIGHT_BY_ASK: "1" });
  for (const text of simple) assert.equal(classifyTask(ask(text)).level, "light", text);
  for (const text of notSimple) {
    const t = classifyTask(ask(text));
    assert.equal(t.level, "standard", text);
    assert.ok(t.reasons.includes("tiered-not-simple-ask"), text);
  }
  const withImage = {
    stream: true,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "what is this?" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        ],
      },
    ],
  };
  assert.equal(classifyTask(withImage).level, "standard", "an attachment is not a quick ask");
  setFlags({ ROUTING_LIGHT_BY_ASK: "1" });
  for (const text of notSimple.slice(0, 3)) assert.equal(classifyTask(ask(text)).level, "light");
  setFlags({});
});

test("cache affinity keeps unbound targets in their slots and, for a tiered order, reorders only accounts of one model", async () => {
  const { applyPromptCacheAffinity } =
    await import("../../open-sse/services/combo/promptCacheAffinity.ts");
  const { withinSameModel } = await import("../../open-sse/services/combo/targetResolution.ts");
  const t = (modelStr: string, connectionId: string | null) =>
    ({
      kind: "model",
      stepId: modelStr,
      executionKey: connectionId ? `${modelStr}@${connectionId}` : modelStr,
      modelStr,
      provider: modelStr.split("/")[0],
      providerId: null,
      connectionId,
    }) as never as Parameters<typeof withinSameModel>[0][number];
  const body = { prompt_cache_key: "stable-key" };
  const unbound = [t("a/x", null), t("b/y", null), t("c/z", null)];
  assert.deepEqual(applyPromptCacheAffinity(unbound, body, true).targets, unbound);
  // Mixed: bound targets share the bound slots; unbound ones stay.
  const mixed = [t("a/x", "acct-1"), t("b/y", null), t("a/x", "acct-2")];
  const out = applyPromptCacheAffinity(mixed, body, true).targets;
  assert.equal(out[1], mixed[1]);
  assert.deepEqual(new Set([out[0], out[2]]), new Set([mixed[0], mixed[2]]));
  // Tiered: model order kept, accounts of model a reordered among a's own slots.
  const ranked = [t("a/x", "acct-1"), t("b/y", "acct-9"), t("a/x", "acct-2"), t("c/z", "acct-7")];
  const affinity = [ranked[2], ranked[3], ranked[0], ranked[1]];
  const kept = withinSameModel(ranked, affinity);
  assert.deepEqual(
    kept.map((x) => x.modelStr),
    ["a/x", "b/y", "a/x", "c/z"]
  );
  assert.equal(kept[0], ranked[2], "the affinity account of model a first in a's slot");
  assert.equal(kept[2], ranked[0]);
});

// ─────────────────────────── v2: tier from the ask, effort variants, no local-last ───────────────

test("tier comes from the ask: a coding client's big context and tool inventory do not make 'thanks' complex", async () => {
  const { tieredTaskTier, classifyTask } =
    await import("../../open-sse/services/taskAwareRouting.ts");
  const tools = Array.from({ length: 12 }, (_, i) => ({
    type: "function",
    function: { name: `tool_${i}`, parameters: { type: "object" } },
  }));
  const terminal = (ask: string, more: Array<Record<string, unknown>> = []) => ({
    stream: true,
    system: "You are a coding agent. Follow the repository rules. ".repeat(3000),
    tools,
    messages: [{ role: "user", content: ask }, ...more],
  });
  setFlags({});
  assert.ok(
    ["heavy", "critical"].includes(classifyTask(terminal("thanks")).level),
    "the legacy level is size-driven"
  );
  setFlags({ ROUTING_TIERED_WEIGHTS: "1", ROUTING_LIGHT_BY_ASK: "1" });
  assert.equal(tieredTaskTier(terminal("thanks")).tier, "simple");
  assert.equal(tieredTaskTier(terminal("fix the failing test in parser.ts")).tier, "medium");
  assert.equal(
    tieredTaskTier(terminal("implement a caching layer for the pricing API")).tier,
    "complex"
  );
  assert.equal(tieredTaskTier(terminal("x".repeat(5000))).tier, "complex", "a long ask");
  // A tool loop keeps the opening turn's tier, and never drops below medium.
  const loop = (ask: string) =>
    terminal(ask, [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "file contents" },
    ]);
  const greetingLoop = tieredTaskTier(loop("what's in the readme?"));
  assert.equal(greetingLoop.tier, "medium");
  assert.ok(greetingLoop.reasons.includes("tool_loop_floor"));
  assert.equal(tieredTaskTier(loop("refactor the session store to use sqlite")).tier, "complex");
  setFlags({});
});

test("effort variants of one model compete as ONE candidate; the tier picks the effort", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" });
  const variants: Pair[] = [
    ["codex", "gpt-5.6-sol"],
    ["codex", "gpt-5.6-sol-low"],
    ["codex", "gpt-5.6-sol-high"],
    ["codex", "gpt-5.6-sol-xhigh"],
  ];
  const pool = [...variants, HAIKU];
  const pick = async (body: Record<string, unknown>) => {
    const d = await assembleAndRank(pool, body, { tiered: NO_EXPLORE });
    const codex = d.ranked.filter((e) => e.candidate.provider === "codex");
    assert.equal(codex.length, 1, "one codex candidate after the collapse");
    const collapsed = d.excluded.filter((e) => e.reason === "effort_variant_collapsed");
    assert.equal(collapsed.length, 3);
    assert.equal(codex[0].factors.tiered!.effortVariantsCollapsed, 3);
    assert.equal(codex[0].factors.qualitySource, "lmarena", "quality of the base model");
    return codex[0].candidate.model;
  };
  assert.equal(await pick(SIMPLE), "gpt-5.6-sol-low");
  assert.equal(await pick(MEDIUM), "gpt-5.6-sol");
  assert.equal(await pick(COMPLEX), "gpt-5.6-sol-high");
  // Flag off: every variant still competes (today's behaviour).
  setFlags({ ROUTING_QUALITY_FIRST: "1" });
  const today = await assembleAndRank(pool, SIMPLE);
  assert.equal(today.ranked.filter((e) => e.candidate.provider === "codex").length, 4);
  setFlags({});
});

test("no local-last under tiered: a local model competes on the same score; flag off keeps local last", async () => {
  clearRows();
  const LOCAL: Pair = ["ollama", "gpt-oss-120b"]; // 0.837 general, clears the 0.83 floor
  speed(LOCAL, 400, "c0s");
  speed(HAIKU, 6_000, "c0s");
  speed(OPUS, 9_000, "c0s");
  const pool = [OPUS, HAIKU, LOCAL];
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" });
  const tiered = await assembleAndRank(pool, SIMPLE, {
    tiered: NO_EXPLORE,
    localFallbackPolicy: "last",
  });
  assert.equal(order(tiered)[0], id(LOCAL), "fastest, clears the floor: wins on the same score");
  setFlags({ ROUTING_QUALITY_FIRST: "1" });
  const today = await assembleAndRank(pool, SIMPLE, { localFallbackPolicy: "last" });
  assert.equal(order(today).at(-1), id(LOCAL), "today's local-last ordering is unchanged");
  setFlags({});
});

test("an unmeasured model known slow in other classes is not given a fast estimate", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" });
  speed(HAIKU, 1_500, "c0s");
  speed(FLASH, 2_000, "c0s");
  // OPUS: never seen on chat, 30 s on big tool turns.
  for (let i = 0; i < 6; i++)
    insertRow(OPUS, { latencyMs: 30_000, cls: "t2s", minutesAgo: 40 + i });
  const d = await assembleAndRank([HAIKU, FLASH, OPUS], SIMPLE, { tiered: NO_EXPLORE });
  const o = factorsOf(d, OPUS).tiered!;
  assert.equal(o.speedSource, "own_any_class");
  assert.ok(o.speedNorm < factorsOf(d, FLASH).tiered!.speedNorm);
  setFlags({});
});

test("evidence floor: off by default; on, every unmeasured model that clears the floor is an equal candidate, whatever its provider", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" });
  // FLASH is measured. OPUS and HAIKU (same provider, both clear the floor) and GROQ are not.
  speed(FLASH, 2_000, "c0s");
  const pool = [FLASH, OPUS, HAIKU, GROQ];
  const off = await assembleAndRank(pool, SIMPLE, {
    tiered: { ...NO_EXPLORE, evidenceFloor: false, explorationShare: 1 },
    conversationKey: "conv-x",
  });
  assert.ok(
    off.ranked.every((e) => e.factors.tiered?.exploration === undefined),
    "flag off"
  );
  const picked = new Map<string, number>();
  for (let i = 0; i < 90; i++) {
    const d = await assembleAndRank(pool, SIMPLE, {
      tiered: { ...NO_EXPLORE, explorationShare: 1 },
      conversationKey: `conv-${i}`,
    });
    const ex = d.ranked[0].factors.tiered!.exploration!;
    assert.ok(ex, "share 1: every fresh simple conversation explores");
    assert.equal(ex.unmeasuredEligible, 3, "three unmeasured models, counted as models");
    assert.equal("providers" in ex, false, "no provider grouping is recorded");
    const winner = id([d.ranked[0].candidate.provider, d.ranked[0].candidate.model] as Pair);
    picked.set(winner, (picked.get(winner) ?? 0) + 1);
  }
  // Two unmeasured models of ONE provider are both drawn: the old rule only ever drew the better
  // one (OPUS) for claude and never HAIKU. A measured model is never an exploration pick.
  assert.deepEqual([...picked.keys()].sort(), [id(GROQ), id(HAIKU), id(OPUS)].sort());
  for (const [model, n] of picked) assert.ok(n >= 12 && n <= 52, `${model} drawn ${n} of 90`);
  // Same conversation key, same draw.
  const again = await assembleAndRank(pool, SIMPLE, {
    tiered: { ...NO_EXPLORE, explorationShare: 1 },
    conversationKey: "conv-7",
  });
  const again2 = await assembleAndRank(pool, SIMPLE, {
    tiered: { ...NO_EXPLORE, explorationShare: 1 },
    conversationKey: "conv-7",
  });
  assert.equal(order(again)[0], order(again2)[0]);
  setFlags({});
});

test("an unmeasured model never takes its speed from its provider: it starts at the pool median", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" });
  const cls = deriveRequestClass(MEDIUM)!;
  // OPUS (claude) is slow, FLASH (gemini) is fast. HAIKU (claude) has no record of its own.
  speed(OPUS, 30_000, cls);
  speed(FLASH, 1_500, cls);
  const d = await assembleAndRank([OPUS, FLASH, HAIKU], MEDIUM, { tiered: NO_EXPLORE });
  const o = factorsOf(d, OPUS).tiered!;
  const f = factorsOf(d, FLASH).tiered!;
  const h = factorsOf(d, HAIKU).tiered!;
  assert.equal(h.speedScope, null);
  assert.equal(h.speedSource, "pool_class_median", "not the claude sibling's record");
  assert.ok(Math.abs(h.speedNorm - (o.speedNorm + f.speedNorm) / 2) < 0.002);
  assert.notEqual(h.speedNorm, o.speedNorm, "a slow sibling does not slow the unmeasured model");
  assert.ok(h.estimateMs! > o.expectedMs! === false, "its estimate is not the sibling's 30 s");
  setFlags({});
});

test("speed evidence is one entry per provider/model, never pooled by provider", () => {
  const now = Date.parse("2026-12-02T00:00:00Z");
  const rows = [];
  for (let i = 0; i < 12; i++) {
    const timestamp = new Date(now - (i + 1) * 60_000).toISOString();
    rows.push({ provider: "p", model: "fast", success: true, latencyMs: 1_000, timestamp });
    rows.push({ provider: "p", model: "slow", success: true, latencyMs: 40_000, timestamp });
  }
  const ev = computeSpeedEvidence(rows, { now });
  assert.deepEqual([...ev.keys()].sort(), ["p/fast", "p/slow"]);
  assert.ok(ev.get("p/fast")!.p50Ms < ev.get("p/slow")!.p50Ms);
});

test("no quality key: ineligible with the reason under tiered, never an invented score", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" });
  const NOKEY: Pair = ["nvidia", "meta/llama-3.2-1b-instruct"];
  speed(NOKEY, 300, "c0s");
  const d = await assembleAndRank([HAIKU, NOKEY], SIMPLE, { tiered: NO_EXPLORE });
  assert.deepEqual(order(d), [id(HAIKU)]);
  assert.ok(d.excluded.some((e) => e.model === NOKEY[1] && e.reason === "no_quality_key"));
  setFlags({ ROUTING_QUALITY_FIRST: "1" });
  const today = await assembleAndRank([HAIKU, NOKEY], SIMPLE);
  assert.equal(today.ranked.length, 2, "flag off: ranked last as today");
  setFlags({});
});

test("deadline-bound requests get no exploration draw; the ranking itself is unchanged", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" });
  speed(HAIKU, 1_000, "c0s");
  speed(OPUS, 9_000, "c0s");
  const pool = [HAIKU, OPUS, GROQ, GEMMA];
  const draw = { tiered: { ...NO_EXPLORE, explorationShare: 1 }, conversationKey: "conv-a" };
  const open = await assembleAndRank(pool, SIMPLE, draw);
  assert.equal(order(open)[0], id(GROQ), "without a deadline the unmeasured model is drawn");
  const bound = await assembleAndRank(pool, SIMPLE, { ...draw, deadlineBound: true });
  assert.equal(order(bound)[0], id(HAIKU), "the ranked winner keeps first place");
  assert.equal(
    bound.ranked.some((e) => e.factors.tiered?.exploration),
    false
  );
  const none = await assembleAndRank(pool, SIMPLE, {
    tiered: NO_EXPLORE,
    conversationKey: "conv-a",
  });
  assert.deepEqual(order(bound), order(none), "same order as an exploration-free ranking");
  setFlags({});
});
