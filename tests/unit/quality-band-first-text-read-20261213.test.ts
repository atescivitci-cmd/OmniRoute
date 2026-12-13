/**
 * ROUTING_QUALITY_BAND_FIRST_TEXT read independence: with the speed flags OFF the flag widens the
 * shared evidence read to 7 days for its own reader only. Every other reader still sees exactly the
 * rows the legacy 24 h read gave it, so no eligibility or score changes because the read got wider.
 */
import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { getDbInstance, resetDbInstance } from "@/lib/db/core";
import {
  legacyEvidenceRows,
  computeClassFirstText,
} from "../../open-sse/services/autoCombo/firstTextEvidence.ts";

test.after(() => resetDbInstance());

const HOUR = 3_600_000;
const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();

function insert(
  provider: string,
  model: string,
  ok: boolean,
  agoMs: number,
  firstText: number | null
) {
  getDbInstance()
    .prepare(
      `INSERT INTO usage_history (provider, model, success, status, latency_ms, error_code, timestamp, request_class, first_text_delta_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'c0s', ?)`
    )
    .run(
      provider,
      model,
      ok ? 1 : 0,
      ok ? 200 : 502,
      3000,
      ok ? null : "bad_gateway",
      iso(agoMs),
      firstText
    );
}

const FLAGS = [
  "ROUTING_QUALITY_FIRST",
  "ROUTING_QUALITY_BAND",
  "ROUTING_QUALITY_BAND_FIRST_TEXT",
  "ROUTING_TIERED_WEIGHTS",
  "ROUTING_MODEL_MEASUREMENT",
] as const;
function withEnv<T>(env: Record<string, string | undefined>, run: () => Promise<T>) {
  const saved = Object.fromEntries(FLAGS.map((k) => [k, process.env[k]]));
  for (const k of FLAGS) delete process.env[k];
  for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
  return run().finally(() => {
    for (const k of FLAGS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

async function build() {
  const { buildAutoCandidates } = await import("../../open-sse/services/combo.ts");
  return (await buildAutoCandidates(
    ["claude/claude-opus-5-5", "codex/gpt-5.6-sol"].map((id) => ({
      kind: "model",
      provider: id.slice(0, id.indexOf("/")),
      modelStr: id,
      stepId: id,
      executionKey: id,
      connectionId: null,
    })) as never,
    "ac-terminal-continuity",
    null,
    undefined,
    null,
    true,
    { requestClass: "c0s" }
  )) as Array<{
    provider: string;
    model: string;
    firstTextEvidence?: { medianMs: number; samples: number } | null;
    failureAvoidance?: { reason: string } | null;
  }>;
}

const row = (over: Record<string, unknown>) => ({
  provider: "p",
  model: "m",
  success: true,
  errorCode: null,
  requestClass: "c0s",
  timestamp: iso(0),
  ...over,
});

test("legacyEvidenceRows: the window and the row cap give the legacy read, newest first", () => {
  const nowMs = Date.parse("2026-12-13T12:00:00.000Z");
  const at = (agoMs: number) => new Date(nowMs - agoMs).toISOString();
  const rows = [
    row({ timestamp: at(1 * HOUR) }),
    row({ timestamp: at(23 * HOUR) }),
    row({ timestamp: at(25 * HOUR) }),
    row({ timestamp: at(70 * HOUR) }),
  ];
  const run = (maxRows: number) =>
    legacyEvidenceRows(rows, { nowMs, windowMs: 24 * HOUR, maxRows });
  assert.equal(run(20000).length, 2);
  assert.equal(run(1).length, 1);
  assert.equal(run(1)[0].timestamp, rows[0].timestamp);
});

test("legacyEvidenceRows: the boundary is the SQL one, timestamp >= since, compared as the same string", () => {
  const nowMs = Date.parse("2026-12-13T12:00:00.000Z");
  const since = new Date(nowMs - 24 * HOUR).toISOString();
  const before = new Date(nowMs - 24 * HOUR - 1).toISOString();
  const after = new Date(nowMs - 24 * HOUR + 1).toISOString();
  const rows = [after, since, before].map((timestamp) => row({ timestamp }));
  const kept = legacyEvidenceRows(rows, { nowMs, windowMs: 24 * HOUR, maxRows: 100 });
  assert.deepEqual(
    kept.map((r) => r.timestamp),
    [after, since],
    "a row exactly on the cutoff is kept, one millisecond older is dropped"
  );
});

test("the narrowed wide read equals the legacy read for the same instant, boundary rows included", async () => {
  const { getModelEvidenceRows } = await import("../../src/lib/usageDb");
  const nowMs = Date.now();
  const since = nowMs - 24 * HOUR;
  const db = getDbInstance();
  const ins = db.prepare(
    `INSERT INTO usage_history (provider, model, success, status, latency_ms, timestamp, request_class, first_text_delta_ms)
     VALUES ('eq', 'eq-model', ?, 200, 900, ?, 'c0s', 400)`
  );
  db.transaction(() => {
    for (let i = 0; i < 60; i++) {
      // Spread across 3 days, plus rows 2 ms either side of the cutoff and exactly on it.
      ins.run(i % 4 ? 1 : 0, new Date(nowMs - i * 1.2 * HOUR - 17).toISOString());
    }
    for (const delta of [-2, -1, 0, 1, 2]) ins.run(1, new Date(since + delta).toISOString());
  })();
  const base = { emptyAnswerAsFailure: true, withFirstTextTiming: true, nowMs };
  for (const maxRows of [20000, 12, 5]) {
    const legacy = await getModelEvidenceRows({ ...base, windowHours: 24, maxRows });
    const wide = await getModelEvidenceRows({ ...base, windowHours: 168, maxRows: 50000 });
    const narrowed = legacyEvidenceRows(wide, { nowMs, windowMs: 24 * HOUR, maxRows });
    assert.deepEqual(narrowed, legacy, `maxRows ${maxRows}`);
  }
});

test("computeClassFirstText sees rows legacyEvidenceRows drops (the wider read is for it alone)", () => {
  const rows = Array.from({ length: 10 }, (_, i) =>
    row({ provider: "claude", model: "x", timestamp: iso(48 * HOUR + i), firstTextDeltaMs: 700 })
  );
  assert.equal(
    legacyEvidenceRows(rows, { nowMs: Date.now(), windowMs: 24 * HOUR, maxRows: 20000 }).length,
    0
  );
  assert.equal(
    computeClassFirstText(rows as never, { requestClass: "c0s" }).get("claude/x")?.samples,
    10
  );
});

test("flag on, speed flags off: first-text reads 7 days, the other readers keep the legacy 20 000-row cap", async () => {
  const db = getDbInstance();
  // opus-5-5: 12 timed successes 3 days old (only the 7-day read reaches them).
  for (let i = 0; i < 12; i++) insert("claude", "claude-opus-5-5", true, 72 * HOUR + i * 1000, 500);
  // sol: 12 failures 2 h ago. 20 000 newer rows (1 h ago) push them past the legacy cap, so a
  // legacy read never sees them; a 50 000-row read that leaked to the failure reader would, and
  // would mark sol class_unreliable (12 outcomes, none successful).
  for (let i = 0; i < 12; i++) insert("codex", "gpt-5.6-sol", false, 2 * HOUR + i * 1000, null);
  const filler = db.prepare(
    `INSERT INTO usage_history (provider, model, success, status, latency_ms, timestamp, request_class)
     VALUES ('claude', 'filler-model', 1, 200, 1000, ?, 'c0s')`
  );
  db.transaction(() => {
    for (let i = 0; i < 20000; i++) filler.run(iso(1 * HOUR - i));
  })();
  const on = await withEnv(
    {
      ROUTING_QUALITY_FIRST: "1",
      ROUTING_QUALITY_BAND: "0.05",
      ROUTING_QUALITY_BAND_FIRST_TEXT: "1",
    },
    build
  );
  const opus = on.find((c) => c.model === "claude-opus-5-5")!;
  const sol = on.find((c) => c.model === "gpt-5.6-sol")!;
  assert.deepEqual(opus.firstTextEvidence, { medianMs: 500, samples: 12 });
  assert.equal(sol.failureAvoidance ?? null, null, "rows beyond the legacy cap must not reach it");
});

test("flag off: no first-text evidence, and the same failure evidence as with the flag on", async () => {
  const off = await withEnv({ ROUTING_QUALITY_FIRST: "1", ROUTING_QUALITY_BAND: "0.05" }, build);
  for (const c of off) assert.equal(c.firstTextEvidence, undefined);
  assert.equal(off.find((c) => c.model === "gpt-5.6-sol")!.failureAvoidance ?? null, null);
});
