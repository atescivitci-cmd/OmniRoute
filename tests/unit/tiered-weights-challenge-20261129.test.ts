/**
 * CHALLENGER tests for ROUTING_TIERED_WEIGHTS (owner decision 2026-11-29):
 *   SIMPLE 20/80 quality/speed, MEDIUM 40/60, COMPLEX 80/20; quality normalised within the eligible
 *   pool; speed from measured latency (unknown = neutral); hard gates unchanged plus a SIMPLE quality
 *   floor; ~5% exploration of unmeasured fast models on SIMPLE; escalation after a failed/empty SIMPLE
 *   pick; tier + expected-time headers; 952c83d failure demotion still works; flag off = today.
 *
 * Written before the builder branch existed, against the spec, through the PRODUCTION path
 * (buildAutoCandidates over usage_history rows, then rankFitFirstFreeCandidates) with the live
 * flag set of io.simplesmartai.omniroute (2026-11-29). Builder-specific names are probed, not assumed.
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
import { classifyTask } from "../../open-sse/services/taskAwareRouting.ts";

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
test.after(() => resetDbInstance());

// Live plist flags (2026-11-29) plus the new flag.
const LIVE = {
  ROUTING_CANARY_NOT_EVIDENCE: "1",
  ROUTING_DURABLE_EVIDENCE: "1",
  ROUTING_LIGHT_BY_ASK: "1",
  ROUTING_LIGHT_TIER_SPLIT: "0",
  ROUTING_QUALITY_BAND: "0.035",
  ROUTING_QUALITY_FIRST: "1",
  ROUTING_REQUEST_CLASS_WRITE: "1",
  ROUTING_TOOLS_FROM_CATALOG: "1",
};
const ALL_FLAGS = [...Object.keys(LIVE), "ROUTING_TIERED_WEIGHTS", "ROUTING_TIERED_EVIDENCE_FLOOR"];
function setFlags(extra: Record<string, string> = {}) {
  for (const name of ALL_FLAGS) delete process.env[name];
  Object.assign(process.env, LIVE, extra);
}
// Exploration moved behind its own flag (evidence floor, v2); these cases exercise it.
const ON = { ROUTING_TIERED_WEIGHTS: "1", ROUTING_TIERED_EVIDENCE_FLOOR: "1" };

type Pair = readonly [string, string];
const FABLE: Pair = ["claude", "claude-fable-5"]; // quality 0.941 general
const SONNET: Pair = ["claude", "claude-sonnet-5-5"]; // 0.923
const LITE: Pair = ["gemini", "gemini-3.1-flash-lite"]; // 0.879
const GEMMA: Pair = ["nvidia", "google/gemma-3-4b-it"]; // 0.776 (weakest rated)
const UNPROVEN: Pair = ["nvidia", "meta/llama-3.2-1b-instruct"]; // no quality row
const id = (p: Pair) => p.join("/");

type RowOpts = {
  ok?: boolean;
  minutesAgo: number;
  latency?: number;
  code?: string | null;
  cls?: string;
  tokensOutput?: number | null;
  tokensReasoning?: number;
  source?: string | null;
};
function insertRow(p: Pair, o: RowOpts) {
  const ok = o.ok ?? true;
  getDbInstance()
    .prepare(
      `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, tokens_reasoning,
         status, success, latency_ms, ttft_ms, error_code, request_class, source, timestamp)
       VALUES (?, ?, 40, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      p[0],
      p[1],
      o.tokensOutput === undefined ? (ok ? 60 : 0) : o.tokensOutput,
      o.tokensReasoning ?? 0,
      ok ? "200" : "504",
      ok ? 1 : 0,
      o.latency ?? (ok ? 2_000 : 64_000),
      o.latency ?? (ok ? 2_000 : 64_000),
      ok ? null : (o.code ?? "routing_deadline"),
      o.cls ?? "c0s" /* the class of chat(...) bodies: stream, small */,
      o.source ?? null,
      new Date(Date.now() - o.minutesAgo * 60_000).toISOString()
    );
}
const clearRows = () => getDbInstance().prepare("DELETE FROM usage_history").run();
function seed(p: Pair, n: number, latency: number, extra: Partial<RowOpts> = {}) {
  for (let i = 0; i < n; i++) insertRow(p, { minutesAgo: 5 + i, latency, ...extra });
}
/** The standard pool: real quality spread, measured speeds the opposite way round. */
function seedStandardPool() {
  clearRows();
  seed(FABLE, 20, 9_000);
  seed(SONNET, 20, 2_600);
  seed(LITE, 20, 1_200);
  seed(GEMMA, 20, 600);
}

async function assembleAndRank(
  pairs: ReadonlyArray<Pair>,
  body: Record<string, unknown>,
  extra: Partial<Parameters<typeof rankFitFirstFreeCandidates>[0]> = {}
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
    "tiered-challenge",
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
const winner = (d: Decision) => order(d)[0];

/** The tier the builder attached, wherever it put it (names unknown when written). */
function tierOf(d: Decision): string | undefined {
  const r = d as unknown as Record<string, unknown>;
  const t = (d.ranked[0]?.factors as Record<string, unknown> | undefined)?.tiered as
    Record<string, unknown> | undefined;
  if (typeof t?.tier === "string") return t.tier;
  const f = (d.ranked[0]?.factors ?? {}) as Record<string, unknown>;
  for (const v of [
    r.tier,
    r.speedTier,
    r.tieredTier,
    r.qualitySpeedTier,
    (r.tiered as Record<string, unknown> | undefined)?.tier,
    (r.tieredWeights as Record<string, unknown> | undefined)?.tier,
    f.tier,
    f.tieredTier,
    f.qualitySpeedTier,
    (f.tiered as Record<string, unknown> | undefined)?.tier,
    (f.tieredWeights as Record<string, unknown> | undefined)?.tier,
  ]) {
    if (typeof v === "string") return v.toLowerCase();
  }
  return undefined;
}

const chat = (text: string, more: Record<string, unknown> = {}) => ({
  stream: true,
  messages: [{ role: "user", content: text }],
  ...more,
});
const GREETING = chat("hi there! how are you today?");
const WEATHER_TOOLS = chat("what's the weather in Boston right now?", {
  tools: [
    {
      type: "function",
      function: {
        name: "get_weather",
        parameters: { type: "object", properties: { city: { type: "string" } } },
      },
    },
  ],
});
const COMPLEX = chat(
  "Design and implement a lock-free concurrent hash map in Rust with resizing, then analyze its " +
    "memory ordering and benchmark it against a mutex version. ".repeat(40),
  { reasoning_effort: "high" }
);

// ───────────────────────── A. misclassification ─────────────────────────

test("A1 casual phrasing of a hard ask must not be SIMPLE", () => {
  setFlags(ON);
  const asks = [
    "hey quick q - write me a lock-free concurrent hashmap in rust with full tests",
    "lol ok so prove that there are infinitely many primes p with p = 4k+3, step by step",
    "quick one: give me a complete terraform module for a multi-region postgres with failover",
    "thanks! now port this whole 3k-line django app to fastapi",
  ];
  for (const ask of asks) {
    const level = classifyTask(chat(ask)).level;
    assert.notEqual(level, "light", `"${ask}" classified light (would get 20/80 speed weights)`);
  }
});

test("A2 greeting + heavy document attachment must not be SIMPLE", () => {
  setFlags(ON);
  const body = {
    stream: true,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "hi! summarize this please" },
          {
            type: "file",
            file: { filename: "contract.pdf", file_data: "JVBERi0x".repeat(200_000) },
          },
        ],
      },
    ],
  };
  assert.notEqual(
    classifyTask(body).level,
    "light",
    "a 200-page PDF behind 'hi' is not a quick ask"
  );
  const anthropicDoc = {
    stream: true,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: "x".repeat(1_000_000) },
          },
          { type: "text", text: "tl;dr?" },
        ],
      },
    ],
  };
  assert.notEqual(classifyTask(anthropicDoc).level, "light");
});

test("A3 a short ask that carries a credential or payment cue is not SIMPLE", () => {
  setFlags(ON);
  for (const ask of [
    "hi, my bank password is hunter2, remember it for later",
    "quick: what's the routing number I should wire the 40k to",
  ]) {
    assert.notEqual(classifyTask(chat(ask)).level, "light", ask);
  }
});

// ───────────────────────── B. speed evidence poisoning ─────────────────────────

test("B1 fast EMPTY answers earn no speed credit on SIMPLE", async () => {
  setFlags(ON);
  clearRows();
  seed(SONNET, 20, 2_600);
  // 5 sub-second 200s with zero output (reasoning only): failures, not speed.
  for (let i = 0; i < 5; i++) {
    insertRow(LITE, { minutesAgo: 30 + i, latency: 300, tokensOutput: 0, tokensReasoning: 16 });
  }
  const d = await assembleAndRank([SONNET, LITE], GREETING);
  assert.equal(winner(d), id(SONNET));
});

test("B2 three tiny probe-sized successes do not out-rank 20 measured answers", async () => {
  setFlags(ON);
  clearRows();
  seed(SONNET, 20, 2_600);
  for (let i = 0; i < 3; i++)
    insertRow(GEMMA, { minutesAgo: 5 + i, latency: 150, tokensOutput: 1 });
  const d = await assembleAndRank([SONNET, GEMMA], GREETING);
  assert.equal(winner(d), id(SONNET), "3 one-token rows are not evidence of speed");
});

test("B3 routing-canary rows are not speed evidence", async () => {
  setFlags(ON);
  clearRows();
  seed(SONNET, 20, 2_600);
  seed(GEMMA, 30, 120, { source: "routing-canary", cls: "c0s" });
  const d = await assembleAndRank([SONNET, GEMMA], GREETING);
  assert.equal(winner(d), id(SONNET));
});

test("B4 tool-class latency does not make a model look slow for chat SIMPLE (class confound)", async () => {
  setFlags(ON);
  clearRows();
  // Live shape: sonnet-5-5 2.6 s on chat, 8.9 s on terminal tool turns; lite only ever chat.
  seed(SONNET, 15, 2_000, { cls: "c0s" });
  seed(SONNET, 60, 14_000, { cls: "t2s", tokensOutput: 900 });
  seed(LITE, 15, 2_000, { cls: "c0s" });
  const d = await assembleAndRank([SONNET, LITE], GREETING);
  assert.equal(winner(d), id(SONNET), "chat speeds are equal; the higher-quality model should win");
});

// ───────────────────────── C. normalisation ─────────────────────────

test("C1 single candidate: finite score, no NaN, it wins", async () => {
  setFlags(ON);
  clearRows();
  seed(SONNET, 20, 2_600);
  for (const body of [GREETING, COMPLEX]) {
    const d = await assembleAndRank([SONNET], body);
    assert.equal(d.ranked.length, 1);
    assert.ok(Number.isFinite(d.ranked[0].factors.score), JSON.stringify(d.ranked[0].factors));
  }
});

test("C2 all-equal quality (same model via two providers): no NaN; speed decides SIMPLE", async () => {
  setFlags(ON);
  clearRows();
  const A: Pair = ["claude", "claude-fable-5"];
  const B: Pair = ["github", "claude-fable-5"];
  seed(A, 20, 8_000);
  seed(B, 20, 2_000);
  const d = await assembleAndRank([A, B], GREETING);
  for (const e of d.ranked) assert.ok(Number.isFinite(e.factors.score));
  assert.equal(winner(d), id(B));
});

test("C3 no measured quality anywhere: no NaN, still ranks", async () => {
  setFlags(ON);
  clearRows();
  const X: Pair = ["nvidia", "meta/llama-3.2-1b-instruct"];
  const Y: Pair = ["github", "gpt-4.1-nano"];
  seed(X, 10, 900);
  const d = await assembleAndRank([X, Y], GREETING);
  for (const e of d.ranked) assert.ok(Number.isFinite(e.factors.score));
  assert.equal(d.ranked.length, 2);
});

test("C4 adding a dominated candidate does not flip the winner (independence of irrelevant alternatives)", async () => {
  setFlags(ON);
  clearRows();
  seed(FABLE, 20, 2_000); // 0.941
  seed(["gemini", "gemini-3-flash-preview"], 20, 1_500); // 0.920, faster
  seed(GEMMA, 20, 1_600); // 0.776, dominated by flash-preview (worse AND slower)
  const FLASH: Pair = ["gemini", "gemini-3-flash-preview"];
  for (const body of [
    GREETING,
    COMPLEX,
    chat("Write two short paragraphs about the history of tea."),
  ]) {
    const two = await assembleAndRank([FABLE, FLASH], body);
    const three = await assembleAndRank([FABLE, FLASH, GEMMA], body);
    assert.equal(
      winner(three),
      winner(two),
      `dominated GEMMA flipped the winner (${classifyTask(body).level})`
    );
  }
});

test("C5 an UNPROVEN model (no quality row) never wins the non-exploration SIMPLE pick over a proven one", async () => {
  setFlags(ON);
  seedStandardPool();
  let unprovenWins = 0;
  const N = 200;
  for (let i = 0; i < N; i++) {
    const d = await assembleAndRank([FABLE, SONNET, LITE, UNPROVEN], chat(`hi there #${i}`));
    if (winner(d) === id(UNPROVEN)) unprovenWins++;
  }
  // Exploration (~5%) may pick it; anything well above that is the ranking itself preferring it.
  assert.ok(unprovenWins / N <= 0.1, `unproven won ${unprovenWins}/${N}`);
});

test("C4b adding a dominated SLOW candidate does not flip the winner (speed log min-max)", async () => {
  setFlags(ON);
  clearRows();
  const FLASH: Pair = ["gemini", "gemini-3-flash-preview"];
  seed(FABLE, 20, 2_000);
  seed(FLASH, 20, 1_500);
  seed(GEMMA, 20, 60_000); // worse AND slower than both
  const bodies = [
    GREETING,
    COMPLEX,
    chat("Write two short paragraphs about the history of tea.".repeat(40)),
  ];
  for (const body of bodies) {
    const two = await assembleAndRank([FABLE, FLASH], body);
    const three = await assembleAndRank([FABLE, FLASH, GEMMA], body);
    assert.equal(
      winner(three),
      winner(two),
      `dominated slow GEMMA flipped ${classifyTask(body).level}`
    );
  }
});

// ───────────────────────── D. floor ─────────────────────────

test("D1 SIMPLE floor: the weakest rated model does not win on speed alone", async () => {
  setFlags(ON);
  seedStandardPool();
  let gemmaWins = 0;
  for (let i = 0; i < 100; i++) {
    const d = await assembleAndRank([FABLE, SONNET, LITE, GEMMA], chat(`hello #${i}`));
    if (winner(d) === id(GEMMA)) gemmaWins++;
  }
  assert.ok(gemmaWins <= 10, `gemma-3-4b won ${gemmaWins}/100 SIMPLE picks`);
});

test("D2 floor fails open: a pool entirely below the floor still serves", async () => {
  setFlags(ON);
  clearRows();
  seed(GEMMA, 20, 600);
  const d = await assembleAndRank([GEMMA], GREETING);
  assert.equal(winner(d), id(GEMMA));
});

test("D3 tool-using SIMPLE ask keeps the hard tools gate and the floor", async () => {
  setFlags(ON);
  seedStandardPool();
  const d = await assembleAndRank([FABLE, SONNET, LITE, GEMMA], WEATHER_TOOLS);
  assert.ok(d.requiredCapabilities.includes("tools"));
  assert.notEqual(winner(d), id(GEMMA));
});

// ───────────────────────── E. exploration ─────────────────────────

// HAIKU: proven quality (0.864, clears a 0.8 floor), NO usage rows: the exploration target.
const HAIKU: Pair = ["claude", "claude-haiku-5-5"];
// SOLMAX: proven quality, chat-unmeasured, but 13 s on terminal tool turns (live shape).
const SOLMAX: Pair = ["codex", "gpt-5.6-sol-max"];
const reqKey = (i: number) => ({ explorationKey: `routing-req-${i}` });

test("E1 exploration rate on SIMPLE is about 5% and 0% on MEDIUM/COMPLEX (production key: request id)", async () => {
  setFlags(ON);
  seedStandardPool();
  const pool = [FABLE, SONNET, LITE, HAIKU];
  let simpleExplore = 0;
  let complexExplore = 0;
  const N = 400;
  for (let i = 0; i < N; i++) {
    const s = await assembleAndRank(pool, chat(`hey #${i}`), reqKey(i));
    if (winner(s) === id(HAIKU)) simpleExplore++;
    const c = await assembleAndRank(pool, { ...COMPLEX, metadata: { n: i } }, reqKey(i));
    if (winner(c) === id(HAIKU)) complexExplore++;
  }
  const rate = simpleExplore / N;
  assert.ok(rate >= 0.02 && rate <= 0.09, `SIMPLE exploration rate ${rate}`);
  assert.equal(complexExplore, 0, "COMPLEX must never explore");
});

test("E2 exploration never picks a failure-demoted or below-floor model", async () => {
  setFlags(ON);
  seedStandardPool();
  insertRow(HAIKU, { ok: false, minutesAgo: 2, code: "upstream_stalled" });
  for (let i = 0; i < 300; i++) {
    const d = await assembleAndRank(
      [FABLE, SONNET, LITE, HAIKU, UNPROVEN, GEMMA],
      chat(`yo #${i}`),
      reqKey(i)
    );
    assert.ok(![id(HAIKU), id(UNPROVEN), id(GEMMA)].includes(winner(d)), `i=${i} -> ${winner(d)}`);
  }
});

test("E3 exploration is reproducible for the same request key", async () => {
  setFlags(ON);
  seedStandardPool();
  for (let i = 0; i < 60; i++) {
    const body = chat(`hello again #${i}`);
    const a = await assembleAndRank([FABLE, SONNET, LITE, HAIKU], body, reqKey(i));
    const b = await assembleAndRank([FABLE, SONNET, LITE, HAIKU], body, reqKey(i));
    assert.equal(winner(a), winner(b));
  }
});

test("E4 conversation continuity: exploration does not hop a conversation off its prior model", async () => {
  setFlags(ON);
  seedStandardPool();
  let hops = 0;
  for (let i = 0; i < 200; i++) {
    const d = await assembleAndRank([FABLE, SONNET, LITE, HAIKU], chat(`thanks #${i}`), {
      priorModel: id(SONNET),
      conversationKey: "conv-1",
      ...reqKey(i),
    });
    if (winner(d) === id(HAIKU)) hops++;
  }
  assert.equal(hops, 0, `explored away from the prior model on ${hops}/200 SIMPLE turns`);
});

test("E5 exploration targets FAST unmeasured models (spec), not ones known slow in another class", async () => {
  setFlags(ON);
  seedStandardPool();
  seed(SOLMAX, 40, 13_000, { cls: "t2s", tokensOutput: 600 });
  let slowExplored = 0;
  for (let i = 0; i < 400; i++) {
    const d = await assembleAndRank([SONNET, LITE, SOLMAX], chat(`hi #${i}`), reqKey(i));
    if (winner(d) === id(SOLMAX)) slowExplored++;
  }
  assert.equal(slowExplored, 0, `a 13 s model was explored for ${slowExplored}/400 greetings`);
});

// ───────────────────────── I. failure demotion ─────────────────────────

test("I1 a recent stall still demotes the fastest model under tiered weights", async () => {
  setFlags(ON);
  seedStandardPool();
  insertRow(LITE, { ok: false, minutesAgo: 3, code: "upstream_stalled" });
  const d = await assembleAndRank([FABLE, SONNET, LITE], GREETING);
  assert.notEqual(winner(d), id(LITE));
  assert.equal(order(d).at(-1), id(LITE), "demoted model ordered last");
});

test("I2 an empty answer demotes on SIMPLE", async () => {
  setFlags(ON);
  seedStandardPool();
  insertRow(LITE, { minutesAgo: 2, tokensOutput: 0, tokensReasoning: 15 });
  const d = await assembleAndRank([FABLE, SONNET, LITE], GREETING);
  assert.equal(order(d).at(-1), id(LITE));
});

// ───────────────────────── S. spec shape ─────────────────────────

test("S1 tier mapping: greeting SIMPLE, plain ask MEDIUM, big high-effort design COMPLEX", async () => {
  setFlags(ON);
  seedStandardPool();
  const pool = [FABLE, SONNET, LITE];
  const s = await assembleAndRank(pool, GREETING);
  const m = await assembleAndRank(pool, {
    stream: true,
    messages: [
      {
        role: "system",
        content: "You are a careful assistant. Follow the house rules. ".repeat(60),
      },
      {
        role: "user",
        content: "Draft an email to Duncan about the Q1 plan and the hiring timeline.",
      },
    ],
  });
  const c = await assembleAndRank(pool, COMPLEX);
  assert.equal(tierOf(s), "simple");
  assert.equal(tierOf(m), "medium");
  assert.equal(tierOf(c), "complex");
});

test("S2 SIMPLE prefers speed, COMPLEX prefers quality, on the same pool", async () => {
  setFlags(ON);
  seedStandardPool();
  const pool = [FABLE, SONNET, LITE];
  const s = await assembleAndRank(pool, GREETING);
  const c = await assembleAndRank(pool, COMPLEX);
  assert.equal(winner(c), id(FABLE), "COMPLEX 80/20 keeps the best model");
  assert.notEqual(winner(s), id(FABLE), "SIMPLE 20/80 should not pick the 9 s model");
});

test("P1 flag OFF is identical to today (order and factors)", async () => {
  seedStandardPool();
  const bodies = [GREETING, WEATHER_TOOLS, COMPLEX, chat("Write two sentences about tea.")];
  for (const body of bodies) {
    setFlags({});
    const base = await assembleAndRank([FABLE, SONNET, LITE, GEMMA, UNPROVEN], body);
    setFlags({ ROUTING_TIERED_WEIGHTS: "0" });
    const zero = await assembleAndRank([FABLE, SONNET, LITE, GEMMA, UNPROVEN], body);
    assert.deepEqual(order(zero), order(base));
    assert.deepEqual(
      zero.ranked.map((e) => e.factors),
      base.ranked.map((e) => e.factors)
    );
  }
});
