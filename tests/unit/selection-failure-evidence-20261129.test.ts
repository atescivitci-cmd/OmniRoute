/**
 * Failure evidence in model selection (2026-11-29).
 *
 * Live, keys cammy-orchestrator and busola, request class c0n, last 24 h:
 *  - nvidia/moonshotai/kimi-k3.1-pro: 9 requests, 0 successes, every one a 504 routing_deadline or
 *    upstream_stalled after 32 to 65 s with no output, spread 2 to 180 minutes apart. Still chosen.
 *  - gemini/gemini-3.5-flash: 200 rows with 0 output tokens (15 to 17 reasoning tokens, empty
 *    answer) counted as successes; selected 19 times that day.
 * Expected: a stall or an empty answer is a failure of the model; a model failing most requests
 * of the request's class, or that just stalled / answered empty, is ordered after the reliable
 * candidates (never excluded by this: it still serves when nothing else is eligible).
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
import { getModelEvidenceRows, getModelLatencyStats } from "../../src/lib/usageDb.ts";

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

const FLAGS = ["ROUTING_QUALITY_FIRST", "ROUTING_DURABLE_EVIDENCE", "ROUTING_QUALITY_BAND"];
function setFlags(flags: Record<string, string>) {
  for (const name of FLAGS) delete process.env[name];
  Object.assign(process.env, flags);
}

type RowOpts = {
  ok?: boolean;
  minutesAgo: number;
  code?: string | null;
  status?: string;
  cls?: string;
  tokensOutput?: number;
  tokensReasoning?: number;
};
function insertRow(provider: string, model: string, o: RowOpts) {
  const ok = o.ok ?? true;
  getDbInstance()
    .prepare(
      `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, tokens_reasoning,
         status, success, latency_ms, ttft_ms, error_code, request_class, timestamp)
       VALUES (?, ?, 40, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
    )
    .run(
      provider,
      model,
      o.tokensOutput ?? (ok ? 60 : 0),
      o.tokensReasoning ?? 0,
      o.status ?? (ok ? "200" : "504"),
      ok ? 1 : 0,
      ok ? 2_000 : 64_000,
      ok ? null : (o.code ?? "routing_deadline"),
      o.cls ?? "c0n",
      new Date(Date.now() - o.minutesAgo * 60_000).toISOString()
    );
}
const clearRows = () => getDbInstance().prepare("DELETE FROM usage_history").run();

// HIGH outranks LOW on quality, so without failure evidence HIGH is always first.
const HIGH = ["claude", "claude-opus-4-7"] as const;
const LOW = ["nvidia", "google/gemma-3-4b-it"] as const;
const id = (pair: readonly [string, string]) => pair.join("/");

const CHAT = {
  stream: false,
  messages: [{ role: "user", content: "Write two sentences about the history of tea." }],
};
const TOOLS_CHAT = {
  ...CHAT,
  stream: true,
  tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
};

async function assembleAndRank(
  pairs: ReadonlyArray<readonly [string, string]>,
  body: Record<string, unknown>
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
    "failure-evidence-test",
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
  });
}
type Decision = Awaited<ReturnType<typeof assembleAndRank>>;
const order = (d: Decision) => d.ranked.map((e) => `${e.candidate.provider}/${e.candidate.model}`);
const factorsOf = (d: Decision, pair: readonly [string, string]) =>
  d.ranked.find((e) => `${e.candidate.provider}/${e.candidate.model}` === id(pair))!.factors;

/** The live kimi pattern: 9 class-c0n deadline stalls spread so no 30 min window holds 3. */
function insertSpreadStalls(pair: readonly [string, string], count = 9) {
  for (let i = 0; i < count; i++) {
    insertRow(pair[0], pair[1], {
      ok: false,
      minutesAgo: 20 + i * 40,
      code: i % 2 ? "upstream_stalled" : "routing_deadline",
    });
  }
}

test("quality-first: 0/9 stalls on this request class demote the model below a reliable one", async () => {
  setFlags({ ROUTING_QUALITY_FIRST: "1" });
  clearRows();
  insertSpreadStalls(HIGH);
  for (let i = 0; i < 10; i++) insertRow(...LOW, { minutesAgo: 30 + i });
  const d = await assembleAndRank([HIGH, LOW], CHAT);
  assert.deepEqual(order(d), [id(LOW), id(HIGH)], "demoted, not excluded");
  const fa = factorsOf(d, HIGH).failureAvoidance!;
  assert.equal(fa.reason, "class_unreliable");
  assert.equal(fa.requestClass, "c0n");
  assert.equal(fa.samples, 9);
  assert.equal(fa.successes, 0);
  assert.equal(factorsOf(d, LOW).failureAvoidance, undefined);
  setFlags({});
});

test("quality-first band: a demoted model is never a band member", async () => {
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_QUALITY_BAND: "1" });
  clearRows();
  insertSpreadStalls(HIGH);
  const d = await assembleAndRank([HIGH, LOW], CHAT);
  assert.equal(order(d)[0], id(LOW));
  assert.equal(factorsOf(d, HIGH).qualityBandMember, false);
  setFlags({});
});

test("blended ranking (quality-first off) applies the same demotion", async () => {
  setFlags({});
  clearRows();
  insertSpreadStalls(HIGH);
  // Tool-class successes keep the model's 24 h rate over every class above any hard veto.
  for (let i = 0; i < 12; i++) insertRow(...HIGH, { minutesAgo: 25 + i, cls: "t0s" });
  for (let i = 0; i < 10; i++) insertRow(...LOW, { minutesAgo: 30 + i });
  const d = await assembleAndRank([HIGH, LOW], CHAT);
  assert.deepEqual(order(d), [id(LOW), id(HIGH)]);
  assert.equal(factorsOf(d, HIGH).failureAvoidance?.reason, "class_unreliable");
});

test("the class verdict is per request class: a model is not demoted for work it does well", async () => {
  setFlags({ ROUTING_QUALITY_FIRST: "1" });
  clearRows();
  insertSpreadStalls(HIGH);
  for (let i = 0; i < 12; i++) insertRow(...HIGH, { minutesAgo: 25 + i, cls: "t0s" });
  const d = await assembleAndRank([HIGH, LOW], TOOLS_CHAT);
  assert.equal(deriveRequestClass(TOOLS_CHAT), "t0s");
  assert.equal(order(d)[0], id(HIGH));
  assert.equal(factorsOf(d, HIGH).failureAvoidance, undefined);
  setFlags({});
});

test("one stall: strong demotion for 15 minutes, then the model is back; one failure never sticks", async () => {
  setFlags({ ROUTING_QUALITY_FIRST: "1" });
  clearRows();
  insertRow(...HIGH, { ok: false, minutesAgo: 5, code: "upstream_stalled" });
  const now = await assembleAndRank([HIGH, LOW], CHAT);
  assert.deepEqual(order(now), [id(LOW), id(HIGH)]);
  const fa = factorsOf(now, HIGH).failureAvoidance!;
  assert.equal(fa.reason, "recent_stall");
  assert.equal(fa.tier, 2);
  assert.equal(fa.code, "upstream_stalled");

  clearRows();
  insertRow(...HIGH, { ok: false, minutesAgo: 16, code: "upstream_stalled" });
  const later = await assembleAndRank([HIGH, LOW], CHAT);
  assert.equal(order(later)[0], id(HIGH), "the avoidance lifted after its window");
  assert.equal(factorsOf(later, HIGH).failureAvoidance, undefined);
  setFlags({});
});

test("a 200 with no output (reasoning only) is an empty answer: a failure, demoted for 15 minutes", async () => {
  setFlags({ ROUTING_QUALITY_FIRST: "1" });
  clearRows();
  insertRow(...HIGH, { ok: true, minutesAgo: 3, tokensOutput: 0, tokensReasoning: 17 });
  const d = await assembleAndRank([HIGH, LOW], CHAT);
  assert.deepEqual(order(d), [id(LOW), id(HIGH)]);
  assert.equal(factorsOf(d, HIGH).failureAvoidance?.reason, "recent_empty_answer");
  setFlags({});
});

test("a demoted model still serves when it is the only eligible candidate", async () => {
  setFlags({ ROUTING_QUALITY_FIRST: "1" });
  clearRows();
  insertSpreadStalls(HIGH);
  const d = await assembleAndRank([HIGH], CHAT);
  assert.deepEqual(order(d), [id(HIGH)]);
  assert.equal(d.excluded.length, 0);
  setFlags({});
});

test("client departures are not model failures: 499 and quick client_disconnected rows never demote", async () => {
  setFlags({ ROUTING_QUALITY_FIRST: "1" });
  clearRows();
  for (let i = 0; i < 9; i++) {
    insertRow(...HIGH, {
      ok: false,
      minutesAgo: 20 + i * 40,
      status: "499",
      code: i % 2 ? "client_disconnected" : null,
    });
  }
  const d = await assembleAndRank([HIGH, LOW], CHAT);
  assert.equal(order(d)[0], id(HIGH));
  setFlags({});
});

test("evidence readers: emptyAnswerAsFailure reads a 200 with zero output as a failure", async () => {
  clearRows();
  for (let i = 0; i < 3; i++) {
    insertRow("gemini", "gemini-3.5-flash", {
      minutesAgo: 10 + i,
      tokensOutput: 0,
      tokensReasoning: 16,
    });
  }
  insertRow("gemini", "gemini-3.5-flash", { minutesAgo: 20 });
  const ranked = await getModelLatencyStats({ windowHours: 1, emptyAnswerAsFailure: true });
  assert.equal(ranked["gemini/gemini-3.5-flash"].successfulRequests, 1);
  assert.equal(ranked["gemini/gemini-3.5-flash"].successRate, 0.25);
  // Default (dashboard) reading is unchanged.
  const plain = await getModelLatencyStats({ windowHours: 1 });
  assert.equal(plain["gemini/gemini-3.5-flash"].successfulRequests, 4);

  const rows = await getModelEvidenceRows({ windowHours: 1, emptyAnswerAsFailure: true });
  const empty = rows.filter((r) => r.errorCode === "empty_answer");
  assert.equal(empty.length, 3);
  assert.ok(empty.every((r) => r.success === false));
});
