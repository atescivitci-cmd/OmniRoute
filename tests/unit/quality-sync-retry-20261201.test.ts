/**
 * LMArena quality sync reliability (2026-12-01). Live evidence: 9 syncs in a row failed from
 * 2026-11-29 19:52Z (30 s page timeouts, sporadic HTTP 500/502 from the Hugging Face /filter
 * endpoint, pages answering in 8-43 s), each discarding every good page of the run, while the
 * leaderboard itself (publish date 2026-11-22) never changed.
 *
 * R1 per-page retries + whole-sync deadline, R2 6 h retries after the quick ladder, R3 one-page
 * unchanged check and no sync on restart within a day of a success. The module is imported as a
 * namespace so every test fails on its own against the pre-fix code.
 */
import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getDbInstance, resetDbInstance } from "@/lib/db/core";
import * as sync from "../../src/lib/qualityScoreSync.ts";
import { readQualitySyncState } from "../../src/lib/db/modelIntelligence.ts";

const FIXTURES = path.join(import.meta.dirname, "../fixtures/quality");
const PAGE = JSON.parse(
  fs.readFileSync(path.join(FIXTURES, "lmarena-filter-coding-page.json"), "utf8")
);
const SNAPSHOT = JSON.parse(
  fs.readFileSync(path.join(FIXTURES, "lmarena-snapshot-20261122-live-models.json"), "utf8")
) as { categories: Record<string, Array<Record<string, unknown>>> };

test.after(() => {
  sync._resetQualityScoreSyncState();
  resetDbInstance();
});

type Reply =
  | { kind: "ok"; rows?: Array<Record<string, unknown>>; total?: number; partial?: boolean }
  | { kind: "status"; status: number; retryAfter?: string }
  | { kind: "throw"; error: Error };
type Script = (category: string, offset: number, call: number) => Reply | undefined;

/** Fixture server; `script` overrides a reply. Counts every request. */
function server(script: Script = () => undefined) {
  const calls: Array<{ category: string; offset: number }> = [];
  const fetchImpl: sync.FetchLike = async (url) => {
    const params = new URL(url).searchParams;
    const category = /'([^']+)'/.exec(params.get("where") ?? "")?.[1] ?? "";
    const offset = Number(params.get("offset"));
    const length = Number(params.get("length"));
    calls.push({ category, offset });
    const reply = script(category, offset, calls.length) ?? { kind: "ok" };
    if (reply.kind === "throw") throw reply.error;
    if (reply.kind === "status") {
      return {
        ok: false,
        status: reply.status,
        headers: {
          get: (name: string) => (name === "retry-after" ? (reply.retryAfter ?? null) : null),
        },
        text: async () => "upstream error",
      };
    }
    const all = reply.rows ?? SNAPSHOT.categories[category] ?? [];
    const body = {
      features: PAGE.features,
      rows: all
        .slice(offset, offset + length)
        .map((row, i) => ({ row_idx: offset + i, row, truncated_cells: [] })),
      num_rows_total: reply.total ?? all.length,
      num_rows_per_page: length,
      partial: reply.partial ?? false,
    };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return { fetchImpl, calls };
}

const timeoutError = () =>
  Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });

function recorder() {
  const waits: number[] = [];
  return { waits, sleep: async (ms: number) => void waits.push(ms) };
}

async function quiet<T>(fn: () => Promise<T>) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const [error, warn, log] = [console.error, console.warn, console.log];
  console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));
  console.warn = (...a: unknown[]) => void warnings.push(a.map(String).join(" "));
  console.log = () => {};
  try {
    return { value: await fn(), errors, warnings };
  } finally {
    [console.error, console.warn, console.log] = [error, warn, log];
  }
}

const storedRows = () =>
  Number(
    (
      getDbInstance()
        .prepare("SELECT COUNT(*) AS n FROM model_intelligence WHERE source = ?")
        .get(sync.QUALITY_SOURCE) as { n: number }
    ).n
  );
const newestSyncedAt = () =>
  (
    getDbInstance()
      .prepare("SELECT MAX(synced_at) AS t FROM model_intelligence WHERE source = ?")
      .get(sync.QUALITY_SOURCE) as { t: string | null }
  ).t;

/** Fresh module state and a good stored snapshot from one full sync. */
async function seeded() {
  sync._resetQualityScoreSyncState();
  const first = await quiet(() =>
    sync.syncQualityScores({ fetchImpl: server().fetchImpl, force: true })
  );
  assert.equal(first.value.success, true);
}

const once =
  (category: string, offset: number, reply: Reply, times = 1): Script =>
  (c, o) => {
    if (c !== category || o !== offset) return undefined;
    return times-- > 0 ? reply : undefined;
  };

// ─── R1: per-page retries ───────────────────────────────────

test("R1: one HTTP 500 on a page is retried and the sync succeeds", async () => {
  await seeded();
  const { waits, sleep } = recorder();
  const s = server(once("math", 0, { kind: "status", status: 500 }));
  const { value, warnings } = await quiet(() =>
    sync.syncQualityScores({ fetchImpl: s.fetchImpl, force: true, sleep, random: () => 0 })
  );
  assert.equal(value.success, true, value.error);
  assert.deepEqual(waits, [2_000]);
  assert.equal(s.calls.filter((c) => c.category === "math" && c.offset === 0).length, 2);
  assert.ok(warnings.some((w) => /"math" page 0 returned HTTP 500; try 2 of 3/.test(w)));
});

test("R1: page timeouts are retried (the live failure)", async () => {
  await seeded();
  const { waits, sleep } = recorder();
  const s = server(once("hard_prompts", 0, { kind: "throw", error: timeoutError() }, 2));
  const { value } = await quiet(() =>
    sync.syncQualityScores({ fetchImpl: s.fetchImpl, force: true, sleep, random: () => 0 })
  );
  assert.equal(value.success, true, value.error);
  assert.deepEqual(waits, [2_000, 8_000]);
});

test("R1: three failures on one page fail the sync and keep the stored rows", async () => {
  await seeded();
  const before = storedRows();
  const { sleep } = recorder();
  const s = server(once("coding", 0, { kind: "status", status: 502 }, 3));
  const { value } = await quiet(() =>
    sync.syncQualityScores({ fetchImpl: s.fetchImpl, force: true, sleep })
  );
  assert.equal(value.success, false);
  assert.match(value.error!, /"coding" page 0 returned HTTP 502 \(after 3 tries\)/);
  assert.equal(value.keptRows, before);
  assert.equal(storedRows(), before);
});

test("R1: a non-retryable status and an untrusted page fail at once", async () => {
  await seeded();
  const { waits, sleep } = recorder();
  const notFound = server(once("math", 0, { kind: "status", status: 404 }));
  const a = await quiet(() =>
    sync.syncQualityScores({ fetchImpl: notFound.fetchImpl, force: true, sleep })
  );
  assert.equal(a.value.success, false);
  assert.equal(notFound.calls.filter((c) => c.category === "math").length, 1);
  const partial = server(once("math", 0, { kind: "ok", partial: true }));
  const b = await quiet(() =>
    sync.syncQualityScores({ fetchImpl: partial.fetchImpl, force: true, sleep })
  );
  assert.equal(b.value.success, false);
  assert.match(b.value.error!, /partial/);
  assert.equal(partial.calls.filter((c) => c.category === "math").length, 1);
  assert.deepEqual(waits, []);
});

test("R1: Retry-After is honoured and capped at 60 s", async () => {
  await seeded();
  const { waits, sleep } = recorder();
  const s = server((c, o) => {
    if (c !== "overall" || o !== 0) return undefined;
    const tries = s.calls.filter((x) => x.category === "overall" && x.offset === 0).length;
    if (tries === 1) return { kind: "status", status: 429, retryAfter: "5" };
    if (tries === 2) return { kind: "status", status: 503, retryAfter: "600" };
    return undefined;
  });
  const { value } = await quiet(() =>
    sync.syncQualityScores({ fetchImpl: s.fetchImpl, force: true, sleep })
  );
  assert.equal(value.success, true, value.error);
  assert.deepEqual(waits, [5_000, 60_000]);
  assert.equal(sync.parseRetryAfterMs("bogus"), null);
});

test("R1: the whole sync stops at its deadline, never waiting past it", async () => {
  await seeded();
  let clock = 1_000_000;
  const now = () => clock;
  const sleep = async (ms: number) => void (clock += ms);
  // Every page costs 70 s of fake time; a 3 min deadline cannot fit all ~30 pages.
  const base = server();
  const slow: sync.FetchLike = async (url, init) => {
    clock += 70_000;
    return base.fetchImpl(url, init);
  };
  const { value } = await quiet(() =>
    sync.syncQualityScores({ fetchImpl: slow, force: true, sleep, now, deadlineMs: 180_000 })
  );
  assert.equal(value.success, false);
  assert.match(value.error!, /quality sync deadline passed/);
  assert.ok(base.calls.length <= 4, `stopped early (${base.calls.length} requests)`);
});

// ─── R2 ─────────────────────────────────────────────────────

test("R2: a feed still failing after the quick retries retries every 6 h", () => {
  assert.equal(sync.QUALITY_RETRY_STEADY_MS, 6 * 3_600_000);
  assert.equal(sync.nextQualitySyncDelayMs(4), 6 * 3_600_000);
  assert.equal(sync.nextQualitySyncDelayMs(20), 6 * 3_600_000);
});

// ─── R3: unchanged check ────────────────────────────────────

test("R3: an unchanged upstream costs one request; rows kept and marked verified now", async () => {
  await seeded();
  const rows = storedRows();
  getDbInstance()
    .prepare(
      "UPDATE model_intelligence SET synced_at = datetime('now', '-40 hours') WHERE source = ?"
    )
    .run(sync.QUALITY_SOURCE);
  const old = newestSyncedAt();
  const s = server();
  const { value } = await quiet(() => sync.syncQualityScores({ fetchImpl: s.fetchImpl }));
  assert.equal(value.success, true);
  assert.equal(value.unchanged, true);
  assert.equal(value.rowCount, rows);
  assert.ok(value.modelCount > 0);
  assert.equal(s.calls.length, 1, "one page of overall");
  assert.deepEqual(s.calls[0], { category: "overall", offset: 0 });
  assert.equal(storedRows(), rows);
  assert.notEqual(newestSyncedAt(), old, "synced_at now means last verified");
  const state = readQualitySyncState()!;
  assert.equal(state.consecutiveFailures, 0);
  assert.equal(state.leaderboardPublishDate, value.leaderboardPublishDate);
  assert.equal(state.overallRowTotal, SNAPSHOT.categories.overall.length);
});

test("R3: a new publish date or a different overall total triggers a full fetch", async () => {
  await seeded();
  const shifted = SNAPSHOT.categories.overall.map((r) => ({
    ...r,
    leaderboard_publish_date: "2026-11-29",
  }));
  const dated = server((c) => (c === "overall" ? { kind: "ok", rows: shifted } : undefined));
  const a = await quiet(() => sync.syncQualityScores({ fetchImpl: dated.fetchImpl }));
  assert.equal(a.value.unchanged, undefined);
  assert.ok(dated.calls.length > 6, "every category fetched");

  await seeded();
  const fewer = SNAPSHOT.categories.overall.slice(0, -1);
  const total = server((c) => (c === "overall" ? { kind: "ok", rows: fewer } : undefined));
  const b = await quiet(() => sync.syncQualityScores({ fetchImpl: total.fetchImpl }));
  assert.equal(b.value.unchanged, undefined);
  assert.ok(total.calls.length > 6);
});

test("R3: a full fetch older than 7 days is never replaced by the one-page check", async () => {
  await seeded();
  const later = Date.now() + 8 * 86_400_000;
  const s = server();
  const { value } = await quiet(() =>
    sync.syncQualityScores({ fetchImpl: s.fetchImpl, now: () => later })
  );
  assert.equal(value.success, true, value.error);
  assert.equal(value.unchanged, undefined);
  assert.equal(s.calls.length, 6, "one full page per category, no one-page check");
});

test("R3: the stored publish date survives a restart", async () => {
  await seeded();
  sync._resetQualityScoreSyncState();
  sync._reloadPersistedForTest();
  const s = server();
  const { value } = await quiet(() => sync.syncQualityScores({ fetchImpl: s.fetchImpl }));
  assert.equal(value.unchanged, true);
  assert.equal(s.calls.length, 1);
});

test("R3: a dry run verifies without touching stored rows", async () => {
  await seeded();
  getDbInstance()
    .prepare(
      "UPDATE model_intelligence SET synced_at = datetime('now', '-40 hours') WHERE source = ?"
    )
    .run(sync.QUALITY_SOURCE);
  const old = newestSyncedAt();
  const { value } = await quiet(() =>
    sync.syncQualityScores({ fetchImpl: server().fetchImpl, dryRun: true })
  );
  assert.equal(value.unchanged, true);
  assert.equal(newestSyncedAt(), old);
});

test("R3: no sync on restart within a day of a success; sync now when failing or empty", async () => {
  await seeded();
  const now = Date.now();
  const delay = sync.initialQualitySyncDelayMs(now);
  assert.ok(delay > 23 * 3_600_000 && delay <= 24 * 3_600_000, `delay ${delay}`);
  assert.equal(sync.initialQualitySyncDelayMs(now + 25 * 3_600_000), 0);

  const failing = server(once("overall", 0, { kind: "status", status: 404 }));
  await quiet(() => sync.syncQualityScores({ fetchImpl: failing.fetchImpl }));
  assert.equal(sync.initialQualitySyncDelayMs(now), 0, "failing: retry at once");

  await seeded();
  getDbInstance()
    .prepare("DELETE FROM model_intelligence WHERE source = ?")
    .run(sync.QUALITY_SOURCE);
  assert.equal(sync.initialQualitySyncDelayMs(now), 0, "no rows: sync at once");
});
