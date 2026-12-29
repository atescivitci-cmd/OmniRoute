/**
 * ROUTING_BENCH_PROFILE (2026-12-27): speed comes from equal tests, never from past traffic; since
 * 2026-12-28 quality too, and the rules hold for every request, however few candidates were tested.
 * The files here carry no public rankings (six-way-quality-20261229.test.ts has those).
 * Goes through the real candidate assembly and ranker on a throwaway database, with the recorded
 * 2026-11-22 LMArena snapshot as ratings, which only the ranking without the profile may read.
 */
import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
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
  benchStanding,
  loadBenchProfile,
  parseBenchProfile,
  resetBenchProfileForTests,
} from "../../open-sse/services/autoCombo/benchProfile.ts";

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-profile-"));
const FILE = path.join(dir, "profile.json");
const FLAGS = {
  ROUTING_QUALITY_FIRST: "1",
  ROUTING_TIERED_WEIGHTS: "1",
  ROUTING_TIERED_EVIDENCE_FLOOR: "1",
  ROUTING_TIERED_EXPLORATION: "0.2",
};
Object.assign(process.env, FLAGS);
test.after(() => {
  for (const name of [...Object.keys(FLAGS), "ROUTING_BENCH_PROFILE", "ROUTING_BENCH_PROFILE_FILE"])
    delete process.env[name];
  fs.rmSync(dir, { recursive: true, force: true });
  resetDbInstance();
});

type Spec = Record<string, unknown>;
const cell = (ms: number, passed = 10, ok = Math.max(passed, 10), n = 10) => ({
  p50_ms: ok ? ms : null,
  n,
  ok,
  passed,
});
/** The same result in all three tiers. */
const every = (ms: number, passed?: number, ok?: number, n?: number) => ({
  tiers: Object.fromEntries(
    ["simple", "medium", "complex"].map((tier) => [tier, cell(ms, passed, ok, n)])
  ),
});
const profileText = (models: Record<string, Spec>, extra: Spec = {}) =>
  JSON.stringify({
    version: 1,
    generated: new Date().toISOString(),
    tests: { simple: 10, medium: 10, complex: 10 },
    models,
    ...extra,
  });
function useProfile(text: string | null) {
  resetBenchProfileForTests();
  if (text === null) {
    delete process.env.ROUTING_BENCH_PROFILE;
    return;
  }
  fs.writeFileSync(FILE, text);
  process.env.ROUTING_BENCH_PROFILE = "1";
  process.env.ROUTING_BENCH_PROFILE_FILE = FILE;
}

const OPUS = "claude/claude-opus-5";
const TWIN = "github/claude-opus-5";
const SONNET = "claude/claude-sonnet-5-5";
const NEMOTRON = "nvidia/nvidia/nemotron-3-ultra-550b-a55b";
const FLASH = "gemini/gemini-3.5-flash";
const LUNA = "codex/gpt-5.6-luna";
const GROK = "xai/grok-4.20-0309-non-reasoning";
const LOCAL = "ollama-local/qwen3.6:35b-a3b";

const SIMPLE = { stream: true, messages: [{ role: "user", content: "hi, how are you?" }] };
const MEDIUM = {
  stream: true,
  messages: [{ role: "user", content: "Write a polite note to my landlord. ".repeat(20) }],
};
const COMPLEX = {
  stream: true,
  messages: [
    { role: "user", content: "Refactor the billing module and explain why. ".repeat(100) },
  ],
};
const TIERS = { simple: SIMPLE, medium: MEDIUM, complex: COMPLEX };

const clearRows = () => getDbInstance().prepare("DELETE FROM usage_history").run();
function used(id: string, latencyMs: number, n: number, code: string | null = null, ageMin = 30) {
  const slash = id.indexOf("/");
  const insert = getDbInstance().prepare(
    `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, status, success,
       latency_ms, ttft_ms, error_code, request_class, timestamp)
     VALUES (?, ?, 40, ?, ?, ?, ?, ?, ?, 'c0s', ?)`
  );
  for (let i = 0; i < n; i++)
    insert.run(
      id.slice(0, slash),
      id.slice(slash + 1),
      code ? 0 : 200,
      code ? "504" : "200",
      code ? 0 : 1,
      latencyMs,
      latencyMs,
      code,
      new Date(Date.now() - (ageMin * 60_000 + i * 1000)).toISOString()
    );
}

type RankArgs = Parameters<typeof rankFitFirstFreeCandidates>[0];
type Extra = Partial<RankArgs> & { patch?: (candidate: Record<string, unknown>) => void };
async function rank(
  ids: string[],
  body: Record<string, unknown>,
  conversationKey = "k",
  { patch, ...extra }: Extra = {}
) {
  const { buildAutoCandidates } = await import("../../open-sse/services/combo.ts");
  const candidates = (await buildAutoCandidates(
    ids.map((id) => ({
      kind: "model",
      provider: id.slice(0, id.indexOf("/")),
      modelStr: id,
      stepId: id,
      executionKey: id,
      connectionId: null,
    })) as never,
    "bench-test",
    null,
    undefined,
    null,
    true,
    { requestClass: deriveRequestClass(body) }
  )) as never as RankArgs["candidates"];
  if (patch) for (const candidate of candidates) patch(candidate as never);
  return rankFitFirstFreeCandidates({
    candidates,
    body,
    zeroAdditionalCostProviders: [...new Set(ids.map((id) => id.slice(0, id.indexOf("/"))))],
    settings: fairSelectionSettings(),
    conversationKey,
    ...extra,
  });
}
type Decision = Awaited<ReturnType<typeof rank>>;
const order = (d: Decision) => d.ranked.map((e) => `${e.candidate.provider}/${e.candidate.model}`);
const winner = (d: Decision) => order(d)[0];
const tieredOf = (d: Decision, id: string) =>
  d.ranked[order(d).indexOf(id)].factors.tiered as NonNullable<
    Decision["ranked"][number]["factors"]["tiered"]
  >;
const excluded = (d: Decision) => d.excluded.map((e) => `${e.model}: ${e.reason}`);
const scores = (d: Decision) => d.ranked.map((e) => e.factors.score);

test("the same model at the same speed: past use decided before, and decides nothing now", async () => {
  clearRows();
  used(OPUS, 3000, 854);
  used(TWIN, 3000, 10);
  process.env.ROUTING_TIERED_EXPLORATION = "0";
  const wins = async () => {
    let twin = 0;
    for (let i = 0; i < 60; i++)
      if (winner(await rank([OPUS, TWIN], SIMPLE, `c${i}`)) === TWIN) twin++;
    return twin;
  };
  useProfile(null);
  assert.equal(await wins(), 0, "without a profile the more used copy always wins");
  useProfile(profileText({ [OPUS]: every(3000), [TWIN]: every(3000) }));
  const twin = await wins();
  assert.ok(twin > 15 && twin < 45, `an exact tie is shared, twin won ${twin}/60`);
  process.env.ROUTING_TIERED_EXPLORATION = "0.2";
});

test("no amount of successful past traffic moves a score, the order or a tie", async () => {
  const ids = [OPUS, SONNET, NEMOTRON, FLASH, LUNA];
  // LUNA is left untested on purpose: its starting point may not come from traffic either.
  useProfile(
    profileText({
      [OPUS]: every(4000),
      [SONNET]: every(2500),
      [NEMOTRON]: every(1500),
      [FLASH]: every(3000),
    })
  );
  for (const body of Object.values(TIERS)) {
    clearRows();
    const clean = await rank(ids, body);
    for (const [favoured, ms] of [
      [OPUS, 300],
      [LUNA, 300],
      [LUNA, 50_000],
      [NEMOTRON, 50_000],
    ] as const) {
      clearRows();
      used(favoured, ms, 500);
      const after = await rank(ids, body);
      assert.deepEqual(order(after), order(clean));
      assert.deepEqual(scores(after), scores(clean));
    }
  }
});

test("verdicts over a day of traffic are ignored: slow lately, unreliable lately, first-text order", async () => {
  clearRows();
  const settings = { ...fairSelectionSettings(), qualityBand: 0.035, qualityBandFirstText: true };
  const slowLately = (candidate: Record<string, unknown>) => {
    if (candidate.provider === "github")
      candidate.failureAvoidance = { tier: 1, reason: "class_slow_text" };
  };
  const unreliable = (candidate: Record<string, unknown>) => {
    if (candidate.provider === "github")
      candidate.failureAvoidance = { tier: 1, reason: "class_unreliable" };
  };
  const firstText = (candidate: Record<string, unknown>) => {
    candidate.firstTextEvidence = {
      medianMs: candidate.provider === "github" ? 9000 : 300,
      samples: 50,
    };
  };
  for (const patch of [slowLately, unreliable, firstText]) {
    const wins = async () => {
      let twin = 0;
      for (let i = 0; i < 60; i++)
        if (winner(await rank([OPUS, TWIN], MEDIUM, `c${i}`, { patch, settings })) === TWIN) twin++;
      return twin;
    };
    useProfile(null);
    process.env.ROUTING_TIERED_EXPLORATION = "0";
    assert.equal(await wins(), 0, "without a profile traffic decides");
    useProfile(profileText({ [OPUS]: every(3000), [TWIN]: every(3000) }));
    const twin = await wins();
    assert.ok(twin > 15 && twin < 45, `twin won ${twin}/60`);
    process.env.ROUTING_TIERED_EXPLORATION = "0.2";
  }
});

test("the measured numbers decide, not the provider: swapping two models' tests swaps the winner", async () => {
  clearRows();
  const ids = [OPUS, NEMOTRON];
  useProfile(profileText({ [OPUS]: every(1500), [NEMOTRON]: every(600) }));
  assert.equal(winner(await rank(ids, SIMPLE)), NEMOTRON);
  useProfile(profileText({ [OPUS]: every(600), [NEMOTRON]: every(1500) }));
  assert.equal(winner(await rank(ids, SIMPLE)), OPUS);
});

test("grading by task size: a faster model with more mistakes wins simple; the one without wins complex", async () => {
  clearRows();
  useProfile(profileText({ [OPUS]: every(2500), [NEMOTRON]: every(1000, 8) }));
  assert.equal(winner(await rank([OPUS, NEMOTRON], SIMPLE)), NEMOTRON);
  assert.equal(winner(await rank([OPUS, NEMOTRON], COMPLEX)), OPUS);
});

test("a model the leaderboard does not list (Grok, local) is judged by its tests like any other", async () => {
  clearRows();
  const ids = [OPUS, SONNET, GROK, LOCAL];
  const [slow, fast] = [every(9000), every(700)];
  useProfile(
    profileText({ [OPUS]: every(3000), [SONNET]: slow, [GROK]: fast, [LOCAL]: every(3000, 9) })
  );
  for (const body of Object.values(TIERS)) {
    const decision = await rank(ids, body);
    assert.equal(winner(decision), GROK, "as many right answers as the best, and the fastest");
    assert.equal(decision.ranked[0].factors.qualitySource, "equal_tests");
    assert.ok(order(decision).indexOf(OPUS) < order(decision).indexOf(LOCAL), "one wrong answer");
    assert.equal(tieredOf(decision, LOCAL).qualityNorm, 0.9);
  }

  // Failed or not tested: behind the others, never dropped, and the record says why.
  useProfile(profileText({ [OPUS]: every(3000), [SONNET]: every(2500), [GROK]: every(300, 7) }));
  for (const body of Object.values(TIERS)) {
    const decision = await rank(ids, body);
    assert.deepEqual(order(decision), [SONNET, OPUS, LOCAL, GROK]);
    assert.deepEqual(excluded(decision), []);
    assert.equal(tieredOf(decision, LOCAL).benchGroup, "untested");
    assert.equal(tieredOf(decision, GROK).benchGroup, "unfit");
  }
});

test("order in every tier: tested and fit, then untested, then failed, whatever the rating", async () => {
  clearRows();
  const ids = [OPUS, SONNET, NEMOTRON];
  // The top-rated model answered nothing; the second is untested; the lowest-rated one passed.
  useProfile(profileText({ [OPUS]: every(0, 0, 0), [NEMOTRON]: every(20_000, 8) }));
  const settings = { ...fairSelectionSettings(), qualityBand: 1 };
  for (const body of Object.values(TIERS)) {
    for (const extra of [{}, { settings }])
      for (let i = 0; i < 10; i++)
        assert.deepEqual(order(await rank(ids, body, `o${i}`, extra)), [NEMOTRON, SONNET, OPUS]);
    const decision = await rank(ids, body);
    assert.deepEqual(
      ids.map((id) => tieredOf(decision, id).benchGroup),
      ["unfit", "untested", "fit"]
    );
  }
  // One right answer fewer and it is no longer fit.
  useProfile(profileText({ [OPUS]: every(3000), [NEMOTRON]: every(500, 7) }));
  assert.deepEqual(order(await rank(ids, SIMPLE)), [OPUS, SONNET, NEMOTRON]);
});

test("one tested candidate is enough: the profile ranks however little it covers", async () => {
  clearRows();
  const pool = [OPUS, SONNET, LUNA, "claude/claude-fable-5", "claude/claude-opus-4-6", FLASH];
  useProfile(profileText({ [NEMOTRON]: every(30_000, 8) }));
  for (const body of Object.values(TIERS)) {
    clearRows();
    const clean = await rank([...pool, NEMOTRON], body);
    assert.equal(winner(clean), NEMOTRON);
    assert.equal(clean.ranked[0].factors.tiered?.benchStatus, "active");
    // Heavy use of one of the untested ones changes nothing.
    used(OPUS, 300, 500);
    const after = await rank([...pool, NEMOTRON], body);
    assert.deepEqual(order(after), order(clean));
    assert.deepEqual(scores(after), scores(clean));
    // Nobody here was tested: listed abilities order them, still not the traffic.
    const none = await rank(pool, body);
    assert.equal(none.ranked[0].factors.tiered?.benchStatus, "no_results");
    assert.deepEqual(
      order(none),
      order(clean).filter((id) => id !== NEMOTRON)
    );
    assert.ok(none.ranked.every((e) => e.factors.qualitySource === "listed_capabilities"));
  }
});

test("of two effort variants the one that passed the tests is used", async () => {
  clearRows();
  const [LOW, HIGH] = ["codex/gpt-5.6-sol-low", "codex/gpt-5.6-sol-high"];
  useProfile(profileText({ [HIGH]: every(1000), [NEMOTRON]: every(14_000) }));
  const decision = await rank([LOW, HIGH, NEMOTRON], SIMPLE);
  assert.deepEqual(order(decision), [HIGH, NEMOTRON]);
  assert.deepEqual(excluded(decision), ["gpt-5.6-sol-low: effort_variant_collapsed"]);
  useProfile(profileText({ [LOW]: every(1000, 3), [NEMOTRON]: every(14_000) }));
  assert.deepEqual(order(await rank([LOW, HIGH, NEMOTRON], SIMPLE)), [NEMOTRON, HIGH]);
  useProfile(profileText({ [HIGH]: every(1000), [LOW]: every(1000), [NEMOTRON]: every(14_000) }));
  assert.equal(winner(await rank([LOW, HIGH, NEMOTRON], SIMPLE)), LOW);
  assert.equal(winner(await rank([LOW, HIGH, NEMOTRON], COMPLEX)), HIGH);
});

test("passing the simple tests is good enough for a simple ask: the rating floor is not asked again", async () => {
  clearRows();
  process.env.ROUTING_TIERED_SIMPLE_FLOOR = "0.9";
  try {
    const SMALL = "nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b";
    useProfile(profileText({ [OPUS]: every(3000), [SMALL]: every(500, 8), [GROK]: every(14_000) }));
    const decision = await rank([OPUS, SMALL, GROK], SIMPLE);
    assert.equal(winner(decision), SMALL);
    const small = decision.ranked[0].factors;
    assert.ok(small.qualityScore! < 0.9 && small.tiered?.belowFloor === false);
    // No fixed entry quality for a model without a rating: its own answers count.
    assert.equal(decision.ranked[order(decision).indexOf(GROK)].factors.qualityScore, 1);
  } finally {
    delete process.env.ROUTING_TIERED_SIMPLE_FLOOR;
  }
});

test("the V3 shadow compares within the same groups as the real order", async () => {
  clearRows();
  const { v3ShadowRuntime } = await import("../../open-sse/services/autoCombo/v3EvidenceShadow.ts");
  Object.assign(process.env, {
    ROUTING_V3_EVIDENCE_SHADOW: "1",
    ROUTING_V3_EVIDENCE_FILE: path.join(
      import.meta.dirname,
      "../fixtures/v3/v3_evidence_20261218.json"
    ),
    ROUTING_V3_EVIDENCE_SHADOW_LOG: path.join(dir, "v3.jsonl"),
  });
  // The failing model has the best score; the real order puts it last, and so must the shadow.
  useProfile(
    profileText({ [OPUS]: every(600, 3), [SONNET]: every(12_000), [NEMOTRON]: every(14_000) })
  );
  for (let i = 0; i < 20; i++)
    assert.notEqual(winner(await rank([OPUS, SONNET, NEMOTRON], SIMPLE, `v${i}`)), OPUS);
  const { decisions, overridden } = v3ShadowRuntime().counters();
  for (const name of ["", "_SHADOW", "_FILE", "_SHADOW_LOG"])
    delete process.env[`ROUTING_V3_EVIDENCE${name}`];
  assert.ok(decisions >= 20);
  assert.equal(overridden, 0);
});

test("a pool with only unrated models is ranked by its tests, not by its history", async () => {
  clearRows();
  used(GROK, 300, 500);
  useProfile(profileText({ [GROK]: every(4000), [LOCAL]: every(900) }));
  assert.deepEqual(order(await rank([GROK, LOCAL], SIMPLE)), [LOCAL, GROK]);
});

test("no rating and no passed test set anywhere in the pool: still these rules, not the history", async () => {
  clearRows();
  const [LOW, HIGH] = ["xai/unlisted-model-low", "xai/unlisted-model-high"];
  const ids = [LOW, HIGH, LOCAL];
  used(LOW, 900, 40);
  used(LOCAL, 4000, 40);
  const patch = (candidate: Record<string, unknown>) => {
    if (candidate.provider === "ollama-local")
      candidate.failureAvoidance = { tier: 1, reason: "class_unreliable" };
  };
  useProfile(profileText({ [LOW]: every(900, 2), [LOCAL]: every(500, 2) }));
  for (const body of Object.values(TIERS)) {
    const decision = await rank(ids, body, "k", { patch });
    // The untested variant stands for the model whose other variant failed.
    assert.deepEqual(order(decision), [HIGH, LOCAL]);
    assert.deepEqual(excluded(decision), ["unlisted-model-low: effort_variant_collapsed"]);
    assert.ok(decision.ranked.every((entry) => !entry.factors.failureAvoidance));
    assert.ok(decision.ranked.every((entry) => !entry.factors.qualityFallback));
  }
  // All failed: the least bad first. Nobody is dropped.
  useProfile(profileText({ [LOW]: every(500, 2), [HIGH]: every(500, 2), [LOCAL]: every(500, 3) }));
  for (const body of Object.values(TIERS)) {
    const decision = await rank(ids, body, "k", { patch });
    assert.equal(winner(decision), LOCAL);
    assert.equal(decision.ranked.length, 2);
  }
});

test("another effort or thinking variant is untested until it is tested itself", () => {
  const parsed = parseBenchProfile(
    profileText({
      "codex/gpt-5.6-sol-low": every(1000),
      [OPUS]: { ...every(1000), aliases: ["claude/opus-five"] },
    })
  );
  assert.ok(parsed.ok === true);
  const group = (provider: string, model: string) =>
    benchStanding(parsed.profile, { provider, model }, "simple").group;
  assert.equal(group("codex", "gpt-5.6-sol-low"), "fit");
  for (const model of ["gpt-5.6-sol", "gpt-5.6-sol-high", "gpt-5.6-sol-low-thinking"])
    assert.equal(group("codex", model), "untested", model);
  // The same run under another name: provider alias, connection, service tier, context, case.
  for (const [provider, model] of [
    ["cx", "gpt-5.6-sol-low"],
    ["codex", "GPT-5.6-sol-low@conn-1"],
    ["codex", "gpt-5.6-sol-low__tier_fast"],
    ["cc", "claude-opus-5"],
    ["claude", "claude-opus-5[1m]"],
    ["claude", "opus-five"],
  ])
    assert.equal(group(provider, model), "fit", `${provider}/${model}`);
});

test("live traffic still decides availability: a model that just stalled goes last", async () => {
  clearRows();
  useProfile(profileText({ [OPUS]: every(3000), [NEMOTRON]: every(600) }));
  assert.equal(winner(await rank([OPUS, NEMOTRON], SIMPLE)), NEMOTRON);
  used(NEMOTRON, 40_000, 1, "routing_deadline", 2);
  assert.deepEqual(order(await rank([OPUS, NEMOTRON], SIMPLE)), [OPUS, NEMOTRON]);
});

test("a model that did not take the full set is untested: tested median speed, behind the tested ones", async () => {
  clearRows();
  const ids = [OPUS, SONNET, FLASH, NEMOTRON];
  useProfile(
    profileText({
      [OPUS]: every(2000),
      [SONNET]: every(4000),
      [FLASH]: every(8000),
      [NEMOTRON]: every(100, 6, 6, 6),
    })
  );
  const decision = await rank(ids, SIMPLE);
  assert.equal(order(decision).at(-1), NEMOTRON);
  assert.equal(tieredOf(decision, NEMOTRON).speedSource, "bench_pool_median");
  assert.equal(tieredOf(decision, NEMOTRON).speedNorm, tieredOf(decision, SONNET).speedNorm);
  assert.equal(tieredOf(decision, SONNET).speedSource, "bench");
  assert.equal(tieredOf(decision, SONNET).expectedMs, 4000);
});

test("no try-outs on user requests while a profile is active", async () => {
  clearRows();
  const tried = async () => {
    let count = 0;
    for (let i = 0; i < 80; i++) {
      const decision = await rank([OPUS, SONNET, NEMOTRON], SIMPLE, `x${i}`);
      if (decision.ranked.some((entry) => entry.factors.tiered?.exploration)) count++;
    }
    return count;
  };
  used(OPUS, 1000, 300);
  used(SONNET, 1500, 300);
  useProfile(null);
  assert.ok((await tried()) > 0, "the try-out lane is on in this setup");
  useProfile(profileText({ [OPUS]: every(1000), [SONNET]: every(9000) }));
  assert.equal(await tried(), 0);
});

test("missing, invalid or irrelevant profile: every model is untested, and past use still does not count", async () => {
  const ids = [OPUS, NEMOTRON, FLASH, GROK];
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (message: string) => void warnings.push(String(message));
  try {
    for (const body of Object.values(TIERS)) {
      let expected: Decision | null = null;
      for (const [text, warned] of [
        [null, 1],
        ["{", 1],
        [profileText({}), 1],
        [profileText({ [OPUS]: { tiers: { huge: {} } } }), 1],
        [profileText({ [SONNET]: every(500) }), 0], // valid, but nobody here was tested
        [profileText({ [OPUS]: every(500, 5, 5, 5) }), 0], // half a set is no test
      ] as const) {
        useProfile(text ?? "");
        if (text === null) fs.rmSync(FILE);
        warnings.length = 0;
        for (const [favoured, ms] of [
          [GROK, 300],
          [FLASH, 60_000],
        ] as const) {
          clearRows();
          used(favoured, ms, 300);
          const decision = await rank(ids, body);
          expected ??= decision;
          assert.deepEqual(order(decision), order(expected));
          assert.deepEqual(scores(decision), scores(expected));
          assert.deepEqual(excluded(decision), []);
          assert.equal(decision.ranked[0].factors.tiered?.benchStatus, "no_results");
        }
        assert.equal(warnings.filter((w) => w.includes("[bench-profile]")).length, warned);
      }
    }
  } finally {
    console.warn = warn;
  }
});

test("without the profile (flag off, or null passed in) nothing of it is left in the ranking", async () => {
  clearRows();
  used(OPUS, 3000, 300);
  used(NEMOTRON, 1500, 300);
  const ids = [OPUS, NEMOTRON, FLASH, GROK];
  for (const body of Object.values(TIERS)) {
    useProfile(null);
    const off = await rank(ids, body);
    useProfile(profileText({ [NEMOTRON]: every(60_000), [OPUS]: every(500) }));
    const nulled = await rank(ids, body, "k", { benchProfile: null });
    assert.deepEqual(order(nulled), order(off));
    assert.deepEqual(scores(nulled), scores(off));
    assert.deepEqual(excluded(nulled), excluded(off));
    for (const decision of [off, nulled]) {
      assert.deepEqual(excluded(decision), ["grok-4.20-0309-non-reasoning: no_quality_key"]);
      for (const { factors } of decision.ranked)
        for (const name of ["benchStatus", "benchGroup", "benchTests", "ownPassShare"])
          assert.equal(name in factors.tiered!, false, name);
    }
  }
});

test("the profile is validated as a whole", () => {
  const bad = (models: Record<string, Spec>, extra?: Spec) => {
    const parsed = parseBenchProfile(profileText(models, extra));
    assert.equal(parsed.ok, false, JSON.stringify([models, extra]).slice(0, 160));
  };
  const good = every(1000);
  bad({ [OPUS]: good }, { version: 2 });
  bad({ [OPUS]: good }, { generated: "soon" });
  bad({ [OPUS]: good }, { tests: { simple: 4, medium: 10, complex: 10 } });
  bad({ opus: good });
  bad({ [OPUS]: {} });
  bad({ [OPUS]: every(-5) });
  bad({ [OPUS]: every(5, 4, 3) });
  bad({ [OPUS]: every(5, 10, 11) });
  bad({ [OPUS]: { ...good, aliases: "x" } });
  bad({ [OPUS]: { ...good, aliases: [NEMOTRON] }, [NEMOTRON]: good });
  bad({ [OPUS]: { ...good, aliases: ["a/b"] }, [NEMOTRON]: { ...good, aliases: ["a/b"] } });
  bad({ [OPUS]: good, "cc/claude-opus-5": good });
  const parsed = parseBenchProfile(
    profileText({ [OPUS]: { tiers: { simple: cell(1000, 5, 5), complex: cell(0, 0, 0) } } })
  );
  assert.ok(parsed.ok === true);
  const standing = (tier: "simple" | "medium" | "complex") =>
    benchStanding(parsed.profile, { provider: "claude", model: "claude-opus-5" }, tier);
  assert.deepEqual(
    standing("simple"),
    { group: "unfit", expectedMs: 2000, n: 10, passed: 5 },
    "half answered"
  );
  assert.deepEqual(standing("medium"), { group: "untested", expectedMs: null, n: 0, passed: 0 });
  assert.deepEqual(standing("complex"), {
    group: "unfit",
    expectedMs: Number.POSITIVE_INFINITY,
    n: 10,
    passed: 0,
  });
});

test("the file is re-read when it changes, and an old one stays in use with a warning", () => {
  const env = { ROUTING_BENCH_PROFILE_FILE: FILE } as NodeJS.ProcessEnv;
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (message: string) => void warnings.push(String(message));
  try {
    resetBenchProfileForTests();
    fs.writeFileSync(FILE, profileText({ [OPUS]: every(1000) }));
    const now = Date.now();
    assert.equal(loadBenchProfile(env, now)?.models.size, 1);
    fs.writeFileSync(FILE, profileText({ [OPUS]: every(1000), [SONNET]: every(1000) }));
    assert.equal(loadBenchProfile(env, now + 59_000)?.models.size, 1, "not read per request");
    assert.equal(loadBenchProfile(env, now + 61_000)?.models.size, 2);
    assert.deepEqual(warnings, []);
    resetBenchProfileForTests();
    // Rounds are monthly: a month and a few days is not old.
    assert.equal(loadBenchProfile(env, now + 34 * 86_400_000)?.models.size, 2);
    assert.equal(warnings.length, 0);
    resetBenchProfileForTests();
    assert.equal(loadBenchProfile(env, now + 36 * 86_400_000)?.models.size, 2);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /more than 35 days old/);
  } finally {
    console.warn = warn;
  }
});

type Question = { model: string; prompt: string };
type Cell = { n: number; ok: number; passed: number; p50_ms: number | null; at: string };
type Written = { models: Record<string, { tiers: Record<string, Cell> }> };
const runner = () => import("../../scripts/bench-profile.mjs");

test("runner: same questions for every model, warm-up untimed, busy is untested and slow is not", async () => {
  const { runBench, normalizeModels, plannedCalls, PACK } = await runner();
  const asked: Question[] = [];
  const waits: number[] = [];
  const ids = ["p/good", "p/wrong", "p/down", "p/busy", "p/recovers", "p/locked", "p/other"];
  const specs = normalizeModels([...ids, { id: "p/low", tiers: ["simple"], aliases: ["p/lw"] }]);
  const seen: Record<string, number> = {};
  const profile = (await runBench(specs, {
    retries: 2,
    wait: async (ms: number) => void waits.push(ms),
    ask: async ({ model, prompt }: Question) => {
      asked.push({ model, prompt });
      seen[model] = (seen[model] ?? 0) + 1;
      if (model === "p/busy") return { kind: "busy", ms: 1 };
      if (model === "p/locked") return { kind: "no_access", ms: 1 };
      if (model === "p/other") return { kind: "substituted", ms: 1 };
      if (model === "p/down") return { kind: "failed", ms: 90_000 };
      if (model === "p/recovers" && prompt.includes("Australia") && seen[model] < 6)
        return { kind: "busy", ms: 1 };
      const ms = prompt.includes("ready") ? 60_000 : 1000;
      const text = model !== "p/wrong" && prompt.includes("Australia") ? "**Canberra.**" : "dunno";
      return { kind: "answered", ms, text };
    },
  })) as unknown as Written;
  const total = Object.values(PACK as Record<string, unknown[]>).reduce((n, t) => n + t.length, 0);
  const n = PACK.simple.length;
  assert.equal(plannedCalls(specs), 7 * (total + 3) + n + 1);
  const questions = (model: string) => asked.filter((q) => q.model === model).map((q) => q.prompt);
  assert.equal(questions("p/good").length, total + 3);
  assert.deepEqual(questions("p/good"), questions("p/wrong"));
  assert.equal(questions("p/low").length, n + 1);
  const simple = (id: string) => profile.models[id]?.tiers.simple;
  const { at, ...good } = simple("p/good");
  assert.deepEqual(good, { n, ok: n, passed: 1, p50_ms: 1000, cut_off: 0 });
  assert.ok(Date.parse(at));
  assert.equal(simple("p/wrong").passed, 0);
  assert.equal(simple("p/down").ok, 0, "a provider that times out failed, it is not untested");
  assert.equal(simple("p/recovers").ok, n, "asked again at the end");
  for (const id of ["p/busy", "p/locked", "p/other"])
    assert.equal(profile.models[id], undefined, `${id} is untested, never slow or wrong`);
  // Out of reach: the rest of the set is not spent on it.
  assert.equal(questions("p/busy").length, 3 * 2 * (1 + 3));
  assert.equal(questions("p/locked").length, 3 * 2);
  assert.ok(waits.includes(15_000) && waits.includes(30_000) && waits.includes(60_000));
  const parsed = parseBenchProfile(JSON.stringify(profile));
  assert.ok(parsed.ok === true, parsed.ok === false ? parsed.reason : "");
  assert.throws(() => normalizeModels(["p/a", "P/A"]), /twice/);
  assert.throws(() => normalizeModels([{ id: "p/a", tiers: ["huge"] }]), /tier/);
  assert.throws(() => normalizeModels([{ id: "p/a", aliases: "p/b" }]), /aliases/);
});

test("runner: the call cap counts every request and keeps what was finished", async () => {
  const { runBench, normalizeModels, PACK } = await runner();
  let calls = 0;
  const saved: string[][] = [];
  const cap = PACK.simple.length + 1 + 3;
  const profile = (await runBench(normalizeModels(["p/a", "p/b"]), {
    maxCalls: cap,
    save: (partial: unknown) => void saved.push(Object.keys((partial as Written).models)),
    wait: async () => {},
    ask: async () => {
      calls++;
      return { kind: "answered", ms: 5, text: "x", capped: calls === 2 };
    },
  })) as unknown as Written;
  assert.equal(calls, cap);
  assert.deepEqual(saved[0], ["p/a"], "saved after the first finished tier");
  assert.deepEqual(Object.keys(profile.models), ["p/a"]);
  assert.deepEqual(Object.keys(profile.models["p/a"].tiers), ["simple"]);
  assert.equal((profile.models["p/a"].tiers.simple as unknown as { cut_off: number }).cut_off, 1);
});

test("runner: cut-off answers are neither right nor timed, and stay counted", async () => {
  const { runBench, normalizeModels, askOnce, PACK } = await runner();
  const n = PACK.simple.length;
  let calls = 0;
  const profile = (await runBench(normalizeModels([{ id: "p/a", tiers: ["simple"] }]), {
    wait: async () => {},
    ask: async ({ model, prompt }: Question) => {
      calls++;
      const finish_reason = calls % 2 ? "length" : "stop"; // the warm-up is call 1
      const body = { choices: [{ message: { content: "Canberra" }, finish_reason }] };
      return askOnce({
        url: "http://x",
        key: "k",
        model,
        prompt,
        timeoutMs: 5000,
        canonical: undefined,
        fetchImpl: async () => new Response(JSON.stringify(body)),
      });
    },
  })) as unknown as Written;
  const { ok, cut_off } = profile.models["p/a"].tiers.simple as Cell & { cut_off: number };
  assert.deepEqual([ok, cut_off], [n / 2, n / 2]);
});

test("runner: a result recovered in the retry pass is saved at once", async () => {
  const { runBench, normalizeModels } = await runner();
  const saved: string[][] = [];
  let retrying = false;
  await runBench(normalizeModels(["p/a", "p/b"].map((id) => ({ id, tiers: ["simple"] }))), {
    wait: async (ms: number) => void (retrying ||= ms === 60_000),
    save: (partial: unknown) => void saved.push(Object.keys((partial as Written).models)),
    ask: async () => (retrying ? { kind: "answered", ms: 5, text: "x" } : { kind: "busy", ms: 1 }),
  });
  assert.deepEqual(saved, [[], [], ["p/a"], ["p/a", "p/b"]]);
});

test("runner: an existing file is extended, and only with results of the same questions", async () => {
  const { runBench, normalizeModels } = await runner();
  const run = async (ids: string[], ms: number, kind: string, previous: unknown, day: number) =>
    (await runBench(normalizeModels(ids), {
      previous,
      now: () => new Date(Date.UTC(2027, 0, day)),
      wait: async () => {},
      ask: async () => ({ kind, ms, text: "x" }),
    })) as unknown as Written;
  const first = await run(["p/a", "p/b"], 100, "answered", null, 1);
  const time = (profile: Written, id: string) => profile.models[id]?.tiers.simple.p50_ms;
  const second = await run(["p/c", "p/a"], 200, "answered", first, 5);
  assert.deepEqual(
    ["p/a", "p/b", "p/c"].map((id) => time(second, id)),
    [200, 100, 200]
  );
  const busy = await run(["p/a"], 1, "busy", second, 6);
  assert.equal(time(busy, "p/a"), 200, "busy today: the last result stays");
  const late = await run(["p/c"], 300, "answered", second, 18);
  assert.deepEqual(
    ["p/a", "p/b", "p/c"].map((id) => time(late, id)),
    [200, undefined, 300]
  );
  const { PACK_IDS } = await runner();
  const packs = { simple: "older", medium: "older", complex: "older" };
  const other = await run(["p/c"], 300, "answered", { ...second, packs }, 6);
  assert.deepEqual(Object.keys(other.models), ["p/c"]);
  // New complex questions: the file's complex results go, its simple and medium ones stay.
  const before = { ...second, packs: undefined, pack: PACK_IDS.simple };
  assert.notEqual(PACK_IDS.complex, PACK_IDS.simple);
  const mixed = await run(["p/c"], 300, "answered", before, 6);
  assert.deepEqual(Object.keys(mixed.models["p/a"].tiers), ["simple", "medium"]);
  assert.deepEqual(Object.keys(mixed.models["p/c"].tiers), ["simple", "medium", "complex"]);
  const fewer = { ...second, tests: { simple: 5, medium: 5, complex: 5 } };
  assert.deepEqual(Object.keys((await run(["p/c"], 1, "answered", fewer, 6)).models), ["p/c"]);
});

test("runner: what one HTTP answer means", async () => {
  const { askOnce, MAX_TOKENS } = await runner();
  const kind = async (fetchImpl: () => Promise<unknown>) =>
    (
      await askOnce({
        url: "http://x",
        key: "k",
        model: "cc/claude-opus-5-high",
        prompt: "q",
        timeoutMs: 50,
        canonical: (provider: string) => (provider === "cc" ? "claude" : provider),
        fetchImpl,
      })
    ).kind;
  const reply =
    (status: number, body: unknown = {}, headers = {}) =>
    async () =>
      new Response(JSON.stringify(body), { status, headers });
  const answer = (content: string, model?: string) => ({
    model,
    choices: [{ message: { content }, finish_reason: "stop" }],
  });
  for (const status of [429, 503, 529]) assert.equal(await kind(reply(status)), "busy");
  for (const status of [401, 402, 403, 404]) assert.equal(await kind(reply(status)), "no_access");
  for (const status of [400, 408, 500, 502, 504]) assert.equal(await kind(reply(status)), "failed");
  const thrown = (name: string) => async () => {
    throw Object.assign(new Error("x"), { name });
  };
  assert.equal(await kind(thrown("TimeoutError")), "failed");
  assert.equal(await kind(thrown("TypeError")), "busy");
  assert.equal(await kind(reply(200, answer(" "))), "failed");
  assert.equal(await kind(reply(200, answer("hi"))), "answered");
  assert.equal(await kind(reply(200, answer("hi", "claude-opus-5-20261101"))), "answered");
  assert.equal(await kind(reply(200, answer("hi", "openai/gpt-oss-120b"))), "substituted");
  const from = (provider: string, model: string) =>
    reply(200, answer("hi", "cc/claude-opus-5-high"), {
      "X-OmniRoute-Provider": provider,
      "X-OmniRoute-Model": model,
    });
  assert.equal(await kind(from("claude", "claude-opus-5")), "answered");
  assert.equal(await kind(from("github", "claude-opus-5")), "substituted");
  assert.equal(await kind(from("claude", "claude-opus-5-5")), "substituted");
  assert.equal(await kind(from("claude", "claude-opus-5-high")), "answered");
  assert.equal(await kind(from("claude", "claude-opus-5-low")), "substituted", "another effort");
  const cut = { choices: [{ message: { content: "Answer: 43" }, finish_reason: "length" }] };
  assert.equal(await kind(reply(200, cut)), "failed", "cut off at the budget");
  const spent = (completion_tokens: number) => ({ ...answer("hi"), usage: { completion_tokens } });
  assert.equal(await kind(reply(200, spent(MAX_TOKENS))), "failed", "budget used up, says stop");
  assert.equal(await kind(reply(200, spent(MAX_TOKENS - 1))), "answered");
  // A sibling of the family answered: the gateway keeps the asked id and names the real one apart.
  const sibling = reply(200, answer("hi"), {
    "X-OmniRoute-Provider": "claude",
    "X-OmniRoute-Model": "claude-opus-5",
    "X-OmniRoute-Served-Model": "claude-opus-4-8",
  });
  assert.equal(await kind(sibling), "substituted");
  assert.ok(MAX_TOKENS >= 4096, "room to think first");
});

test("runner: right answers pass in any common formatting, wrong ones do not", async () => {
  const { PACK } = await runner();
  const pack = PACK as unknown as Record<string, Array<[string, (text: string) => boolean]>>;
  const right: Record<string, string[]> = {
    simple: "Canberra|43|Saturday|Gracias!|180|Gold.|No, 91 is 7 x 13.|Mercury|went|2,500 m".split(
      "|"
    ),
    medium:
      "2 hours 35 minutes = 155 minutes|$220.32|fig, kiwi, banana, blackberry|10|Ben|[23, 29, 31, and 37]|21 pens|Friday|No|seq=1078".split(
        "|"
      ),
    complex: "8 misses|14 hours|Ben|330|3|3|24|180 of 1296|$115|10 minutes".split("|"),
  };
  const wrong: Record<string, string[]> = {
    simple: "Sydney, not Canberra|44|Friday or Saturday|hola|120|silver|Yes|Venus|goed|250".split(
      "|"
    ),
    medium:
      "155 or 165|204.12|kiwi, fig, banana, blackberry|30|Cem, then Ben|23, 29, 31|14|Saturday|yes|1077".split(
        "|"
      ),
    complex: "5|13|Eli|660|4|2|10|188|0|12".split("|"),
  };
  const styles = [
    (a: string) => `First 1, then 2 and Dee.\n\nAnswer: ${a}`,
    (a: string) => `Dee is 7.\n**Answer:** ${a}`,
    (a: string) => `Dee is 7.\n**Answer**: **${a}**`,
    (a: string) => `The answer: not yet.\n\nAnswer : ${a}\n`,
    (a: string) => `Dee is 7.\n\n${a}`,
    (a: string) => `Dee is 7.\nAnswer: \\(${a}\\)`,
    (a: string) => `Dee is 7.\nAnswer: $\\boxed{${a}}$`,
    (a: string) => `Dee is 7.\nAnswer: (${a})`,
    (a: string) => `Dee is 7.\nAnswer: \\textbf{${a}}`,
    (a: string) => `Dee is 7.\nThe answer is ${a}`,
  ];
  for (const [tier, entries] of Object.entries(pack)) {
    assert.ok(entries.length === 10 && right[tier].length === 10 && wrong[tier].length === 10);
    entries.forEach(([question, check], i) => {
      for (const style of tier === "simple" ? [(a: string) => a, ...styles] : styles) {
        assert.equal(
          check(style(right[tier][i])),
          true,
          `${question.slice(0, 50)} ${right[tier][i]}`
        );
        assert.equal(
          check(style(wrong[tier][i])),
          false,
          `${question.slice(0, 50)} ${wrong[tier][i]}`
        );
      }
    });
  }
  assert.equal(pack.medium[1][1]("Answer: 220.4"), false, "close is not right");
});
