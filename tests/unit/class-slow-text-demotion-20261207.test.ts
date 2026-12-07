/**
 * Class slow-text demotion (ROUTING_CLASS_SLOW_TEXT_DEMOTION, 2026-12-07).
 *
 * Live 2026-12-05, key busola: a claude-opus-4-6 foreground request showed first content at
 * 1,058 ms and first text at 10,234 ms and was written as a success. ROUTING_CLASS_STALLER_DEMOTION
 * counts failure codes only, so it could not see it. The rule under test reads
 * usage_history.first_text_delta_ms: at least 8 successful rows of the request's class with a
 * measured first-text time in 24 h, of which at least 20 % are at or after 8 s, demote the model to
 * tier 1 for that class, reason `class_slow_text`. Rows without the timing are UNKNOWN.
 *
 * Part 1 pins the evidence function. Part 2 runs the production reader (getModelEvidenceRows on
 * the real usage_history table) and the flag into the production assembly, so a helper nothing
 * calls cannot pass.
 */
import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { getDbInstance, resetDbInstance } from "@/lib/db/core";
import {
  CLASS_SLOW_TEXT_MAX_RATE,
  CLASS_SLOW_TEXT_MIN_SAMPLES,
  CLASS_SLOW_TEXT_MS,
  computeFailureAvoidance,
  demoteAvoidedCandidates,
  type FailureEvidenceRow,
} from "../../open-sse/services/autoCombo/failureEvidence.ts";
import {
  fairSelectionSettings,
  FLAG_CLASS_SLOW_TEXT_DEMOTION,
} from "../../open-sse/services/autoCombo/fairSelectionSettings.ts";

test.after(() => resetDbInstance());

const NOW = Date.parse("2026-12-07T12:00:00.000Z");
const MIN = 60_000;
const KEY = "claude/claude-opus-4-6";
const ON = { now: NOW, requestClass: "c0n", classSlowTextDemotion: true } as const;

type Spec = {
  ok?: boolean;
  code?: string | null;
  cls?: string | null;
  minutesAgo?: number;
  firstText?: number | null | undefined;
  provider?: string;
  model?: string;
  source?: string | null;
};
let seq = 0;
function row(spec: Spec = {}): FailureEvidenceRow {
  const ok = spec.ok ?? true;
  const minutesAgo = spec.minutesAgo ?? 30 + (seq++ % 100) * 7;
  return {
    provider: spec.provider ?? "claude",
    model: spec.model ?? "claude-opus-4-6",
    success: ok,
    errorCode: ok ? null : (spec.code ?? "upstream_500"),
    status: ok ? "200" : "500",
    latencyMs: 2_000,
    firstTextDeltaMs: spec.firstText,
    source: spec.source ?? null,
    requestClass: spec.cls === undefined ? "c0n" : spec.cls,
    timestamp: new Date(NOW - minutesAgo * MIN).toISOString(),
  };
}
const rowsOf = (n: number, spec: Spec) => Array.from({ length: n }, () => row({ ...spec }));
const verdict = (rows: FailureEvidenceRow[], options: Record<string, unknown> = ON) =>
  computeFailureAvoidance(rows, options as never).get(KEY);
const FAST = 1_200;
const SLOW = 10_234;

test("thresholds are exactly 8 timed rows, 8 s and 20 %", () => {
  assert.equal(CLASS_SLOW_TEXT_MIN_SAMPLES, 8);
  assert.equal(CLASS_SLOW_TEXT_MS, 8_000);
  assert.equal(CLASS_SLOW_TEXT_MAX_RATE, 0.2);
});

test("below the floor: 7 timed rows, all slow, is not enough evidence", () => {
  assert.equal(verdict(rowsOf(7, { firstText: SLOW })), undefined);
});

test("at the floor: 8 timed rows with 2 slow (25 %) demotes to tier 1 as class_slow_text", () => {
  const v = verdict([...rowsOf(6, { firstText: FAST }), ...rowsOf(2, { firstText: SLOW })]);
  assert.ok(v, "demoted");
  assert.equal(v.tier, 1);
  assert.equal(v.reason, "class_slow_text");
  assert.equal(v.timedSamples, 8);
  assert.equal(v.slowText, 2);
  assert.equal(v.slowTextRate, 0.25);
  assert.equal(v.slowTextMs, 8_000);
  assert.equal(v.requestClass, "c0n");
});

test("rate boundary is inclusive: 2 of 10 (20 %) demotes, 1 of 10 (10 %) does not", () => {
  assert.equal(
    verdict([...rowsOf(8, { firstText: FAST }), ...rowsOf(2, { firstText: SLOW })])?.reason,
    "class_slow_text"
  );
  assert.equal(
    verdict([...rowsOf(9, { firstText: FAST }), ...rowsOf(1, { firstText: SLOW })]),
    undefined
  );
});

test("the 8 s bar is inclusive: exactly 8000 ms is slow, 7999 ms is not", () => {
  assert.equal(verdict(rowsOf(8, { firstText: 8_000 }))?.reason, "class_slow_text");
  assert.equal(verdict(rowsOf(8, { firstText: 7_999 })), undefined);
});

test("unknown timing is never counted: 8 slow rows plus 100 untimed rows still demotes on 8", () => {
  const v = verdict([
    ...rowsOf(8, { firstText: SLOW }),
    ...rowsOf(60, { firstText: null }),
    ...rowsOf(40, { firstText: undefined }),
  ]);
  assert.equal(v?.reason, "class_slow_text");
  assert.equal(v?.timedSamples, 8, "untimed rows do not enter the denominator");
  assert.equal(v?.slowTextRate, 1);
});

test("untimed rows alone never demote, however many", () => {
  assert.equal(verdict(rowsOf(200, { firstText: null })), undefined);
  assert.equal(verdict(rowsOf(200, { firstText: undefined })), undefined);
});

test("zero, negative and non-finite timings are not evidence", () => {
  const bad = [
    ...rowsOf(4, { firstText: -5 }),
    ...rowsOf(4, { firstText: Number.NaN }),
    ...rowsOf(4, { firstText: Number.POSITIVE_INFINITY }),
  ];
  assert.equal(verdict(bad), undefined);
  // 0 ms is a real (fast) measurement: it counts toward the floor but is not slow.
  assert.equal(verdict(rowsOf(8, { firstText: 0 })), undefined);
});

test("only successful rows are timed evidence; a failed row's timing is ignored", () => {
  // 20 failed rows are unreliable (an older reason), but they add no timed evidence.
  assert.notEqual(verdict(rowsOf(20, { ok: false, firstText: SLOW }))?.reason, "class_slow_text");
  assert.equal(
    verdict([...rowsOf(3, { firstText: SLOW }), ...rowsOf(1, { ok: false, firstText: SLOW })]),
    undefined,
    "3 timed successes are below the floor; the failed row's timing does not make a 4th"
  );
});

test("flag OFF (default): identical result, nothing counted", () => {
  const rows = rowsOf(20, { firstText: SLOW });
  assert.equal(computeFailureAvoidance(rows, { now: NOW, requestClass: "c0n" }).size, 0);
  assert.equal(
    computeFailureAvoidance(rows, {
      now: NOW,
      requestClass: "c0n",
      classSlowTextDemotion: false,
    }).size,
    0
  );
});

test("per class: slow text in c0n does not demote the model for c1s", () => {
  const rows = rowsOf(10, { firstText: SLOW });
  assert.equal(verdict(rows, { ...ON, requestClass: "c1s" }), undefined);
  assert.equal(verdict(rows)?.reason, "class_slow_text");
});

test("a request without a class never demotes (it would mix every kind of request)", () => {
  assert.equal(verdict(rowsOf(10, { firstText: SLOW }), { ...ON, requestClass: null }), undefined);
});

test("rows older than the 24 h window are ignored", () => {
  assert.equal(verdict(rowsOf(10, { firstText: SLOW, minutesAgo: 25 * 60 })), undefined);
});

test("routing-canary rows are skipped when asked", () => {
  const rows = rowsOf(10, { firstText: SLOW, source: "routing-canary" });
  assert.equal(verdict(rows, { ...ON, excludeRoutingCanary: true }), undefined);
  assert.equal(verdict(rows)?.reason, "class_slow_text");
});

test("older reasons win: class_unreliable and a recent stall outrank class_slow_text", () => {
  const unreliable = [
    ...rowsOf(4, { firstText: SLOW }),
    ...rowsOf(4, { firstText: SLOW }),
    ...rowsOf(12, { ok: false, code: "upstream_500" }),
  ];
  assert.equal(verdict(unreliable)?.reason, "class_unreliable");
  const stalled = [
    ...rowsOf(10, { firstText: SLOW }),
    row({ ok: false, code: "routing_deadline", minutesAgo: 3 }),
  ];
  const v = verdict(stalled);
  assert.equal(v?.reason, "recent_stall");
  assert.equal(v?.tier, 2);
});

test("the verdict rolls off by itself: once the slow rows age out the model is not demoted", () => {
  const rows = [
    ...rowsOf(3, { firstText: SLOW, minutesAgo: 60 }),
    ...rowsOf(10, { firstText: FAST, minutesAgo: 60 }),
  ];
  assert.equal(verdict(rows)?.reason, "class_slow_text", "3 of 13 = 23 %");
  const later = computeFailureAvoidance(rows, { ...ON, now: NOW + 25 * 3_600_000 });
  assert.equal(later.size, 0);
});

test("a demoted model is ordered after healthy ones and never removed", () => {
  const avoidance = computeFailureAvoidance(rowsOf(10, { firstText: SLOW }), ON);
  const slow = avoidance.get(KEY)!;
  const ranked = [
    { candidate: { provider: "claude", model: "claude-opus-4-6", failureAvoidance: slow } },
    { candidate: { provider: "gemini", model: "g", failureAvoidance: null } },
  ];
  const out = demoteAvoidedCandidates(ranked as never, () => 0);
  assert.equal(out.length, 2, "never excluded");
  assert.equal(out[0].candidate.provider, "gemini");
  assert.equal(out[1].candidate.provider, "claude");
});

// ---------------------------------------------------------------------------------------------
// Part 2: the flag, the production reader and the real table
// ---------------------------------------------------------------------------------------------

test("flag: default off, accepts 1/true/yes/on", () => {
  assert.equal(fairSelectionSettings({}).classSlowTextDemotion, false);
  assert.equal(
    fairSelectionSettings({ [FLAG_CLASS_SLOW_TEXT_DEMOTION]: "0" }).classSlowTextDemotion,
    false
  );
  for (const v of ["1", "true", "yes", "on"]) {
    assert.equal(
      fairSelectionSettings({ [FLAG_CLASS_SLOW_TEXT_DEMOTION]: v }).classSlowTextDemotion,
      true,
      v
    );
  }
  assert.equal(FLAG_CLASS_SLOW_TEXT_DEMOTION, "ROUTING_CLASS_SLOW_TEXT_DEMOTION");
});

test("reader: getModelEvidenceRows returns first_text_delta_ms only when asked", async () => {
  const db = getDbInstance();
  const stamp = new Date(Date.now() - 5 * MIN).toISOString();
  const insert = db.prepare(
    `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, tokens_reasoning, status, success, latency_ms, ttft_ms, error_code, request_class, timestamp)
     VALUES ('slowtext-p', 'slowtext-m', 40, 60, 0, '200', 1, 11000, 11000, NULL, 'c0n', ?)`
  );
  insert.run(stamp);
  insert.run(stamp);
  const ids = db
    .prepare("SELECT id FROM usage_history WHERE provider = 'slowtext-p' ORDER BY id")
    .all() as Array<{ id: number }>;
  db.prepare("UPDATE usage_history SET first_text_delta_ms = 10234 WHERE id = ?").run(ids[0].id);
  // ids[1] keeps first_text_delta_ms NULL: not measured.
  const { getModelEvidenceRows } = await import("../../src/lib/usageDb");
  const plain = (await getModelEvidenceRows({ windowHours: 1 })).filter(
    (r) => r.provider === "slowtext-p"
  );
  assert.equal(plain.length, 2);
  assert.ok(
    plain.every((r) => !("firstTextDeltaMs" in r)),
    "default reader output is unchanged"
  );
  const timed = (await getModelEvidenceRows({ windowHours: 1, withFirstTextTiming: true })).filter(
    (r) => r.provider === "slowtext-p"
  );
  assert.deepEqual(
    timed.map((r) => r.firstTextDeltaMs).sort(),
    [10234, null].sort((a, b) => (a === null ? 1 : b === null ? -1 : a - b))
  );
});

test("production path: real rows through the reader into computeFailureAvoidance demote", async () => {
  const db = getDbInstance();
  const stamp = (m: number) => new Date(Date.now() - m * MIN).toISOString();
  const insert = db.prepare(
    `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, tokens_reasoning, status, success, latency_ms, ttft_ms, error_code, request_class, first_text_delta_ms, timestamp)
     VALUES (?, ?, 40, 60, 0, '200', 1, 12000, 12000, NULL, 'c0n', ?, ?)`
  );
  for (let i = 0; i < 10; i++) insert.run("e2e-slow", "m", i < 3 ? 10_000 : 900, stamp(30 + i));
  for (let i = 0; i < 10; i++) insert.run("e2e-fast", "m", 900, stamp(30 + i));
  const { getModelEvidenceRows } = await import("../../src/lib/usageDb");
  const rows = await getModelEvidenceRows({
    windowHours: 24,
    emptyAnswerAsFailure: true,
    withFirstTextTiming: true,
  });
  const result = computeFailureAvoidance(rows, {
    requestClass: "c0n",
    classSlowTextDemotion: true,
  });
  assert.equal(result.get("e2e-slow/m")?.reason, "class_slow_text");
  assert.equal(result.has("e2e-fast/m"), false);
  // Flag off through the same real rows: nothing.
  assert.equal(computeFailureAvoidance(rows, { requestClass: "c0n" }).has("e2e-slow/m"), false);
});
