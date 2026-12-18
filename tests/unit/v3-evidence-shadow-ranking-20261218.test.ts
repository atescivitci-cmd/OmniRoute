/**
 * V3 evidence SHADOW mode, through the real tiered ranking (2026-12-18): with the flag on the
 * decision is identical to the decision with the flag off (order, scores, factors, headers inputs),
 * over random pools, tiers and conversations; with the flag off the shadow code is never reached.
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
  DEFAULT_SIMPLE_QUALITY_FLOOR,
  type TieredSettings,
} from "../../open-sse/services/autoCombo/tieredSelection.ts";
import {
  resetV3ShadowRuntimeForTests,
  v3ShadowRuntime,
} from "../../open-sse/services/autoCombo/v3EvidenceShadow.ts";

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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "v3-shadow-ranking-"));
const EVIDENCE = path.join(TMP, "evidence.json");
const LOG = path.join(TMP, "shadow.jsonl");
const ENV_NAMES = [
  "ROUTING_QUALITY_FIRST",
  "ROUTING_TIERED_WEIGHTS",
  "ROUTING_V3_EVIDENCE_SHADOW",
  "ROUTING_V3_EVIDENCE_FILE",
  "ROUTING_V3_EVIDENCE_SHADOW_LOG",
];
function setEnv(env: Record<string, string>) {
  for (const name of ENV_NAMES) delete process.env[name];
  Object.assign(process.env, env);
  resetV3ShadowRuntimeForTests();
}
test.after(() => {
  setEnv({});
  resetDbInstance();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const MIN = 60_000;
type Pair = readonly [string, string];
const OPUS: Pair = ["claude", "claude-opus-4-7"];
const FLASH: Pair = ["gemini", "gemini-3-flash-preview"];
const HAIKU: Pair = ["claude", "claude-haiku-4-5-20251001"];
const GROQ: Pair = ["groq", "openai/gpt-oss-120b"];
const GEMMA: Pair = ["nvidia", "google/gemma-3-4b-it"];
const ALL: Pair[] = [OPUS, FLASH, HAIKU, GROQ, GEMMA];
const id = (pair: Pair) => pair.join("/");

const BODIES: Record<string, Record<string, unknown>> = {
  simple: { stream: true, messages: [{ role: "user", content: "hi, how are you?" }] },
  medium: {
    stream: true,
    messages: [{ role: "user", content: "Write a polite note to my landlord. ".repeat(80) }],
  },
  complex: {
    stream: true,
    messages: [{ role: "user", content: "Review this log and find the cause. ".repeat(1500) }],
  },
};

function speed(pair: Pair, latencyMs: number, cls: string, n = 12) {
  for (let i = 0; i < n; i++) {
    getDbInstance()
      .prepare(
        `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, status, success,
           latency_ms, ttft_ms, error_code, source, request_class, timestamp)
         VALUES (?, ?, 40, 60, '200', 1, ?, ?, NULL, NULL, ?, ?)`
      )
      .run(
        pair[0],
        pair[1],
        latencyMs,
        latencyMs,
        cls,
        new Date(Date.now() - (30 + i) * MIN).toISOString()
      );
  }
}

const TIERED: TieredSettings = {
  enabled: true,
  evidenceFloor: false,
  simpleQualityFloor: DEFAULT_SIMPLE_QUALITY_FLOOR,
  explorationShare: 0,
};

async function rank(pairs: Pair[], body: Record<string, unknown>, conversationKey: string) {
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
    "shadow-test",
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
    tiered: TIERED,
    conversationKey,
    now: 1_800_000_000_000,
  });
}

/** Everything a caller can observe about a decision. */
const observable = (d: Awaited<ReturnType<typeof rank>>) =>
  JSON.stringify({
    ranked: d.ranked.map((e) => [e.candidate.provider, e.candidate.model, e.factors, e.tieBreaker]),
    excluded: d.excluded,
    taskLevel: d.taskLevel,
    taskType: d.taskType,
  });

// A strong nudge for models that are close in score: guarantees some decisions would flip.
function writeEvidence(models: Record<string, unknown>) {
  fs.writeFileSync(
    EVIDENCE,
    JSON.stringify({
      version: 1,
      source: "test",
      generated: "2026-12-18",
      params: { k: 1, clamp: 0.1, shrink_ks: 1 },
      models,
    })
  );
}

function seedSpeed() {
  getDbInstance().prepare("DELETE FROM usage_history").run();
  for (const body of Object.values(BODIES)) {
    const cls = deriveRequestClass(body)!;
    speed(OPUS, 9_000, cls);
    speed(FLASH, 2_500, cls);
    speed(HAIKU, 2_600, cls);
    speed(GROQ, 2_400, cls);
    speed(GEMMA, 2_000, cls);
  }
}

function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

test("flag off: the shadow runtime is never reached, nothing is read or written", async () => {
  seedSpeed();
  writeEvidence({ [id(OPUS)]: { rate: 0.5, n: 100, banded: true } });
  setEnv({
    ROUTING_QUALITY_FIRST: "1",
    ROUTING_TIERED_WEIGHTS: "1",
    ROUTING_V3_EVIDENCE_FILE: EVIDENCE,
    ROUTING_V3_EVIDENCE_SHADOW_LOG: LOG,
  });
  for (const tier of ["simple", "medium", "complex"]) await rank(ALL, BODIES[tier], `c-${tier}`);
  const counters = v3ShadowRuntime().counters();
  assert.equal(counters.decisions, 0);
  assert.equal(counters.noEvidence, 0);
  assert.equal(counters.evidenceLoads, 0);
  assert.equal(fs.existsSync(LOG), false);
});

test("flag on: random pools, tiers and conversations decide exactly as with the flag off", async () => {
  seedSpeed();
  writeEvidence({
    [id(OPUS)]: { rate: 0.99, n: 400, banded: true },
    [id(FLASH)]: { rate: 0.7, n: 400, banded: true },
    [id(HAIKU)]: { rate: 0.95, n: 400, banded: true },
    [id(GROQ)]: { rate: 0.6, n: 400, banded: true },
    [id(GEMMA)]: { rate: 0.2, n: 400, banded: false },
  });
  const rand = lcg(20261218);
  const tiers = ["simple", "medium", "complex"];
  const base = {
    ROUTING_QUALITY_FIRST: "1",
    ROUTING_TIERED_WEIGHTS: "1",
    ROUTING_V3_EVIDENCE_FILE: EVIDENCE,
    ROUTING_V3_EVIDENCE_SHADOW_LOG: LOG,
  };
  let cases = 0;
  for (let i = 0; i < 60; i++) {
    const pool = ALL.filter(() => rand() < 0.7);
    if (pool.length < 2) continue;
    const tier = tiers[Math.floor(rand() * tiers.length)];
    const key = `conv-${i}`;
    setEnv(base);
    const off = observable(await rank(pool, BODIES[tier], key));
    setEnv({ ...base, ROUTING_V3_EVIDENCE_SHADOW: "1" });
    const on = observable(await rank(pool, BODIES[tier], key));
    assert.equal(on, off, `decision changed with the flag on (case ${i}, ${tier})`);
    assert.match(on, /tiered_quality_speed/, "the tiered ranking was active");
    assert.ok(v3ShadowRuntime().counters().decisions >= 1, "the shadow really ran");
    cases += 1;
  }
  assert.ok(cases >= 30, `only ${cases} cases ran`);
});

test("flag on with an invalid or missing evidence file: same decision, shadow silent", async () => {
  seedSpeed();
  const base = {
    ROUTING_QUALITY_FIRST: "1",
    ROUTING_TIERED_WEIGHTS: "1",
    ROUTING_V3_EVIDENCE_SHADOW_LOG: LOG,
  };
  setEnv(base);
  const off = observable(await rank(ALL, BODIES.medium, "c-bad"));
  fs.writeFileSync(EVIDENCE, "{ not json");
  setEnv({ ...base, ROUTING_V3_EVIDENCE_SHADOW: "1", ROUTING_V3_EVIDENCE_FILE: EVIDENCE });
  assert.equal(observable(await rank(ALL, BODIES.medium, "c-bad")), off);
  assert.equal(v3ShadowRuntime().counters().noEvidence >= 1, true);
  setEnv({
    ...base,
    ROUTING_V3_EVIDENCE_SHADOW: "1",
    ROUTING_V3_EVIDENCE_FILE: path.join(TMP, "does-not-exist.json"),
  });
  assert.equal(observable(await rank(ALL, BODIES.medium, "c-bad")), off);
  assert.equal(v3ShadowRuntime().counters().flips, 0);
});

test("flag on: a flip is logged against the real pick and the real pick is untouched", async () => {
  seedSpeed();
  // First find the real order, then reward the runner-up and penalise the leader.
  const base = {
    ROUTING_QUALITY_FIRST: "1",
    ROUTING_TIERED_WEIGHTS: "1",
    ROUTING_V3_EVIDENCE_FILE: EVIDENCE,
    ROUTING_V3_EVIDENCE_SHADOW_LOG: LOG,
  };
  setEnv(base);
  const real = await rank(ALL, BODIES.simple, "c-flip");
  const ids = real.ranked.map((e) => `${e.candidate.provider}/${e.candidate.model}`);
  const gap = real.ranked[0].factors.score - real.ranked[1].factors.score;
  assert.ok(gap < 0.2, `fixture gap too large to flip (${gap})`);
  writeEvidence({
    [ids[0]]: { rate: 0.2, n: 1000, banded: true },
    [ids[1]]: { rate: 0.99, n: 1000, banded: true },
    [ids[2]]: { rate: 0.6, n: 1000, banded: true },
  });
  setEnv({ ...base, ROUTING_V3_EVIDENCE_SHADOW: "1" });
  const decision = await rank(ALL, BODIES.simple, "c-flip");
  assert.equal(
    decision.ranked.map((e) => `${e.candidate.provider}/${e.candidate.model}`)[0],
    ids[0],
    "real pick unchanged"
  );
  const runtime = v3ShadowRuntime();
  await runtime.flush();
  const counters = runtime.counters();
  assert.equal(counters.decisions, 1);
  assert.equal(counters.flips, 1, "the fixture is built so the nudge flips this decision");
  assert.equal(counters.same, 0);
  const line = JSON.parse(fs.readFileSync(LOG, "utf8").trim().split("\n").pop()!);
  assert.equal(line.actualPick, ids[0].toLowerCase());
  assert.notEqual(line.shadowPick, line.actualPick);
  assert.equal(line.tier, "simple");
});
