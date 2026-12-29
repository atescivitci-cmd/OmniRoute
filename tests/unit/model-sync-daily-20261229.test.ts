import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-model-sync-daily-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET ||= "test-model-sync-daily-secret";

const core = await import("../../src/lib/db/core.ts");
const localDb = await import("../../src/lib/localDb.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const compliance = await import("../../src/lib/compliance/index.ts");
const syncRoute = await import("../../src/app/api/providers/[id]/sync-models/route.ts");
const modelsRoute = await import("../../src/app/api/providers/[id]/models/route.ts");
const baseScheduler = await import("../../src/shared/services/modelSyncScheduler.ts");
const { mostRecentDueTime, parseDailySchedule } =
  await import("../../src/shared/services/modelSyncDailySchedule.ts");

const originalFetch = globalThis.fetch;
const MINUTE = 60_000;
const NY_0545 = { hour: 5, minute: 45, timeZone: "America/New_York" };
const at = (iso: string) => Date.parse(iso);
const due = (now: string, schedule = NY_0545) =>
  new Date(mostRecentDueTime(at(now), schedule)).toISOString();

test.beforeEach(() => {
  delete process.env.MODEL_SYNC_DAILY_AT;
  delete process.env.MODEL_SYNC_TIME_ZONE;
  delete process.env.MODEL_SYNC_INTERVAL_HOURS;
  syncRoute.__resetLoopbackReadinessForTests();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  mock.timers.reset();
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

// --- schedule -------------------------------------------------------------

test("due time follows the local clock in winter and summer", () => {
  assert.equal(due("2026-12-29T10:44:59Z"), "2026-12-28T10:45:00.000Z");
  assert.equal(due("2026-12-29T10:45:00Z"), "2026-12-29T10:45:00.000Z");
  assert.equal(due("2026-07-01T09:45:00Z"), "2026-07-01T09:45:00.000Z");
  // Late evening in New York is already the next day in UTC.
  assert.equal(due("2026-12-30T04:00:00Z"), "2026-12-29T10:45:00.000Z");
});

test("due time is right on and around the days the clocks change", () => {
  assert.equal(due("2026-03-08T09:44:00Z"), "2026-03-07T10:45:00.000Z");
  assert.equal(due("2026-03-08T12:00:00Z"), "2026-03-08T09:45:00.000Z");
  assert.equal(due("2026-11-01T10:44:00Z"), "2026-10-31T09:45:00.000Z");
  assert.equal(due("2026-11-01T12:00:00Z"), "2026-11-01T10:45:00.000Z");
});

test("a skipped or repeated local time still gives exactly one due time per day", () => {
  for (const [from, to, hour] of [
    ["2026-03-07T12:00:00Z", "2026-03-09T12:00:00Z", 2], // 02:30 does not exist on 8 March
    ["2026-10-31T12:00:00Z", "2026-11-02T12:00:00Z", 1], // 01:30 happens twice on 1 November
  ] as const) {
    const seen = new Set<number>();
    for (let now = at(from); now <= at(to); now += MINUTE) {
      seen.add(mostRecentDueTime(now, { hour, minute: 30, timeZone: "America/New_York" }));
    }
    assert.equal(seen.size, 3, `${from}: previous day plus two scheduled days`);
  }
});

test("schedule settings: unset, default zone and invalid values", () => {
  assert.equal(parseDailySchedule(undefined, undefined), null);
  assert.equal(parseDailySchedule("  ", "Nowhere/Bad"), null);
  assert.deepEqual(parseDailySchedule("05:45", undefined), NY_0545);
  assert.equal(parseDailySchedule("23:05", "Europe/London")?.timeZone, "Europe/London");
  for (const bad of ["24:00", "5", "05:60", "5:45am"]) {
    assert.throws(() => parseDailySchedule(bad, undefined), /MODEL_SYNC_DAILY_AT/);
  }
  assert.throws(() => parseDailySchedule("05:45", "Nowhere/Bad"), /MODEL_SYNC_TIME_ZONE/);
});

// --- scheduler ------------------------------------------------------------

async function addConnection(name: string, extra: Record<string, unknown> = {}) {
  return providersDb.createProviderConnection({
    provider: "openrouter",
    authType: "apikey",
    name,
    apiKey: `sk-${name}`,
    ...extra,
  });
}

/** Starts a fresh scheduler with captured timers; `tick(iso)` moves the clock and runs one check. */
async function startScheduler(
  now: string,
  answer: (url: string) => Promise<Response> | Response,
  env: Record<string, string> = { MODEL_SYNC_DAILY_AT: "05:45" }
) {
  Object.assign(process.env, env);
  const calls: string[] = [];
  const logs: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    // The boot-time Codex catalog probe is not part of the model sync.
    if (String(url).includes("__readiness_probe__")) return new Response(null, { status: 404 });
    calls.push(String(url));
    return answer(String(url));
  }) as typeof fetch;

  const timers: Array<{ kind: string; fn: () => Promise<void>; ms: number; unref: boolean }> = [];
  const capture = (kind: string) => (fn: () => Promise<void>, ms: number) => {
    const timer = { kind, fn, ms, unref: false };
    timers.push(timer);
    return { unref: () => (timer.unref = true) };
  };
  const file = path.join(process.cwd(), "src/shared/services/modelSyncScheduler.ts");
  const scheduler = await import(`${pathToFileURL(file).href}?daily=${Math.random()}`);

  mock.timers.enable({ apis: ["Date"], now: at(now) });
  const real = { setTimeout, setInterval, log: console.log, warn: console.warn };
  const muted = async (fn: () => unknown) => {
    console.log = console.warn = (...args: unknown[]) => void logs.push(args.join(" "));
    try {
      await fn();
    } finally {
      console.log = real.log;
      console.warn = real.warn;
    }
  };
  await muted(() => {
    globalThis.setTimeout = capture("timeout") as never;
    globalThis.setInterval = capture("interval") as never;
    try {
      scheduler.startModelSyncScheduler();
    } finally {
      globalThis.setTimeout = real.setTimeout;
      globalThis.setInterval = real.setInterval;
    }
  });
  return {
    calls,
    logs,
    timers,
    boot: () => muted(timers.find((t) => t.kind === "timeout")!.fn),
    tick: (iso: string) => {
      mock.timers.setTime(at(iso));
      return muted(timers.find((t) => t.kind === "interval")!.fn);
    },
    lastRun: () => scheduler.getLastModelSyncTime() as Promise<string | null>,
  };
}

const ok = (body: Record<string, unknown> = {}) =>
  Response.json({ ok: true, source: "api", syncedModels: 1, ...body });

test("daily mode syncs every active connection once per local day", async () => {
  await addConnection("no-auto-sync", { providerSpecificData: { autoSync: false } });
  await addConnection("auto-sync", { providerSpecificData: { autoSync: true } });
  await addConnection("disabled", { isActive: false });
  await localDb.updateSettings({ model_sync_last_run: "2026-12-28T10:46:00.000Z" });

  const s = await startScheduler("2026-12-29T09:00:00Z", () => ok(), {
    MODEL_SYNC_DAILY_AT: "05:45",
    MODEL_SYNC_INTERVAL_HOURS: "6",
  });
  assert.equal(s.timers.find((t) => t.kind === "interval")!.ms, MINUTE);
  assert.ok(s.timers.every((t) => t.unref));

  await s.boot();
  await s.tick("2026-12-29T10:44:00Z");
  assert.equal(s.calls.length, 0, "yesterday's run is still current");

  await s.tick("2026-12-29T10:45:30Z");
  assert.equal(s.calls.length, 2);
  assert.ok(s.calls.every((url) => url.endsWith("/sync-models?protect=1")));
  assert.equal(await s.lastRun(), "2026-12-29T10:45:30.000Z");

  await s.tick("2026-12-29T10:47:00Z");
  await s.tick("2026-12-30T10:44:00Z");
  assert.equal(s.calls.length, 2);
  await s.tick("2026-12-30T10:45:00Z");
  assert.equal(s.calls.length, 4);
});

test("daily mode catches up at boot or on wake when the due time was missed", async () => {
  await addConnection("one");
  await localDb.updateSettings({ model_sync_last_run: "2026-12-27T10:46:00.000Z" });
  const s = await startScheduler("2026-12-29T09:00:00Z", () => ok());
  await s.boot();
  assert.equal(s.calls.length, 1, "28 December was missed");
  await s.tick("2026-12-31T20:00:00Z");
  assert.equal(s.calls.length, 2, "asleep since 29 December: one catch-up, not three");
});

test("a cycle in which nothing refreshed is retried every 15 minutes, 4 times", async () => {
  await addConnection("remote");
  await addConnection("static", { provider: "reka" });
  const [remote] = await providersDb.getProviderConnections({ provider: "openrouter" });
  let up = false;
  // A list that ships with the gateway "works" offline and must not count as a refresh.
  const s = await startScheduler("2026-12-29T10:45:00Z", (url) =>
    !url.includes(String(remote.id))
      ? ok({ source: "local_catalog" })
      : up
        ? ok()
        : Response.json({ error: "offline" }, { status: 502 })
  );
  const runs = () => s.calls.length / 2;

  await s.boot();
  assert.equal(runs(), 1);
  assert.equal(await s.lastRun(), null);
  await s.tick("2026-12-29T10:59:00Z");
  assert.equal(runs(), 1);
  for (const time of ["11:00", "11:15", "11:30", "11:45", "12:00", "12:15", "20:00"]) {
    await s.tick(`2026-12-29T${time}:00Z`);
  }
  assert.equal(runs(), 5, "the scheduled run plus 4 retries");
  assert.equal(await s.lastRun(), null);

  up = true;
  await s.tick("2026-12-30T10:45:00Z");
  assert.equal(runs(), 6);
  assert.equal(await s.lastRun(), "2026-12-30T10:45:00.000Z");
});

test("an answer with a warning is not a fresh success", async () => {
  await addConnection("one");
  const s = await startScheduler("2026-12-29T11:00:00Z", () => ok({ warning: "partial list" }));
  await s.boot();
  assert.equal(await s.lastRun(), null);
  assert.match(s.logs.join("\n"), /0 fresh, 1 not fresh/);
});

test("daily mode runs at most 4 requests at a time", async () => {
  for (let i = 0; i < 11; i++) await addConnection(`c${i}`);
  let active = 0;
  let peak = 0;
  const s = await startScheduler("2026-12-29T11:00:00Z", async () => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return ok();
  });
  await s.boot();
  assert.equal(s.calls.length, 11);
  assert.equal(peak, 4);
});

test("one line and one audit event name the added and removed models, capped at 20", async () => {
  await addConnection("one");
  const added = Array.from({ length: 23 }, (_, i) => `new-${String(i).padStart(2, "0")}`);
  const s = await startScheduler("2026-12-29T11:00:00Z", () =>
    ok({ changedModelIds: { added, removed: ["old-1"] } })
  );
  await s.boot();
  const lines = s.logs.filter((line) => line.includes("Daily sync complete"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /added 23 \(openrouter\/new-00, .*openrouter\/new-19, \+3 more\)/);
  assert.match(lines[0], /removed 1 \(openrouter\/old-1\)/);

  const events = compliance.getAuditLog({ action: "models.daily_sync" }) as Array<{
    details: { addedCount: number; added: string[]; removed: string[] };
  }>;
  assert.equal(events.length, 1);
  assert.equal(events[0].details.addedCount, 23);
  assert.equal(events[0].details.added.length, 20);
  assert.deepEqual(events[0].details.removed, ["openrouter/old-1"]);
});

test("a held shrink is confirmed the next day, not by a retry the same day", async () => {
  await addConnection("one");
  const s = await startScheduler("2026-12-29T10:45:00Z", (url) =>
    url.includes("acceptShrink=1")
      ? ok()
      : Response.json({ error: "shrunk", held: true }, { status: 502 })
  );
  await s.boot();
  await s.tick("2026-12-29T11:00:00Z");
  assert.ok(s.calls.every((url) => !url.includes("acceptShrink")));
  await s.tick("2026-12-30T10:45:00Z");
  assert.match(s.calls.at(-1)!, /\?protect=1&acceptShrink=1$/);
  assert.equal(await s.lastRun(), "2026-12-30T10:45:00.000Z");
});

test("one connection that never answers cannot block the daily sync", async (t) => {
  await addConnection("hangs");
  const s = await startScheduler("2026-12-29T11:00:00Z", () => ok());
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.ok(ms <= 5 * MINUTE);
    const controller = new AbortController();
    setImmediate(() => controller.abort(new Error("timed out")));
    return controller.signal;
  });
  globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    })) as typeof fetch;
  let finished = false;
  void s.boot().then(() => (finished = true));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(finished, "the cycle ended");
  assert.match(s.logs.join("\n"), /0 fresh, 1 not fresh/);
});

test("two copies of the scheduler in one process never sync at the same time", async () => {
  await addConnection("one");
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const slow = async () => {
    await gate;
    return ok();
  };
  const first = await startScheduler("2026-12-29T11:00:00Z", slow);
  mock.timers.reset();
  const second = await startScheduler("2026-12-29T11:00:00Z", slow); // its fetch serves both
  const both = [first.boot(), second.boot()];
  await new Promise((resolve) => setTimeout(resolve, 100));
  const during = second.calls.length;
  release();
  await Promise.all(both);
  assert.equal(during, 1);
  await second.tick("2026-12-29T11:16:00Z");
  assert.equal(second.calls.length, 1, "the second copy sees that today is done");
});

test("an invalid setting is reported once and keeps the interval schedule", async () => {
  await addConnection("no-auto-sync");
  for (const env of [
    { MODEL_SYNC_DAILY_AT: "25:00", MODEL_SYNC_TIME_ZONE: "" },
    { MODEL_SYNC_DAILY_AT: "05:45", MODEL_SYNC_TIME_ZONE: "Nowhere/Bad" },
  ]) {
    const s = await startScheduler("2026-12-29T11:00:00Z", () => ok(), env);
    assert.equal(s.logs.filter((line) => line.includes("interval schedule instead")).length, 1);
    assert.equal(s.timers.find((t) => t.kind === "interval")!.ms, 24 * 60 * MINUTE);
    await s.boot();
    assert.equal(s.calls.length, 0, "only auto-sync connections, as before");
    mock.timers.reset();
  }
});

// --- stored list protection (real /models route, mocked provider) ---------

async function syncWithProviderAnswer(
  storedIds: string[],
  providerAnswer: () => Response,
  query = "?protect=1",
  provider = "openrouter",
  { extra = {}, prepare = () => {} }: { extra?: object; prepare?: () => void } = {}
) {
  const connection = await addConnection("protected", { provider, ...extra });
  const id = String(connection.id);
  prepare();
  await modelsDb.replaceSyncedAvailableModelsForConnection(
    provider,
    id,
    storedIds.map((modelId) => ({ id: modelId, name: modelId, source: "imported" }))
  );
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const target = String(url);
    if (target.includes("__readiness_probe__")) return new Response(null, { status: 404 });
    if (target.startsWith("http://127.0.0.1")) {
      return modelsRoute.GET(new Request(target, { headers: init?.headers }), { params: { id } });
    }
    return providerAnswer();
  }) as typeof fetch;

  const response = await syncRoute.POST(
    new Request(`http://localhost/api/providers/${id}/sync-models${query}`, {
      method: "POST",
      headers: baseScheduler.buildModelSyncInternalHeaders(),
    }),
    { params: Promise.resolve({ id }) }
  );
  const stored = await modelsDb.getSyncedAvailableModelsForConnection(provider, id);
  return {
    status: response.status,
    body: (await response.json()) as any,
    stored: stored.map((model: { id: string }) => model.id),
  };
}

const models = (...ids: string[]) => Response.json({ data: ids.map((id) => ({ id })) });
const EIGHT = ["a/1", "a/2", "a/3", "a/4", "a/5", "a/6", "a/7", "a/8"];

test("protected sync keeps the stored list when the provider answers with an empty list", async () => {
  const result = await syncWithProviderAnswer(["a/1", "a/2"], () => models());
  assert.equal(result.status, 502);
  assert.deepEqual(result.stored, ["a/1", "a/2"]);
});

test("protected sync does not report the stored list as fresh when the provider fails", async () => {
  const result = await syncWithProviderAnswer(["a/1"], () => new Response("no", { status: 401 }));
  assert.equal(result.status, 502);
  assert.equal(result.body.source, "cache");
  assert.deepEqual(result.stored, ["a/1"]);
});

test("protected sync holds back a big shrink until it is confirmed", async () => {
  const held = await syncWithProviderAnswer(EIGHT, () => models("a/1", "a/2", "a/3"));
  assert.equal(held.status, 502);
  assert.equal(held.body.held, true);
  assert.deepEqual(held.stored.sort(), EIGHT);

  const accepted = await syncWithProviderAnswer(
    EIGHT,
    () => models("a/1", "a/2", "a/3"),
    "?protect=1&acceptShrink=1"
  );
  assert.equal(accepted.status, 200);
  assert.ok(!accepted.stored.includes("a/8"));
});

test("protected sync stores ordinary changes and names them", async () => {
  const result = await syncWithProviderAnswer(["a/1", "a/2"], () => models("a/2", "b/3"));
  assert.equal(result.status, 200);
  assert.equal(result.body.source, "api");
  assert.ok(result.stored.includes("b/3") && !result.stored.includes("a/1"));
  assert.ok(result.body.changedModelIds.added.includes("b/3"));
  assert.deepEqual(result.body.changedModelIds.removed, ["a/1"]);
});

test("models hidden or deleted on purpose stay that way and are not named as changes", async () => {
  const all = Array.from({ length: 14 }, (_, i) => `a/${i + 10}`);
  const result = await syncWithProviderAnswer(
    all.slice(0, 12), // a/22 and a/23 were deleted, a/10 and a/11 are only hidden
    () => models(...all.slice(1), "b/new"), // a/10 is also gone at the provider
    "?protect=1",
    "openrouter",
    {
      prepare: () => {
        for (const id of ["a/10", "a/11"]) modelsDb.setModelIsHidden("openrouter", id, true);
        for (const id of ["a/22", "a/23"]) {
          modelsDb.mergeModelCompatOverride("openrouter", id, { isDeleted: true, isHidden: true });
        }
      },
    }
  );
  assert.equal(result.status, 200);
  assert.equal(modelsDb.getModelIsHidden("openrouter", "a/11"), true);
  assert.ok(!result.stored.includes("a/22") && !result.stored.includes("a/23"));
  const { added, removed } = result.body.changedModelIds;
  assert.ok(added.includes("b/new"));
  assert.deepEqual(
    [...added, ...removed].filter((id: string) => id.startsWith("a/")),
    []
  );
});

test("a free-models-only connection never gets the provider's paid list", async () => {
  for (const stored of [["old/one:free"], []]) {
    const result = await syncWithProviderAnswer(
      stored,
      () => models("paid/1", "paid/2"),
      "?protect=1",
      "openrouter",
      { extra: { providerSpecificData: { importFreeModelsOnly: true } } }
    );
    assert.deepEqual(result.stored, stored);
    assert.equal(result.status, 502);
  }
});

test("a list that ships with the gateway is not frozen into the stored list", async () => {
  const result = await syncWithProviderAnswer([], () => models(), "?protect=1", "reka");
  assert.equal(result.status, 200);
  assert.ok(result.body.skipped);
  assert.deepEqual(result.stored, []);
});

test("without protect=1 the answer has no new fields", async () => {
  const result = await syncWithProviderAnswer(["a/1"], () => models("a/1", "b/2"), "");
  assert.equal(result.status, 200);
  for (const field of ["source", "warning", "changedModelIds"]) assert.ok(!(field in result.body));
});
