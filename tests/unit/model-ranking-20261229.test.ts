/**
 * scripts/model-ranking.mjs (2026-12-29): five public rankings and our own tests, re-ranked monthly,
 * new models added daily, at most $20 of tests per New York month. Everything outside (the ranking
 * sites, the gateway, the clock) is faked; the profile goes through the router's own strict parser.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PACK, PACK_IDS, TIERS } from "../../scripts/bench-profile.mjs";
import {
  bestScores,
  createBudget,
  gatewayKey,
  isDue,
  levelsToTest,
  LISTS,
  makeYardstick,
  modelKey,
  newestLiveBenchRelease,
  parseCsv,
  parseEpoch,
  parseForecastBench,
  parseLiveBench,
  parseTerminalBench,
  publicScore,
  readModelList,
  safeText,
  wallClock,
} from "../../scripts/lib/modelRanking.mjs";
import {
  acceptRankings,
  fetchRankings,
  loadState,
  readOptions,
  runJob,
  showPlaces,
  takeLock,
} from "../../scripts/model-ranking.mjs";
import * as bench from "../../open-sse/services/autoCombo/benchProfile.ts";
import * as tiered from "../../open-sse/services/autoCombo/tieredSelection.ts";

const read = (file: string) =>
  fs.readFileSync(path.join(import.meta.dirname, "../fixtures/model-ranking", file), "utf8");
const NAMES = JSON.parse(
  fs.readFileSync(
    path.join(import.meta.dirname, "../../scripts/lib/model-ranking-names.json"),
    "utf8"
  )
);
const CATEGORIES = JSON.parse(read("livebench-categories.json"));
const ARENA: Array<[string, number]> = JSON.parse(read("lmarena.json"));
const TERMINAL = JSON.parse(read("terminal-bench.json")).map(
  ([label, reasoning_effort, accuracy]: [string, string, number]) => ({
    metadata: { model_display: { label }, reasoning_effort, date: "2026-12-21" },
    metrics: { accuracy },
  })
);
const EXPECTED: Record<string, [number, number]> = JSON.parse(read("expected-public.json"));

// ─── A world to run in ──────────────────────────────────

const ANSWERS: Record<string, string[]> = {
  simple: "Canberra|43|Saturday|gracias|180|gold|no|Mercury|went|2500".split("|"),
  medium: "155|220.32|fig, kiwi, banana, blackberry|10|Ben|23, 29, 31, 37|21|Friday|no|1078".split(
    "|"
  ),
  complex: "8|14|Ben|330|3|3|24|180|115|10".split("|"),
};
const RIGHT = new Map(
  TIERS.flatMap((tier: string) =>
    PACK[tier].map(([prompt]: [string], i: number) => [prompt, `Answer: ${ANSWERS[tier][i]}`])
  )
);
const BASE = ["cc/claude-sonnet-5-5", "cc/claude-haiku-4-5-20251001", "groq/openai/gpt-oss-120b"];
const SITES: Record<string, string> = {
  epoch: "epoch.ai",
  lmarena: "huggingface.co",
  livebench: "livebench.ai",
  terminal_bench: "harborframework.com",
  forecastbench: "githubusercontent.com",
};
type Reply = { status?: number; cost?: string | null; tokens?: number; text?: string };

/** The outside: ranking sites, gateway and clock, all adjustable between two runs. */
function makeWorld(ids = BASE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-ranking-"));
  const file = (name: string) => path.join(dir, name);
  const world = {
    dir,
    clock: new Date("2026-12-01T11:00:00Z"),
    models: ids.map((id) => ({ id, owned_by: id.split("/")[0] })) as Array<Record<string, unknown>>,
    listStatus: 200,
    down: new Set<string>(),
    epoch: read("epoch.csv"),
    arena: [...ARENA],
    release: "20261216",
    livebench2: read("livebench-2.csv"),
    reply: (_model: string): Reply => ({}),
    asked: [] as string[],
    fetched: [] as string[],
    options: {
      profile: file("profile.json"),
      state: file("state.json"),
      report: file("report.md"),
      url: "http://gateway",
      key: "secret-key",
      providers: new Set(["claude", "codex", "groq", "nvidia"]),
      free: new Set<string>(),
      cap: 20,
      at: undefined as string | undefined,
    },
    profile: () => JSON.parse(fs.readFileSync(file("profile.json"), "utf8")),
    state: () => JSON.parse(fs.readFileSync(file("state.json"), "utf8")),
    editState(change: (state: any) => void) {
      const state = world.state();
      change(state);
      fs.writeFileSync(file("state.json"), JSON.stringify(state));
    },
    book: () => Object.values<any>(world.state().ledger.months).at(-1),
    add: (id: string) => world.models.push({ id, owned_by: id.split("/")[0] }),
    remove: (id: string) => (world.models = world.models.filter((model) => model.id !== id)),
    async run(at: string, kind = "run") {
      world.clock = new Date(at);
      world.asked = [];
      world.fetched = [];
      return runJob(kind, world.options, world.deps);
    },
    deps: {} as any,
  };
  const json = (body: unknown, init = {}) => new Response(JSON.stringify(body), init);
  const site = (url: string, init: any) => {
    if (url.includes("epoch.ai")) return new Response(world.epoch);
    if (url.includes("huggingface.co")) {
      const offset = Number(new URL(url).searchParams.get("offset"));
      const rows = world.arena.slice(offset, offset + 100).map(([model_name, rating], i) => ({
        row_idx: offset + i,
        row: {
          model_name,
          rating,
          vote_count: 5000,
          category: "overall",
          leaderboard_publish_date: "2026-12-24",
        },
      }));
      return json({ rows, num_rows_total: world.arena.length, partial: false });
    }
    if (url.includes("harborframework.com")) {
      const page = JSON.parse(init.body).page;
      const rows = TERMINAL.slice((page - 1) * 50, page * 50);
      return json({ leaderboard: {}, rows, pagination: { total_pages: 2 } });
    }
    if (url.includes("githubusercontent.com")) return new Response(read("forecastbench.csv"));
    if (url.endsWith("livebench.ai/"))
      return new Response('<script src="/static/js/main.0a1b.js">');
    if (url.endsWith(".js")) return new Response(`x=["20261106","${world.release}"],y="20279999"`);
    if (url.endsWith("v1/table_2026_06_25.csv")) return new Response(read("livebench-1.csv"));
    if (url.includes("v1/categories")) return json(CATEGORIES.livebench_1);
    if (url.endsWith(`${world.release}/table.csv`)) return new Response(world.livebench2);
    if (url.endsWith(`${world.release}/categories.json`)) return json(CATEGORIES.livebench_2);
    return new Response("", { status: 404 });
  };
  world.deps = {
    now: () => new Date(world.clock),
    wait: async () => {},
    log: () => {},
    canonicalId: (id: string) =>
      bench.benchKey(id.slice(0, id.indexOf("/")), id.slice(id.indexOf("/") + 1)),
    tools: tiered,
    levels: {
      weights: tiered.TIER_WEIGHTS,
      anchors: bench.BENCH_SPEED_ANCHORS,
      minShare: bench.BENCH_MIN_PASS_SHARE,
    },
    accept(text: string) {
      const parsed = bench.parseBenchProfile(text);
      if (parsed.ok === false) throw new Error(parsed.reason);
    },
    async fetchImpl(url: string, init: any) {
      if (url === "http://gateway/v1/models") {
        assert.equal(init.headers.authorization, "Bearer secret-key");
        return json({ object: "list", data: world.models }, { status: world.listStatus });
      }
      if (url === "http://gateway/v1/chat/completions") {
        const { model, messages } = JSON.parse(init.body);
        world.asked.push(model);
        const { status = 200, cost = "0.0010000000", tokens = 100, text } = world.reply(model);
        if (status < 100) {
          const code = status === 0 ? "ECONNREFUSED" : "ECONNRESET";
          throw Object.assign(new TypeError("fetch failed"), { cause: { code } });
        }
        const content = text ?? RIGHT.get(messages[0].content) ?? "ready";
        const headers: Record<string, string> = { "x-omniroute-tokens-out": String(tokens) };
        if (cost !== null) headers["x-omniroute-response-cost"] = cost;
        const body = { choices: [{ message: { content }, finish_reason: "stop" }] };
        return json(status === 200 ? body : {}, { status, headers });
      }
      world.fetched.push(url);
      const down = [...world.down].some((source) => url.includes(SITES[source] ?? source));
      return down ? new Response("", { status: 500 }) : site(url, init);
    },
  };
  return world;
}
const DEC = (day: number, time = "11:05") => `2026-12-${String(day).padStart(2, "0")}T${time}:00Z`;
const JAN = (day: number) => `2027-01-${String(day).padStart(2, "0")}T11:05:00Z`;
const publicOf = (profile: any) =>
  Object.fromEntries(Object.entries<any>(profile.models).map(([id, m]) => [id, m.public]));
const allCells = (model: any) => Object.keys(model.tiers).sort().join();

// ─── Method ─────────────────────────────────────────────

test("the saved copies give the same public score as the separate Python calculation, every model", () => {
  const forecast = parseForecastBench(read("forecastbench.csv"));
  const copies: Record<string, { rows: Array<[string, number]> }> = {
    epoch: { rows: parseEpoch(read("epoch.csv")) },
    lmarena: { rows: ARENA },
    livebench_2: { rows: parseLiveBench(read("livebench-2.csv"), CATEGORIES.livebench_2) },
    livebench_1: { rows: parseLiveBench(read("livebench-1.csv"), CATEGORIES.livebench_1) },
    terminal_bench: { rows: parseTerminalBench(TERMINAL, NAMES) },
    forecastbench_plain: { rows: forecast.forecastbench_plain },
    forecastbench_search: { rows: forecast.forecastbench_search },
  };
  const yardstick = makeYardstick(copies, NAMES);
  const scores = Object.fromEntries(LISTS.map((l) => [l, bestScores(copies[l].rows, NAMES)]));
  const keys = new Set(LISTS.flatMap((list) => [...scores[list].keys()]));
  assert.deepEqual([...keys].sort(), Object.keys(EXPECTED).sort());
  let largest = 0;
  let within = 0;
  for (const [key, [score, rankings]] of Object.entries(EXPECTED)) {
    const got = publicScore(yardstick, (list: string) => scores[list].get(key))!;
    assert.equal(got.rankings, rankings, key);
    const difference = Math.abs(got.score - score);
    largest = Math.max(largest, difference);
    if (difference <= 0.3) within += 1;
  }
  // The one above 0.3 is on LiveBench 2 alone, where the Python side read rounded scores.
  assert.ok(largest < 0.5, `largest difference ${largest}`);
  assert.equal(within, Object.keys(EXPECTED).length - 1);
  const named = `claude-fable-5 claude-sonnet-5-5 claude-haiku-4-5 gpt-5-6-sol gpt-5-6-luna gpt-4o
    gpt-oss-120b gemini-3-flash gemini-3-5-flash grok-4-20 grok-4-7 nemotron-3-5-super-vl
    qwen4-35b-a3b inkling-2-small`.split(/\s+/);
  for (const key of named) {
    const got = publicScore(yardstick, (list: string) => scores[list].get(key))!;
    assert.ok(Math.abs(got.score - EXPECTED[key][0]) <= 0.3, key);
  }
});

test("one key for every spelling of a model; without thinking is another model", () => {
  const same: Record<string, string[]> = {
    "claude-haiku-4-5": ["Haiku 4.5", "cc/claude-haiku-4-5-20251001", "Claude Haiku 4.5 (High)"],
    "gpt-5-6-sol": [
      "GPT-5.6 Sol (xHigh)",
      "cx/gpt-5.6-sol-ultra",
      "gpt-5.6-sol-max-web-search-128k",
    ],
    "gpt-oss-120b": ["groq/openai/gpt-oss-120b", "gpt-oss-120b"],
    "gemini-3-flash": ["gemini/gemini-3-flash-preview", "Gemini 3 Flash"],
    "grok-4-20": ["xai/grok-4.20-0309-reasoning", "Grok 4.20"],
    "grok-4-20~nr": ["xai/grok-4.20-0309-non-reasoning", "grok-4.20-beta-0309-non-reasoning"],
    "llama-3-3-70b": ["groq/llama-3.3-70b-versatile", "Llama 3.3 70B"],
  };
  for (const [key, spellings] of Object.entries(same))
    for (const name of spellings) assert.equal(gatewayKey(name, NAMES), key, name);
  assert.notEqual(modelKey("gpt-5.6-sol", NAMES), modelKey("gpt-5.6-luna", NAMES));
});

test("readers: quoted cells, missing tasks, newest release, outside teams and mixtures left out", () => {
  assert.deepEqual(parseCsv('a,b\n"x, ""y""",2\r\n3\n'), [{ a: 'x, "y"', b: "2" }]);
  assert.deepEqual(
    parseLiveBench("model,p,q\nfull,10,40\ngap,10,\n", {
      One: ["p"],
      Two: ["q"],
      _overall_weights: { Two: 2 },
    }),
    [["full", 30]]
  );
  assert.equal(newestLiveBenchRelease('a=["20261014","20261216"],b="20290101"'), "20261216");
  assert.equal(newestLiveBenchRelease("nothing"), null);
  const names = parseTerminalBench(TERMINAL, NAMES).map(([name]: [string]) => name);
  assert.ok(!names.some((name: string) => name.includes("Fusion")) && names.length === 75);
  const { forecastbench_plain: plain, forecastbench_search: search } = parseForecastBench(
    read("forecastbench.csv")
  );
  for (const [name] of [...plain, ...search])
    assert.doesNotMatch(name, /ensemble|scratchpad|superforecaster/i);
});

// ─── Calendar ───────────────────────────────────────────

test("New York days and months, with and without daylight saving", () => {
  assert.deepEqual(wallClock(new Date("2027-01-01T04:59:00Z")), {
    month: "2026-12",
    day: "2026-12-31",
    time: "23:59",
  });
  assert.equal(wallClock(new Date("2027-01-01T05:00:00Z")).month, "2027-01");
  assert.equal(wallClock(new Date("2026-07-01T04:00:00Z")).time, "00:00");
});

test("6 AM guard: hourly starts give one good run a day, also around both clock changes", () => {
  // 2027: clocks go forward on March 14 and back on November 7.
  for (const start of ["2027-03-12T05:30:00Z", "2027-11-05T05:30:00Z", "2026-12-30T05:30:00Z"]) {
    let last: string | null = null;
    const runs: string[] = [];
    for (let hour = 0; hour < 24 * 5; hour++) {
      const now = new Date(Date.parse(start) + hour * 3_600_000);
      if (!isDue(now, "06:00", last)) continue;
      last = now.toISOString();
      const { day, time } = wallClock(now);
      runs.push(day);
      assert.equal(time, "06:30");
    }
    assert.equal(runs.length, 5);
    assert.equal(new Set(runs).size, 5);
  }
  assert.throws(() => isDue(new Date(), "6am", null));
});

test("a run missed at 6 AM is caught up later the same day, and only once", async () => {
  const world = makeWorld();
  world.options.at = "06:00";
  assert.equal((await world.run(DEC(1, "10:59"))).ran, false); // 5:59 AM
  assert.equal((await world.run(DEC(1, "11:00"))).ran, true);
  assert.equal((await world.run(DEC(1, "12:00"))).ran, false);
  assert.equal((await world.run(DEC(2, "19:20"))).ran, true); // asleep until 2:20 PM
  assert.equal((await world.run(DEC(2, "20:20"))).ran, false);
  world.listStatus = 500;
  assert.equal((await world.run(DEC(3))).ok, false);
  world.listStatus = 200;
  assert.equal((await world.run(DEC(3, "12:05"))).ok, true); // a failed run is repeated
});

// ─── Monthly and daily ──────────────────────────────────

test("first run ranks and tests everything; a day without news reads no ranking and asks nothing", async () => {
  const world = makeWorld();
  const first = await world.run(DEC(1));
  assert.deepEqual([first.kind, first.ok], ["monthly", true]);
  const profile = world.profile();
  assert.deepEqual(Object.keys(profile.models), [
    "claude/claude-haiku-4-5-20251001",
    "claude/claude-sonnet-5-5",
    "groq/openai/gpt-oss-120b",
  ]);
  const sonnet = profile.models["claude/claude-sonnet-5-5"];
  assert.equal(allCells(sonnet), "complex,medium,simple");
  assert.equal(sonnet.tiers.complex.passed, 10);
  assert.deepEqual(Object.keys(sonnet.public).sort(), ["key", "rankings", "score"]);
  assert.ok(Math.abs(sonnet.public.score - EXPECTED["claude-sonnet-5-5"][0]) <= 0.3);
  assert.equal(profile.rankings.month, "2026-12");
  assert.deepEqual(Object.keys(profile.rankings.sources), Object.keys(SITES));
  assert.deepEqual(
    { ...profile.rankings.sources.livebench, fetched_at: 0 },
    { as_of: "2026-12-16", fetched_at: 0, rows: 108, kept: false }
  );
  assert.equal(world.asked.length, 99);
  assert.ok(Math.abs(world.book().spent - 0.099) < 1e-9);
  assert.match(first.report, /First run: 3 models[\s\S]*simple: claude\/claude-sonnet-5-5/);

  const daily = await world.run(DEC(2));
  assert.deepEqual([daily.kind, world.asked.length, world.fetched.length], ["daily", 0, 0]);
  assert.deepEqual(publicOf(world.profile()), publicOf(profile));
  assert.ok(fs.existsSync(`${world.options.profile}.previous`));

  const next = await world.run(JAN(1));
  assert.deepEqual([next.kind, world.asked.length], ["monthly", 99]);
  assert.equal(world.profile().rankings.month, "2027-01");
  assert.equal(world.book().calls, 99);
});

test("the month turns in New York, not in London", async () => {
  const world = makeWorld();
  await world.run(DEC(1));
  assert.equal((await world.run("2027-01-01T03:00:00Z")).kind, "daily");
  assert.equal((await world.run("2027-01-01T05:01:00Z")).kind, "monthly");
});

test("a new model is measured with the month's yardstick: nobody else moves, the number compares", async () => {
  const full = makeWorld([...BASE, "groq/qwen/qwen3-32b"]);
  await full.run(DEC(1));
  const fromMonth = full.profile().models["groq/qwen/qwen3-32b"].public;

  const world = makeWorld();
  await world.run(DEC(1));
  const before = publicOf(world.profile());
  world.add("groq/qwen/qwen3-32b");
  world.add("nvidia/openai/gpt-oss-120b");
  // Even with every ranking changed since: only rows of unknown models are read from it.
  world.arena = ARENA.map(([name, rating]) => [name, rating - 100]);
  const run = await world.run(DEC(9));
  const after = publicOf(world.profile());
  for (const id of Object.keys(before)) assert.deepEqual(after[id], before[id]);
  assert.deepEqual(after["groq/qwen/qwen3-32b"], { ...fromMonth, since: "2026-12-09" });
  // The same model at another provider has the same number.
  const twin = after["nvidia/openai/gpt-oss-120b"];
  assert.deepEqual(twin, { ...before["groq/openai/gpt-oss-120b"], since: "2026-12-09" });
  assert.deepEqual([...new Set(world.asked)].sort(), [
    "groq/qwen/qwen3-32b",
    "nvidia/openai/gpt-oss-120b",
  ]);
  assert.match(run.report, /New models: groq\/qwen\/qwen3-32b, nvidia\/openai\/gpt-oss-120b/);
  assert.equal((await world.run(JAN(1))).kind, "monthly");
  assert.ok(!("since" in world.profile().models["groq/qwen/qwen3-32b"].public));
});

test("a new model waits for its second ranking, is looked up daily, and moves nobody", async () => {
  const world = makeWorld();
  await world.run(DEC(1));
  world.add("groq/brand-new-9");
  const waits = await world.run(DEC(2));
  assert.equal(world.profile().models["groq/brand-new-9"].public, undefined);
  assert.match(waits.report, /fewer than two rankings so far: groq\/brand-new-9/);
  const before = publicOf(world.profile());
  world.epoch += "Brand New 9,150\n";
  await world.run(DEC(3));
  assert.equal(world.profile().models["groq/brand-new-9"].public.rankings, 1);
  world.arena.push(["Brand-New-9 (High)", 1450]);
  const placed = await world.run(DEC(4));
  const { "groq/brand-new-9": found, ...others } = publicOf(world.profile());
  const { "groq/brand-new-9": _, ...same } = before;
  assert.deepEqual(others, same);
  assert.deepEqual([found.rankings, found.since], [2, "2026-12-02"]);
  assert.doesNotMatch(placed.report, /so far/);
  assert.equal(world.asked.length, 0); // tested on its first day
  await world.run(DEC(5));
  assert.equal(world.fetched.length, 0);
});

test("an older model on few rankings is not moved by a new twin at another provider", async () => {
  const world = makeWorld([...BASE, "groq/brand-new-9"]);
  await world.run(DEC(1));
  world.epoch += "Brand New 9,150\n";
  world.add("nvidia/brand-new-9");
  await world.run(DEC(2));
  const { models } = world.profile();
  assert.equal(models["groq/brand-new-9"].public, undefined);
  assert.equal(models["nvidia/brand-new-9"].public, undefined);
  await world.run(JAN(1));
  assert.equal(world.profile().models["groq/brand-new-9"].public.rankings, 1);
});

test("a ranking with a new edition in the middle of the month is left out until the monthly run", async () => {
  const world = makeWorld();
  await world.run(DEC(1));
  world.add("groq/brand-new-9");
  world.release = "20261230";
  const row = world.livebench2.trim().split("\n").at(-1)!.split(",").slice(1);
  world.livebench2 += ["Brand New 9", ...row].join(",") + "\n";
  world.epoch += "Brand New 9,150\n";
  await world.run(DEC(30));
  assert.equal(world.profile().models["groq/brand-new-9"].public.rankings, 1);
  await world.run(JAN(1));
  assert.equal(world.profile().models["groq/brand-new-9"].public.rankings, 2);
  assert.equal(world.profile().rankings.sources.livebench.as_of, "2026-12-30");
});

// ─── The model list ─────────────────────────────────────

const MANY = [...BASE, "groq/qwen/qwen3-32b", "nvidia/a/one-1", "nvidia/a/two-2", "cx/gpt-5.6-sol"];

test("a model that is gone is forgotten after 35 days; back before that it needs no new test", async () => {
  const world = makeWorld(MANY);
  await world.run(DEC(1));
  world.remove("groq/qwen/qwen3-32b");
  const run = await world.run(DEC(2));
  assert.match(run.report, /Models gone: groq\/qwen\/qwen3-32b/);
  assert.ok("groq/qwen/qwen3-32b" in world.profile().models);
  world.add("groq/qwen/qwen3-32b");
  const back = await world.run(DEC(20));
  assert.match(back.report, /New models: none[\s\S]*Back again: groq\/qwen\/qwen3-32b/);
  assert.equal(world.asked.length, 0);
  const entry = world.profile().models["groq/qwen/qwen3-32b"];
  assert.equal(allCells(entry), "complex,medium,simple");
  assert.equal(entry.public.since, undefined);
  world.remove("groq/qwen/qwen3-32b");
  await world.run(DEC(21));
  assert.ok("groq/qwen/qwen3-32b" in world.state().models);
  await world.run("2027-01-26T12:00:00Z");
  assert.ok(!("groq/qwen/qwen3-32b" in world.state().models));
  assert.ok(!("groq/qwen/qwen3-32b" in world.profile().models));
});

test("a list that fails or is empty changes nothing; one that shrinks costs nobody the place", async () => {
  const world = makeWorld(MANY);
  await world.run(DEC(1));
  const before = world.profile().models;
  const all = [...world.models];
  for (const [day, change] of [
    [2, () => (world.listStatus = 500)],
    [3, () => (world.models = [])],
    [4, () => (world.models = [{ id: "auto/fast", owned_by: "combo" }])],
  ] as Array<[number, () => void]>) {
    change();
    const run = await world.run(DEC(day));
    assert.deepEqual([run.ok, world.asked.length], [false, 0]);
    assert.deepEqual(world.profile().models, before);
    assert.match(run.report, /model list could not be used/);
    world.listStatus = 200;
  }
  world.models = [...all.slice(0, 3), { id: "groq/new-one", owned_by: "groq" }];
  const shrunk = await world.run(DEC(5));
  const { "groq/new-one": _, ...others } = world.profile().models;
  assert.deepEqual(others, before);
  assert.match(shrunk.report, /4 of 7 models are missing[\s\S]*kept for 35 days/);
  assert.deepEqual([...new Set(world.asked)], ["groq/new-one"]);
  world.models = all;
  const back = await world.run(DEC(6));
  assert.match(back.report, /Back again: groq\/qwen\/qwen3-32b, nvidia\/a\/one-1/);
  assert.equal(world.asked.length, 0);
});

test("the list keeps chat models of the chosen providers, once each", () => {
  const world = makeWorld();
  const list = readModelList(
    {
      data: [
        { id: "auto/smart", owned_by: "combo" },
        { id: "my-combo", owned_by: "combo" },
        { id: "gpt-5.6-sol", owned_by: "codex" },
        { id: "cx/gpt-5.6-sol", owned_by: "codex" },
        { id: "codex/gpt-5.6-sol", owned_by: "codex", parent: "cx/gpt-5.6-sol" },
        { id: "groq/whisper-large-v3", owned_by: "groq" },
        { id: "groq/openai/gpt-oss-safeguard-20b", owned_by: "groq" },
        { id: "nvidia/nv-embed", owned_by: "nvidia", type: "embedding" },
        { id: "nvidia/pictures", output_modalities: ["image"] },
        { id: "nvidia/scores", supported_endpoints: ["rerank"] },
        { id: "openrouter/openai/gpt-4o", owned_by: "openrouter" },
        { id: "groq/bad id" },
        { id: 7 },
        null,
        { id: "groq/typed", type: "chat" },
      ],
    },
    { providers: world.options.providers, canonicalId: world.deps.canonicalId, names: NAMES }
  );
  assert.deepEqual(
    [...list],
    [
      ["codex/gpt-5.6-sol", "cx/gpt-5.6-sol"],
      ["groq/typed", "groq/typed"],
    ]
  );
});

test("effort variants are tested only at the level the ranker runs them", () => {
  const keys = ["", "-low", "-medium", "-high", "-xhigh"].map((e) => `codex/gpt-5.6-sol${e}`);
  const levels = keys.map((key) => levelsToTest(key, keys, TIERS, tiered).join());
  assert.deepEqual(levels, ["medium", "simple", "medium", "complex", ""]);
  assert.deepEqual(levelsToTest("groq/a", ["groq/a", "groq/b-low"], TIERS, tiered), TIERS);
});

// ─── Rankings that fail ─────────────────────────────────

test("each ranking fails alone: the last good copy stays, and is marked for the month", async () => {
  const world = makeWorld();
  await world.run("2026-11-01T12:00:00Z");
  world.down.add("lmarena");
  world.down.add("terminal_bench");
  const partial = await world.run(DEC(1));
  assert.deepEqual([partial.kind, partial.ok], ["monthly", true]);
  const { sources } = world.profile().rankings;
  assert.deepEqual(
    [sources.lmarena.kept, sources.terminal_bench.kept, sources.epoch.kept],
    [true, true, false]
  );
  assert.match(sources.lmarena.fetched_at, /^2026-11-01/);
  assert.match(
    partial.report,
    /LMArena: old copy kept, 122 rows as of 2026-12-24\. Today: HTTP 500/
  );

  world.down.clear();
  await world.run(DEC(2));
  assert.equal(world.fetched.length, 0);
  assert.equal(world.profile().rankings.sources.lmarena.kept, true);
  await world.run(JAN(1));
  assert.equal(world.profile().rankings.sources.lmarena.kept, false);
});

test("a ranking that never worked is left out and hurts nobody", async () => {
  const world = makeWorld();
  world.down.add("terminal_bench");
  await world.run(DEC(1));
  const { rankings, models } = world.profile();
  assert.ok(!("terminal_bench" in rankings.sources));
  assert.equal(models["claude/claude-sonnet-5-5"].public.rankings, 4);
  assert.match(
    fs.readFileSync(world.options.report, "utf8"),
    /Terminal-Bench: missing, not counted/
  );
});

test("Epoch missing: without an earlier copy nothing is ranked, with one the month goes on", async () => {
  const world = makeWorld();
  const old = { profile: "from before" };
  fs.writeFileSync(world.options.profile, JSON.stringify(old));
  world.down.add("epoch");
  const failed = await world.run(DEC(1));
  assert.deepEqual([failed.ok, world.asked.length], [false, 0]);
  assert.deepEqual(world.profile(), old);
  world.down.clear();
  assert.equal((await world.run(DEC(1, "12:05"))).kind, "monthly");
  world.down.add("epoch");
  const next = await world.run(JAN(1));
  assert.deepEqual([next.ok, world.profile().rankings.month], [true, "2027-01"]);
  assert.equal(world.profile().rankings.sources.epoch.kept, true);
});

test("no ranking at all: the old month stays and the monthly run is still owed", async () => {
  const world = makeWorld();
  await world.run(DEC(1));
  const before = publicOf(world.profile());
  Object.keys(SITES).forEach((source) => world.down.add(source));
  assert.equal((await world.run(JAN(1))).ok, false);
  assert.equal(world.profile().rankings.month, "2026-12");
  assert.deepEqual(publicOf(world.profile()), before);
  world.down.clear();
  assert.equal((await world.run(JAN(2))).kind, "monthly");
});

test("too few rows, a changed format, strangers or an oversized answer are not taken over", async () => {
  const world = makeWorld();
  const load = () => fetchRankings(Object.keys(SITES), world.deps);
  const good = acceptRankings(await load(), {});
  assert.deepEqual(good.problems, {});
  const problemWith = async (change: () => void) => {
    const kept = { arena: world.arena, epoch: world.epoch };
    change();
    const { copies, problems } = acceptRankings(await load(), good.copies);
    Object.assign(world, kept);
    return { copies, problems };
  };
  const short = await problemWith(() => (world.arena = ARENA.slice(0, 60)));
  assert.match(short.problems.lmarena, /only 60 rows/);
  assert.equal(short.copies.lmarena, good.copies.lmarena);
  const strangers = await problemWith(
    () => (world.arena = ARENA.map(([, rating], i) => [`Stranger ${i} x`, rating]))
  );
  assert.match(strangers.problems.lmarena, /known models are not in it/);
  const renamed = await problemWith(() => (world.epoch = world.epoch.replace("eci", "index")));
  assert.match(renamed.problems.epoch, /only 0 rows/);
  assert.equal(renamed.copies.epoch, good.copies.epoch);
  const huge = await problemWith(() => (world.epoch = "x".repeat(6 * 1024 * 1024)));
  assert.match(huge.problems.epoch, /too large/);
  // Without an earlier copy to compare with, too little in common with Epoch is the last guard.
  world.arena = ARENA.map(([, rating], i) => [`Stranger ${i} x`, rating]);
  const { epoch } = good.copies;
  assert.match(acceptRankings(await load(), { epoch }).problems.lmarena, /in common with Epoch/);
});

// ─── Money ──────────────────────────────────────────────

test("hard stop: never above the cap, the oldest results first, the rest keeps its earlier result", async () => {
  const world = makeWorld();
  await world.run(DEC(1));
  world.add("groq/qwen/qwen3-32b");
  await world.run(DEC(5));
  const before = world.profile().models;
  world.add("groq/new-one");
  world.reply = () => ({ cost: "0.3000000000", tokens: 4000 });
  const run = await world.run(JAN(1));
  const { spent } = world.book();
  assert.ok(spent <= 18 && spent > 16, String(spent));
  assert.deepEqual([...new Set(world.asked)], ["groq/new-one", "cc/claude-haiku-4-5-20251001"]);
  const { models } = world.profile();
  for (const id of ["claude/claude-sonnet-5-5", "groq/qwen/qwen3-32b"])
    assert.deepEqual(models[id].tiers, before[id].tiers);
  assert.match(
    run.report,
    /Skipped for money: .*groq\/qwen\/qwen3-32b \(result of 2026-12-05 kept\)/
  );
  // What little is left is not spent on half a re-test the next day, also not of the next in line.
  world.remove("cc/claude-haiku-4-5-20251001");
  await world.run(JAN(2));
  assert.equal(world.asked.length, 0);
});

test("an answer without a cost is booked at its worst case, never at 0", async () => {
  const world = makeWorld([BASE[0]]);
  world.reply = () => ({ cost: null });
  await world.run(DEC(1));
  const { spent, calls, unreported } = world.book();
  assert.deepEqual([spent, calls, unreported], [33 * 0.25, 33, 33]);
  world.reply = () => ({ cost: "free" });
  world.add("groq/x");
  await world.run(DEC(2));
  assert.equal(world.book().spent, 66 * 0.25);
});

test("the worst case of a call comes from what the model cost this month", () => {
  const now = () => new Date(DEC(5));
  const ledger: any = { months: {} };
  const budget = createBudget({ ledger, now, save() {}, maxTokens: 8000, promptTokens: 2000 });
  const pay = (key: string, cost: number, tokens: number) => {
    assert.ok(budget.reserve(key));
    budget.settle(key, cost, tokens);
    return budget.worstCase(key);
  };
  assert.equal(budget.worstCase("a/x"), 0.25);
  near(pay("a/x", 0.001, 100), 0.1); // at most $0.00001 per output token
  assert.equal(pay("a/x", 0.5, 10), 0.5); // dearer than thought
  assert.equal(pay("a/free", 0, 100), 0.01);
  ledger.months["2026-12"].spent = 19.2;
  assert.equal(budget.reserve("a/unknown"), false); // its first call could cost more than assumed
  assert.equal(budget.reserve("a/x", 2), false);
  assert.equal(budget.reserve("a/x"), true);
  budget.release();
  assert.deepEqual(
    [ledger.months["2026-12"].spent, ledger.months["2026-12"].open],
    [19.2, undefined]
  );
  ledger.months["2027-01"] = { spent: 1, calls: 9, unreported: 0 }; // the clock was ahead once
  assert.equal(budget.reserve("a/x"), false);
  ledger.months = {};
  ledger.seen["a/x"].max = "broken";
  assert.equal(budget.reserve("a/x"), false);
});

test("a cap can only be lowered", async () => {
  const now = () => new Date(DEC(5));
  const ledger = { months: { "2026-12": { spent: 19.8, calls: 0, unreported: 0 } } };
  const budget = createBudget({ ledger, cap: 500, now, save() {}, maxTokens: 1 });
  assert.equal(budget.reserve("a/x"), false);
  const env = { BENCH_API_KEY: "k" };
  const base = ["run", "--profile", "p.json", "--providers", "a,b"];
  assert.equal(readOptions([...base, "--cap", "5"], env).cap, 5);
  for (const bad of [["--cap", "21"], ["--cap", "x"], ["--cap", "-1"], ["--cap"], ["--oops", "1"]])
    assert.throws(() => readOptions([...base, ...bad], env), bad.join(" "));
  assert.throws(() => readOptions(base, {}), /BENCH_API_KEY/);
  assert.throws(() => readOptions(["run", "--profile", "p"], env), /--providers/);
  const world = makeWorld();
  world.options.cap = 0.3;
  world.reply = () => ({ cost: "0.0600000000", tokens: 8000 });
  await world.run(DEC(1));
  assert.ok(world.book().spent <= 0.3 && world.asked.length < 6);
});

test("a crash in the middle of a call leaves its worst case booked, and the run goes on from there", async () => {
  const world = makeWorld();
  let calls = 0;
  const { fetchImpl } = world.deps;
  // The process dies between sending the 40th question and reading its cost.
  world.deps.fetchImpl = async (url: string, init: any) => {
    if (url.endsWith("/completions") && ++calls === 40) {
      fs.copyFileSync(world.options.state, `${world.options.state}.crash`);
      throw Object.assign(new Error("gone"), { name: "TimeoutError" });
    }
    if (calls >= 40 && url.endsWith("/completions")) throw new Error("dead");
    return fetchImpl(url, init);
  };
  await world.run(DEC(1));
  fs.copyFileSync(`${world.options.state}.crash`, world.options.state);
  const crashed = world.book();
  assert.ok(crashed.open.amount > 0);
  const booked = crashed.spent + crashed.open.amount;
  world.deps.fetchImpl = fetchImpl;
  const again = await world.run(DEC(1, "12:05"));
  // Three levels of the first model were done; the other two models are asked in full.
  assert.deepEqual([again.kind, world.asked.length], ["daily", 66]);
  assert.ok(Math.abs(world.book().spent - (booked + 66 * 0.001)) < 1e-9);
});

test("a lost or damaged money book stops the tests of the month, not the free part", async () => {
  for (const damage of [
    (world: any) => fs.rmSync(world.options.state),
    (world: any) => fs.writeFileSync(world.options.state, "{ half a"),
    (world: any) => world.editState((state: any) => (state.ledger.months = {})),
    (world: any) =>
      world.editState((state: any) => (state.ledger.months["2026-12"].spent = "nothing")),
  ]) {
    const world = makeWorld();
    await world.run(DEC(1));
    const before = world.profile().models;
    damage(world);
    world.add("groq/qwen/qwen3-32b");
    const run = await world.run(DEC(2));
    assert.equal(world.asked.length, 0);
    assert.match(run.report, /money book of this month was lost/);
    const { models } = world.profile();
    assert.ok(models["groq/qwen/qwen3-32b"].public.score > 0);
    for (const id of Object.keys(before)) assert.deepEqual(models[id].tiers, before[id].tiers);
    await world.run(DEC(3)); // still closed on the day after
    assert.equal(world.asked.length, 0);
    await world.run(JAN(1));
    assert.equal(world.asked.length, 4 * 33);
  }
});

test("a busy model is asked again every day; one that costs money each time, three times a month", async () => {
  const world = makeWorld();
  const answer = (reply: Reply) => (model: string) => (model.startsWith("groq") ? reply : {});
  world.reply = answer({ status: 429, cost: null });
  const run = await world.run(DEC(1));
  const groq = () => world.asked.filter((model) => model.startsWith("groq")).length;
  assert.equal(groq(), 3);
  assert.match(run.report, /No result today.*groq\/openai\/gpt-oss-120b \(HTTP 429\)/);
  const entry = world.profile().models["groq/openai/gpt-oss-120b"];
  assert.deepEqual([entry.tiers, entry.public.rankings], [{}, 2]);
  for (let day = 2; day <= 6; day++) {
    await world.run(DEC(day));
    assert.equal(groq(), 3);
  }
  world.reply = answer({ status: 500, cost: null });
  for (const [day, calls] of [
    [7, 3],
    [8, 3],
    [9, 3],
    [10, 0],
  ]) {
    await world.run(DEC(day));
    assert.equal(groq(), calls);
  }
});

test("a silent gateway ends the tests after three calls; the next day goes on", async () => {
  const world = makeWorld();
  world.reply = () => ({ status: 0 });
  const run = await world.run(DEC(1));
  assert.equal(world.asked.length, 3);
  assert.match(run.report, /Skipped because the gateway is silent/);
  world.reply = () => ({});
  await world.run(DEC(2));
  assert.equal(world.asked.length, 99);
});

// ─── Files ──────────────────────────────────────────────

test("results made with bench-profile.mjs are taken over and not repeated in the same month", async () => {
  const world = makeWorld();
  await world.run(DEC(1));
  const profile = world.profile();
  delete profile.rankings; // what bench-profile.mjs writes
  for (const model of Object.values<any>(profile.models)) delete model.public;
  profile.models["claude/claude-sonnet-5-5"].aliases = ["cc/sonnet-main"];
  fs.rmSync(world.options.state);
  fs.writeFileSync(world.options.profile, JSON.stringify(profile));
  await world.run(DEC(2));
  assert.equal(world.asked.length, 0);
  const sonnet = world.profile().models["claude/claude-sonnet-5-5"];
  assert.deepEqual(
    [allCells(sonnet), sonnet.aliases],
    ["complex,medium,simple", ["cc/sonnet-main"]]
  );
  assert.equal(world.profile().rankings.month, "2026-12");
});

test("new questions: earlier results of that level no longer count", async () => {
  const world = makeWorld();
  await world.run(DEC(1));
  world.editState((state) => (state.packs = { ...PACK_IDS, complex: "older" }));
  const profile = world.profile();
  profile.packs.complex = "older";
  fs.writeFileSync(world.options.profile, JSON.stringify(profile));
  await world.run(DEC(2));
  assert.equal(world.asked.length, 33);
});

test("a profile the router would refuse is never written", async () => {
  const world = makeWorld();
  await world.run(DEC(1));
  const before = fs.readFileSync(world.options.profile, "utf8");
  const { accept } = world.deps;
  world.deps.accept = () => {
    throw new Error("no");
  };
  await assert.rejects(world.run(JAN(1)), /no/);
  assert.equal(fs.readFileSync(world.options.profile, "utf8"), before);
  world.deps.accept = accept;
  assert.equal((await world.run(JAN(1))).kind, "monthly"); // and the month was still owed
});

test("one run at a time; a lock without a sign of life for six hours is taken over", async () => {
  const world = makeWorld();
  const file = `${world.options.state}.lock`;
  const lock = takeLock(file);
  await assert.rejects(world.run(DEC(1)), /another run is active/);
  const old = new Date(Date.now() - 7 * 3_600_000);
  fs.utimesSync(file, old, old);
  const taken = takeLock(file);
  assert.throws(() => lock.touch(), /taken over/);
  lock.release(); // not its lock any more
  assert.ok(fs.existsSync(file));
  taken.touch();
  taken.release();
  assert.ok(!fs.existsSync(file));
  assert.equal((await world.run(DEC(1))).ok, true);
  assert.ok(!fs.existsSync(file));
});

test("report and tables carry no key and no markup from outside", async () => {
  const evil = "groq/<img/src=x>|[a](https://evil.test)`\u202e";
  assert.doesNotMatch(safeText(evil), /[<>|[\]`\u202e]|:\/\//);
  assert.equal(safeText("a\nb".repeat(100)).length, 80);
  const world = makeWorld([...BASE, "groq/<b>x</b>|y"]);
  const run = await world.run(DEC(1));
  const table = showPlaces(world.profile(), world.deps.levels);
  for (const text of [run.report, table, fs.readFileSync(world.options.state, "utf8")])
    assert.ok(!text.includes("secret-key"));
  assert.doesNotMatch(run.report + table, /<b>|x<|\|y/);
  assert.match(table, /## complex[\s\S]*\| 1 \| claude\/claude-sonnet-5-5 \|/);
  assert.match(table, /on fewer than two of the five rankings/);
  assert.equal(loadState(world.options.state).lost, false);
});

test("a second run on the same day keeps the first one's news in the report", async () => {
  const world = makeWorld(MANY);
  await world.run(DEC(1));
  world.remove("groq/qwen/qwen3-32b");
  await world.run(DEC(2));
  await world.run(DEC(2, "12:05"));
  const text = fs.readFileSync(world.options.report, "utf8");
  assert.match(text, /Models gone: none[\s\S]*Models gone: groq\/qwen\/qwen3-32b/);
  await world.run(DEC(3));
  assert.doesNotMatch(fs.readFileSync(world.options.report, "utf8"), /gone: groq/);
});

// ─── The challenger's attacks ───────────────────────────

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
const tiersOf = (world: any) =>
  Object.fromEntries(
    Object.entries<any>(world.profile().models).map(([id, { tiers }]) => [id, tiers])
  );

test("near names stay apart: a false match is worse than none", () => {
  const apart = `gpt-5.6|gpt-5.6-mini|gpt-5.6-sol|gpt-5.6-sol-pro, qwen4|qwen4-max|qwen4-35b|qwen4-35b-a3b,
    qwen3-max|qwen3|qwen3-32b, grok-4.20|grok-4.2|grok-4|grok-4-fast, mistral-medium|mistral|mistral-small,
    claude-opus-4|claude-opus-4.6|claude-opus-4.6-fast|claude-opus-4.7, magistral-medium|magistral,
    llama-3.1-8b|llama-3.1-70b|llama-3.3-70b, gpt-5.1-codex|gpt-5.1-codex-max|gpt-5.1-codex-mini,
    kimi-k2|kimi-k2-thinking|kimi-k2.6, phi-4|phi-4-reasoning|phi-4-mini, o1|o1-preview|o1-mini,
    nemotron-3-ultra|nemotron-3-ultra-nano|nemotron-3-super, gpt-6|gpt-6-ultra,
    qwen3-next-80b-a3b-instruct|qwen3-next-80b-a3b-thinking,
    gpt-5.6-luna|gpt-5.6-luna-none|gpt-5.6-luna-mini`;
  for (const group of apart.split(",")) {
    const ids = group.trim().split("|");
    const keys = ids.map((id) => gatewayKey(`groq/${id}`, NAMES));
    assert.equal(new Set(keys).size, ids.length, `${ids} -> ${keys}`);
  }
  const plain = modelKey("grok-4.20-0309-non-reasoning", NAMES);
  for (const name of ["Grok 4.20 (Non-Reasoning)", "Grok 4.20 (No Thinking)", "grok-4.20-none"])
    assert.equal(modelKey(name, NAMES), plain, name);
  const same = `qwen3.7-max|Qwen3.7-Max|qwen3.7-max-thinking, qwen3.8-max|Qwen3.8 Max (0902)|Qwen3.8-Max-0902,
    claude-opus-4-20250514|Claude Opus 4|claude-opus-4-thinking,
    nvidia/nemotron-3-ultra-550b-a55b|Nemotron 3 Ultra, mistral-medium-3.5|Mistral Medium 3.5`;
  for (const group of same.split(","))
    assert.equal(
      new Set(
        group
          .trim()
          .split("|")
          .map((id) => gatewayKey(id, NAMES))
      ).size,
      1,
      group
    );
});

test("a refused call costs nothing; one cut off after work is booked at its worst case", async () => {
  for (const status of [401, 402, 403, 404, 429, 503, 529, 0]) {
    const world = makeWorld();
    world.reply = () => ({ status, cost: null });
    await world.run(DEC(1));
    assert.ok(world.asked.length > 0);
    assert.equal(world.book().spent, 0, String(status));
  }
  for (const status of [500, 502, -1]) {
    const world = makeWorld([BASE[0]]);
    world.reply = () => ({ status, cost: null });
    await world.run(DEC(1));
    near(world.book().spent, world.asked.length * 0.25);
  }
  // A refusal says nothing about the price: the next answer is reserved in full.
  const world = makeWorld([BASE[0]]);
  let calls = 0;
  world.reply = () => (++calls === 1 ? { status: 429, cost: null } : { status: 500, cost: null });
  await world.run(DEC(1));
  near(world.book().spent, (world.asked.length - 1) * 0.25);
});

test("the monthly round leaves $2; only models that came later in the month may use them", async () => {
  const world = makeWorld();
  await world.run(DEC(1));
  world.reply = () => ({ cost: "0.3000000000", tokens: 4000 });
  await world.run(JAN(1));
  assert.ok(world.book().spent <= 18 && world.book().spent > 16, String(world.book().spent));
  await world.run(JAN(2));
  assert.equal(world.asked.length, 0);
  world.reply = () => ({ cost: "0.0100000000" });
  world.add("groq/late-one");
  await world.run(JAN(3));
  assert.deepEqual([...new Set(world.asked)], ["groq/late-one"]);
  assert.equal(allCells(world.profile().models["groq/late-one"]), "complex,medium,simple");
  assert.ok(world.book().spent <= 20);
});

test("a dear new model does not keep a cheap one from the last money of the month", async () => {
  const world = makeWorld();
  await world.run(DEC(1));
  world.editState((state) => (state.ledger.months["2026-12"].spent = 18));
  world.add("groq/a-dear");
  world.add("groq/b-cheap");
  world.reply = (model) => ({ cost: model.endsWith("dear") ? "0.9000000000" : "0.0010000000" });
  const run = await world.run(DEC(2));
  assert.equal(allCells(world.profile().models["groq/b-cheap"]), "complex,medium,simple");
  assert.ok(world.book().spent <= 20, String(world.book().spent));
  assert.match(run.report, /Skipped for money: groq\/a-dear/);
});

test("cost 0 is what the gateway says for a price it does not know: only named free providers are free", async () => {
  const world = makeWorld([BASE[0], BASE[2]]);
  world.options.free.add("groq");
  world.reply = () => ({ cost: "0.0000000000", tokens: 8192 });
  await world.run(DEC(1));
  near(world.book().spent, 33 * 0.25);
});

test("a clock that went back does not open the money of an earlier month again", async () => {
  const world = makeWorld();
  world.reply = () => ({ cost: "0.1800000000", tokens: 8000 });
  await world.run(JAN(1));
  assert.ok(world.book().spent > 15);
  world.add("groq/late-one");
  await world.run(DEC(20));
  assert.equal(world.asked.length, 0);
});

test("deleting the state after a run of this month never opens the book again", async () => {
  const world = makeWorld();
  await world.run(DEC(1));
  // The ranking of the new month failed, but the tests of new models were paid from January.
  Object.keys(SITES).forEach((source) => world.down.add(source));
  await world.run(JAN(1));
  assert.ok(world.book().spent > 0);
  assert.equal(world.profile().rankings.month, "2026-12");
  fs.rmSync(world.options.state);
  world.down.clear();
  const run = await world.run(JAN(2));
  assert.equal(world.asked.length, 0);
  assert.match(run.report, /money book of this month was lost/);
});

test("a provider without credit: result and place stay, the report names it, it is asked again daily", async () => {
  const world = makeWorld();
  await world.run(DEC(1));
  const before = tiersOf(world);
  world.reply = (model) => (model.startsWith("groq") ? { status: 402, cost: null } : {});
  const run = await world.run(JAN(1));
  assert.deepEqual(tiersOf(world)["groq/openai/gpt-oss-120b"], before["groq/openai/gpt-oss-120b"]);
  assert.match(run.report, /groq\/openai\/gpt-oss-120b \(no credit/);
  for (let day = 2; day <= 6; day++) {
    await world.run(JAN(day));
    assert.equal(world.asked.length, 1);
  }
  world.reply = () => ({});
  await world.run(JAN(7));
  assert.equal(world.asked.length, 33);
});

test("a gateway whose upstreams all fail for a day costs little and ruins no result", async () => {
  const world = makeWorld(MANY);
  await world.run(DEC(1));
  const before = tiersOf(world);
  for (const status of [500, -1]) {
    world.reply = () => ({ status, cost: null });
    const run = await world.run(JAN(status === 500 ? 1 : 2));
    assert.deepEqual(tiersOf(world), before);
    assert.ok(world.asked.length <= 9, String(world.asked.length));
    assert.match(run.report, /gateway/);
  }
  // It breaks in the middle: what was measured before stays, the rest keeps its earlier result.
  let calls = 0;
  world.reply = () => (++calls > 40 ? { status: 500, cost: null } : {});
  await world.run(JAN(3));
  for (const tiers of Object.values<any>(tiersOf(world)))
    for (const cell of Object.values<any>(tiers)) assert.ok(cell.ok >= 7, JSON.stringify(cell));
});

test("a model missing from the list keeps its place and result for 35 days; the report says gone once", async () => {
  const world = makeWorld(MANY);
  await world.run(DEC(1));
  const before = world.profile().models["groq/qwen/qwen3-32b"];
  world.remove("groq/qwen/qwen3-32b");
  assert.match((await world.run(DEC(2))).report, /Models gone: groq\/qwen\/qwen3-32b/);
  assert.match((await world.run(DEC(3))).report, /Models gone: none/);
  assert.deepEqual(world.profile().models["groq/qwen/qwen3-32b"], before);
  await world.run(JAN(1));
  assert.deepEqual(world.profile().models["groq/qwen/qwen3-32b"].tiers, before.tiers);
  assert.ok(!world.asked.includes("groq/qwen/qwen3-32b"));
});

test("a daily run moves nobody, also when a ranking that failed on the first is back", async () => {
  const world = makeWorld();
  await world.run("2026-11-01T12:00:00Z");
  world.down.add("lmarena");
  await world.run(DEC(1));
  const before = publicOf(world.profile());
  world.down.clear();
  world.arena = [...ARENA].map(([name, rating], i) => [name, rating + (i % 7) * 9]);
  for (const day of [2, 3]) {
    await world.run(DEC(day));
    assert.deepEqual(publicOf(world.profile()), before);
  }
});

test("a ranking that failed at the start of the monthly run is read once more at its end", async () => {
  const world = makeWorld();
  world.down.add("lmarena");
  world.reply = () => {
    world.down.clear();
    return {};
  };
  const run = await world.run(DEC(1));
  const { sources } = world.profile().rankings;
  assert.equal(sources.lmarena?.kept, false);
  assert.equal(world.profile().models["claude/claude-sonnet-5-5"].public.rankings, 5);
  assert.doesNotMatch(run.report, /Today: HTTP 500/);
});

test("a ranking turned upside down or without any order is not taken over", async () => {
  const world = makeWorld();
  const load = () => fetchRankings(Object.keys(SITES), world.deps);
  const good = acceptRankings(await load(), {});
  assert.deepEqual(good.problems, {});
  const { arena, epoch } = world;
  for (const change of [(rating: number) => 3000 - rating, () => 1]) {
    world.arena = arena.map(([name, rating]) => [name, change(rating)]);
    assert.match(acceptRankings(await load(), {}).problems.lmarena ?? "", /order/);
  }
  world.arena = arena;
  world.epoch = epoch.replace(/,([\d.]+)/g, (_, eci) => `,${200 - Number(eci)}`);
  const bad = acceptRankings(await load(), good.copies);
  assert.match(bad.problems.epoch ?? "", /order/);
  assert.deepEqual(bad.copies.epoch, good.copies.epoch);
});

test("LMArena pages: a list that is too long or repeats its first page is not half a list", async () => {
  const world = makeWorld();
  const { fetchImpl } = world.deps;
  const load = async () => (await fetchRankings(["lmarena"], world.deps)).lmarena;
  world.arena = Array.from({ length: 2100 }, (_, i) => [`model-${i}`, 1000 + i]);
  assert.match((await load()).error ?? "", /incomplete/);
  world.arena = Array.from({ length: 400 }, (_, i) => [`model-${i}`, 1000 + i]);
  world.deps.fetchImpl = (url: string, init: any) =>
    fetchImpl(url.replace(/offset=\d+/, "offset=0"), init);
  assert.match((await load()).error ?? "", /incomplete/);
});

test("odd ids that become one after a second clean-up do not stop every later run", async () => {
  const world = makeWorld([...BASE, "groq/x@1@2", "groq/x@3", "groq/y__tier_a[1m]", "groq/y"]);
  assert.equal((await world.run(DEC(1))).ok, true);
  assert.ok("groq/y" in world.profile().models);
});

test("a corrected name reaches a model that is still waiting", async () => {
  const world = makeWorld();
  await world.run(DEC(1));
  world.add("groq/qwen/qwen3-32b");
  await world.run(DEC(2));
  world.editState((state) => (state.models["groq/qwen/qwen3-32b"].key = "from-an-older-name-file"));
  await world.run(DEC(3));
  assert.equal(world.profile().models["groq/qwen/qwen3-32b"].public?.key, "qwen3-32b");
});

test("a crash right after the first file of the month was written does not lose the money book", async () => {
  const world = makeWorld();
  const { accept } = world.deps;
  world.deps.accept = (text: string) => {
    accept(text);
    if (text === "null") return;
    fs.writeFileSync(world.options.profile, text);
    throw new Error("power cut");
  };
  await assert.rejects(world.run(DEC(1)), /power cut/);
  world.deps.accept = accept;
  await world.run(DEC(1, "12:05"));
  assert.equal(world.asked.length, 99);
});

test("a run that crosses midnight of the month's end pays from both books and repeats nothing", async () => {
  const world = makeWorld();
  await world.run(DEC(1));
  const { fetchImpl } = world.deps;
  world.add("groq/late-one");
  world.reply = () => ({ cost: "0.0100000000" });
  world.deps.fetchImpl = (url: string, init: any) => {
    if (url.endsWith("/completions")) world.clock = new Date(world.clock.getTime() + 60_000);
    return fetchImpl(url, init);
  };
  const run = await world.run("2027-01-01T04:45:00Z"); // 11:45 PM in New York, 33 calls of a minute
  assert.match(run.report, /Tested now: groq\/late-one/);
  const { months } = world.state().ledger;
  near(months["2026-12"].spent + months["2027-01"].spent, 99 * 0.001 + 0.33);
  assert.ok(months["2027-01"].spent > 0.1);
  world.reply = () => ({});
  await world.run(JAN(1));
  assert.ok(!world.asked.includes("groq/late-one"));
});
