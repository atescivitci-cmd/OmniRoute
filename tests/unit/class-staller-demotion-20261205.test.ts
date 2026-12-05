/**
 * Class stall rate demotion (ROUTING_CLASS_STALLER_DEMOTION, 2026-12-05).
 *
 * Live 2026-12-02 21:08Z to 12-03 08:18Z, key busola, request class c0n: claude-opus-4-6 stalled
 * 9 times, 20 to 45 minutes apart, in 247 rows. Neither existing signal fired (a stall older than
 * 15 minutes is forgotten; a smoothed class success near 0.8 is not below 0.5), so every stall
 * began from tier 0 and cost the foreground request its first-attempt cut.
 *
 * Rule under test: at least 8 non-abandoned outcomes of the request's class in 24 h and
 * (stalls + empty answers) / outcomes >= 5 % demote the model to tier 1 for that class, reason
 * `class_staller`. Flag default OFF. Never excludes; reads measured rows only.
 *
 * Part 1 pins the evidence function with small fixtures. Part 2 runs the production assembly
 * (combo.ts buildAutoCandidates, which reads the real usage_history table and the flag from the
 * environment) into the production ranker, so a helper that nothing calls cannot pass.
 */
import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { getDbInstance, resetDbInstance } from "@/lib/db/core";
import {
  CLASS_STALLER_MAX_RATE,
  CLASS_STALLER_MIN_SAMPLES,
  computeFailureAvoidance,
  demoteAvoidedCandidates,
  demotedCandidates,
  type FailureEvidenceRow,
} from "../../open-sse/services/autoCombo/failureEvidence.ts";
import {
  fairSelectionSettings,
  FLAG_CLASS_STALLER_DEMOTION,
} from "../../open-sse/services/autoCombo/fairSelectionSettings.ts";
import { rankFitFirstFreeCandidates } from "../../open-sse/services/autoCombo/fitFirstPolicy.ts";
import { deriveRequestClass } from "../../open-sse/services/autoCombo/requestClass.ts";

test.after(() => resetDbInstance());

// ---------------------------------------------------------------------------------------------
// Part 1: the evidence function
// ---------------------------------------------------------------------------------------------

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const MIN = 60_000;
const KEY = "claude/claude-opus-4-6";
const ON = { now: NOW, requestClass: "c0n", classStallerDemotion: true } as const;

type Spec = {
  ok?: boolean;
  code?: string | null;
  status?: string;
  cls?: string | null;
  minutesAgo?: number;
  latencyMs?: number | null;
  provider?: string;
  model?: string;
};
let seq = 0;
function row(spec: Spec = {}): FailureEvidenceRow {
  const ok = spec.ok ?? true;
  // Spread the rows so none sits inside the 15 minute recent window unless a test asks for it.
  const minutesAgo = spec.minutesAgo ?? 30 + (seq++ % 100) * 7;
  return {
    provider: spec.provider ?? "claude",
    model: spec.model ?? "claude-opus-4-6",
    success: ok,
    errorCode: ok ? null : (spec.code ?? "routing_deadline"),
    status: spec.status ?? (ok ? "200" : "504"),
    latencyMs: spec.latencyMs === undefined ? (ok ? 2_000 : 64_000) : spec.latencyMs,
    requestClass: spec.cls === undefined ? "c0n" : spec.cls,
    timestamp: new Date(NOW - minutesAgo * MIN).toISOString(),
  };
}
const oks = (n: number, spec: Spec = {}) => Array.from({ length: n }, () => row({ ...spec }));
const stalls = (n: number, spec: Spec = {}) =>
  Array.from({ length: n }, () => row({ ...spec, ok: false }));
const verdict = (rows: FailureEvidenceRow[], options: Record<string, unknown> = ON) =>
  computeFailureAvoidance(rows, options as never).get(KEY);

test("thresholds are exactly 8 outcomes and 5 %", () => {
  assert.equal(CLASS_STALLER_MIN_SAMPLES, 8);
  assert.equal(CLASS_STALLER_MAX_RATE, 0.05);
});

test("below the floor: 7 outcomes with 3 stalls is not enough evidence", () => {
  assert.equal(verdict([...oks(4), ...stalls(3)]), undefined);
});

test("at the floor: 8 outcomes with one stall (12.5 %) demotes to tier 1 as class_staller", () => {
  const v = verdict([...oks(7), ...stalls(1)]);
  assert.ok(v, "demoted");
  assert.equal(v.tier, 1);
  assert.equal(v.reason, "class_staller");
  assert.equal(v.requestClass, "c0n");
  assert.equal(v.samples, 8);
  assert.equal(v.stalls, 1);
  assert.equal(v.stallRate, 0.125);
  assert.equal(v.windowMinutes, 24 * 60);
});

test("4.9 % does not demote, 5.0 % does (2 of 41 versus 2 of 40)", () => {
  assert.equal(verdict([...oks(39), ...stalls(2)]), undefined, "2/41 = 4.88 %");
  const at = verdict([...oks(38), ...stalls(2)]);
  assert.equal(at?.reason, "class_staller", "2/40 = 5.0 % is inclusive");
  assert.equal(at?.stallRate, 0.05);
});

test("all stall codes count", () => {
  for (const code of [
    "routing_deadline",
    "target_timeout",
    "upstream_stalled",
    "probe_deadline",
    "STREAM_READINESS_TIMEOUT",
  ]) {
    const v = verdict([...oks(9), ...stalls(1, { code })]);
    assert.equal(v?.reason, "class_staller", code);
  }
});

test("a failure that is not a stall does not count toward the stall rate", () => {
  // 429 and 500 are other failures: they feed class_unreliable only, never the stall rate.
  assert.equal(
    verdict([...oks(9), ...stalls(1, { code: "rate_limited", status: "429" })]),
    undefined
  );
  assert.equal(
    verdict([...oks(9), ...stalls(1, { code: "upstream_error", status: "500" })]),
    undefined
  );
});

test("empty answers count: a 200 read as empty_answer is a stalled outcome", () => {
  const v = verdict([...oks(7), ...stalls(1, { code: "empty_answer", status: "200" })]);
  assert.equal(v?.reason, "class_staller");
  assert.equal(v?.stalls, 1);
  for (const code of ["empty_response", "empty_content"]) {
    assert.equal(verdict([...oks(7), ...stalls(1, { code })])?.reason, "class_staller", code);
  }
});

test("abandoned requests are excluded from both numerator and denominator", () => {
  // 499 and a quick client_disconnected are not outcomes at all: 7 real outcomes stay below the floor
  // however many abandons are added, and 8 clean outcomes stay clean.
  const abandons = [
    ...stalls(2, { status: "499", code: "client_disconnected", latencyMs: 800 }),
    ...stalls(2, { status: "499", code: null }),
  ];
  assert.equal(verdict([...oks(7), ...abandons]), undefined, "7 outcomes plus abandons");
  assert.equal(verdict([...oks(8), ...abandons]), undefined, "no stall among 8 real outcomes");
  // A stall code on a 499 row is the client leaving, not the model failing.
  assert.equal(verdict([...oks(9), ...stalls(1, { status: "499" })]), undefined);
  // Gateway-side codes are not the model either.
  assert.equal(
    verdict([...oks(9), ...stalls(1, { code: "post_processing_error", status: "500" })]),
    undefined
  );
  // The denominator excludes abandons: 1 stall in 8 real outcomes is 12.5 %, not 1/12.
  assert.equal(verdict([...oks(7), ...stalls(1), ...abandons])?.samples, 8);
  // 2 stalls in 41 real outcomes is 4.88 %; counting 3 abandons in the denominator must not matter,
  // and 2 in 40 is 5 % whatever the abandons: the rate is over real outcomes only.
  assert.equal(verdict([...oks(39), ...stalls(2), ...abandons.slice(0, 3)]), undefined);
  assert.equal(verdict([...oks(38), ...stalls(2), ...abandons])?.reason, "class_staller");
});

test("flag off is inert: same result as a build without the rule, for any rows", () => {
  const fixtures: FailureEvidenceRow[][] = [
    [...oks(7), ...stalls(1)],
    [...oks(38), ...stalls(2)],
    [...oks(3), ...stalls(7)], // class_unreliable
    [...oks(9), ...stalls(1, { minutesAgo: 5 })], // recent stall
    [...oks(8), ...stalls(1, { cls: "t0s" }), ...stalls(1, { model: "other" })],
  ];
  for (const rows of fixtures) {
    const bare = computeFailureAvoidance(rows, { now: NOW, requestClass: "c0n" });
    const off = computeFailureAvoidance(rows, { ...ON, classStallerDemotion: false });
    const undef = computeFailureAvoidance(rows, { ...ON, classStallerDemotion: undefined });
    assert.deepEqual([...off], [...bare]);
    assert.deepEqual([...undef], [...bare]);
    assert.ok(![...off.values()].some((v) => v.reason === "class_staller"));
    // Flag on only ADDS class_staller entries; every other verdict is unchanged.
    const on = computeFailureAvoidance(rows, ON);
    for (const [key, v] of bare) assert.deepEqual(on.get(key), v, key);
    for (const [key, v] of on) {
      if (!bare.has(key)) assert.equal(v.reason, "class_staller", key);
    }
  }
  // And the specific case the rule exists for is silent while off.
  assert.equal(verdict([...oks(7), ...stalls(1)], { now: NOW, requestClass: "c0n" }), undefined);
});

test("two request classes are isolated", () => {
  const rows = [
    ...oks(7, { cls: "c0n" }),
    ...stalls(1, { cls: "c0n" }),
    ...oks(12, { cls: "t0s" }), // the same model does tool work cleanly
  ];
  assert.equal(verdict(rows, { ...ON, requestClass: "c0n" })?.reason, "class_staller");
  assert.equal(verdict(rows, { ...ON, requestClass: "t0s" }), undefined);
  // Stalls in c0n never raise t0s's count, and t0s's clean rows never dilute c0n's rate.
  const t0s = verdict([...rows, ...stalls(1, { cls: "t0s" })], { ...ON, requestClass: "t0s" });
  assert.equal(t0s?.samples, 13);
  assert.equal(t0s?.stalls, 1);
});

test("a request without a class gets no class verdict (it would mix every kind of request)", () => {
  assert.equal(verdict([...oks(7), ...stalls(1)], { ...ON, requestClass: null }), undefined);
});

test("rows outside the 24 h window or in the future are ignored", () => {
  const old = stalls(1, { minutesAgo: 25 * 60 });
  assert.equal(verdict([...oks(8), ...old]), undefined, "a stall 25 h ago has aged out");
  const future = stalls(1, { minutesAgo: -10 });
  assert.equal(verdict([...oks(8), ...future]), undefined);
  // Rolls off by itself: the same stall inside the window demotes, 25 h later it does not.
  assert.equal(
    verdict([...oks(8), ...stalls(1, { minutesAgo: 23 * 60 })])?.reason,
    "class_staller"
  );
});

test("tier ordering: a recent stall (tier 2) still outranks the class stall rate (tier 1), class_unreliable keeps its reason", () => {
  const recent = verdict([...oks(8), ...stalls(1, { minutesAgo: 5 })]);
  assert.equal(recent?.tier, 2);
  assert.equal(recent?.reason, "recent_stall");
  // Both class_unreliable and the stall rate hold: the older reason is kept (same tier).
  const both = verdict([...oks(2), ...stalls(8)]);
  assert.equal(both?.tier, 1);
  assert.equal(both?.reason, "class_unreliable");
  // The ranker orders tier 0, then tier 1, then tier 2.
  const entry = (model: string, v: ReturnType<typeof verdict> | null) => ({
    candidate: { provider: "claude", model, failureAvoidance: v ?? null },
  });
  const staller = verdict([...oks(7), ...stalls(1)])!;
  const ranked = [entry("recent", recent!), entry("staller", staller), entry("healthy", null)];
  demoteAvoidedCandidates(ranked as never, () => 0);
  assert.deepEqual(
    ranked.map((e) => e.candidate.model),
    ["healthy", "staller", "recent"]
  );
  assert.deepEqual(
    demotedCandidates(ranked as never).map((d) => [d.model, d.rank, d.tier, d.reason]),
    [
      ["staller", 2, 1, "class_staller"],
      ["recent", 3, 2, "recent_stall"],
    ]
  );
});

test("the flag reads only the environment: default off, one value for every consumer", () => {
  assert.equal(fairSelectionSettings({}).classStallerDemotion, false);
  assert.equal(
    fairSelectionSettings({ [FLAG_CLASS_STALLER_DEMOTION]: "0" }).classStallerDemotion,
    false
  );
  assert.equal(
    fairSelectionSettings({ [FLAG_CLASS_STALLER_DEMOTION]: "" }).classStallerDemotion,
    false
  );
  assert.equal(
    fairSelectionSettings({ [FLAG_CLASS_STALLER_DEMOTION]: "1" }).classStallerDemotion,
    true
  );
  assert.equal(FLAG_CLASS_STALLER_DEMOTION, "ROUTING_CLASS_STALLER_DEMOTION");
});

// ---------------------------------------------------------------------------------------------
// Part 2: the production assembly and ranker, over the real usage_history table
// ---------------------------------------------------------------------------------------------

function setFlags(flags: Record<string, string>) {
  for (const name of ["ROUTING_QUALITY_FIRST", FLAG_CLASS_STALLER_DEMOTION])
    delete process.env[name];
  Object.assign(process.env, flags);
}

function insertRow(
  provider: string,
  model: string,
  o: { ok?: boolean; minutesAgo: number; code?: string | null; status?: string; cls?: string }
) {
  const ok = o.ok ?? true;
  getDbInstance()
    .prepare(
      `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, tokens_reasoning,
         status, success, latency_ms, ttft_ms, error_code, request_class, timestamp)
       VALUES (?, ?, 40, ?, 0, ?, ?, ?, 0, ?, ?, ?)`
    )
    .run(
      provider,
      model,
      ok ? 60 : 0,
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

/** The live opus-4-6 pattern at a small scale: 1 stall in 10 class outcomes, 40 minutes ago. */
function seedFlaky() {
  clearRows();
  insertRow(...HIGH, { ok: false, minutesAgo: 40, code: "routing_deadline" });
  for (let i = 0; i < 9; i++) insertRow(...HIGH, { minutesAgo: 45 + i * 10 });
  for (let i = 0; i < 10; i++) insertRow(...LOW, { minutesAgo: 30 + i });
}

async function assembleAndRank(
  pairs: ReadonlyArray<readonly [string, string]>,
  body: Record<string, unknown> = CHAT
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
    "class-staller-test",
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

for (const qualityFirst of ["1", "0"]) {
  const label = qualityFirst === "1" ? "quality-first" : "blended";

  test(`${label}: flag OFF (default), a 10 % staller keeps its rank (no behaviour change)`, async () => {
    setFlags({ ROUTING_QUALITY_FIRST: qualityFirst });
    seedFlaky();
    const d = await assembleAndRank([HIGH, LOW]);
    assert.equal(order(d)[0], id(HIGH));
    assert.equal(factorsOf(d, HIGH).failureAvoidance, undefined);
    assert.deepEqual(demotedCandidatesOf(d), []);
    setFlags({});
  });

  test(`${label}: flag ON, the staller goes after the healthy model, stays ranked as the tail, reason is class_staller`, async () => {
    setFlags({ ROUTING_QUALITY_FIRST: qualityFirst, [FLAG_CLASS_STALLER_DEMOTION]: "1" });
    seedFlaky();
    const d = await assembleAndRank([HIGH, LOW]);
    assert.deepEqual(order(d), [id(LOW), id(HIGH)], "demoted, not excluded");
    const fa = factorsOf(d, HIGH).failureAvoidance!;
    assert.equal(fa.reason, "class_staller");
    assert.equal(fa.tier, 1);
    assert.equal(fa.requestClass, "c0n");
    assert.equal(fa.samples, 10);
    assert.equal(fa.stalls, 1);
    assert.equal(fa.stallRate, 0.1);
    assert.equal(factorsOf(d, LOW).failureAvoidance, undefined);
    assert.equal(d.excluded.length, 0);
    // The decision record's `demoted` list (demotedCandidates, written by resolveAutoStrategy).
    assert.deepEqual(
      demotedCandidatesOf(d).map((x) => [x.provider, x.model, x.rank, x.reason]),
      [[HIGH[0], HIGH[1], 2, "class_staller"]]
    );
    setFlags({});
  });
}

function demotedCandidatesOf(d: Decision) {
  return demotedCandidates(d.ranked as never);
}

test("flag ON, class isolation through the real assembly: tool work is not demoted for chat stalls", async () => {
  setFlags({ ROUTING_QUALITY_FIRST: "1", [FLAG_CLASS_STALLER_DEMOTION]: "1" });
  seedFlaky();
  for (let i = 0; i < 12; i++) insertRow(...HIGH, { minutesAgo: 25 + i, cls: "t0s" });
  const tools = {
    ...CHAT,
    stream: true,
    tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
  };
  assert.equal(deriveRequestClass(tools), "t0s");
  const d = await assembleAndRank([HIGH, LOW], tools);
  assert.equal(order(d)[0], id(HIGH));
  assert.equal(factorsOf(d, HIGH).failureAvoidance, undefined);
  setFlags({});
});

test("flag ON, the staller still serves when it is the only eligible candidate", async () => {
  setFlags({ ROUTING_QUALITY_FIRST: "1", [FLAG_CLASS_STALLER_DEMOTION]: "1" });
  seedFlaky();
  const d = await assembleAndRank([HIGH]);
  assert.deepEqual(order(d), [id(HIGH)]);
  assert.equal(d.excluded.length, 0);
  assert.equal(factorsOf(d, HIGH).failureAvoidance?.reason, "class_staller");
  setFlags({});
});

test("flag ON, abandoned rows in the table never demote: 499 and quick client_disconnected", async () => {
  setFlags({ ROUTING_QUALITY_FIRST: "1", [FLAG_CLASS_STALLER_DEMOTION]: "1" });
  clearRows();
  for (let i = 0; i < 9; i++) insertRow(...HIGH, { minutesAgo: 45 + i * 10 });
  for (let i = 0; i < 4; i++) {
    insertRow(...HIGH, {
      ok: false,
      minutesAgo: 40 + i * 3,
      status: "499",
      code: i % 2 ? "client_disconnected" : null,
    });
  }
  for (let i = 0; i < 10; i++) insertRow(...LOW, { minutesAgo: 30 + i });
  const d = await assembleAndRank([HIGH, LOW]);
  assert.equal(order(d)[0], id(HIGH));
  assert.equal(factorsOf(d, HIGH).failureAvoidance, undefined);
  setFlags({});
});

test("flag ON, a 200 with zero output tokens (empty answer) counts as a stall", async () => {
  setFlags({ ROUTING_QUALITY_FIRST: "1", [FLAG_CLASS_STALLER_DEMOTION]: "1" });
  clearRows();
  for (let i = 0; i < 9; i++) insertRow(...HIGH, { minutesAgo: 45 + i * 10 });
  // A success row that delivered nothing, 40 minutes ago (outside the 15 minute window).
  getDbInstance()
    .prepare(
      `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, tokens_reasoning,
         status, success, latency_ms, ttft_ms, error_code, request_class, timestamp)
       VALUES (?, ?, 40, 0, 17, '200', 1, 2000, 0, NULL, 'c0n', ?)`
    )
    .run(HIGH[0], HIGH[1], new Date(Date.now() - 40 * 60_000).toISOString());
  for (let i = 0; i < 10; i++) insertRow(...LOW, { minutesAgo: 30 + i });
  const d = await assembleAndRank([HIGH, LOW]);
  assert.deepEqual(order(d), [id(LOW), id(HIGH)]);
  assert.equal(factorsOf(d, HIGH).failureAvoidance?.reason, "class_staller");
  setFlags({});
});

test("a database read failure demotes nothing and does not throw", async () => {
  setFlags({ ROUTING_QUALITY_FIRST: "1", [FLAG_CLASS_STALLER_DEMOTION]: "1" });
  seedFlaky();
  const db = getDbInstance();
  // Make the evidence read throw: rename the table out from under the reader.
  db.prepare("ALTER TABLE usage_history RENAME TO usage_history_gone").run();
  try {
    const d = await assembleAndRank([HIGH, LOW]);
    assert.equal(order(d).length, 2, "both candidates still ranked");
    assert.equal(factorsOf(d, HIGH).failureAvoidance, undefined);
    assert.equal(factorsOf(d, LOW).failureAvoidance, undefined);
  } finally {
    db.prepare("ALTER TABLE usage_history_gone RENAME TO usage_history").run();
    setFlags({});
  }
});
