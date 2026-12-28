/**
 * 2026-12-28: while the equal tests rank, quality is what a model answered right in them, with the
 * public leaderboard as a second opinion; and a model that answers nothing waits its turn.
 * Real candidate assembly and ranker on a throwaway database, recorded 2026-11-22 ratings.
 */
import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDbInstance, resetDbInstance } from "@/lib/db/core";
import {
  getRatingPerScorePoint,
  replaceModelIntelligenceBySource,
} from "../../src/lib/db/modelIntelligence.ts";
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
  resetBenchProfileForTests,
  testedQuality,
} from "../../open-sse/services/autoCombo/benchProfile.ts";
import {
  computeNotAnswering,
  type FailureEvidenceRow,
} from "../../open-sse/services/autoCombo/failureEvidence.ts";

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tested-quality-"));
const FILE = path.join(dir, "profile.json");
const FLAGS = {
  ROUTING_QUALITY_FIRST: "1",
  ROUTING_TIERED_WEIGHTS: "1",
  ROUTING_TIERED_EVIDENCE_FLOOR: "1",
};
Object.assign(process.env, FLAGS);
test.after(() => {
  for (const name of [...Object.keys(FLAGS), "ROUTING_BENCH_PROFILE", "ROUTING_BENCH_PROFILE_FILE"])
    delete process.env[name];
  fs.rmSync(dir, { recursive: true, force: true });
  resetDbInstance();
});

const FAST = "groq/openai/gpt-oss-120b";
const SONNET = "claude/claude-sonnet-5-5";
const OPUS = "claude/claude-opus-5";
const NEMOTRON = "nvidia/nvidia/nemotron-3-ultra-550b-a55b";
const GROK = "xai/grok-4.20-0309-non-reasoning";

type Results = Record<string, { ms: [number, number, number]; passed?: number }>;
/** Timed tests of the Studio run of 2026-12-27: simple, medium, complex. */
const MEASURED: Results = {
  [FAST]: { ms: [526, 867, 1864] },
  [SONNET]: { ms: [2200, 6500, 9000] },
  [OPUS]: { ms: [2600, 9000, 9500] },
};
function useProfile(results: Results | null, tests = 10) {
  resetBenchProfileForTests();
  delete process.env.ROUTING_BENCH_PROFILE;
  if (!results) return;
  const cell = (p50_ms: number, passed: number) => ({ p50_ms, n: tests, ok: tests, passed });
  fs.writeFileSync(
    FILE,
    JSON.stringify({
      version: 1,
      generated: new Date().toISOString(),
      tests: { simple: tests, medium: tests, complex: tests },
      models: Object.fromEntries(
        Object.entries(results).map(([id, { ms, passed = tests }]) => [
          id,
          {
            tiers: {
              simple: cell(ms[0], passed),
              medium: cell(ms[1], passed),
              complex: cell(ms[2], passed),
            },
          },
        ])
      ),
    })
  );
  process.env.ROUTING_BENCH_PROFILE = "1";
  process.env.ROUTING_BENCH_PROFILE_FILE = FILE;
}

const ask = (content: string) => ({ stream: true, messages: [{ role: "user", content }] });
const SIMPLE = ask("hi, how are you?");
const MEDIUM = ask("Write a polite note to my landlord. ".repeat(20));
const COMPLEX = ask("Refactor the billing module and explain why. ".repeat(100));

type RankArgs = Parameters<typeof rankFitFirstFreeCandidates>[0];
async function rank(ids: string[], body: Record<string, unknown>) {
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
    "tested-quality",
    null,
    undefined,
    null,
    true,
    { requestClass: deriveRequestClass(body) }
  )) as never as RankArgs["candidates"];
  const decision = rankFitFirstFreeCandidates({
    candidates,
    body,
    zeroAdditionalCostProviders: [...new Set(ids.map((id) => id.slice(0, id.indexOf("/"))))],
    settings: fairSelectionSettings(),
    tiered: {
      enabled: true,
      explorationShare: 0,
      floor: true,
      collapse: true,
      evidenceFloor: true,
    } as never,
    conversationKey: "k",
  });
  return decision.ranked.map(({ candidate, factors }) => ({
    id: `${candidate.provider}/${candidate.model}`,
    score: factors.score,
    quality: factors.tiered!.qualityNorm,
    tests: factors.tiered!.benchTests,
    avoid: (candidate as { failureAvoidance?: { reason: string } }).failureAvoidance?.reason,
  }));
}
const clearRows = () => getDbInstance().prepare("DELETE FROM usage_history").run();
function used(id: string, minutesAgo: number, code: string | null, status = code ? "504" : "200") {
  const slash = id.indexOf("/");
  getDbInstance()
    .prepare(
      `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, status, success,
         latency_ms, ttft_ms, error_code, request_class, timestamp)
       VALUES (?, ?, 40, ?, ?, ?, 120000, 120000, ?, 'c0s', ?)`
    )
    .run(
      id.slice(0, slash),
      id.slice(slash + 1),
      code ? 0 : 200,
      status,
      code ? 0 : 1,
      code,
      new Date(Date.now() - minutesAgo * 60_000).toISOString()
    );
}

test("quality is the tests passed plus the leaderboard's opinion, which counts as ten tests", () => {
  assert.equal(testedQuality({ n: 10, passed: 10 }, 0.9, 0.9, 1000), 1);
  assert.equal(testedQuality({ n: 10, passed: 0 }, 0.9, 0.9, 1000), 0.5);
  // 400 rating points behind: people prefer it once in eleven times, so 2/11 of the credit.
  const far = testedQuality({ n: 10, passed: 10 }, 0.5, 0.9, 1000);
  assert.ok(Math.abs(far - (10 + 10 * (2 / 11)) / 20) < 1e-12);
  // Untested: the leaderboard alone. More tests: they count for more.
  assert.ok(Math.abs(testedQuality({ n: 0, passed: 0 }, 0.5, 0.9, 1000) - 2 / 11) < 1e-12);
  assert.ok(testedQuality({ n: 40, passed: 40 }, 0.5, 0.9, 1000) > 0.83);
  // Always between 0 and 1, never better for a lower rating or for fewer right answers.
  for (const n of [0, 5, 10, 40])
    for (let passed = 0; passed <= n; passed++)
      for (const score of [0.4, 0.6, 0.83, 0.98]) {
        const value = testedQuality({ n, passed }, score, 0.98, 1216);
        assert.ok(value >= 0 && value <= 1);
        assert.ok(value <= testedQuality({ n, passed }, score + 0.01, 0.98, 1216));
        if (passed < n)
          assert.ok(value < testedQuality({ n, passed: passed + 1 }, score, 0.98, 1216));
      }
});

test("the rating scale is read back exactly from the stored leaderboard", () => {
  for (const { category, tasks } of QUALITY_CATEGORY_PLAN) {
    const ratings = SNAPSHOT.categories[category].map((row) => Number(row.rating));
    const expected = (Math.max(...ratings) - Math.min(...ratings)) / 0.58;
    for (const task of tasks) {
      const scale = getRatingPerScorePoint(task, QUALITY_SOURCE)!;
      assert.ok(Math.abs(scale - expected) < 0.01 * expected, `${task}: ${scale} vs ${expected}`);
    }
  }
  assert.equal(getRatingPerScorePoint("coding", "nobody"), null);
});

test("a model that passed every medium test and is much faster wins medium; complex stays with the top-rated one", async () => {
  clearRows();
  useProfile(MEASURED);
  const ids = [SONNET, OPUS, FAST];
  assert.equal((await rank(ids, SIMPLE))[0].id, FAST);
  const medium = await rank(ids, MEDIUM);
  assert.equal(medium[0].id, FAST);
  assert.deepEqual(medium[0].tests, { n: 10, passed: 10 });
  assert.notEqual((await rank(ids, COMPLEX))[0].id, FAST, "ten short questions do not settle this");
  useProfile(null);
});

test("wrong answers cost quality: 8 of 10 scores below 10 of 10 at the same speed and rating", async () => {
  clearRows();
  const twin = "github/claude-sonnet-5-5";
  const same: [number, number, number] = [3000, 6000, 9000];
  for (const [better, worse] of [
    [SONNET, twin],
    [twin, SONNET],
  ]) {
    useProfile({ [better]: { ms: same }, [worse]: { ms: same, passed: 8 } });
    for (const body of [SIMPLE, MEDIUM, COMPLEX]) {
      const [first, second] = await rank([SONNET, twin], body);
      assert.equal(first.id, better);
      assert.ok(Math.abs(first.quality - second.quality - 0.1) < 1e-9, "2 of 20 votes");
    }
  }
  useProfile(null);
});

test("no provider is named: the same results under other provider names rank the same", async () => {
  clearRows();
  const order = async (ids: string[]) => {
    useProfile(Object.fromEntries(ids.map((id, i) => [id, Object.values(MEASURED)[i]])));
    const out = [];
    for (const body of [SIMPLE, MEDIUM, COMPLEX])
      out.push((await rank(ids, body)).map(({ id, score }) => [id.split("/").at(-1), score]));
    return out;
  };
  const own = await order([FAST, SONNET, OPUS]);
  assert.deepEqual(
    await order(["nvidia/openai/gpt-oss-120b", "github/claude-sonnet-5-5", "github/claude-opus-5"]),
    own
  );
  useProfile(null);
});

test("a model without a rating is judged by its tests and the same neutral entry everywhere", async () => {
  clearRows();
  useProfile({ ...MEASURED, [GROK]: { ms: [694, 1807, 5000] } });
  const medium = await rank([SONNET, GROK], MEDIUM);
  assert.equal(medium[0].id, GROK);
  assert.ok(medium[0].quality < 1 && medium[0].quality > 0.5);
  useProfile(null);
});

const NOW = Date.parse("2026-12-28T06:00:00Z");
type Row = FailureEvidenceRow;
/** A finished request: `code` null is an answer; otherwise nothing came for `waited` seconds. */
const row = (
  id: string,
  minutesAgo: number,
  code: string | null,
  extra: Partial<Row> & { waited?: number } = {}
): Row => {
  const { waited = code === null ? 2 : 180, ...fields } = extra;
  const slash = id.indexOf("/");
  return {
    provider: id.slice(0, slash),
    model: id.slice(slash + 1),
    requestClass: "c0s",
    success: code === null,
    status: code === null ? "200" : "504",
    errorCode: code,
    latencyMs: waited * 1000,
    timestamp: new Date(NOW - minutesAgo * 60_000).toISOString(),
    ...fields,
  };
};
const M = "p/m";
const hang = (minutesAgo: number, extra: Parameters<typeof row>[3] = {}) =>
  row(M, minutesAgo, "TimeoutError", extra);
/** Another provider's model answers every 30 seconds. */
const others = Array.from({ length: 1000 }, (_, i) => row("q/other", i / 2, null));
const verdicts = (rows: Row[], options: Parameters<typeof computeNotAnswering>[1] = {}) =>
  computeNotAnswering(rows, { now: NOW, ...options });
const verdict = (rows: Row[], options = {}) => verdicts([...others, ...rows], options).get(M);

test("two requests in a row without an answer: the model waits, longer after every further one", () => {
  assert.equal(verdict([hang(5)]), undefined, "one is not a pattern");
  const two = verdict([hang(12), hang(5)])!;
  assert.deepEqual(
    [two.tier, two.reason, two.unanswered, two.windowMinutes, two.requestClass],
    [2, "not_answering", 2, 15, null]
  );
  assert.equal(verdict([hang(60), hang(16)]), undefined, "after the pause it is asked again");
  assert.equal(verdict([hang(90), hang(60), hang(16)])!.windowMinutes, 30);
  const many = Array.from({ length: 12 }, (_, i) => hang(100 + i * 30));
  assert.equal(verdict(many)!.windowMinutes, 120, "never longer than two hours");
  const sideBySide = [5, 5.2, 5.4, 6, 6.5].map((ago) => hang(ago));
  assert.equal(verdict(sideBySide), undefined, "requests that hung together are one round");
  const steady = Array.from({ length: 30 }, (_, i) => hang(1 + i / 3));
  assert.equal(
    verdict(steady)!.windowMinutes,
    60,
    "asked all the time: 10 minutes of 3-minute hangs"
  );
});

test("one real answer clears it; a refusal or a busy signal neither counts nor clears", () => {
  const silent = [hang(20), hang(10)];
  assert.equal(verdict([...silent, row(M, 5, null)]), undefined);
  assert.ok(verdict([...silent, hang(5, { errorCode: "upstream_error", status: "403" })]));
  assert.ok(verdict([...silent, hang(5, { errorCode: "rate_limited", status: "429" })]));
  for (const extra of [
    { errorCode: "rate_limited", status: "429" },
    { errorCode: "upstream_error", status: "503" },
    { errorCode: "client_disconnected", status: "499" },
    { errorCode: "upstream_error", status: "403" },
    { errorCode: "upstream_error", status: "502" },
  ])
    assert.equal(verdict([hang(12, extra), hang(4, extra)]), undefined, extra.status);
});

test("what counts as no answer: a real wait with nothing in it, or an empty answer", () => {
  for (const code of ["routing_deadline", "target_timeout", "STREAM_READINESS_TIMEOUT", null])
    for (const status of ["504", "524"])
      assert.ok(
        verdict([12, 4].map((ago) => hang(ago, { errorCode: code, status }))),
        `${code} ${status}`
      );
  assert.ok(
    verdict(
      [12, 4].map((ago) => hang(ago, { errorCode: "empty_answer", status: "200", waited: 1 }))
    )
  );
  assert.equal(
    verdict([12, 4].map((ago) => hang(ago, { errorCode: "routing_deadline", waited: 3 }))),
    undefined,
    "cut after three seconds: another model had used up the time"
  );
});

test("a model that hangs only on large asks waits for those, and small ones do not hide it", () => {
  const rows = [30, 20, 10].flatMap((ago) => [
    hang(ago, { requestClass: "t2s" }),
    row(M, ago - 4, null),
  ]);
  const large = verdict(rows, { requestClass: "t2s" })!;
  assert.deepEqual([large.requestClass, large.unanswered, large.windowMinutes], ["t2s", 3, 30]);
  assert.equal(verdict(rows, { requestClass: "c0s" }), undefined);
});

test("a model used alone is found out too", () => {
  assert.ok(verdicts([hang(40), hang(20), hang(5)]).get(M));
  assert.ok(verdicts([hang(20), hang(5), row("p/twin", 12, "TimeoutError")]).get(M), "same host");
});

test("when the line is down nobody is marked, also with traffic before and after it", () => {
  const models = ["p/m", "q/n", "r/o"];
  for (const minutes of [6, 9, 15, 40])
    for (const ends of [1, 5, 14]) {
      const rows: Row[] = [];
      for (const [i, id] of models.entries()) {
        // Asks every 40 s before, during and after; one that starts or ends in the outage hangs.
        for (let ago = 120; ago > 0; ago -= 2 / 3) {
          const started = ago + i / 7;
          const down = started > ends && started - 2 / 60 < ends + minutes;
          // Afterwards only the last one is asked, so no later answer clears the others.
          if (!down && ago < ends && id !== "r/o") continue;
          if (!down) rows.push(row(id, Math.max(0, started - 2 / 60), null));
          else if (started - 3 > 0) rows.push(row(id, started - 3, "TimeoutError"));
        }
      }
      assert.deepEqual([...verdicts(rows).keys()], [], `${minutes} min, over ${ends} min ago`);
    }
});

test("a canary answer proves the line, not the model it came from", () => {
  const canary = { source: "routing-canary" };
  const rows = [
    hang(12),
    hang(4),
    row("q/n", 12.5, "TimeoutError"),
    row("q/n", 4.5, "TimeoutError"),
  ];
  const options = { excludeRoutingCanary: true };
  assert.equal(verdicts(rows, options).size, 0, "two providers silent, no proof");
  const proof = [15.5, 12, 7.5, 4].map((ago) => row("r/o", ago, null, canary));
  assert.equal(verdicts([...rows, ...proof], options).size, 2);
  assert.ok(verdicts([...rows, ...proof, row(M, 2, null, canary)], options).get(M));
});

test("a model on our own machine proves nothing about the line, and a line outage does not excuse it", () => {
  const local = "ollama-local/small";
  const outage = [
    ...["p/m", "q/n"].flatMap((id) => [20, 16, 12].map((ago) => row(id, ago, "TimeoutError"))),
    ...Array.from({ length: 60 }, (_, i) => row(local, i / 2, null)),
  ];
  assert.equal(verdicts(outage).size, 0);
  const localHangs = [20, 16, 12].map((ago) => row(local, ago, "TimeoutError"));
  assert.deepEqual([...verdicts([...outage.slice(0, 6), ...localHangs]).keys()], [local]);
});

test("two providers giving empty answers are no outage: the line carried them", () => {
  const empty = { errorCode: "empty_answer", status: "200", waited: 1 };
  const rows = ["p/m", "q/n"].flatMap((id) => [9, 6, 3].map((ago) => row(id, ago, "x", empty)));
  assert.equal(verdicts(rows).size, 2);
});

test("a large silent history is read quickly", () => {
  const rows = Array.from({ length: 50_000 }, (_, i) =>
    row(`p${i % 3}/m${i % 40}`, (i % 9000) / 1000, "TimeoutError")
  );
  const started = performance.now();
  verdicts(rows, { requestClass: "c0s" });
  assert.ok(performance.now() - started < 1500, `${performance.now() - started} ms`);
});

test("live path: two hangs send a model behind the ones that answer, only while the tests rank", async () => {
  clearRows();
  const hangs: Results = { ...MEASURED, [NEMOTRON]: { ms: [500, 800, 1500] } };
  const ids = [NEMOTRON, SONNET, OPUS];
  useProfile(hangs);
  assert.equal((await rank(ids, SIMPLE))[0].id, NEMOTRON);
  // Never three failures within 30 minutes, and a code no older rule knows.
  for (const ago of [5, 14]) used(NEMOTRON, ago, "TimeoutError");
  for (const ago of [4.8, 13.8]) used(SONNET, ago, null);
  const after = await rank(ids, SIMPLE);
  assert.equal(after.at(-1)!.id, NEMOTRON, "still there, tried last");
  assert.equal(after.at(-1)!.avoid, "not_answering");
  used(NEMOTRON, 1, null);
  assert.equal((await rank(ids, SIMPLE))[0].id, NEMOTRON, "one answer brings it back");
  clearRows();
  for (const ago of [5, 14]) used(NEMOTRON, ago, "TimeoutError");
  for (const ago of [4.8, 13.8]) used(SONNET, ago, null);
  useProfile(null);
  assert.ok((await rank(ids, SIMPLE)).every(({ avoid }) => avoid !== "not_answering"));
  clearRows();
});
