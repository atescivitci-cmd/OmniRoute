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
  computeSpeedEvidence,
  explorationBucket,
  normalizeQuality,
  normalizeSpeeds,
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
/** n successful rows of one class at about `latencyMs`, 30 to 30+n minutes ago. */
function speed(pair: Pair, latencyMs: number, cls: string, n = 5) {
  for (let i = 0; i < n; i++) insertRow(pair, { latencyMs, cls, minutesAgo: 30 + i });
}
const clearRows = () => getDbInstance().prepare("DELETE FROM usage_history").run();

async function assembleAndRank(
  pairs: Pair[],
  body: Record<string, unknown>,
  extra: { tiered?: TieredSettings; explorationKey?: string } = {}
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

test("speed normalisation is log scale, fastest 1, slowest 0, unknown = median of the measured", () => {
  const [fast, mid, slow, unknown] = normalizeSpeeds([1000, 4000, 16000, null]);
  assert.equal(fast, 1);
  assert.equal(slow, 0);
  assert.ok(Math.abs(mid - 0.5) < 1e-9, "4 s is half way between 1 s and 16 s on a log scale");
  assert.ok(Math.abs(unknown - 0.5) < 1e-9, "unknown is neither rewarded nor punished");
  assert.deepEqual(normalizeSpeeds([null, null]), [0.5, 0.5]);
  assert.deepEqual(normalizeSpeeds([2000, 2000, null]), [0.5, 0.5, 0.5]);
});

test("speed evidence: own class 24 h first, then 7 d, then the class tier; failures and canary rows never count", () => {
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * MIN).toISOString();
  const row = (model: string, latencyMs: number, cls: string, minutesAgo: number, extra = {}) => ({
    provider: "p",
    model,
    success: true,
    latencyMs,
    requestClass: cls,
    timestamp: at(minutesAgo),
    ...extra,
  });
  const rows = [
    // a: 3 class rows today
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
    // d: two successes, a failure and a canary probe: not enough
    row("d", 100, "c0s", 5),
    row("d", 100, "c0s", 6),
    row("d", 100, "c0s", 7, { success: false }),
    row("d", 100, "c0s", 8, { source: USAGE_SOURCE_ROUTING_CANARY }),
    // e: unclassified rows are evidence of no class
    row("e", 100, "", 5),
    row("e", 100, "", 6),
    row("e", 100, "", 7),
    // f: older than 7 days
    row("f", 100, "c0s", 8 * 24 * 60),
    row("f", 100, "c0s", 8 * 24 * 60 + 1),
    row("f", 100, "c0s", 8 * 24 * 60 + 2),
  ].map((r) => ({ ...r, requestClass: r.requestClass || null }));
  const ev = computeSpeedEvidence(rows, { requestClass: "c0s", now, excludeRoutingCanary: true });
  assert.deepEqual(ev.get("p/a"), { p50Ms: 2000, samples: 3, scope: "class_24h" });
  assert.deepEqual(ev.get("p/b"), { p50Ms: 5000, samples: 3, scope: "class_7d" });
  assert.deepEqual(ev.get("p/c"), { p50Ms: 800, samples: 3, scope: "tier_24h" });
  assert.equal(ev.has("p/d"), false);
  assert.equal(ev.has("p/e"), false);
  assert.equal(ev.has("p/f"), false);
  // With the canary rows counted, d has three successes.
  const withCanary = computeSpeedEvidence(rows, { requestClass: "c0s", now });
  assert.equal(withCanary.get("p/d")?.samples, 3);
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
    simpleQualityFloor: DEFAULT_SIMPLE_QUALITY_FLOOR,
    explorationShare: DEFAULT_EXPLORATION_SHARE,
  });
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
  assert.equal(t.expectedMs, 1200);
  assert.equal(t.speedScope, "class_24h");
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
    speed(HAIKU, 2_500, cls);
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
  assert.equal(g.speedNorm, 0.5, "median of the measured pool");
  assert.equal(factorsOf(d, OPUS).tiered!.speedNorm, 1);
  assert.equal(factorsOf(d, FLASH).tiered!.speedNorm, 0);
  setFlags({});
});

test("exploration: a simple request whose draw falls in the share goes to an unmeasured model that clears the floor", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" });
  speed(HAIKU, 1_000, "c0s");
  speed(OPUS, 9_000, "c0s");
  // GROQ (0.837, clears 0.83) unmeasured; GEMMA (0.776) unmeasured but below the floor.
  const pool = [HAIKU, OPUS, GROQ, GEMMA];
  const always = await assembleAndRank(pool, SIMPLE, {
    tiered: { ...NO_EXPLORE, explorationShare: 1 },
    explorationKey: "req-a",
  });
  assert.equal(order(always)[0], id(GROQ));
  const ex = factorsOf(always, GROQ).tiered!.exploration!;
  assert.equal(ex.key, "request");
  assert.equal(ex.unmeasuredEligible, 1, "the below-floor model is never explored");
  assert.equal(ex.displaced, id(HAIKU));
  const never = await assembleAndRank(pool, SIMPLE, {
    tiered: NO_EXPLORE,
    explorationKey: "req-a",
  });
  assert.equal(order(never)[0], id(HAIKU));
  // Default share over 100 simple requests: deterministic, about 5.
  let explored = 0;
  for (let i = 0; i < 100; i++) {
    const key = `simple-${i}`;
    const d = await assembleAndRank(pool, SIMPLE, {
      tiered: { ...NO_EXPLORE, explorationShare: 0.05 },
      explorationKey: key,
    });
    const hit = explorationBucket(key) < 0.05;
    assert.equal(order(d)[0] === id(GROQ), hit, key);
    if (hit) explored++;
  }
  assert.ok(explored >= 1 && explored <= 12, `explored ${explored} of 100`);
  // Medium and complex never explore.
  const medium = await assembleAndRank(pool, MEDIUM, {
    tiered: { ...NO_EXPLORE, explorationShare: 1 },
    explorationKey: "req-a",
  });
  assert.ok(medium.ranked.every((e) => e.factors.tiered?.exploration === undefined));
  setFlags({});
});

test("escalation: after a simple winner the fallback order is the MEDIUM ranking, floor first", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" });
  // Simple order: HAIKU 0.370, GROQ 0.344, OPUS 0.200. Medium order: OPUS 0.400, GROQ 0.387.
  speed(HAIKU, 1_000, "c0s");
  speed(GROQ, 1_000, "c0s");
  speed(OPUS, 2_000, "c0s");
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
      explorationKey: "any",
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
