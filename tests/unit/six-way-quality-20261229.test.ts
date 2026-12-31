/**
 * 2026-12-29: quality is the plain average of five public rankings and our own tests, one sixth
 * each. The ranker has to give the places of the finished table, which was calculated on its own in
 * Python (tests/fixtures/model-ranking/finished-table-20261228.json), and nothing that was used,
 * picked or rated before may move them. Real candidate assembly and ranker, throwaway database.
 */
import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDbInstance, resetDbInstance } from "@/lib/db/core";
import { invalidateDbCache } from "@/lib/db/readCache";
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
  benchMinRankings,
  benchQuality,
  benchStanding,
  loadBenchProfile,
  parseBenchProfile,
  resetBenchProfileForTests,
} from "../../open-sse/services/autoCombo/benchProfile.ts";

type Tier = "simple" | "medium" | "complex";
type Cell = { p50_ms: number | null; n: number; ok: number; passed: number };
type Model = {
  tiers: Partial<Record<Tier, Cell>>;
  aliases?: string[];
  public?: Record<string, unknown>;
};
type Profile = {
  version: 1;
  generated: string;
  tests: Record<Tier, number>;
  rankings?: unknown;
  models: Record<string, Model>;
};
const fixture = (file: string) =>
  JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "../fixtures", file), "utf8"));
const TABLE = fixture("model-ranking/finished-table-20261228.json") as {
  profile: Profile;
  places: Record<Tier, Array<[string, number]>>;
};
const ALL = Object.keys(TABLE.profile.models);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "six-way-"));
const FILE = path.join(dir, "profile.json");
const FLAGS = {
  ROUTING_QUALITY_FIRST: "1",
  ROUTING_TIERED_WEIGHTS: "1",
  ROUTING_TIERED_EVIDENCE_FLOOR: "1",
};
Object.assign(process.env, FLAGS);
const clear = () => {
  for (const name of ["PROFILE", "PROFILE_FILE", "MIN_RANKINGS"])
    delete process.env[`ROUTING_BENCH_${name}`];
  getDbInstance().prepare("DELETE FROM usage_history").run();
  resetBenchProfileForTests();
};
test.afterEach(clear);
test.after(() => {
  for (const name of Object.keys(FLAGS)) delete process.env[name];
  fs.rmSync(dir, { recursive: true, force: true });
  resetDbInstance();
});

/** The profile goes the way of the live one: through the file, the strict parser and the flag. */
function use(profile: Profile | string) {
  resetBenchProfileForTests();
  fs.writeFileSync(FILE, typeof profile === "string" ? profile : JSON.stringify(profile));
  process.env.ROUTING_BENCH_PROFILE = "1";
  process.env.ROUTING_BENCH_PROFILE_FILE = FILE;
}
const only = (ids: string[], models = TABLE.profile.models): Profile => ({
  ...TABLE.profile,
  models: Object.fromEntries(ids.map((id) => [id, models[id]])),
});

const ask = (content: string) => ({ stream: true, messages: [{ role: "user", content }] });
const ASKS: Record<Tier, ReturnType<typeof ask>> = {
  simple: ask("hi, how are you?"),
  medium: ask("Write a polite note to my landlord. ".repeat(20)),
  complex: ask("Refactor the billing module and explain why. ".repeat(100)),
};
const TIERS = Object.keys(ASKS) as Tier[];

type RankArgs = Parameters<typeof rankFitFirstFreeCandidates>[0];
type Options = { key?: string; band?: number; patch?: (c: Record<string, unknown>) => void };
const providerOf = (id: string) => id.slice(0, id.indexOf("/"));
async function rank(ids: string[], tier: Tier, { key = "k", band = 0, patch }: Options = {}) {
  const { buildAutoCandidates } = await import("../../open-sse/services/combo.ts");
  const body = ASKS[tier];
  const candidates = (await buildAutoCandidates(
    ids.map((id) => ({
      kind: "model",
      provider: providerOf(id),
      modelStr: id,
      stepId: id,
      executionKey: id,
      connectionId: null,
    })) as never,
    "six-way",
    null,
    undefined,
    null,
    true,
    { requestClass: deriveRequestClass(body) }
  )) as never as RankArgs["candidates"];
  if (patch) for (const candidate of candidates) patch(candidate as never);
  const decision = rankFitFirstFreeCandidates({
    candidates,
    body,
    zeroAdditionalCostProviders: [...new Set(ids.map(providerOf))],
    settings: { ...fairSelectionSettings(), qualityBand: band },
    conversationKey: key,
  });
  return decision.ranked.map(({ candidate, factors }) => ({
    id: `${candidate.provider}/${candidate.model}`,
    score: factors.score,
    source: factors.qualitySource,
    ...factors.tiered!,
  }));
}
type Ranked = Awaited<ReturnType<typeof rank>>;
const names = (ranked: Ranked) => ranked.map(({ id }) => id);
/** Without the simple fallback tail (which is ordered by the medium weights) or the band. */
const byScore = (ranked: Ranked) => [...ranked].sort((a, b) => b.score - a.score);

const GROQ = "groq/openai/gpt-oss-120b";
const TERRA = "codex/gpt-5.6-terra";
const HAIKU = "claude/claude-haiku-5-5";
const SONNET = "claude/claude-sonnet-5-5";
const OPUS = "claude/claude-opus-5";
const FLASH = "gemini/gemini-3-flash";
const CODEX = "codex/gpt-5.3-codex";
const ALLAM = "groq/allam-2-7b";

test("every level has the places and scores of the finished table", async () => {
  use(TABLE.profile);
  const leaders: Record<Tier, [string, number]> = {
    simple: [GROQ, 90.0],
    medium: [HAIKU, 88.1],
    complex: [SONNET, 84.4],
  };
  for (const tier of TIERS) {
    const places = TABLE.places[tier];
    assert.deepEqual([places[0][0], Math.round(places[0][1] * 10) / 10], leaders[tier]);
    const ranked = await rank(ALL, tier);
    assert.equal(ranked.length, ALL.length, "nobody is dropped");
    assert.equal(ranked[0].id, places[0][0]);
    const fit = ranked.slice(0, places.length);
    assert.ok(fit.every(({ benchGroup }) => benchGroup === "fit"));
    assert.deepEqual(
      names(byScore(fit)),
      places.map(([id]) => id)
    );
    for (const [id, score] of places)
      assert.ok(Math.abs(fit.find((entry) => entry.id === id)!.score - score / 100) < 0.005, id);
    // Medium and complex are tried in exactly that order. A failed simple answer is followed by the
    // models that do better at the medium weights (ROUTING_TIERED_WEIGHTS), still inside the group.
    if (tier !== "simple") assert.deepEqual(names(fit), names(byScore(fit)));
    // Behind them: waiting on a listed place, waiting on none, failed.
    const groups = ranked
      .slice(places.length)
      .map(({ benchGroup, publicScore }) =>
        benchGroup === "unfit" ? 3 : publicScore === undefined ? 2 : 1
      );
    assert.deepEqual(groups, [...groups].sort());
    assert.ok(groups.includes(2) && groups.includes(3));
  }
});

test("the decision record says what the quality is made of", async () => {
  use(TABLE.profile);
  const ranked = await rank(ALL, "complex");
  const of = (id: string) => ranked.find((entry) => entry.id === id)!;
  const terra = of(TERRA);
  assert.deepEqual(
    [terra.publicScore, terra.publicRankings, terra.ownPassShare, terra.benchTests, terra.source],
    [83.3, 5, 0.9, { n: 10, passed: 9 }, "public_rankings_and_equal_tests"]
  );
  assert.ok(Math.abs(terra.qualityNorm - (5 * 0.833 + 0.9) / 6) < 0.001);
  const untested = of("gemini/gemini-3.5-flash");
  assert.deepEqual(
    [untested.benchGroup, untested.publicRankings, untested.ownPassShare, untested.source],
    ["untested", 4, undefined, "public_rankings"]
  );
  const unlisted = of(CODEX);
  assert.deepEqual(
    [unlisted.benchGroup, unlisted.publicScore, unlisted.ownPassShare, unlisted.source],
    ["unranked", undefined, 1, "equal_tests"]
  );
});

test("nothing that happened before moves anything: use, speed, failures of a day, the old ratings", async () => {
  use(TABLE.profile);
  const seen = (ranked: Ranked) => ranked.map(({ id, score }) => [id, score]);
  const clean = {} as Record<Tier, unknown>;
  for (const tier of TIERS) clean[tier] = seen(await rank(ALL, tier));

  // The leaderboard table the ranking read before, and a day of very uneven traffic.
  const { categories } = fixture("quality/lmarena-snapshot-20261122-live-models.json") as {
    categories: Record<string, Array<Record<string, unknown>>>;
  };
  replaceModelIntelligenceBySource(
    QUALITY_SOURCE,
    transformQualitySnapshot(
      Object.fromEntries(
        QUALITY_CATEGORY_PLAN.map(({ category }) => [
          category,
          parseLeaderboardPage(
            { rows: categories[category].map((row) => ({ row })), num_rows_total: 0 },
            category
          ).rows,
        ])
      )
    )
  );
  invalidateFitnessCache();
  const insert = getDbInstance().prepare(
    `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, status, success,
       latency_ms, ttft_ms, error_code, request_class, timestamp)
     VALUES (?, ?, 40, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const traffic = (id: string, latency: number, failedShare: number) => {
    for (let i = 0; i < 100; i++) {
      const failed = i / 100 < failedShare;
      insert.run(
        providerOf(id),
        id.slice(id.indexOf("/") + 1),
        failed ? 0 : 200,
        failed ? "500" : "200",
        failed ? 0 : 1,
        latency,
        latency,
        failed ? "upstream_error" : null,
        ["c0s", "c1s", "c2s", "c3s"][i % 4],
        // Before any "broken right now" window, inside every evidence window.
        new Date(Date.now() - (5 * 60 + i) * 60_000).toISOString()
      );
    }
  };
  ALL.forEach((id, i) => traffic(id, i % 2 ? 90_000 : 200, i % 3 ? 0 : 0.6));
  for (const tier of TIERS) assert.deepEqual(seen(await rank(ALL, tier)), clean[tier], tier);

  // Every piece of usage evidence a candidate can carry, one way and then the other way round.
  const evidence = (odd: number) => (candidate: Record<string, unknown>) => {
    const good = ALL.indexOf(`${candidate.provider}/${candidate.model}`) % 2 === odd;
    const ms = good ? 100 : 90_000;
    const speed = { expectedMs: ms, normalizedMs: ms, samples: 500, successRate: 1, scope: "x" };
    Object.assign(candidate, {
      speedEvidence: speed,
      anyClassSpeedEvidence: speed,
      firstTextEvidence: { medianMs: good ? 50 : 9_000, samples: 500 },
      speedPriorMs: ms,
      failureRate: good ? 0 : 0.9,
      errorRate: good ? 0 : 0.9,
      p95LatencyMs: ms,
      measurementSamples: good ? 9 : 0,
      failureAvoidance: good ? null : { tier: 1, reason: "class_unreliable" },
    });
  };
  for (const tier of TIERS)
    for (const odd of [0, 1])
      assert.deepEqual(seen(await rank(ALL, tier, { patch: evidence(odd) })), clean[tier], tier);
  // The same evidence decides everything without the profile, so it is real evidence.
  delete process.env.ROUTING_BENCH_PROFILE;
  const [even, odd] = [
    await rank(ALL, "simple", { patch: evidence(0) }),
    await rank(ALL, "simple", { patch: evidence(1) }),
  ];
  assert.notDeepEqual(names(even), names(odd));
});

test("a model needs a place in two rankings; with three asked, simple goes to another leader", async () => {
  use(TABLE.profile);
  assert.equal((await rank(ALL, "simple"))[0].id, GROQ);
  process.env.ROUTING_BENCH_MIN_RANKINGS = "3";
  const stricter = await rank(ALL, "simple");
  assert.equal(stricter[0].id, TERRA);
  const groq = stricter.find(({ id }) => id === GROQ)!;
  assert.equal(groq.benchGroup, "unranked");
  assert.ok(groq.score > stricter[0].score, "it waits because of the group, not the score");
  for (const [value, expected] of [
    ["0", 0],
    [" 5 ", 5],
    ["6", 2],
    ["-1", 2],
    ["2.5", 2],
    ["two", 2],
    ["", 2],
    [undefined, 2],
  ] as const)
    assert.equal(
      benchMinRankings({ ROUTING_BENCH_MIN_RANKINGS: value } as never),
      expected,
      `${value}`
    );
  // None asked: a model no list knows competes, but its missing places are not counted as perfect.
  process.env.ROUTING_BENCH_MIN_RANKINGS = "0";
  const open = (await rank([CODEX, OPUS], "complex")).find(({ id }) => id === CODEX)!;
  assert.equal(open.benchGroup, "fit");
  assert.ok(open.qualityNorm <= (5 * 0.8 + 1) / 6);
});

test("only one of ten was tested: it is first, the others follow by their public places", async () => {
  const ten = TABLE.places.complex.slice(0, 10).map(([id]) => id);
  const tested = ten[9];
  const profile = only(ten);
  for (const id of ten)
    if (id !== tested) profile.models[id] = { ...profile.models[id], tiers: {} };
  use(profile);
  for (const tier of TIERS) {
    const ranked = await rank(ten, tier);
    assert.equal(ranked[0].id, tested);
    const rest = ranked.slice(1);
    assert.ok(rest.every(({ benchGroup }) => benchGroup === "untested"));
    assert.equal(new Set(rest.map(({ speedNorm }) => speedNorm)).size, 1, "one shared speed");
    const places = rest.map(({ publicScore }) => publicScore!);
    assert.deepEqual(
      places,
      [...places].sort((a, b) => b - a)
    );
    assert.equal(ranked[0].benchStatus, "active");
  }
});

test("nobody was tested: the public places decide, and listed abilities where no list knows a model", async () => {
  const models = Object.fromEntries(
    ALL.map((id) => [id, { ...TABLE.profile.models[id], tiers: {} }])
  );
  use(only(ALL, models));
  for (const tier of TIERS) {
    const ranked = await rank(ALL, tier);
    const listed = ranked.filter(({ publicScore }) => publicScore !== undefined);
    assert.deepEqual(names(ranked.slice(0, listed.length)), names(listed));
    assert.equal(ranked[0].id, OPUS);
    assert.equal(ranked[0].benchStatus, "no_results");
    const abilities = ranked.slice(listed.length).map(({ qualityNorm }) => qualityNorm);
    assert.ok(abilities.length >= 4);
    assert.deepEqual(
      abilities,
      [...abilities].sort((a, b) => b - a)
    );
  }
});

test("waiting: tested on too few rankings and untested are weighed the same way, unknown means cautious", async () => {
  const cell: Cell = { p50_ms: 5_000, n: 10, ok: 10, passed: 10 };
  const tiers = { simple: cell, medium: cell, complex: cell };
  const place = (score: number, rankings: number) => ({ score, rankings, key: "x" });
  const profile: Profile = {
    ...TABLE.profile,
    models: {
      [FLASH]: { tiers, public: place(10, 2) },
      [OPUS]: { tiers, public: place(70, 1) },
      [SONNET]: { tiers: {}, public: place(70, 5) },
      [HAIKU]: { tiers: {}, public: place(90, 5) },
      [CODEX]: { tiers },
      [ALLAM]: { tiers: {} },
    },
  };
  use(profile);
  for (const tier of TIERS)
    assert.deepEqual(
      names(await rank([ALLAM, CODEX, SONNET, OPUS, HAIKU, FLASH], tier)),
      [FLASH, HAIKU, OPUS, SONNET, CODEX, ALLAM],
      tier
    );
  const parsed = parseBenchProfile(JSON.stringify(profile));
  assert.ok(parsed.ok === true);
  const quality = (id: string, strength = 0) =>
    benchQuality(
      benchStanding(
        parsed.profile,
        { provider: providerOf(id), model: id.split("/")[1] },
        "medium"
      ),
      strength,
      true
    );
  const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} ${b}`);
  close(quality(OPUS), (5 * 0.7 + 1) / 6);
  close(quality(SONNET), (5 * 0.7 + 0.8) / 6);
  close(quality(CODEX, 0.5), (5 * 0.4 + 1) / 6);
  close(quality(ALLAM, 0.5), (5 * 0.4 + 0.8) / 6);
});

test("an untested effort variant never goes before the tested one, also when that one waits", async () => {
  const [LOW, HIGH] = ["codex/gpt-5.6-sol-low", "codex/gpt-5.6-sol-high"];
  const { tiers } = TABLE.profile.models["codex/gpt-5.6-sol"];
  for (const rankings of [5, 1])
    for (const [tested, untested] of [
      [LOW, HIGH],
      [HIGH, LOW],
    ]) {
      const rating = { score: 88.01, rankings, key: "gpt-5-6-sol" };
      use({
        ...TABLE.profile,
        models: {
          [tested]: { tiers, public: rating },
          [untested]: { tiers: {}, public: rating },
          [HAIKU]: TABLE.profile.models[HAIKU],
        },
      });
      for (const tier of TIERS) {
        const order = names(await rank([LOW, HIGH, HAIKU], tier));
        assert.ok(order.includes(tested) && !order.includes(untested), `${tier} ${order}`);
      }
    }
});

test("a file without the rankings: our own tests alone, no ranking asked for", async () => {
  const { rankings: _rankings, ...rest } = TABLE.profile;
  use(rest);
  for (const tier of TIERS) {
    const ranked = await rank(ALL, tier);
    const fit = ranked.filter(({ benchGroup }) => benchGroup === "fit");
    assert.ok(fit.some(({ id }) => id === CODEX));
    for (const entry of fit) assert.equal(entry.qualityNorm, entry.ownPassShare);
    assert.ok(ranked.every((entry) => entry.publicScore === undefined));
    assert.ok(ranked.every(({ benchGroup }) => benchGroup !== "unranked"));
  }
});

test("a malformed public score rejects the whole file", () => {
  const parse = (rating: unknown, rankings: unknown = TABLE.profile.rankings) =>
    parseBenchProfile(
      JSON.stringify({
        ...TABLE.profile,
        rankings,
        models: { ...TABLE.profile.models, [OPUS]: { tiers: {}, public: rating } },
      })
    ).ok;
  assert.equal(parse({ score: 0, rankings: 1 }), true);
  assert.equal(parse({ score: 100, rankings: 5, key: "x", since: "2026-12-29" }), true);
  for (const rating of [
    null,
    [],
    90,
    {},
    { score: 90 },
    { rankings: 3 },
    { score: "90", rankings: 3 },
    { score: -0.1, rankings: 3 },
    { score: 100.1, rankings: 3 },
    { score: null, rankings: 3 },
    { score: 90, rankings: 0 },
    { score: 90, rankings: 6 },
    { score: 90, rankings: 2.5 },
  ])
    assert.equal(parse(rating), false, JSON.stringify(rating));
  for (const rankings of [null, [], "2026-12", 1])
    assert.equal(parse({ score: 90, rankings: 3 }, rankings), false, JSON.stringify(rankings));
});

test("no file: still these rules; a file that breaks or disappears leaves the last good one in use", async () => {
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (message: string) => void warnings.push(String(message));
  try {
    process.env.ROUTING_BENCH_PROFILE = "1";
    process.env.ROUTING_BENCH_PROFILE_FILE = path.join(dir, "none.json");
    const without = await rank([ALLAM, OPUS, GROQ], "complex");
    assert.ok(without.every(({ benchGroup }) => benchGroup === "untested"));
    assert.equal(without[0].benchStatus, "no_results");
    const abilities = without.map(({ qualityNorm }) => qualityNorm);
    assert.ok(abilities[0] >= abilities[1] && abilities[1] >= abilities[2]);
    assert.equal(without[0].id, OPUS, "the one that is listed as able to do the most");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /every model counts as untested/);

    use(TABLE.profile);
    const env = process.env;
    let now = Date.now();
    const later = () => loadBenchProfile(env, (now += 61_000));
    const good = loadBenchProfile(env, now);
    assert.equal(good?.models.size, ALL.length);
    warnings.length = 0;
    fs.writeFileSync(FILE, "{");
    for (let i = 0; i < 3; i++) assert.equal(later(), good, "broken");
    fs.rmSync(FILE);
    for (let i = 0; i < 3; i++) assert.equal(later(), good, "gone");
    assert.equal(warnings.length, 2, "once for each change");
    assert.ok(warnings.every((line) => line.includes("the last good results stay in use")));
    fs.writeFileSync(FILE, JSON.stringify(only([OPUS, SONNET])));
    assert.equal(later()?.models.size, 2, "a new good file is taken");
  } finally {
    console.warn = warn;
  }
});

test("band: near-equal scores are drawn per conversation, never across the groups", async () => {
  use(TABLE.profile);
  const band = 0.035;
  for (const tier of TIERS) {
    const [, best] = TABLE.places[tier][0];
    const inside = TABLE.places[tier].filter(([, score]) => score >= best - 100 * band);
    const first = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const ranked = await rank(ALL, tier, { key: `c${i}`, band });
      first.add(ranked[0].id);
      assert.equal((await rank(ALL, tier, { key: `c${i}`, band }))[0].id, ranked[0].id);
    }
    assert.deepEqual([...first].sort(), inside.map(([id]) => id).sort(), tier);
  }
  // The widest band and one fit model with the worst score: the waiting ones stay behind it.
  const slow: Cell = { p50_ms: 50_000, n: 10, ok: 10, passed: 8 };
  const profile = only([FLASH, OPUS, CODEX, GROQ]);
  profile.models[FLASH] = {
    tiers: { simple: slow, medium: slow, complex: slow },
    public: { score: 5, rankings: 2, key: "x" },
  };
  profile.models[OPUS] = { ...profile.models[OPUS], tiers: {} };
  profile.models[GROQ] = {
    ...profile.models[GROQ],
    tiers: Object.fromEntries(TIERS.map((tier) => [tier, { ...slow, p50_ms: 500, passed: 7 }])),
  };
  use(profile);
  for (const tier of TIERS)
    for (let i = 0; i < 20; i++)
      assert.deepEqual(
        names(await rank([GROQ, CODEX, OPUS, FLASH], tier, { key: `w${i}`, band: 1 })),
        [FLASH, OPUS, CODEX, GROQ]
      );
});

test("models that speak, listen or draw are never candidates; chat models with near names are", async () => {
  const media = [
    "groq/whisper-large-v3",
    "openai/gpt-4o-mini-tts",
    "openai/gpt-4o-transcribe",
    "openai/dall-e-3",
    "openai/gpt-image-1",
    "openai/sora-2",
    "openai/omni-moderation-latest",
    "gemini/veo-3.1-generate",
    "gemini/gemini-3-flash-image",
    "nvidia/black-forest-labs/flux.1-dev",
  ];
  const chat = ["nvidia/nvidia/nemotron-3-nano-omni", "openai/gpt-4o", "nvidia/nvidia/vila-vl"];
  use(TABLE.profile);
  assert.deepEqual(names(await rank([...media, ...chat], "medium")).sort(), [...chat].sort());
});

test("the job and the ranker leave out the same kinds of models, also by what a catalog says they give back", async () => {
  const { saveModelsDevCapabilities, clearModelsDevCapabilities } =
    await import("../../src/lib/modelsDevSync.ts");
  const row = (output: string[]) => ({
    tool_call: false,
    reasoning: false,
    attachment: false,
    structured_output: false,
    temperature: true,
    modalities_input: JSON.stringify(["text"]),
    modalities_output: JSON.stringify(output),
    knowledge_cutoff: null,
    release_date: null,
    last_updated: null,
    status: null,
    family: null,
    open_weights: false,
    limit_context: 8_000,
    limit_input: 8_000,
    limit_output: 4_096,
    interleaved_field: null,
  });
  saveModelsDevCapabilities({
    gemini: { "songbird-3": row(["audio"]), "painter-chat-3": row(["image", "text"]) },
  } as never);
  try {
    use(TABLE.profile);
    const never = [
      "gemini/songbird-3",
      "nvidia/jina/jina-embeddings-v4",
      "openai/house-ocr-latest",
      "gemini/house-music-2.0",
      "nvidia/house/house-t2v-14b",
      "groq/openai/gpt-oss-safeguard-20b",
    ];
    const chat = ["gemini/painter-chat-3", "nvidia/house/voiceover-coder", "openai/gpt-4o"];
    assert.deepEqual(names(await rank([...never, ...chat], "medium")).sort(), [...chat].sort());
  } finally {
    clearModelsDevCapabilities();
  }
});

test("flag off: the candidates are the ones the ranking always had, also those of a full list", () => {
  const model = (id: string) => ({
    provider: providerOf(id),
    model: id.slice(id.indexOf("/") + 1),
    modelStr: id,
    quotaRemaining: 100,
    circuitBreakerState: "CLOSED",
  });
  const kept = ["openai/gpt-realtime-2", "gemini/gemini-3-flash-image", "openai/gpt-4o"];
  const decide = () =>
    rankFitFirstFreeCandidates({
      candidates: [...kept, "nvidia/nvidia/nv-embedqa-e5-v5"].map(model) as never,
      body: ASKS.medium,
      zeroAdditionalCostProviders: ["openai", "gemini", "nvidia"],
      settings: { ...fairSelectionSettings(), qualityFirst: true },
      tiered: { enabled: false, simpleQualityFloor: 0.83, explorationShare: 0 },
    }).ranked.map(({ candidate }) => candidate.modelStr);
  assert.deepEqual(decide().sort(), [...kept].sort());
});

test("through the real handler: the model that served last does not come first again", async () => {
  const { handleComboChat } = await import("../../open-sse/services/combo.ts");
  const sticky = await import("../../open-sse/services/combo/sessionStickiness.ts");
  sticky.__setStickinessConnectionFetcherForTests(async () => null as never);
  sticky.__setStickinessHeadroomFetcherForTests(async () => null as never);
  const models = [GROQ, HAIKU, SONNET];
  const insert = getDbInstance().prepare(
    `INSERT OR IGNORE INTO provider_connections (id,provider,auth_type,name,is_active,test_status,created_at,updated_at) VALUES (?,?,'api_key','fixture',1,'active',datetime('now'),datetime('now'))`
  );
  for (const provider of new Set(models.map(providerOf))) insert.run(`six-${provider}`, provider);
  invalidateDbCache();
  const noop = () => {};
  const send = async (sessionId: string, ...turns: string[]) => {
    const calls: string[] = [];
    const combo = {
      name: "six-way-handler",
      strategy: "auto",
      models: models.map((model) => ({ model })),
      config: {
        maxRetries: 0,
        retryDelayMs: 0,
        selectionPolicy: "fit-first-free",
        zeroAdditionalCostProviders: [...new Set(models.map(providerOf))],
      },
    };
    const response = await handleComboChat({
      body: {
        stream: false,
        messages: turns.flatMap((content, i) => [
          ...(i ? [{ role: "assistant", content: "ok" }] : []),
          { role: "user", content },
        ]),
      },
      combo,
      allCombos: [combo],
      handleSingleModel: async (_body: unknown, model: string) => {
        calls.push(model);
        return Response.json({
          choices: [{ message: { role: "assistant", content: "served" }, finish_reason: "stop" }],
        });
      },
      isModelAvailable: async () => true,
      log: { info: noop, warn: noop, debug: noop, error: noop },
      settings: { modelLockout: { enabled: false } },
      relayOptions: { sessionId },
    } as never);
    assert.equal(response.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 50)); // who served is noted after the answer
    return calls[0];
  };
  const hard = "Refactor the billing module and explain why. ".repeat(100);
  try {
    use(TABLE.profile);
    sticky.clearAllStickyBindings();
    assert.equal(await send("one", "hi"), GROQ);
    assert.equal(await send("one", "hi", hard), SONNET, "same conversation, harder question");
    assert.equal(await send("two", "hi", hard), SONNET, "another one that also began with hi");
    // Without the profile the 15-minute rule still holds.
    clear();
    sticky.clearAllStickyBindings();
    const first = await send("three", "hi");
    assert.equal(await send("three", "hi", hard), first);
  } finally {
    sticky.clearAllStickyBindings();
    sticky.__setStickinessConnectionFetcherForTests(null);
    sticky.__setStickinessHeadroomFetcherForTests(null);
  }
});
