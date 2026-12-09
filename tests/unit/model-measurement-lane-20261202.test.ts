/**
 * Model measurement lane (ROUTING_MODEL_MEASUREMENT, 2026-12-02): every model without a speed record
 * for the request's class gets a fair chance to earn one, under the CURRENT ranking and independent
 * of ROUTING_TIERED_WEIGHTS. Provider plays no part: the draw is uniform over models.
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

import { deriveRequestClass } from "../../open-sse/services/autoCombo/requestClass.ts";
import {
  DEFAULT_MEASUREMENT_QUALITY_FLOOR,
  DEFAULT_MEASUREMENT_SHARE,
  MAX_MEASUREMENT_SHARE,
  measurementSettings,
  requestHasTools,
  type MeasurementSettings,
} from "../../open-sse/services/autoCombo/measurementLane.ts";
import {
  computeSpeedSampleCounts,
  type TieredSettings,
} from "../../open-sse/services/autoCombo/tieredSelection.ts";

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
  "ROUTING_QUALITY_BAND",
  "ROUTING_DURABLE_EVIDENCE",
  "ROUTING_LIGHT_BY_ASK",
  "ROUTING_MODEL_MEASUREMENT",
  "ROUTING_MODEL_MEASUREMENT_SHARE",
  "ROUTING_MODEL_MEASUREMENT_FLOOR",
  "ROUTING_MODEL_MEASUREMENT_TOOLS",
  "ROUTING_NO_TRIAL_ON_DEADLINE",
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
const COMPLEX = {
  stream: true,
  messages: [{ role: "user", content: "Review this log and find the cause. ".repeat(1500) }],
};
const TOOL_LOOP = {
  ...SIMPLE_TOOLS,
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
    measurement?: MeasurementSettings;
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
const ON: MeasurementSettings = {
  enabled: true,
  share: 1,
  qualityFloor: DEFAULT_MEASUREMENT_QUALITY_FLOOR,
  allowTools: false,
};
const measured = (d: Decision) => d.ranked.find((e) => e.factors.measurement)?.factors.measurement;

test("settings: off unless enabled; share 5 % capped at 20 %; floor 0.83; tools off", () => {
  assert.deepEqual(measurementSettings({}), {
    enabled: false,
    share: DEFAULT_MEASUREMENT_SHARE,
    qualityFloor: DEFAULT_MEASUREMENT_QUALITY_FLOOR,
    allowTools: false,
  });
  for (const v of ["1", "true", "YES", " on "])
    assert.equal(measurementSettings({ ROUTING_MODEL_MEASUREMENT: v }).enabled, true, v);
  for (const v of ["0", "", "no", "junk"])
    assert.equal(measurementSettings({ ROUTING_MODEL_MEASUREMENT: v }).enabled, false, v);
  assert.equal(
    measurementSettings({ ROUTING_MODEL_MEASUREMENT_SHARE: "0.5" }).share,
    MAX_MEASUREMENT_SHARE
  );
  assert.equal(measurementSettings({ ROUTING_MODEL_MEASUREMENT_SHARE: "junk" }).share, 0.05);
  assert.equal(measurementSettings({ ROUTING_MODEL_MEASUREMENT_SHARE: "0" }).share, 0);
  assert.equal(measurementSettings({ ROUTING_MODEL_MEASUREMENT_TOOLS: "1" }).allowTools, true);
});

test("request class decides tools; no class counts as tools (safe side)", () => {
  assert.equal(requestHasTools("c0s"), false);
  assert.equal(requestHasTools("c2n"), false);
  assert.equal(requestHasTools("t0s"), true);
  assert.equal(requestHasTools(null), true);
  assert.equal(requestHasTools("garbage"), true);
});

const POOL = [FLASH, OPUS, HAIKU, GROQ, GEMMA];

async function drawn(
  body: Record<string, unknown>,
  extra: Parameters<typeof assembleAndRank>[2],
  n: number
) {
  const picks = new Map<string, number>();
  let lane = 0;
  for (let i = 0; i < n; i++) {
    const d = await assembleAndRank(POOL, body, { ...extra, conversationKey: `conv-${i}` });
    if (measured(d)) {
      lane++;
      const head = order(d)[0];
      picks.set(head, (picks.get(head) ?? 0) + 1);
    }
  }
  return { picks, lane };
}

test("on: a fresh plain ask is served first by an unmeasured model, uniform over models, any provider", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_MODEL_MEASUREMENT: "1" });
  speed(FLASH, 2_000, "c0s"); // FLASH has a record; OPUS, HAIKU, GROQ do not; GEMMA is below the floor
  const { picks, lane } = await drawn(SIMPLE, { measurement: ON }, 90);
  assert.equal(lane, 90, "share 1: every fresh plain ask is a draw");
  assert.deepEqual([...picks.keys()].sort(), [id(GROQ), id(HAIKU), id(OPUS)].sort());
  for (const [model, n] of picks) assert.ok(n >= 12 && n <= 52, `${model} drawn ${n} of 90`);
  const d = await assembleAndRank(POOL, SIMPLE, { measurement: ON, conversationKey: "conv-3" });
  assert.equal(measured(d)!.unmeasuredEligible, 3, "FLASH has a record, GEMMA is below the floor");
  setFlags({});
});

test("a failed try-out falls back to the normal order; nothing else moves", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_MODEL_MEASUREMENT: "1" });
  speed(FLASH, 2_000, "c0s");
  const off = await assembleAndRank(POOL, SIMPLE, {
    measurement: { ...ON, enabled: false },
    conversationKey: "conv-9",
  });
  const on = await assembleAndRank(POOL, SIMPLE, { measurement: ON, conversationKey: "conv-9" });
  const head = order(on)[0];
  assert.deepEqual(
    order(on).slice(1),
    order(off).filter((m) => m !== head)
  );
  assert.ok(
    off.ranked.every((e) => e.factors.measurement === undefined),
    "lane off: untouched"
  );
  // The same conversation key draws the same model.
  const again = await assembleAndRank(POOL, SIMPLE, { measurement: ON, conversationKey: "conv-9" });
  assert.equal(order(again)[0], head);
  setFlags({});
});

test("gates: tools, tool loop, complex ask and a bound conversation are never drawn", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_MODEL_MEASUREMENT: "1" });
  speed(FLASH, 2_000, "c0s");
  assert.equal(
    (await drawn(SIMPLE_TOOLS, { measurement: ON }, 12)).lane,
    0,
    "tools off by default"
  );
  const withTools = await drawn(SIMPLE_TOOLS, { measurement: { ...ON, allowTools: true } }, 12);
  assert.equal(withTools.lane, 12, "allowed when ROUTING_MODEL_MEASUREMENT_TOOLS is on");
  assert.equal(
    (await drawn(TOOL_LOOP, { measurement: { ...ON, allowTools: true } }, 12)).lane,
    0,
    "a tool-loop continuation is never a draw"
  );
  assert.equal((await drawn(COMPLEX, { measurement: ON }, 12)).lane, 0, "complex ask");
  assert.equal(
    (await drawn(SIMPLE, { measurement: ON, priorModel: id(OPUS) }, 12)).lane,
    0,
    "a conversation already bound to a model"
  );
  setFlags({});
});

test("a model with a recent failure or known slow in another class is not drawn", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_MODEL_MEASUREMENT: "1" });
  speed(FLASH, 2_000, "c0s");
  insertRow(HAIKU, {
    latencyMs: 90_000,
    cls: "c0s",
    minutesAgo: 5,
    ok: false,
    code: "routing_deadline",
  });
  for (let i = 0; i < 6; i++)
    insertRow(OPUS, { latencyMs: 30_000, cls: "t2s", minutesAgo: 40 + i });
  const { picks } = await drawn(SIMPLE, { measurement: ON }, 60);
  assert.deepEqual(
    [...picks.keys()],
    [id(GROQ)],
    "HAIKU is failure-demoted and OPUS is known slow"
  );
  setFlags({});
});

test("independent of the weights: works with ROUTING_TIERED_WEIGHTS off, and stays out of the way when it is on", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_MODEL_MEASUREMENT: "1" });
  speed(FLASH, 2_000, "c0s");
  const plain = await assembleAndRank(POOL, SIMPLE, { measurement: ON, conversationKey: "conv-1" });
  assert.ok(measured(plain), "no weights needed");
  assert.equal(plain.ranked[0].factors.tiered, undefined, "ranking is not the tiered one");
  setFlags({
    ROUTING_QUALITY_FIRST: "1",
    ROUTING_TIERED_WEIGHTS: "1",
    ROUTING_MODEL_MEASUREMENT: "1",
  });
  const tiered: TieredSettings = {
    enabled: true,
    evidenceFloor: false,
    simpleQualityFloor: 0.83,
    explorationShare: 0,
  };
  const withWeights = await assembleAndRank(POOL, SIMPLE, {
    measurement: ON,
    tiered,
    conversationKey: "conv-1",
  });
  assert.equal(measured(withWeights), undefined, "tiered selection has its own exploration");
  setFlags({});
});

test("the share is a share: about 5 % of fresh conversations are drawn", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_MODEL_MEASUREMENT: "1" });
  speed(FLASH, 2_000, "c0s");
  const { lane } = await drawn(SIMPLE, { measurement: { ...ON, share: 0.05 } }, 200);
  assert.ok(lane >= 3 && lane <= 24, `${lane} of 200`);
  setFlags({});
});

test("finish what is started: the model closest to a record is drawn until it has one, then the next", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_MODEL_MEASUREMENT: "1" });
  speed(FLASH, 2_000, "c0s");
  speed(GROQ, 2_000, "c0s", 6); // 6 of 10 outcomes
  speed(OPUS, 2_000, "c0s", 3); // 3 of 10; HAIKU has 0
  const first = await drawn(SIMPLE, { measurement: ON }, 40);
  assert.deepEqual(
    [...first.picks.keys()],
    [id(GROQ)],
    "GROQ is closest, so every draw goes to it"
  );
  const d = await assembleAndRank(POOL, SIMPLE, { measurement: ON, conversationKey: "conv-2" });
  assert.equal(measured(d)!.samples, 6);
  assert.equal(measured(d)!.closest, 1);
  // GROQ reaches 10 outcomes: it has a record and leaves the lane; OPUS (3) is next.
  speed(GROQ, 2_000, "c0s", 4);
  const second = await drawn(SIMPLE, { measurement: ON }, 40);
  assert.deepEqual([...second.picks.keys()], [id(OPUS)], "next closest, not an even spread");
  // Models tied at the same progress share the draws.
  speed(OPUS, 2_000, "c0s", 7); // OPUS now has 10 too
  const third = await drawn(SIMPLE, { measurement: ON }, 60);
  assert.deepEqual([...third.picks.keys()], [id(HAIKU)], "only HAIKU is left without a record");
  setFlags({});
});

test("sample counts: outcomes toward a record, failures count, probes and old rows do not", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const row = (model: string, o: Record<string, unknown>) => ({
    provider: "p",
    model,
    success: true,
    latencyMs: 1_000,
    requestClass: "c0s",
    timestamp: at(30),
    ...o,
  });
  const rows = [
    ...Array.from({ length: 4 }, () => row("a", {})),
    row("a", { success: false, errorCode: "routing_deadline", latencyMs: 90_000 }),
    row("a", { source: "routing-canary" }), // a probe: never evidence
    row("a", { timestamp: at(8 * 24 * 60) }), // older than 7 days
    row("a", { requestClass: null }), // no class: evidence of no class
    ...Array.from({ length: 3 }, () => row("b", { requestClass: "c0n" })), // same tier, other class
    ...Array.from({ length: 2 }, () => row("b", {})),
    row("c", { requestClass: "t2s" }), // other tier
  ];
  const counts = computeSpeedSampleCounts(rows, {
    requestClass: "c0s",
    now,
    excludeRoutingCanary: true,
  });
  assert.equal(
    counts.get("p/a"),
    5,
    "4 ok + 1 model failure; probe, old and unclassified rows excluded"
  );
  assert.equal(counts.get("p/b"), 5, "its own class and the rest of the light tier pool together");
  assert.equal(counts.get("p/c"), undefined, "a heavy-tier row says nothing about a light request");
});

test("combo assembly reads per-model records when only the measurement flag is on", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_MODEL_MEASUREMENT: "1" });
  speed(FLASH, 2_000, "c0s");
  const { buildAutoCandidates } = await import("../../open-sse/services/combo.ts");
  const candidates = (await buildAutoCandidates(
    [FLASH, OPUS].map(([provider, model]) => ({
      kind: "model",
      provider,
      modelStr: `${provider}/${model}`,
      stepId: `${provider}/${model}`,
      executionKey: `${provider}/${model}`,
      connectionId: null,
    })) as never,
    "measurement-test",
    null,
    undefined,
    null,
    true,
    { requestClass: deriveRequestClass(SIMPLE) }
  )) as unknown as Array<{ model: string; speedEvidence?: { samples: number } | null }>;
  const byModel = Object.fromEntries(candidates.map((c) => [c.model, c.speedEvidence]));
  assert.ok(byModel[FLASH[1]] && byModel[FLASH[1]]!.samples >= 10, "FLASH has its own record");
  assert.equal(byModel[OPUS[1]], null, "OPUS has none: null, not undefined");
  const samples = Object.fromEntries(
    (candidates as unknown as Array<{ model: string; measurementSamples?: number }>).map((c) => [
      c.model,
      c.measurementSamples,
    ])
  );
  assert.equal(samples[OPUS[1]], 0, "no outcomes yet");
  assert.ok(samples[FLASH[1]]! >= 12, "FLASH has its outcomes counted");
  setFlags({});
});

test("deadline-bound requests are never drawn by the measurement lane", async () => {
  clearRows();
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_MODEL_MEASUREMENT: "1" });
  speed(FLASH, 2_000, "c0s");
  const open = await assembleAndRank(POOL, SIMPLE, { measurement: ON, conversationKey: "conv-1" });
  assert.ok(measured(open), "without a deadline the lane draws");
  const bound = await assembleAndRank(POOL, SIMPLE, {
    measurement: ON,
    conversationKey: "conv-1",
    deadlineBound: true,
  });
  assert.equal(measured(bound), undefined, "a deadline-bound request is not a try-out");
  const plain = await assembleAndRank(POOL, SIMPLE, {
    measurement: { ...ON, enabled: false },
    conversationKey: "conv-1",
  });
  assert.deepEqual(order(bound), order(plain), "the ranking is the lane-free ranking");
  setFlags({});
});

test("wiring: the combo's deadline reaches the policy through the real auto-strategy path", async () => {
  const { randomUUID } = await import("node:crypto");
  const { buildAutoCandidates } = await import("../../open-sse/services/combo.ts");
  const { resolveAutoStrategyOrder } =
    await import("../../open-sse/services/combo/resolveAutoStrategy.ts");
  clearRows();
  speed(FLASH, 2_000, "c0s");
  const targets = POOL.map(([provider, model], i) => ({
    kind: "model" as const,
    provider,
    providerId: provider,
    modelStr: `${provider}/${model}`,
    stepId: `s${i}`,
    executionKey: `s${i}`,
    connectionId: null,
    weight: 1,
    label: null,
  }));
  async function laneDraws(deadline: boolean, flag: boolean) {
    setFlags({
      ROUTING_QUALITY_FIRST: "1",
      ROUTING_MODEL_MEASUREMENT: "1",
      ROUTING_MODEL_MEASUREMENT_SHARE: "0.2",
      ...(flag ? { ROUTING_NO_TRIAL_ON_DEADLINE: "1" } : {}),
    });
    let draws = 0;
    for (let i = 0; i < 80; i++) {
      const requestId = randomUUID();
      const result = await resolveAutoStrategyOrder({
        orderedTargets: targets,
        body: { stream: true, messages: [{ role: "user", content: `hello number ${i}` }] },
        combo: {
          name: "wiring-fixture",
          strategy: "auto",
          models: POOL.map(([p, m]) => `${p}/${m}`),
          config: {
            selectionPolicy: "fit-first-free",
            zeroAdditionalCostProviders: [...new Set(POOL.map(([p]) => p))],
            ...(deadline ? { deadlineAwareRouting: true, comboTimeoutMs: 20000 } : {}),
          },
        },
        config: {},
        settings: null,
        log: { info() {}, warn() {}, error() {}, debug() {} },
        resilienceSettings: { quotaPreflight: { enabled: false } } as never,
        buildAutoCandidates,
        isModelAvailable: async () => true,
        relayOptions: { routingRequestId: requestId, sessionId: `wiring-${i}` },
      });
      assert.ok("orderedTargets" in result);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const row = getDbInstance()
        .prepare("SELECT factors_json FROM routing_decisions WHERE request_id=?")
        .get(requestId) as { factors_json: string } | undefined;
      if (row && row.factors_json.includes('"measurement"')) draws++;
    }
    return draws;
  }
  const baseline = await laneDraws(false, true);
  assert.ok(baseline >= 1, `the lane draws without a deadline (got ${baseline} of 80)`);
  const flagOffDeadline = await laneDraws(true, false);
  assert.ok(flagOffDeadline >= 1, "flag off: a deadline combo is still drawn (today's behaviour)");
  assert.equal(await laneDraws(true, true), 0, "flag on: no draw on a deadline-bound combo");
  setFlags({});
});
