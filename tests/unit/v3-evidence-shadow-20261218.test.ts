/**
 * V3 evidence SHADOW mode (ROUTING_V3_EVIDENCE_SHADOW, 2026-12-18): pure scoring helpers, evidence
 * file validation and reload throttling, the log buffer (cap, rollover, swallowed IO), and the
 * observe() runtime. The real-ranking-unchanged proof lives in
 * v3-evidence-shadow-ranking-20261218.test.ts.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_V3_CLAMP,
  EVIDENCE_RECHECK_MS,
  LOG_BUFFER_MAX_LINES,
  LOG_CAP_BYTES,
  buildDeltaTable,
  compareShadow,
  createShadowRuntime,
  nudgeDelta,
  parseEvidenceFile,
  pickBy,
  shrunkRate,
  v3ShadowEnabled,
  type ShadowEntry,
  type ShadowFs,
} from "../../open-sse/services/autoCombo/v3EvidenceShadow.ts";

const evidenceText = (models: Record<string, unknown>, params?: Record<string, unknown>) =>
  JSON.stringify({
    version: 1,
    source: "test",
    generated: "2026-12-18",
    ...(params ? { params } : {}),
    models,
  });
const model = (rate: number, n: number, banded = true) => ({ rate, n, banded, ci: [0.5, 1] });

// ───────────────────────── pure helpers ─────────────────────────

test("flag: off unless explicitly on", () => {
  assert.equal(v3ShadowEnabled({}), false);
  for (const v of ["", "0", "no", "off", "false", "maybe"])
    assert.equal(v3ShadowEnabled({ ROUTING_V3_EVIDENCE_SHADOW: v }), false);
  for (const v of ["1", "true", "YES", " on "])
    assert.equal(v3ShadowEnabled({ ROUTING_V3_EVIDENCE_SHADOW: v }), true);
});

test("shrink: n/(n+ks) toward the mean; n=0 is the mean, large n is the rate", () => {
  assert.equal(shrunkRate(0.9, 0, 0.8, 40), 0.8);
  assert.ok(Math.abs(shrunkRate(0.9, 40, 0.8, 40) - 0.85) < 1e-12);
  assert.ok(Math.abs(shrunkRate(0.9, 4_000_000, 0.8, 40) - 0.9) < 1e-5);
  assert.equal(shrunkRate(0.9, 10, 0.8, 0), 0.9, "ks=0 means no shrink");
  assert.equal(shrunkRate(0.9, 0, 0.8, 0), 0.8, "n=0 and ks=0 never divides by zero");
  assert.equal(shrunkRate(Number.NaN, 10, 0.8, 40), 0.8);
});

test("delta: K * (shrunk - mean), clamped to +-CLAMP, never -0", () => {
  assert.ok(Math.abs(nudgeDelta(0.85, 0.8, 0.3, 0.03) - 0.015) < 1e-12);
  assert.equal(nudgeDelta(1, 0, 0.3, 0.03), 0.03, "upper clamp");
  assert.equal(nudgeDelta(0, 1, 0.3, 0.03), -0.03, "lower clamp");
  assert.equal(Object.is(nudgeDelta(0.8, 0.8, 0.3, 0.03), 0), true);
  assert.equal(nudgeDelta(Number.NaN, 0.8, 0.3, 0.03), 0);
  assert.equal(nudgeDelta(1, 0, 5, 0), 0, "clamp 0 disables the nudge");
});

test("table: unscored and banded=false models get no entry (delta 0); only banded models are scored", () => {
  const parsed = parseEvidenceFile(
    evidenceText({
      "a/high": model(0.99, 200),
      "a/low": model(0.7, 200),
      "a/mid": model(0.85, 200),
      "r/reasoning": model(0.1, 500, false),
    })
  );
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  const table = buildDeltaTable(parsed.evidence);
  assert.equal(table.banded, 3);
  assert.ok(table.deltas.get("a/high")! > 0);
  assert.ok(table.deltas.get("a/low")! < 0);
  assert.equal(table.deltas.has("r/reasoning"), false, "banded=false is never scored");
  assert.equal(table.deltas.has("x/unknown"), false);
  for (const d of table.deltas.values()) assert.ok(Math.abs(d) <= DEFAULT_V3_CLAMP + 1e-12);
});

test("table: unclamped deltas sum to zero (the nudge is relative to the scored models, not a bonus pool)", () => {
  const parsed = parseEvidenceFile(
    evidenceText(
      { "a/x": model(0.99, 200), "b/y": model(0.9, 120), "c/z": model(0.8, 60) },
      { k: 0.1, clamp: 0.1, shrink_ks: 40 }
    )
  );
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  const sum = [...buildDeltaTable(parsed.evidence).deltas.values()].reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum) < 1e-9);
});

test("table: a model's delta does not depend on which models a request pool contains", () => {
  const parsed = parseEvidenceFile(
    evidenceText({ "a/x": model(0.97, 80), "b/y": model(0.8, 80), "c/z": model(0.9, 80) })
  );
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  const a = buildDeltaTable(parsed.evidence);
  const b = buildDeltaTable(parsed.evidence);
  assert.deepEqual([...a.deltas], [...b.deltas]);
});

test("table: thin samples shrink toward the mean (a 3-sample 100% model earns less than a 300-sample 97%)", () => {
  const parsed = parseEvidenceFile(
    evidenceText({
      "a/thin": model(1, 3),
      "b/thick": model(0.97, 300),
      "c/base1": model(0.9, 300),
      "d/base2": model(0.9, 300),
    })
  );
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  const { deltas } = buildDeltaTable(parsed.evidence);
  assert.ok(deltas.get("b/thick")! > deltas.get("a/thin")!);
});

test("params from the file are used; hard ceilings reject typos", () => {
  const ok = parseEvidenceFile(
    evidenceText(
      { "a/x": model(0.99, 100), "b/y": model(0.5, 100) },
      { k: 0.5, clamp: 0.01, shrink_ks: 10 }
    )
  );
  assert.ok(ok.ok);
  if (!ok.ok) return;
  assert.deepEqual(ok.evidence.params, { k: 0.5, clamp: 0.01, shrinkKs: 10 });
  for (const d of buildDeltaTable(ok.evidence).deltas.values())
    assert.ok(Math.abs(d) <= 0.01 + 1e-12);
  for (const bad of [{ k: 2 }, { clamp: 0.5 }, { shrink_ks: -1 }, { k: "0.3" }, { clamp: null }]) {
    assert.equal(parseEvidenceFile(evidenceText({ "a/x": model(1, 1) }, bad)).ok, false);
  }
});

test("validation: strict", () => {
  const good = { "a/x": model(0.9, 10) };
  assert.equal(parseEvidenceFile(evidenceText(good)).ok, true);
  const bads = [
    "not json",
    "[]",
    "null",
    JSON.stringify({ version: 2, models: good }),
    JSON.stringify({ models: good }),
    JSON.stringify({ version: 1 }),
    JSON.stringify({ version: 1, models: [] }),
    evidenceText({ nosep: model(0.9, 10) }),
    evidenceText({ "/lead": model(0.9, 10) }),
    evidenceText({ "a/x": { rate: 1.2, n: 10, banded: true } }),
    evidenceText({ "a/x": { rate: -0.1, n: 10, banded: true } }),
    evidenceText({ "a/x": { rate: 0.9, n: 1.5, banded: true } }),
    evidenceText({ "a/x": { rate: 0.9, n: -1, banded: true } }),
    evidenceText({ "a/x": { rate: 0.9, n: 10, banded: "yes" } }),
    evidenceText({ "a/x": { rate: 0.9, n: 10 } }),
    evidenceText({ "a/x": { rate: 0.9, n: 10, banded: true, ci: [0.9, 0.5] } }),
    evidenceText({ "a/x": { rate: 0.9, n: 10, banded: true, ci: [0.5] } }),
    evidenceText({ "a/x": 5 }),
    evidenceText({ "A/X": model(0.9, 10), "a/x": model(0.8, 10) }), // duplicate after lower-casing
  ];
  for (const text of bads) assert.equal(parseEvidenceFile(text).ok, false, text.slice(0, 60));
});

test("pickBy / compareShadow: group first, then score, then tie-break; shadow flips only inside a group", () => {
  const e = (key: string, group: number[], score: number, tie: string): ShadowEntry => ({
    key,
    group,
    score,
    tieBreaker: tie,
  });
  const entries = [
    e("a/lead", [0, 0, 0], 0.8, "b"),
    e("b/close", [0, 0, 0], 0.79, "a"),
    e("c/demoted", [1, 0, 0], 0.99, "c"),
  ];
  assert.equal(pickBy(entries, (x) => x.score)!.key, "a/lead");
  // A +0.02 nudge on b/close overtakes a/lead (0.81 > 0.80).
  const flip = compareShadow(entries, "a/lead", new Map([["b/close", 0.02]]))!;
  assert.equal(flip.flipped, true);
  assert.equal(flip.baselinePick, "a/lead");
  assert.equal(flip.shadowPick, "b/close");
  assert.ok(flip.scoreGapShadow > 0);
  // The demoted group never wins however large its delta.
  const demoted = compareShadow(entries, "a/lead", new Map([["c/demoted", 0.03]]))!;
  assert.equal(demoted.flipped, false);
  // Exact tie: the tie-breaker decides, as in the real comparator.
  const tie = [e("a/x", [0], 0.5, "z"), e("b/y", [0], 0.5, "a")];
  assert.equal(pickBy(tie, (x) => x.score)!.key, "b/y");
  // Real head differs from the pure score head: flagged, not counted as a flip.
  const overridden = compareShadow(entries, "b/close", new Map())!;
  assert.equal(overridden.realPickOverridden, true);
  assert.equal(overridden.flipped, false);
  // Unknown actual key or empty pool: null, never a throw.
  assert.equal(compareShadow(entries, "nope/x", new Map()), null);
  assert.equal(compareShadow([], "a/x", new Map()), null);
});

// ───────────────────────── runtime with a fake fs ─────────────────────────

interface FakeFs extends ShadowFs {
  files: Map<string, { text: string; mtimeMs: number }>;
  statCalls: number;
  readCalls: number;
  appended: Array<{ file: string; data: string }>;
  renames: Array<[string, string]>;
  failAppend: boolean;
  sizes: Map<string, number>;
}
function fakeFs(): FakeFs {
  const f: FakeFs = {
    files: new Map(),
    statCalls: 0,
    readCalls: 0,
    appended: [],
    renames: [],
    failAppend: false,
    sizes: new Map(),
    statSync(file) {
      f.statCalls += 1;
      const hit = f.files.get(file);
      if (!hit) throw new Error("ENOENT");
      return { mtimeMs: hit.mtimeMs, size: hit.text.length };
    },
    readFileSync(file) {
      f.readCalls += 1;
      const hit = f.files.get(file);
      if (!hit) throw new Error("ENOENT");
      return hit.text;
    },
    promises: {
      async appendFile(file, data) {
        if (f.failAppend) throw new Error("EIO");
        f.appended.push({ file, data });
        f.sizes.set(file, (f.sizes.get(file) ?? 0) + Buffer.byteLength(data));
      },
      async stat(file) {
        if (!f.sizes.has(file)) throw new Error("ENOENT");
        return { size: f.sizes.get(file)! };
      },
      async rename(from, to) {
        f.renames.push([from, to]);
        f.sizes.set(to, f.sizes.get(from) ?? 0);
        f.sizes.delete(from);
      },
      async mkdir() {
        return undefined;
      },
    },
  };
  return f;
}

const EV = "/virtual/evidence.json";
const LOG = "/virtual/shadow.jsonl";
const entry = (key: string, score: number, tie = "m"): ShadowEntry => ({
  key,
  group: [0, 0, 0],
  score,
  tieBreaker: tie,
});
const POOL = [entry("a/lead", 0.8), entry("b/close", 0.79)];
const input = (entries = POOL, actual = "a/lead") => ({
  entries,
  actualKey: actual,
  tier: "medium",
  requestClass: "chat",
  decisionKey: "abc",
});
function rig(models: Record<string, unknown>) {
  const fsx = fakeFs();
  fsx.files.set(EV, { text: evidenceText(models), mtimeMs: 1 });
  let clock = 1_000_000;
  const warnings: string[] = [];
  const runtime = createShadowRuntime({
    fs: fsx,
    now: () => clock,
    warn: (m) => warnings.push(m),
    env: { ROUTING_V3_EVIDENCE_FILE: EV, ROUTING_V3_EVIDENCE_SHADOW_LOG: LOG },
    autoFlush: false,
  });
  return { fsx, runtime, warnings, tick: (ms: number) => (clock += ms) };
}
// b/close gets a bonus big enough to overtake a/lead (0.01 gap), a/lead a penalty.
const FLIPPING = {
  "b/close": model(0.99, 500),
  "a/lead": model(0.7, 500),
  "c/other": model(0.85, 500),
};

test("observe: a flip writes one JSON line with every required field; counters track same vs flip", async () => {
  const { fsx, runtime } = rig(FLIPPING);
  runtime.observe(input());
  runtime.observe(input([entry("c/other", 0.9), entry("x/none", 0.5)], "c/other"));
  await runtime.flush();
  const c = runtime.counters();
  assert.equal(c.decisions, 2);
  assert.equal(c.flips, 1);
  assert.equal(c.same, 1);
  assert.equal(fsx.appended.length, 1);
  const line = JSON.parse(fsx.appended[0].data.trim());
  for (const field of [
    "ts",
    "decisionKey",
    "tier",
    "requestClass",
    "candidates",
    "actualPick",
    "shadowPick",
    "scoreGapActual",
    "scoreGapShadow",
    "deltas",
    "params",
    "evidenceVersion",
  ])
    assert.ok(field in line, `missing ${field}`);
  assert.equal(line.actualPick, "a/lead");
  assert.equal(line.shadowPick, "b/close");
  assert.deepEqual(Object.keys(line.params).sort(), ["clamp", "k", "shrink_ks"]);
  assert.ok(line.deltas["b/close"] > 0 && line.deltas["a/lead"] < 0);
  assert.equal(line.deltas["c/other"] === undefined || line.deltas["c/other"] !== 0, true);
  assert.equal(fsx.appended[0].file, LOG);
});

test("observe: missing evidence file = no lines, one warning, no throw", async () => {
  const fsx = fakeFs();
  const warnings: string[] = [];
  const runtime = createShadowRuntime({
    fs: fsx,
    warn: (m) => warnings.push(m),
    env: { ROUTING_V3_EVIDENCE_FILE: EV, ROUTING_V3_EVIDENCE_SHADOW_LOG: LOG },
    autoFlush: false,
  });
  for (let i = 0; i < 5; i++) runtime.observe(input());
  await runtime.flush();
  assert.equal(fsx.appended.length, 0);
  assert.equal(warnings.length, 1);
  assert.equal(runtime.counters().noEvidence, 5);
  assert.equal(runtime.counters().flips, 0);
});

test("observe: env file path unset = disabled with one warning", async () => {
  const warnings: string[] = [];
  const runtime = createShadowRuntime({
    fs: fakeFs(),
    warn: (m) => warnings.push(m),
    env: {},
    autoFlush: false,
  });
  runtime.observe(input());
  runtime.observe(input());
  assert.equal(warnings.length, 1);
  assert.equal(runtime.counters().noEvidence, 2);
});

test("observe: invalid file = disabled, ONE warning even over many decisions and re-checks", async () => {
  const fsx = fakeFs();
  fsx.files.set(EV, {
    text: '{"version":1,"models":{"a/x":{"rate":9,"n":1,"banded":true}}}',
    mtimeMs: 7,
  });
  let clock = 0;
  const warnings: string[] = [];
  const runtime = createShadowRuntime({
    fs: fsx,
    now: () => clock,
    warn: (m) => warnings.push(m),
    env: { ROUTING_V3_EVIDENCE_FILE: EV, ROUTING_V3_EVIDENCE_SHADOW_LOG: LOG },
    autoFlush: false,
  });
  for (let i = 0; i < 10; i++) {
    runtime.observe(input());
    clock += EVIDENCE_RECHECK_MS + 1; // forces a re-check every time
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /invalid/);
  assert.equal(fsx.readCalls, 1, "an unchanged invalid file is read once, not every minute");
  assert.equal(runtime.counters().flips, 0);
  // A fixed file (new mtime) recovers without a restart.
  fsx.files.set(EV, { text: evidenceText(FLIPPING), mtimeMs: 8 });
  runtime.observe(input());
  assert.equal(runtime.counters().flips, 1);
});

test("no per-request file reads: stat at most once per 60 s, read only when the mtime changes", () => {
  const { fsx, runtime, tick } = rig(FLIPPING);
  for (let i = 0; i < 500; i++) runtime.observe(input());
  assert.equal(fsx.statCalls, 1);
  assert.equal(fsx.readCalls, 1);
  tick(EVIDENCE_RECHECK_MS - 1);
  runtime.observe(input());
  assert.equal(fsx.statCalls, 1, "still inside the window");
  tick(2);
  for (let i = 0; i < 100; i++) runtime.observe(input());
  assert.equal(fsx.statCalls, 2, "one stat after the window");
  assert.equal(fsx.readCalls, 1, "mtime unchanged: no re-read");
  fsx.files.set(EV, {
    text: evidenceText({ "a/lead": model(0.99, 500), "b/close": model(0.7, 500) }),
    mtimeMs: 2,
  });
  tick(EVIDENCE_RECHECK_MS + 1);
  runtime.observe(input());
  assert.equal(fsx.readCalls, 2, "changed mtime: re-read once");
  assert.equal(runtime.counters().evidenceLoads, 2);
});

test("IO failure on append is swallowed and counted; later flushes still work", async () => {
  const { fsx, runtime } = rig(FLIPPING);
  runtime.observe(input());
  fsx.failAppend = true;
  await assert.doesNotReject(runtime.flush());
  assert.equal(runtime.counters().ioErrors, 1);
  assert.equal(runtime.counters().logLinesDropped, 1);
  fsx.failAppend = false;
  runtime.observe(input());
  await runtime.flush();
  assert.equal(fsx.appended.length, 1);
  assert.equal(runtime.counters().logLinesWritten, 1);
});

test("a throwing warn or a malformed input never escapes observe()", () => {
  const fsx = fakeFs();
  const runtime = createShadowRuntime({
    fs: fsx,
    warn: () => {
      throw new Error("logger down");
    },
    env: { ROUTING_V3_EVIDENCE_FILE: EV },
    autoFlush: false,
  });
  assert.doesNotThrow(() => runtime.observe(input()));
  const ok = rig(FLIPPING);
  assert.doesNotThrow(() =>
    ok.runtime.observe({
      entries: null as never,
      actualKey: "x",
      tier: "t",
      requestClass: null,
      decisionKey: null,
    })
  );
  assert.equal(ok.runtime.counters().hookErrors, 1);
});

test("log cap: at 20 MB the file rolls over to a single `.1` and keeps writing", async () => {
  const { fsx, runtime } = rig(FLIPPING);
  fsx.sizes.set(LOG, LOG_CAP_BYTES - 10);
  runtime.observe(input());
  await runtime.flush();
  assert.deepEqual(fsx.renames, [[LOG, `${LOG}.1`]]);
  assert.equal(fsx.sizes.get(LOG)! > 0, true);
  assert.ok(fsx.sizes.get(LOG)! < 4096);
  // A second rollover replaces `.1`; there is never a `.2`.
  fsx.sizes.set(LOG, LOG_CAP_BYTES - 10);
  runtime.reset();
  const again = createShadowRuntime({
    fs: fsx,
    env: { ROUTING_V3_EVIDENCE_FILE: EV, ROUTING_V3_EVIDENCE_SHADOW_LOG: LOG },
    autoFlush: false,
  });
  again.observe(input());
  await again.flush();
  assert.equal(fsx.renames.length, 2);
  assert.equal(
    fsx.renames.every(([from, to]) => from === LOG && to === `${LOG}.1`),
    true
  );
});

test("buffer is bounded: a stalled disk cannot grow memory without limit", () => {
  const { runtime } = rig(FLIPPING);
  for (let i = 0; i < LOG_BUFFER_MAX_LINES + 50; i++) runtime.observe(input());
  assert.equal(runtime.counters().logLinesDropped, 50);
});

test("a periodic counters line is written at most every 5 minutes and only when decisions changed", async () => {
  const { fsx, runtime, tick } = rig(FLIPPING);
  runtime.observe(input([entry("c/other", 0.9), entry("x/none", 0.5)], "c/other"));
  tick(5 * 60_000 + 1);
  runtime.observe(input([entry("c/other", 0.9), entry("x/none", 0.5)], "c/other"));
  await runtime.flush();
  const lines = fsx.appended.flatMap((a) => a.data.trim().split("\n")).map((l) => JSON.parse(l));
  const counters = lines.filter((l) => l.type === "counters");
  assert.equal(counters.length, 1);
  assert.equal(counters[0].decisions, 2);
});
