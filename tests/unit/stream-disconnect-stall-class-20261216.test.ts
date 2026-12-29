/**
 * What a mark row (504 upstream_stalled written for a contentless client disconnect) does to each
 * evidence reader, with the request class on the row. Read from failureEvidence.ts and
 * qualityFirst.ts as they are, no mocks.
 *
 *   recent_stall (tier 2, 15 min)   class-scoped when the request has a class; counts the row when
 *                                   the request has none
 *   class_unreliable / class_staller (tier 1, 24 h)   only the row's own class
 *   broken-now exclusion (3 real failures in 30 min)  class-BLIND: counts the row in every class
 *   cammy-ops quarantine                              class-BLIND (outside this repo)
 */
import test from "node:test";
import assert from "node:assert/strict";
import { computeFailureAvoidance } from "../../open-sse/services/autoCombo/failureEvidence.ts";
import { countRecentRealFailures } from "../../open-sse/services/autoCombo/qualityFirst.ts";

const NOW = Date.parse("2026-12-16T12:00:00Z");
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const mark = (requestClass: string | null, minutesAgo = 1) => ({
  provider: "nvidia",
  model: "slow-model",
  success: false,
  errorCode: "upstream_stalled",
  status: "504",
  requestClass,
  source: null,
  timestamp: at(minutesAgo),
});
const KEY = "nvidia/slow-model";

test("a classed mark row demotes the model for its own class only", () => {
  const rows = [mark("c0s")];
  const own = computeFailureAvoidance(rows, { now: NOW, requestClass: "c0s" });
  assert.equal(own.get(KEY)?.tier, 2);
  assert.equal(own.get(KEY)?.reason, "recent_stall");
  const other = computeFailureAvoidance(rows, { now: NOW, requestClass: "t2s" });
  assert.equal(other.has(KEY), false, "another class is not demoted by one row");
});

test("a mark row older than 15 minutes no longer demotes", () => {
  const rows = [mark("c0s", 16)];
  assert.equal(computeFailureAvoidance(rows, { now: NOW, requestClass: "c0s" }).has(KEY), false);
});

test("the unclassified mark row is the defect this PR avoids: it demotes every class", () => {
  const rows = [mark(null)];
  for (const requestClass of ["c0s", "t2s", "c1n"]) {
    assert.equal(
      computeFailureAvoidance(rows, { now: NOW, requestClass }).get(KEY)?.tier,
      2,
      `a NULL-class row matches ${requestClass}`
    );
  }
});

test("a request with no class reads rows of every class, so a classed mark still counts there", () => {
  const rows = [mark("c0s")];
  assert.equal(computeFailureAvoidance(rows, { now: NOW, requestClass: null }).get(KEY)?.tier, 2);
});

test("class_unreliable counts classed mark rows only in their own class", () => {
  const rows = Array.from({ length: 5 }, (_, i) => mark("c0s", 20 + i * 60));
  const own = computeFailureAvoidance(rows, { now: NOW, requestClass: "c0s" });
  assert.equal(own.get(KEY)?.reason, "class_unreliable");
  const other = computeFailureAvoidance(rows, { now: NOW, requestClass: "t2s" });
  assert.equal(other.has(KEY), false);
});

test("class_staller counts classed mark rows only in their own class (flag on)", () => {
  const ok = (requestClass: string, i: number) => ({
    ...mark(requestClass),
    success: true,
    errorCode: null,
    status: "200",
    timestamp: at(30 + i),
  });
  const rows = [
    ...Array.from({ length: 12 }, (_, i) => ok("c0s", i)),
    mark("c0s", 20 * 60), // one stall among 13 outcomes of the class: 7.7 %, above the 5 % bar
  ];
  const own = computeFailureAvoidance(rows, {
    now: NOW,
    requestClass: "c0s",
    classStallerDemotion: true,
  });
  assert.equal(own.get(KEY)?.reason, "class_staller");
  const other = computeFailureAvoidance(rows, {
    now: NOW,
    requestClass: "t2s",
    classStallerDemotion: true,
  });
  assert.equal(other.has(KEY), false);
});

test("the broken-now exclusion is class-blind: three marks of any class in 30 min count", () => {
  const rows = [mark("c0s", 1), mark("t2s", 2), mark("c1n", 3)];
  assert.equal(countRecentRealFailures(rows, { now: NOW }).get(KEY), 3);
});
