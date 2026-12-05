/**
 * Failure scope (2026-12-05): ROUTING_413_REQUEST_SCOPED and ROUTING_CAPACITY_NOT_MODEL_FAILURE.
 *
 * Live (14 days to 2026-12-05): 8 groq 413 rows, 73 gemini 429, 25 + 11 gemini/ollama 503,
 * 5 RATE_LIMIT_QUEUE_TIMEOUT, 10 nvidia 529. All of them counted as failures of the MODEL in
 * broken-now, class_unreliable and the tiered speed success rate; a groq 413 additionally retired
 * the whole groq provider for the rest of the request (its "tokens per minute ... Limit 8000" text
 * reads as quota) and set a 3 s cooldown.
 *
 * Part 1 pins today's behaviour with both flags off (a regression table of the real functions).
 * Part 2 is flag A, part 3 flag B, part 4 both, part 5 the replay of the real 2026-11-29 gemini
 * burst. Part 6 runs the production entry points (combo.ts buildAutoCandidates over the real
 * usage_history table into the production ranker, and handleComboChat with a stubbed upstream),
 * so a helper that nothing calls cannot pass.
 */
import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { getDbInstance, resetDbInstance } from "@/lib/db/core";
import {
  FLAG_413_REQUEST_SCOPED,
  FLAG_CAPACITY_NOT_MODEL_FAILURE,
  failureScopeSettings,
  isCapacityOutcome,
  isPayloadTooLargeOutcome,
} from "../../open-sse/services/failureScope.ts";
import {
  BROKEN_NOW_MIN_FAILURES,
  brokenNowFor,
  countRecentRealFailures,
  isRealModelFailure,
  type RecentOutcomeRow,
} from "../../open-sse/services/autoCombo/qualityFirst.ts";
import {
  computeFailureAvoidance,
  modelOutcome,
  type FailureEvidenceRow,
} from "../../open-sse/services/autoCombo/failureEvidence.ts";
import { computeSpeedEvidence } from "../../open-sse/services/autoCombo/tieredSelection.ts";
import {
  checkFallbackError,
  clearAllModelLockouts,
  isModelLocked,
  recordModelLockoutFailure,
} from "../../open-sse/services/accountFallback.ts";
import { applyComboTargetExhaustion } from "../../open-sse/services/combo/targetExhaustion.ts";
import {
  getExhaustedTargetSkipReason,
  shouldRecordProviderBreakerFailure,
} from "../../open-sse/services/combo/comboPredicates.ts";
import { DEFAULT_MODEL_LOCKOUT_SETTINGS } from "../../src/lib/resilience/modelLockoutSettings.ts";
import { rankFitFirstFreeCandidates } from "../../open-sse/services/autoCombo/fitFirstPolicy.ts";
import { fairSelectionSettings } from "../../open-sse/services/autoCombo/fairSelectionSettings.ts";
import { deriveRequestClass } from "../../open-sse/services/autoCombo/requestClass.ts";

test.after(() => resetDbInstance());

const FLAGS = [FLAG_413_REQUEST_SCOPED, FLAG_CAPACITY_NOT_MODEL_FAILURE, "ROUTING_QUALITY_FIRST"];
function setFlags(flags: Record<string, string> = {}) {
  for (const name of FLAGS) delete process.env[name];
  Object.assign(process.env, flags);
}
const A = { [FLAG_413_REQUEST_SCOPED]: "1" };
const B = { [FLAG_CAPACITY_NOT_MODEL_FAILURE]: "1" };
const AB = { ...A, ...B };

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const MIN = 60_000;

type Spec = {
  ok?: boolean;
  status?: string | null;
  code?: string | null;
  cls?: string | null;
  minutesAgo?: number;
  provider?: string;
  model?: string;
  latencyMs?: number | null;
};
function row(spec: Spec = {}): FailureEvidenceRow & RecentOutcomeRow {
  const ok = spec.ok ?? true;
  return {
    provider: spec.provider ?? "gemini",
    model: spec.model ?? "gemini-3.5-flash",
    success: ok,
    errorCode: ok ? null : (spec.code ?? null),
    status: spec.status === undefined ? (ok ? "200" : "500") : spec.status,
    latencyMs: spec.latencyMs === undefined ? (ok ? 2_000 : 400) : spec.latencyMs,
    requestClass: spec.cls === undefined ? "t2s" : spec.cls,
    source: null,
    timestamp: new Date(NOW - (spec.minutesAgo ?? 5) * MIN).toISOString(),
  };
}
const fail = (status: string | null, code: string | null, extra: Spec = {}) =>
  row({ ok: false, status, code, ...extra });
const KEY = "gemini/gemini-3.5-flash";

// ---------------------------------------------------------------------------------------------
// Part 1: both flags off = today's behaviour
// ---------------------------------------------------------------------------------------------

// [label, row, modelOutcome, isRealModelFailure] as the base build (d5a0ab33) returns them.
const TODAY: Array<[string, FailureEvidenceRow & RecentOutcomeRow, boolean | null, boolean]> = [
  ["200", row(), true, false],
  ["400", fail("400", "upstream_400"), false, true],
  ["404", fail("404", "upstream_404"), false, true],
  ["413", fail("413", "upstream_413"), false, true],
  ["413 without code", fail("413", null), false, true],
  ["429", fail("429", "upstream_429"), false, true],
  ["429 without code", fail("429", null), false, true],
  ["499", fail("499", null), null, false],
  ["500", fail("500", "upstream_500"), false, true],
  ["502", fail("502", "upstream_502"), false, true],
  ["503", fail("503", "upstream_503"), false, true],
  ["503 without code", fail("503", null), false, true],
  ["504 stall", fail("504", "routing_deadline", { latencyMs: 32_000 }), false, true],
  ["529", fail("529", "upstream_529"), false, true],
  ["RATE_LIMIT_QUEUE_TIMEOUT", fail("503", "RATE_LIMIT_QUEUE_TIMEOUT"), false, true],
  ["RATE_LIMIT_QUEUE_FULL", fail("503", "RATE_LIMIT_QUEUE_FULL"), false, true],
  [
    "routing_transport_replay_blocked",
    fail("503", "routing_transport_replay_blocked"),
    null,
    false,
  ],
  ["client_disconnected", fail("499", "client_disconnected", { latencyMs: 500 }), null, false],
];

test("settings: both flags are off unless set, and accept 1/true/yes/on", () => {
  setFlags();
  assert.deepEqual(failureScopeSettings(), {
    request413Scoped: false,
    capacityNotModelFailure: false,
  });
  for (const v of ["1", "true", "yes", "on", " ON "]) {
    assert.equal(failureScopeSettings({ [FLAG_413_REQUEST_SCOPED]: v }).request413Scoped, true, v);
    assert.equal(
      failureScopeSettings({ [FLAG_CAPACITY_NOT_MODEL_FAILURE]: v }).capacityNotModelFailure,
      true,
      v
    );
  }
  for (const v of ["0", "false", "", "off", "2"]) {
    assert.equal(failureScopeSettings({ [FLAG_413_REQUEST_SCOPED]: v }).request413Scoped, false, v);
  }
  assert.equal(FLAG_413_REQUEST_SCOPED, "ROUTING_413_REQUEST_SCOPED");
  assert.equal(FLAG_CAPACITY_NOT_MODEL_FAILURE, "ROUTING_CAPACITY_NOT_MODEL_FAILURE");
});

test("flags off: regression table, modelOutcome and isRealModelFailure return today's values", () => {
  setFlags();
  for (const [label, r, outcome, real] of TODAY) {
    assert.equal(modelOutcome(r), outcome, `modelOutcome ${label}`);
    assert.equal(isRealModelFailure(r), real, `isRealModelFailure ${label}`);
  }
});

test("flags off: broken-now counts every real failure, 413 and capacity included", () => {
  setFlags();
  const rows = [
    fail("413", "upstream_413"),
    fail("429", "upstream_429"),
    fail("503", "upstream_503"),
  ];
  assert.equal(countRecentRealFailures(rows, { now: NOW }).get(KEY), 3);
  assert.deepEqual(
    brokenNowFor({ recentRealFailures: 3, modelLocked: false, providerCooldown: false }),
    {
      reason: "broken_now_recent_failures",
      recentRealFailures: 3,
      windowMinutes: 30,
    }
  );
});

test("flags off: class_unreliable and speed success rate count 429 and 503", () => {
  setFlags();
  const rows = [...Array(4)]
    .map(() => row())
    .concat([...Array(6)].map(() => fail("429", "upstream_429")));
  const v = computeFailureAvoidance(rows, { now: NOW, requestClass: "t2s" }).get(KEY);
  assert.equal(v?.reason, "class_unreliable");
  assert.equal(v?.samples, 10);
  const speedRows = [...Array(10)]
    .map(() => row())
    .concat([...Array(10)].map(() => fail("503", "upstream_503")));
  const speed = computeSpeedEvidence(speedRows, { now: NOW, requestClass: "t2s" }).get(KEY);
  assert.equal(speed?.samples, 20);
  assert.equal(speed?.successRate, 0.5);
});

test("flags off: groq 413 still retires the whole provider and sets a 3 s cooldown (the defect)", () => {
  setFlags();
  const fb = checkFallbackError(413, GROQ_413, 0, null, "groq", null);
  assert.equal(fb.cooldownMs, 3000);
  assert.equal(fb.reason, "unknown");
  const { exhausted, sets } = exhaust("groq", 413, GROQ_413);
  assert.equal(exhausted, true);
  assert.deepEqual([...sets.exhaustedProviders], ["groq"]);
});

test("flags off: statuses 429, 500, 502, 503, 504 and the lockout/breaker inputs are what they were", () => {
  setFlags();
  const fb429 = checkFallbackError(429, GEM_429, 0, null, "gemini", null);
  assert.equal(fb429.cooldownMs, 3000);
  assert.equal(fb429.reason, "rate_limit_exceeded");
  assert.deepEqual(DEFAULT_MODEL_LOCKOUT_SETTINGS.errorCodes, [403, 404, 429, 502, 503, 504]);
  for (const status of [408, 500, 502, 503, 504]) {
    assert.equal(breaker(status), true, `breaker ${status}`);
  }
  for (const status of [413, 429]) assert.equal(breaker(status), false, `breaker ${status}`);
});

// ---------------------------------------------------------------------------------------------
// Part 2: flag A, 413 is about the request
// ---------------------------------------------------------------------------------------------

const GROQ_413 =
  "[413]: Request too large for model `openai/gpt-oss-120b` in organization `org_X` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Requested 12442, please reduce your message size and try again. Need more tokens? Upgrade to Dev Tier today at https://console.groq.com/settings/billing";
const GROQ_429 =
  "Rate limit reached for model `openai/gpt-oss-120b` in organization `org_X` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Used 7000, Requested 3000. Please try again in 5s. Need more tokens? Upgrade to Dev Tier today at https://console.groq.com/settings/billing";
const GEM_429 =
  '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}';
const GEM_503 =
  '{"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}';

function exhaust(provider: string, status: number, text: string, connectionId = "c1") {
  const sets = {
    exhaustedProviders: new Set<string>(),
    exhaustedConnections: new Set<string>(),
    transientRateLimitedProviders: new Set<string>(),
  };
  const fallbackResult = checkFallbackError(status, text, 0, null, provider, null);
  const exhausted = applyComboTargetExhaustion(
    { provider, modelStr: `${provider}/x`, connectionId } as never,
    {
      result: { status },
      fallbackResult,
      errorText: text,
      rawModel: "x",
      isTokenLimitBreach: false,
      allAccountsRateLimited: false,
      sets,
      log: { info() {}, warn() {}, debug() {} } as never,
      tag: "T",
      exhaustedLogLevel: "info",
    }
  );
  return { exhausted, sets, fallbackResult };
}
const breaker = (status: number) =>
  shouldRecordProviderBreakerFailure({
    isStreamReadinessFailure: false,
    status,
    sameProviderNext: false,
    requestScopedFailure: false,
    error: "",
  });

test("flag A: a 413 is not a broken-now failure, whichever way the row spells it", () => {
  setFlags(A);
  for (const r of [fail("413", "upstream_413"), fail("413", null), fail(null, "upstream_413")]) {
    assert.equal(isRealModelFailure(r), false);
  }
  assert.equal(isPayloadTooLargeOutcome(fail("413", null)), true);
  assert.equal(isPayloadTooLargeOutcome(fail("429", "upstream_429")), false);
  const rows = [
    fail("413", "upstream_413"),
    fail("413", "upstream_413"),
    fail("413", "upstream_413"),
  ];
  assert.equal(countRecentRealFailures(rows, { now: NOW }).get(KEY), undefined);
  assert.equal(
    brokenNowFor({ recentRealFailures: 0, modelLocked: false, providerCooldown: false }),
    null
  );
});

test("flag A: class-scoped evidence is unchanged, a 413 still counts against that request class", () => {
  setFlags(A);
  assert.equal(modelOutcome(fail("413", "upstream_413")), false);
  const rows = [...Array(2)]
    .map(() => row())
    .concat([...Array(4)].map(() => fail("413", "upstream_413")));
  // t2s carries the input-size bucket: a 413 is a true fact about this model for large requests.
  assert.equal(
    computeFailureAvoidance(rows, { now: NOW, requestClass: "t2s" }).get(KEY)?.reason,
    "class_unreliable"
  );
});

test("flag A: every other row keeps today's verdict (the regression table, A on)", () => {
  setFlags(A);
  for (const [label, r, outcome, real] of TODAY) {
    assert.equal(modelOutcome(r), outcome, `modelOutcome ${label}`);
    if (!label.startsWith("413"))
      assert.equal(isRealModelFailure(r), real, `isRealModelFailure ${label}`);
  }
});

test("flag A: a groq 413 marks no provider exhausted and sets no cooldown", () => {
  setFlags(A);
  const fb = checkFallbackError(413, GROQ_413, 0, null, "groq", null);
  assert.deepEqual(fb, { shouldFallback: true, cooldownMs: 0, reason: "unknown" });
  const { exhausted, sets } = exhaust("groq", 413, GROQ_413);
  assert.equal(exhausted, false);
  assert.equal(sets.exhaustedProviders.size, 0);
  assert.equal(sets.exhaustedConnections.size, 0);
  assert.equal(sets.transientRateLimitedProviders.size, 0);
});

test("flag A: a 413 on the first target does not skip a second target of the SAME provider", () => {
  const second = {
    provider: "groq",
    modelStr: "groq/openai/gpt-oss-20b",
    connectionId: "c1",
  } as never;
  setFlags();
  const off = exhaust("groq", 413, GROQ_413);
  assert.match(
    getExhaustedTargetSkipReason(
      second,
      off.sets.exhaustedProviders,
      off.sets.exhaustedConnections
    ) ?? "",
    /provider groq marked exhausted/
  );
  setFlags(A);
  const on = exhaust("groq", 413, GROQ_413);
  assert.equal(
    getExhaustedTargetSkipReason(second, on.sets.exhaustedProviders, on.sets.exhaustedConnections),
    null
  );
});

test("flag A: other statuses classify and cool down exactly as before", () => {
  const cases: Array<[string, number, string]> = [
    ["groq", 429, GROQ_429],
    ["gemini", 429, GEM_429],
    ["gemini", 503, GEM_503],
    ["groq", 500, "boom"],
    ["groq", 502, "bad gateway"],
    ["groq", 400, "invalid request"],
  ];
  for (const [provider, status, text] of cases) {
    setFlags();
    const off = exhaust(provider, status, text);
    setFlags(A);
    const on = exhaust(provider, status, text);
    assert.deepEqual(on.fallbackResult, off.fallbackResult, `${provider} ${status} fallback`);
    assert.equal(on.exhausted, off.exhausted, `${provider} ${status} exhausted`);
    assert.deepEqual([...on.sets.exhaustedProviders], [...off.sets.exhaustedProviders]);
    assert.deepEqual([...on.sets.exhaustedConnections], [...off.sets.exhaustedConnections]);
  }
});

// ---------------------------------------------------------------------------------------------
// Part 3: flag B, capacity is not the model's quality
// ---------------------------------------------------------------------------------------------

const CAPACITY: Array<[string, string, string | null]> = [
  ["429", "429", "upstream_429"],
  ["429 no code", "429", null],
  ["503", "503", "upstream_503"],
  ["503 no code", "503", null],
  ["529", "529", "upstream_529"],
  ["RATE_LIMIT_QUEUE_TIMEOUT", "503", "RATE_LIMIT_QUEUE_TIMEOUT"],
  ["RATE_LIMIT_QUEUE_FULL", "503", "RATE_LIMIT_QUEUE_FULL"],
  ["RATE_LIMIT_QUEUE_WEDGED", "503", "RATE_LIMIT_QUEUE_WEDGED"],
  ["queue code, other status", "429", "RATE_LIMIT_QUEUE_TIMEOUT"],
];

test("flag B: 429, 503, 529 and RATE_LIMIT_QUEUE_* say nothing in class evidence and are no failure", () => {
  setFlags(B);
  for (const [label, status, code] of CAPACITY) {
    const r = fail(status, code);
    assert.equal(isCapacityOutcome(r), true, label);
    assert.equal(modelOutcome(r), null, `modelOutcome ${label}`);
    assert.equal(isRealModelFailure(r), false, `isRealModelFailure ${label}`);
  }
});

test("flag B: everything else keeps today's verdict (the regression table, B on)", () => {
  setFlags(B);
  const capacityLabels = new Set([
    "429",
    "429 without code",
    "503",
    "503 without code",
    "529",
    "RATE_LIMIT_QUEUE_TIMEOUT",
    "RATE_LIMIT_QUEUE_FULL",
  ]);
  for (const [label, r, outcome, real] of TODAY) {
    if (capacityLabels.has(label)) continue;
    assert.equal(modelOutcome(r), outcome, `modelOutcome ${label}`);
    assert.equal(isRealModelFailure(r), real, `isRealModelFailure ${label}`);
  }
  // 413, 400, 404, 500, 502 and a 504 stall remain failures of the model.
  for (const status of ["400", "404", "413", "500", "502", "504"]) {
    assert.equal(modelOutcome(fail(status, `upstream_${status}`)), false, status);
    assert.equal(isRealModelFailure(fail(status, `upstream_${status}`)), true, status);
  }
});

test("flag B: broken_now stays under the threshold for a burst of capacity refusals", () => {
  const burst = [
    fail("429", "upstream_429"),
    fail("429", "upstream_429"),
    fail("503", "upstream_503"),
    fail("503", "RATE_LIMIT_QUEUE_TIMEOUT"),
    fail("529", "upstream_529"),
  ];
  setFlags();
  assert.equal(countRecentRealFailures(burst, { now: NOW }).get(KEY), 5);
  setFlags(B);
  assert.equal(countRecentRealFailures(burst, { now: NOW }).get(KEY) ?? 0, 0);
  // Real failures still count: two 429s plus a stall plus a 500 is 2 real failures.
  const mixed = [...burst, fail("504", "routing_deadline"), fail("500", "upstream_500")];
  assert.equal(countRecentRealFailures(mixed, { now: NOW }).get(KEY), 2);
});

test("flag B: class_unreliable and the speed success rate stop counting capacity", () => {
  const rows = [...Array(4)]
    .map(() => row())
    .concat([...Array(6)].map(() => fail("429", "upstream_429")));
  setFlags(B);
  assert.equal(
    computeFailureAvoidance(rows, { now: NOW, requestClass: "t2s" }).get(KEY),
    undefined
  );
  const speedRows = [...Array(10)]
    .map(() => row())
    .concat([...Array(10)].map(() => fail("503", "upstream_503")));
  const speed = computeSpeedEvidence(speedRows, { now: NOW, requestClass: "t2s" }).get(KEY);
  assert.equal(speed?.samples, 10);
  assert.equal(speed?.successes, 10);
  assert.equal(speed?.successRate, 0.917);
  // A real failure still counts in the same read.
  const withStall = speedRows.slice(0, 10).concat([fail("504", "routing_deadline")]);
  assert.equal(
    computeSpeedEvidence(withStall, { now: NOW, requestClass: "t2s" }).get(KEY)?.samples,
    11
  );
});

test("flag B: a recent stall still demotes, capacity rows around it change nothing", () => {
  setFlags(B);
  const rows = [
    row(),
    fail("429", "upstream_429"),
    fail("504", "routing_deadline", { minutesAgo: 3 }),
  ];
  assert.equal(
    computeFailureAvoidance(rows, { now: NOW, requestClass: "t2s" }).get(KEY)?.reason,
    "recent_stall"
  );
});

test("flag B: a 429 is still a lockout input and still locks the model, breaker statuses unchanged", () => {
  setFlags(B);
  assert.ok(DEFAULT_MODEL_LOCKOUT_SETTINGS.errorCodes.includes(429));
  assert.ok(DEFAULT_MODEL_LOCKOUT_SETTINGS.errorCodes.includes(503));
  clearAllModelLockouts();
  assert.equal(isModelLocked("gemini", "c1", "gemini-3.5-flash"), false);
  recordModelLockoutFailure("gemini", "c1", "gemini-3.5-flash", "rate_limit_exceeded", 429, 3000);
  assert.equal(isModelLocked("gemini", "c1", "gemini-3.5-flash"), true);
  // The lock remains a broken-now input even though the 429 row is not.
  assert.equal(
    brokenNowFor({ recentRealFailures: 0, modelLocked: true, providerCooldown: false })?.reason,
    "broken_now_model_lockout"
  );
  clearAllModelLockouts();
  assert.equal(breaker(503), true);
  assert.equal(breaker(429), false);
});

test("flag B: fallback cooldown, exhaustion sets and failover classification are untouched", () => {
  const cases: Array<[string, number, string]> = [
    ["gemini", 429, GEM_429],
    ["gemini", 503, GEM_503],
    ["groq", 429, GROQ_429],
    ["groq", 413, GROQ_413],
  ];
  for (const [provider, status, text] of cases) {
    setFlags();
    const off = exhaust(provider, status, text);
    setFlags(B);
    const on = exhaust(provider, status, text);
    assert.deepEqual(on.fallbackResult, off.fallbackResult, `${provider} ${status}`);
    assert.equal(on.exhausted, off.exhausted);
    assert.deepEqual([...on.sets.exhaustedConnections], [...off.sets.exhaustedConnections]);
    assert.deepEqual([...on.sets.exhaustedProviders], [...off.sets.exhaustedProviders]);
  }
  // A gemini 503 still marks the connection exhausted for the request under B.
  setFlags(B);
  assert.deepEqual([...exhaust("gemini", 503, GEM_503).sets.exhaustedConnections], ["gemini:c1"]);
});

// ---------------------------------------------------------------------------------------------
// Part 4: both on
// ---------------------------------------------------------------------------------------------

test("both on: 413 and capacity are both out of broken-now, and only those", () => {
  setFlags(AB);
  const rows = [
    fail("413", "upstream_413"),
    fail("429", "upstream_429"),
    fail("503", "upstream_503"),
    fail("529", "upstream_529"),
    fail("503", "RATE_LIMIT_QUEUE_TIMEOUT"),
  ];
  assert.equal(countRecentRealFailures(rows, { now: NOW }).get(KEY), undefined);
  assert.equal(isRealModelFailure(fail("500", "upstream_500")), true);
  assert.equal(isRealModelFailure(fail("502", "upstream_502")), true);
  assert.equal(isRealModelFailure(fail("400", "upstream_400")), true);
  assert.equal(modelOutcome(fail("413", "upstream_413")), false, "class evidence keeps the 413");
  assert.equal(modelOutcome(fail("429", "upstream_429")), null);
  const { exhausted } = exhaust("groq", 413, GROQ_413);
  assert.equal(exhausted, false);
  assert.equal(checkFallbackError(413, GROQ_413, 0, null, "groq", null).cooldownMs, 0);
  assert.equal(exhaust("gemini", 503, GEM_503).sets.exhaustedConnections.size, 1);
});

// ---------------------------------------------------------------------------------------------
// Part 5: replay of the real 2026-11-29 gemini burst
// ---------------------------------------------------------------------------------------------

// Shape of the live rows (usage_history, read-only): gemini-3.5-flash on 2026-11-29, class t2s
// 429 upstream_429 at 10:13:00.987Z and 10:13:10.320Z, 503 upstream_503 at 10:38:10.631Z (class
// t2n), upstream_stalled 504 at 10:52:23Z and 10:54:45Z (class c0n), successes in between.
const T = (hms: string) => `2026-11-29T${hms}Z`;
const BURST: RecentOutcomeRow[] = [
  { ts: "10:12:50.175", ok: true },
  { ts: "10:13:00.638", ok: true },
  { ts: "10:13:00.987", status: "429", code: "upstream_429" },
  { ts: "10:13:09.816", ok: true },
  { ts: "10:13:10.320", status: "429", code: "upstream_429" },
  { ts: "10:24:39.366", ok: true },
  { ts: "10:38:10.631", status: "503", code: "upstream_503" },
  { ts: "10:44:58.793", ok: true },
  { ts: "10:52:23.636", status: "504", code: "upstream_stalled" },
  { ts: "10:54:45.375", status: "504", code: "upstream_stalled" },
].map((r: Record<string, unknown>) => ({
  provider: "gemini",
  model: "gemini-3.5-flash",
  success: r.ok === true,
  errorCode: (r.code as string) ?? null,
  status: r.ok === true ? "200" : (r.status as string),
  source: null,
  timestamp: T(r.ts as string),
}));

test("replay 2026-11-29: broken_now trips on the real burst today and stays under 3 with flag B", () => {
  const at = (hms: string) => Date.parse(T(hms));
  // 10:40: two 429s (26 min old) and the 503 are three failures inside 30 minutes.
  setFlags();
  const today = countRecentRealFailures(BURST, { now: at("10:40:00.000") }).get(KEY) ?? 0;
  assert.equal(today, BROKEN_NOW_MIN_FAILURES, "today: three capacity rows exclude the model");
  assert.equal(
    brokenNowFor({ recentRealFailures: today, modelLocked: false, providerCooldown: false })
      ?.reason,
    "broken_now_recent_failures"
  );
  setFlags(B);
  const scoped = countRecentRealFailures(BURST, { now: at("10:40:00.000") }).get(KEY) ?? 0;
  assert.equal(scoped, 0);
  assert.equal(
    brokenNowFor({ recentRealFailures: scoped, modelLocked: false, providerCooldown: false }),
    null
  );
  // 10:55: the 503 and the two stalls are three today; with B only the two real stalls count.
  setFlags();
  assert.equal(countRecentRealFailures(BURST, { now: at("10:55:00.000") }).get(KEY), 3);
  setFlags(B);
  const later = countRecentRealFailures(BURST, { now: at("10:55:00.000") }).get(KEY) ?? 0;
  assert.equal(later, 2);
  assert.ok(later < BROKEN_NOW_MIN_FAILURES);
});

// ---------------------------------------------------------------------------------------------
// Part 6: the production entry points
// ---------------------------------------------------------------------------------------------

function insertRow(
  provider: string,
  model: string,
  o: { ok?: boolean; minutesAgo: number; status?: string; code?: string | null; cls?: string }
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
      o.status ?? (ok ? "200" : "500"),
      ok ? 1 : 0,
      ok ? 2_000 : 300,
      ok ? null : (o.code ?? null),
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

async function assembleAndRank(pairs: ReadonlyArray<readonly [string, string]>) {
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
    "failure-scope-test",
    null,
    undefined,
    null,
    true,
    { requestClass: deriveRequestClass(CHAT) }
  )) as never as Parameters<typeof rankFitFirstFreeCandidates>[0]["candidates"];
  const decision = rankFitFirstFreeCandidates({
    candidates,
    body: CHAT,
    zeroAdditionalCostProviders: [...new Set(pairs.map(([p]) => p))],
    settings: fairSelectionSettings(),
  });
  return { candidates, decision };
}
const order = (d: { ranked: Array<{ candidate: { provider: string; model: string } }> }) =>
  d.ranked.map((e) => `${e.candidate.provider}/${e.candidate.model}`);
const byId = <T extends { provider: string; model: string }>(
  c: T[],
  pair: readonly [string, string]
) => c.find((x) => `${x.provider}/${x.model}` === id(pair))!;

/** The live burst shape at 10:40: two 429s 26 min ago and a 503 two minutes ago (HIGH), clean LOW. */
function seedCapacityBurst() {
  clearRows();
  insertRow(...HIGH, { ok: false, minutesAgo: 26, status: "429", code: "upstream_429" });
  insertRow(...HIGH, { ok: false, minutesAgo: 26, status: "429", code: "upstream_429" });
  insertRow(...HIGH, { ok: false, minutesAgo: 2, status: "503", code: "upstream_503" });
  for (let i = 0; i < 10; i++) insertRow(...HIGH, { minutesAgo: 40 + i * 20 });
  for (let i = 0; i < 10; i++) insertRow(...LOW, { minutesAgo: 30 + i });
}

test("production path: today the capacity burst excludes the best model (broken_now)", async () => {
  setFlags({ ROUTING_QUALITY_FIRST: "1" });
  seedCapacityBurst();
  const { candidates, decision } = await assembleAndRank([HIGH, LOW]);
  assert.equal(byId(candidates, HIGH).brokenNow?.reason, "broken_now_recent_failures");
  assert.equal(byId(candidates, HIGH).brokenNow?.recentRealFailures, 3);
  assert.deepEqual(order(decision), [id(LOW)]);
  assert.deepEqual(
    decision.excluded.map((e) => [`${e.provider}/${e.model}`, e.reason]),
    [[id(HIGH), "broken_now_recent_failures"]]
  );
  setFlags();
});

test("production path: flag B keeps the model eligible and first, nothing else changes", async () => {
  setFlags({ ROUTING_QUALITY_FIRST: "1", ...B });
  seedCapacityBurst();
  const { candidates, decision } = await assembleAndRank([HIGH, LOW]);
  assert.equal(byId(candidates, HIGH).brokenNow ?? null, null);
  assert.equal(byId(candidates, LOW).brokenNow ?? null, null);
  assert.deepEqual(order(decision), [id(HIGH), id(LOW)]);
  assert.equal(decision.excluded.length, 0);
  setFlags();
});

test("production path: 413 rows are broken-now today and not under flag A", async () => {
  const seed = () => {
    clearRows();
    for (let i = 0; i < 3; i++)
      insertRow(...HIGH, { ok: false, minutesAgo: 3 + i, status: "413", code: "upstream_413" });
    for (let i = 0; i < 10; i++) insertRow(...HIGH, { minutesAgo: 40 + i * 20 });
    for (let i = 0; i < 10; i++) insertRow(...LOW, { minutesAgo: 30 + i });
  };
  setFlags({ ROUTING_QUALITY_FIRST: "1" });
  seed();
  assert.equal(
    byId((await assembleAndRank([HIGH, LOW])).candidates, HIGH).brokenNow?.recentRealFailures,
    3
  );
  setFlags({ ROUTING_QUALITY_FIRST: "1", ...A });
  assert.equal(byId((await assembleAndRank([HIGH, LOW])).candidates, HIGH).brokenNow ?? null, null);
  setFlags();
});

test("production path: class_unreliable (failureAvoidance) reads the flag through the same read", async () => {
  const seed = () => {
    clearRows();
    for (let i = 0; i < 6; i++)
      insertRow(...HIGH, {
        ok: false,
        minutesAgo: 60 + i * 30,
        status: "429",
        code: "upstream_429",
      });
    for (let i = 0; i < 3; i++) insertRow(...HIGH, { minutesAgo: 50 + i * 30 });
    for (let i = 0; i < 10; i++) insertRow(...LOW, { minutesAgo: 30 + i });
  };
  setFlags({ ROUTING_QUALITY_FIRST: "1" });
  seed();
  assert.equal(
    byId((await assembleAndRank([HIGH, LOW])).candidates, HIGH).failureAvoidance?.reason,
    "class_unreliable"
  );
  setFlags({ ROUTING_QUALITY_FIRST: "1", ...B });
  const on = await assembleAndRank([HIGH, LOW]);
  assert.equal(byId(on.candidates, HIGH).failureAvoidance ?? null, null);
  assert.equal(order(on.decision)[0], id(HIGH));
  setFlags();
});

test("production path: the tiered speed success rate reads the flag through the same read", async () => {
  const seed = () => {
    clearRows();
    for (let i = 0; i < 10; i++) insertRow(...HIGH, { minutesAgo: 60 + i * 10 });
    for (let i = 0; i < 10; i++)
      insertRow(...HIGH, {
        ok: false,
        minutesAgo: 200 + i * 10,
        status: "503",
        code: "upstream_503",
      });
    for (let i = 0; i < 10; i++) insertRow(...LOW, { minutesAgo: 30 + i });
  };
  setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" });
  try {
    seed();
    const off = byId((await assembleAndRank([HIGH, LOW])).candidates, HIGH) as {
      speedEvidence?: { samples: number; successRate: number } | null;
    };
    assert.equal(off.speedEvidence?.samples, 20);
    assert.equal(off.speedEvidence?.successRate, 0.5);
    setFlags({ ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1", ...B });
    const on = byId((await assembleAndRank([HIGH, LOW])).candidates, HIGH) as {
      speedEvidence?: { samples: number; successRate: number } | null;
    };
    assert.equal(on.speedEvidence?.samples, 10);
    assert.equal(on.speedEvidence?.successRate, 0.917);
  } finally {
    delete process.env.ROUTING_TIERED_WEIGHTS;
    setFlags();
  }
});

// handleComboChat with a stubbed upstream: the real dispatcher, attempt guard and exhaustion sets.
const noop = () => {};
const log = { info: noop, warn: noop, debug: noop, error: noop };
const okResponse = (modelStr: string) =>
  Response.json({
    id: "ok",
    object: "chat.completion",
    choices: [{ message: { role: "assistant", content: `ok from ${modelStr}` } }],
  });

async function runGroqCombo(models: string[]) {
  const { handleComboChat } = await import("../../open-sse/services/combo.ts");
  const called: string[] = [];
  const response = await handleComboChat({
    body: { model: "test", messages: [{ role: "user", content: "hi" }] },
    combo: {
      name: "failure-scope-combo",
      strategy: "priority",
      models: models.map((m) => ({ model: m })),
    },
    handleSingleModel: async (_b: unknown, modelStr: string) => {
      called.push(modelStr);
      if (modelStr === "groq/openai/gpt-oss-120b") {
        return Response.json(
          { error: { message: GROQ_413, type: "invalid_request_error" } },
          { status: 413 }
        );
      }
      return okResponse(modelStr);
    },
    log,
    settings: {},
    allCombos: [],
  });
  return { response, called };
}

test("production path: handleComboChat, a groq 413 skips the sibling groq model today, advances to it under flag A", async () => {
  const models = ["groq/openai/gpt-oss-120b", "groq/openai/gpt-oss-20b", "other/model-z"];
  setFlags();
  const off = await runGroqCombo(models);
  assert.equal(off.response.status, 200);
  assert.deepEqual(
    off.called,
    ["groq/openai/gpt-oss-120b", "other/model-z"],
    "groq retired for the request"
  );
  setFlags(A);
  const on = await runGroqCombo(models);
  assert.equal(on.response.status, 200);
  assert.deepEqual(
    on.called,
    ["groq/openai/gpt-oss-120b", "groq/openai/gpt-oss-20b"],
    "next target, same provider"
  );
  setFlags();
});
