#!/usr/bin/env node
/**
 * Keeps the quality file of the router (ROUTING_BENCH_PROFILE_FILE) up to date by itself.
 *
 * Quality of a model = plain average of five public rankings and our own tests, one sixth each. Past
 * use never counts. On the first good run of a New York calendar month everything is re-ranked with
 * fresh copies of the five rankings and tested again. Every other day the gateway's model list is
 * compared with the known one: new models are ranked with the month's frozen yardstick and tested, and
 * nobody else moves. Our own tests may cost at most $20 per New York month; the monthly round leaves
 * $2 of it for models that come later.
 *
 *   BENCH_API_KEY=... node --import tsx scripts/model-ranking.mjs run --profile profile.json \
 *       --providers a,b,c [--free b,c] [--state FILE] [--report FILE] [--url http://127.0.0.1:20128] \
 *       [--cap 20] [--at 06:00]
 *
 *   run         monthly or daily, whichever is due
 *   monthly     re-rank everything now (tests of this month are not repeated)
 *   fetch-only  reads the five rankings and says how that went; writes nothing, costs nothing
 *   show        the places per level from the profile, as markdown
 *
 * A run with --cap 0 and scratch files for --profile and --state shows the ranking and costs nothing.
 *
 * --providers: the only providers the ranker picks from.
 * --free: those of them whose answers really cost nothing. The gateway reports cost 0 for them, but also
 * for every model whose price it does not know, so any other cost 0 is booked by its length instead.
 * --at: do nothing before that time (New York) and after today's good run. Start it once an hour: a 6 AM
 * run the machine slept through is caught up by the next start, and never runs twice. launchd example
 * (the key comes from the keychain, not from the plist):
 *   <key>StartInterval</key><integer>3600</integer><key>RunAtLoad</key><true/>
 *   <key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>cd REPO &amp;&amp;
 *   BENCH_API_KEY=$(security find-generic-password -w -s model-ranking) exec node --import tsx
 *   scripts/model-ranking.mjs run --at 06:00 --providers a,b --profile FILE</string></array>
 *
 * Use a key of its own with usageSource "routing-canary" and a spend limit of $20 in the gateway (see
 * bench-profile.mjs, which asks and checks the questions). It is read from the environment only and
 * never printed.
 *
 * What is kept when something fails: a ranking that cannot be read is read once more at the end of the
 * monthly run, else its last good copy stays for the month; a model list that fails changes nothing; a
 * model that is refused, silent or missing from the list keeps its last result and its place for 35
 * days (the router decides by itself what is available) and is named in the report; a profile the
 * router would not accept is never written, and the one before each run stays as FILE.previous. State
 * file: copies of the rankings, the yardstick, the known models with their test results, and the money
 * book. The profile is rebuilt from it at every step.
 *
 * Sources and credits: Epoch AI, Epoch Capabilities Index (CC BY); LMArena leaderboard data set;
 * LiveBench, livebench.ai (CC BY 4.0); Terminal-Bench, tbench.ai; ForecastBench (CC BY-SA 4.0).
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { askOnce, MAX_TOKENS, PACK, PACK_IDS, runBench, TIERS } from "./bench-profile.mjs";
import {
  arenaRows,
  bestScores,
  createBudget,
  daysBetween,
  gatewayKey,
  hasMonthBook,
  isDue,
  KEPT_SHARE,
  levelPlaces,
  levelsToTest,
  linkCurve,
  listProblem,
  LISTS,
  lostBook,
  makeYardstick,
  MAX_CAP_USD,
  MIN_RANKINGS,
  MIN_SAME_ORDER,
  newestLiveBenchRelease,
  parseArenaPage,
  parseEpoch,
  parseForecastBench,
  parseLiveBench,
  parseTerminalBench,
  providerOf,
  publicScore,
  readModelList,
  REMEMBER_GONE_DAYS,
  safeText,
  sameOrder,
  SOURCES,
  wallClock,
} from "./lib/modelRanking.mjs";

const NAMES = JSON.parse(
  fs.readFileSync(new URL("./lib/model-ranking-names.json", import.meta.url), "utf8")
);
const MAX_PROFILE_BYTES = 1024 * 1024;
const MAX_FETCH_BYTES = 5 * 1024 * 1024;
const MAX_REPORT_CHARS = 50_000;
const LOCK_STALE_MS = 6 * 3_600_000;
/** What the profile names as its maker. */
const MAKER = "scripts/model-ranking.mjs";
/** What the tests assume a full answer costs when nobody knows its price, in USD. */
const WORST_CALL = 0.25;
const TIMEOUT_MS = 120_000;
/** Paid starts per month on which a model may stay without a result before it waits for the next one. */
const MAX_TRIES = 3;
/** Calls in a row without any answer after which a model is left alone for this run. */
const MAX_SILENT = 3;
const QUESTIONS = new Set(TIERS.flatMap((tier) => PACK[tier].map(([prompt]) => prompt)));
const ALL = Object.keys(SOURCES);
const TITLES = {
  epoch: "Epoch",
  lmarena: "LMArena",
  livebench: "LiveBench",
  terminal_bench: "Terminal-Bench",
  forecastbench: "ForecastBench",
};

// ─── Reading from the web ───────────────────────────────

async function readCapped(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_FETCH_BYTES) throw new Error("the answer is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Text of one address: up to three tries for a busy or silent server, size and time limited. */
async function getText(url, { fetchImpl, wait, init = {}, tries = 3 }) {
  for (let attempt = 1; ; attempt++) {
    let problem;
    try {
      const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(60_000) });
      if (response.ok) return await readCapped(response);
      problem = `HTTP ${response.status}`;
      if (![408, 429].includes(response.status) && response.status < 500) attempt = tries;
    } catch (error) {
      problem =
        error?.name === "TimeoutError"
          ? "no answer in time"
          : `${error?.message} ${error?.cause?.code ?? ""}`.trim();
    }
    if (attempt >= tries) throw new Error(safeText(problem));
    await wait(attempt * attempt * 2_000);
  }
}

const LIVEBENCH = "https://livebench.ai";
/** The first LiveBench edition is closed: its last release stays at a fixed address. */
const LIVEBENCH_1 = "2026_06_25";
const BOARD = { package: "terminal-bench/terminal-bench", name: "4-1-0" };

/** One reader per ranking: { as_of, lists: { list: { rows, edition? } | { error } } }. */
const READERS = {
  async epoch(text) {
    return {
      lists: { epoch: { rows: parseEpoch(await text("https://epoch.ai/data/eci_scores.csv")) } },
    };
  },

  async lmarena(text) {
    const entries = [];
    let total = 1;
    for (let page = 0; entries.length < total && page < 20; page++) {
      const query = new URLSearchParams({
        dataset: "lmarena-ai/leaderboard-dataset",
        config: "text",
        split: "latest",
        where: `"category"='overall'`,
        offset: String(entries.length),
        length: "100",
      });
      const parsed = parseArenaPage(
        JSON.parse(await text(`https://datasets-server.huggingface.co/filter?${query}`))
      );
      total = parsed.total;
      if (!parsed.rows.length) throw new Error("a page is missing");
      entries.push(...parsed.rows);
    }
    const dates = new Set(entries.map((entry) => entry.date));
    if (dates.size !== 1) throw new Error("the list was replaced while it was read");
    // Names listed twice exist, but a fifth of them means that pages were missing or repeated.
    const names = new Set(entries.map((entry) => entry.name));
    if (entries.length < total || names.size < 0.8 * total)
      throw new Error("the list is incomplete");
    return { as_of: entries[0].date, lists: { lmarena: { rows: arenaRows(entries) } } };
  },

  async livebench(text) {
    const read = async (edition, table, categories) => ({
      edition,
      rows: parseLiveBench(await text(table), JSON.parse(await text(categories))),
    });
    const newest = async () => {
      const script = (await text(`${LIVEBENCH}/`)).match(/\/static\/js\/main\.[0-9a-f]+\.js/)?.[0];
      const release = script && newestLiveBenchRelease(await text(`${LIVEBENCH}${script}`));
      if (!release) throw new Error("no release date found on the site");
      const folder = `${LIVEBENCH}/data/${release}`;
      return read(release, `${folder}/table.csv`, `${folder}/categories.json`);
    };
    const first = `${LIVEBENCH}/v1`;
    // Each edition by itself: when the closed one disappears one day, the new one still counts.
    const settle = (promise) => promise.catch((error) => ({ error: error.message }));
    const second = await settle(newest());
    return {
      as_of: second.edition?.replace(/(\d{4})(\d\d)(\d\d)/, "$1-$2-$3"),
      lists: {
        livebench_2: second,
        livebench_1: await settle(
          read(
            LIVEBENCH_1,
            `${first}/table_${LIVEBENCH_1}.csv`,
            `${first}/categories_${LIVEBENCH_1}.json`
          )
        ),
      },
    };
  },

  /** Public read documented at docs.harborframework.com (Harbor Hub, leaderboards). */
  async terminal_bench(text) {
    const rows = [];
    for (let page = 1, pages = 1; page <= pages && page <= 20; page++) {
      const body = JSON.parse(
        await text("https://api.harborframework.com/functions/v1/leaderboard-read", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...BOARD, page, page_size: 100 }),
        })
      );
      if (!Array.isArray(body?.rows)) throw new Error("the answer has no rows");
      rows.push(...body.rows);
      pages = Number(body.pagination?.total_pages ?? 1);
    }
    const dates = rows.map((row) => String(row?.metadata?.date ?? "")).sort();
    return {
      as_of: dates.at(-1),
      lists: { terminal_bench: { rows: parseTerminalBench(rows, NAMES), edition: BOARD.name } },
    };
  },

  async forecastbench(text) {
    const address =
      "https://raw.githubusercontent.com/forecastingresearch/forecastbench-datasets/main/leaderboards/csv/leaderboard_tournament.csv";
    const lists = parseForecastBench(await text(address));
    return {
      lists: Object.fromEntries(Object.entries(lists).map(([list, rows]) => [list, { rows }])),
    };
  },
};

/** Reads the named rankings one after the other. A ranking that fails is { error }, never a throw. */
export async function fetchRankings(sources, { fetchImpl, wait, now }) {
  const results = {};
  for (const source of sources) {
    try {
      const { as_of, lists } = await READERS[source]((url, init) =>
        getText(url, { fetchImpl, wait, init })
      );
      const fetched_at = now().toISOString();
      const dated = /^\d{4}-\d\d-\d\d$/.test(as_of ?? "") ? as_of : fetched_at.slice(0, 10);
      for (const copy of Object.values(lists)) Object.assign(copy, { as_of: dated, fetched_at });
      results[source] = lists;
    } catch (error) {
      results[source] = { error: safeText(error.message) };
    }
  }
  return results;
}

/**
 * Takes over every list that is good and keeps the last copy of the others.
 * Returns { copies, problems: { source: text } }.
 */
export function acceptRankings(fetched, before) {
  const copies = { ...before };
  const problems = {};
  // Epoch is first in SOURCES: the other lists are checked against the copy that will be used.
  for (const source of ALL.filter((name) => fetched[name])) {
    for (const list of SOURCES[source]) {
      const fresh = fetched[source][list];
      const error = fetched[source].error ?? fresh?.error;
      let problem = error ?? listProblem(list, fresh, before[list], NAMES);
      if (!problem && list !== "epoch" && copies.epoch) {
        const [scores, epoch] = [fresh, copies.epoch].map(({ rows }) => bestScores(rows, NAMES));
        if (!linkCurve(scores, epoch)) problem = "too few models in common with Epoch";
        else if (sameOrder(scores, epoch) < MIN_SAME_ORDER) problem = "its order contradicts Epoch";
      }
      if (problem) problems[source] ??= problem;
      else copies[list] = fresh;
    }
  }
  return { copies, problems };
}

// ─── Files ──────────────────────────────────────────────

/** Replaces a file in one step, and only once its content is on the disk. */
function writeFile(file, text) {
  const temp = path.join(path.dirname(path.resolve(file)), `.${path.basename(file)}.tmp`);
  const handle = fs.openSync(temp, "w");
  try {
    fs.writeFileSync(handle, text);
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  fs.renameSync(temp, file);
}

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);

/** The file's JSON object, null when there is no file, undefined when it cannot be read as one. */
function readJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const value = JSON.parse(text);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** One run at a time. A lock without a sign of life for six hours is left over from a crash. */
export function takeLock(file) {
  const token = randomUUID();
  const create = () => fs.writeFileSync(file, token, { flag: "wx" });
  try {
    create();
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (Math.abs(Date.now() - fs.statSync(file).mtimeMs) < LOCK_STALE_MS)
      throw new Error("another run is active", { cause: error });
    fs.rmSync(file);
    create();
  }
  const held = () => {
    try {
      return fs.readFileSync(file, "utf8") === token;
    } catch {
      return false;
    }
  };
  return {
    /** Shows life; stops this run when another one took over. */
    touch() {
      if (!held()) throw new Error("the lock was taken over by another run");
      fs.utimesSync(file, new Date(), new Date());
    },
    release() {
      if (held()) fs.rmSync(file);
    },
  };
}

// ─── State ──────────────────────────────────────────────

const isState = (value) =>
  value?.version === 1 &&
  ["copies", "models", "ledger"].every((field) => isObject(value[field])) &&
  Object.values(value.models).every((model) => isObject(model) && isObject(model.tiers)) &&
  (value.month === null ||
    (isObject(value.month?.yardstick) && Array.isArray(value.month.failed) && value.copies.epoch));

/** The state file, or an empty state. `lost`: there was one, but it cannot be used. */
export function loadState(file) {
  const found = readJson(file);
  if (isState(found)) return { state: found, lost: false };
  const state = {
    version: 1,
    packs: PACK_IDS,
    month: null,
    copies: {},
    models: {},
    ledger: { months: {}, seen: {} },
    last_success: null,
  };
  return { state, lost: found !== null };
}

/**
 * Opens this month's money book. A book that is missing although work of this month exists, or that
 * cannot be read, means nobody knows what was spent: then nothing more is spent this month.
 */
function openBook({ state, lost, profile, month }) {
  if (hasMonthBook(state.ledger, month)) return;
  state.ledger.months = isObject(state.ledger.months) ? state.ledger.months : {};
  const made = Date.parse(profile?.generated);
  const worked =
    lost ||
    profile === undefined ||
    state.ledger.months[month] !== undefined ||
    state.month?.id === month ||
    // Our own file, unless it is surely from an earlier month.
    (profile?.source === MAKER &&
      !(Number.isFinite(made) && wallClock(new Date(made)).month < month));
  state.ledger.months[month] = worked ? lostBook() : { spent: 0, calls: 0, unreported: 0 };
}

const listedModels = (state) => Object.entries(state.models).filter(([, m]) => !m.gone_since);

/**
 * Applies a fresh model list to the known models. One that is missing is `gone`, but keeps its result
 * and its place in the file for 35 days: lists have hiccups, and the router asks nobody who is away.
 */
function applyList(state, seen, day) {
  const known = listedModels(state).map(([key]) => key);
  const added = [...seen.keys()].filter((key) => !state.models[key]);
  const back = [...seen.keys()].filter((key) => state.models[key]?.gone_since);
  const gone = known.filter((key) => !seen.has(key));
  for (const key of added) state.models[key] = { tiers: {}, ...(state.month && { since: day }) };
  for (const key of back) delete state.models[key].gone_since;
  for (const [key, id] of seen) state.models[key].id = id;
  for (const key of gone) state.models[key].gone_since = day;
  for (const [key, model] of Object.entries(state.models)) {
    if (model.gone_since && daysBetween(model.gone_since, day) > REMEMBER_GONE_DAYS)
      delete state.models[key];
    // Also one that waits: its name may have been added to the names file since.
    else if (model.since || !model.key) model.key = gatewayKey(key, NAMES);
  }
  return { known: known.length, added, back, gone };
}

/** Test results the profile holds and the state does not: made with bench-profile.mjs. */
function adoptResults(state, profile, { canonicalId, accept }) {
  try {
    accept(JSON.stringify(profile ?? null));
  } catch {
    return;
  }
  for (const [id, entry] of Object.entries(profile?.models ?? {})) {
    const model = state.models[canonicalId(id)];
    if (!model) continue;
    for (const tier of TIERS) {
      const cell = entry.tiers?.[tier];
      const samePack = profile.packs?.[tier] === PACK_IDS[tier] && cell?.n === PACK[tier].length;
      if (samePack && Date.parse(cell.at) > (Date.parse(model.tiers[tier]?.at) || 0))
        model.tiers[tier] = cell;
    }
    if (entry.aliases?.length) model.aliases = entry.aliases;
  }
}

/** Raw score of a ranking key on a list: the month's copy, or a row found for a new model since. */
function scoreReader(state) {
  const base = Object.fromEntries(
    LISTS.filter((list) => state.copies[list]).map((list) => [
      list,
      bestScores(state.copies[list].rows, NAMES),
    ])
  );
  return (key) => (list) =>
    base[list]?.get(key) ?? state.month.found.find((row) => row[0] === list && row[1] === key)?.[2];
}

/**
 * New models that are on fewer than two rankings so far. A key that an older model shares is left
 * out: both are the same model, and the older one keeps its monthly place.
 */
function waitingModels(state, scoreOf) {
  const settled = new Set(Object.values(state.models).flatMap((m) => (m.since ? [] : [m.key])));
  return listedModels(state).filter(
    ([, { since, key }]) =>
      since &&
      !settled.has(key) &&
      !(publicScore(state.month.yardstick, scoreOf(key))?.rankings >= MIN_RANKINGS)
  );
}

/** Finds rows for the waiting models in today's copies. Another edition is another scale: skipped. */
function lookUp(state, waiting, fetched, scoreOf) {
  for (const list of LISTS) {
    const link = state.month.yardstick.links[list];
    const copy = Object.values(fetched).find((lists) => lists[list])?.[list];
    if (!link || !copy?.rows || (copy.edition ?? null) !== link.edition) continue;
    const scores = bestScores(copy.rows, NAMES);
    for (const key of new Set(waiting.map(([, model]) => model.key)))
      if (scoreOf(key)(list) === undefined && scores.has(key))
        state.month.found.push([list, key, scores.get(key)]);
  }
}

const sourceSummary = (state) =>
  Object.fromEntries(
    Object.entries(SOURCES).flatMap(([source, lists]) => {
      const copies = lists.flatMap((list) => state.copies[list] ?? []);
      if (!copies.length) return [];
      return [
        [
          source,
          {
            as_of: copies[0].as_of,
            fetched_at: copies[0].fetched_at,
            rows: copies.reduce((sum, { rows }) => sum + rows.length, 0),
            kept: state.month.failed.includes(source),
          },
        ],
      ];
    })
  );

/** The router's file, from the state alone. */
export function buildProfile(state, { now, calls, canonicalId }) {
  const scoreOf = scoreReader(state);
  const known = Object.entries(state.models).sort(([a], [b]) => (a < b ? -1 : 1));
  const models = known.map(([id, model]) => {
    const rating = publicScore(state.month.yardstick, scoreOf(model.key));
    // An alias that became a model of its own is that model.
    const aliases = (model.aliases ?? []).filter((alias) => !state.models[canonicalId(alias)]);
    return [
      id,
      {
        ...(aliases.length && { aliases }),
        tiers: model.tiers,
        ...(rating && {
          public: { ...rating, key: model.key, ...(model.since && { since: model.since }) },
        }),
      },
    ];
  });
  return {
    version: 1,
    packs: PACK_IDS,
    generated: now().toISOString(),
    source: MAKER,
    calls,
    tests: Object.fromEntries(TIERS.map((tier) => [tier, PACK[tier].length])),
    rankings: {
      month: state.month.id,
      generated: state.month.generated,
      sources: sourceSummary(state),
    },
    models: Object.fromEntries(models),
  };
}

// ─── Our own tests ──────────────────────────────────────

const lastTested = ({ tiers }) =>
  Object.values(tiers)
    .map((cell) => cell.at)
    .sort()[0] ?? "";

/**
 * Tests still owed this month: every level the ranker uses an id for and that has no result of this
 * New York month. Models that came during the month first, then never tested ones, then the oldest
 * results. So a stopped run goes on where it stopped, and a repeated one asks nothing twice.
 */
export function testsDue(state, month, cap, tools) {
  const listed = listedModels(state);
  const keys = listed.map(([key]) => key);
  const fresh = (cell) => !!cell && wallClock(new Date(cell.at)).month === month;
  return listed
    .map(([key, model]) => ({
      key,
      model,
      tiers: levelsToTest(key, keys, TIERS, tools).filter((tier) => !fresh(model.tiers[tier])),
    }))
    .filter(
      ({ model, tiers }) =>
        tiers.length > 0 &&
        !(model.tries?.month === month && model.tries.count >= MAX_TRIES) &&
        // Out of money for the monthly round: only later models may still use what is left.
        (model.since || state.tests_stopped !== `${month} ${cap}`)
    )
    .sort((a, b) => {
      const [x, y] = [a, b].map(({ model }) => (model.since ? "0" : "1") + lastTested(model));
      return x < y ? -1 : x > y ? 1 : a.key < b.key ? -1 : 1;
    });
}

const costOf = (headers) => {
  const text = headers.get("x-omniroute-response-cost") ?? "";
  return /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : null;
};

/** Why a call brought no answer, for the report. */
const reasonOf = ({ kind, status }) => {
  if (kind === "substituted") return "another model answered";
  if (status === 402) return "no credit";
  return status ? `HTTP ${status}` : "no answer";
};

/** Asks the questions until everything due is done, the money is out or the gateway is silent. */
async function runTests({ state, due, month, budget, options, deps, onResult }) {
  const { fetchImpl, now, wait, log, canonicalId } = deps;
  const canonical = (provider) => canonicalId(`${provider}/x`)?.split("/")[0] ?? provider;
  const outcome = { tested: [], unreached: [], unpaid: [], stopped: null };
  const kept = KEPT_SHARE * Math.min(options.cap, MAX_CAP_USD);
  const silentAt = {};
  let silentModels = 0;
  for (const { key, model, tiers } of due) {
    const provider = providerOf(key);
    if (outcome.stopped) {
      outcome.unpaid.push(key);
      continue;
    }
    // Two models in a row cost money without a sign of life: the others there would do the same today.
    if (silentAt[provider] >= 2) {
      outcome.unreached.push({ key, why: "its provider is silent" });
      continue;
    }
    const started = now().getTime();
    let away = null; // why this model is not asked on
    let silent = 0;
    let alive = false; // in this level
    let answered = false; // in this run
    let paid = false;
    const ask = async ({ prompt }) => {
      if (away || outcome.stopped) return null;
      // Each level starts with a warm-up, and there the model has to show life again.
      if (!QUESTIONS.has(prompt)) alive = false;
      if (!budget.reserve(key, model.since ? 0 : kept)) {
        if (model.since) away = "money";
        else outcome.stopped = "money";
        return null;
      }
      let cost = null;
      let outputTokens = 0;
      let reached = true;
      const answer = await askOnce({
        url: options.url,
        key: options.key,
        timeoutMs: TIMEOUT_MS,
        canonical,
        model: model.id,
        prompt,
        fetchImpl: async (url, init) => {
          const response = await fetchImpl(url, init).catch((error) => {
            reached = error?.cause?.code !== "ECONNREFUSED";
            throw error;
          });
          cost = costOf(response.headers);
          outputTokens = Number(response.headers.get("x-omniroute-tokens-out")) || 0;
          return response;
        },
      });
      const refused =
        !reached || answer.kind === "no_access" || (answer.kind === "busy" && answer.status);
      if (refused && !cost) budget.release();
      else {
        paid = true;
        if (cost === 0 && !options.free.has(provider)) cost = budget.estimate(outputTokens);
        budget.settle(key, cost, outputTokens);
      }
      if (typeof answer.text === "string") {
        alive = answered = true;
        silent = 0;
        // Running out of time is silence only until the model has shown life; later it is a failed test.
      } else if (answer.kind === "busy" || answer.status || !alive) silent += 1;
      if (["no_access", "substituted"].includes(answer.kind) || silent >= MAX_SILENT)
        away = reasonOf(answer);
      if (!reached && away) outcome.stopped = "gateway";
      return answer;
    };
    const save = (profile) => {
      const cells = profile.models[model.id]?.tiers ?? {};
      if (!Object.keys(cells).length) return;
      Object.assign(model.tiers, cells);
      onResult();
    };
    await runBench([{ id: model.id, tiers, aliases: [] }], { ask, save, now, wait, log });
    // Not by the month: a run can cross midnight of its end.
    const open = tiers.some((tier) => !(Date.parse(model.tiers[tier]?.at) >= started));
    const dead = open && paid && !answered;
    silentModels = dead ? silentModels + 1 : 0;
    silentAt[provider] = dead ? (silentAt[provider] ?? 0) + 1 : 0;
    if (!open) outcome.tested.push(key);
    else if (outcome.stopped || away === "money") outcome.unpaid.push(key);
    else {
      if (paid)
        model.tries = { month, count: 1 + (model.tries?.month === month ? model.tries.count : 0) };
      outcome.unreached.push({ key, why: away ?? "busy" });
    }
    if (silentModels >= 3) outcome.stopped = "gateway";
  }
  if (outcome.stopped === "money") state.tests_stopped = `${month} ${options.cap}`;
  return outcome;
}

// ─── Report ─────────────────────────────────────────────

const nameList = (keys) => (keys.length ? keys.map(safeText).join(", ") : "none");
const dollars = (amount) => `$${amount.toFixed(2)}`;

export function writeReport({
  kind,
  state,
  profile,
  list,
  problems,
  outcome,
  notes,
  clock,
  levels,
  cap,
}) {
  const lines = [`# Model ranking, ${clock.day}, ${kind} run`, ""];
  for (const note of notes) lines.push(`- Attention: ${note}`);
  if (list && !list.known)
    lines.push(`- First run: ${list.added.length} models are known from now on.`);
  lines.push(`- New models: ${nameList(list?.known ? list.added : [])}`);
  lines.push(
    `- Models gone: ${nameList(list?.gone ?? [])}` +
      (list?.gone.length ? `. Result and place are kept for ${REMEMBER_GONE_DAYS} days.` : "")
  );
  if (list?.back.length) lines.push(`- Back again: ${nameList(list.back)}`);
  if (profile) {
    lines.push("", "## Who leads", "");
    for (const tier of TIERS) {
      const { placed } = levelPlaces(profile, tier, levels);
      const here = placed.filter(({ id }) => !state.models[id].gone_since);
      const top = here.slice(0, 3).map((row) => `${safeText(row.id)} (${row.total.toFixed(1)})`);
      lines.push(`- ${tier}: ${top.join(", ") || "nobody has a place yet"}`);
    }
    const waiting = waitingModels(state, scoreReader(state)).map(([key]) => key);
    if (waiting.length)
      lines.push(`- New, on fewer than two rankings so far: ${nameList(waiting)}`);
    lines.push("", `## Rankings of ${state.month.id}`, "");
    for (const source of ALL) {
      const copy = profile.rankings.sources[source];
      const problem = problems[source] ? ` Today: ${safeText(problems[source])}.` : "";
      const used = !copy
        ? "missing, not counted."
        : `${copy.kept ? "old copy kept, " : ""}${copy.rows} rows as of ${copy.as_of}.`;
      lines.push(`- ${TITLES[source]}: ${used}${problem}`);
    }
  }
  lines.push("", "## Our own tests", "");
  const book = state.ledger.months[clock.month];
  if (outcome) {
    lines.push(`- Tested now: ${nameList(outcome.tested)}`);
    if (outcome.unreached.length)
      lines.push(
        `- No result today, an earlier one stays: ` +
          outcome.unreached.map(({ key, why }) => `${safeText(key)} (${why})`).join(", ")
      );
    if (outcome.unpaid.length) {
      const why = outcome.stopped === "gateway" ? "because the gateway is silent" : "for money";
      const kept = outcome.unpaid.map((key) => {
        const at = lastTested(state.models[key]).slice(0, 10);
        return `${safeText(key)} (${at ? `result of ${at} kept` : "no result yet"})`;
      });
      lines.push(`- Skipped ${why}: ${kept.join(", ")}`);
    }
  }
  if (book.lost) lines.push("- The money book of this month was lost, so nothing more is spent.");
  else
    lines.push(
      `- Spent this month: ${dollars(book.spent)} of ${dollars(cap)}, ${book.calls} calls` +
        (book.unreported ? `, ${book.unreported} of them booked at their worst case.` : ".")
    );
  return `${lines.join("\n")}\n`;
}

/** The places per level as markdown tables. */
export function showPlaces(profile, levels) {
  const lines = [];
  for (const tier of TIERS) {
    const { placed, others } = levelPlaces(profile, tier, levels);
    lines.push(`## ${tier}`, "");
    lines.push("| Place | Model | Points | Quality | Speed | Right | Seconds | Rankings |");
    lines.push("|---|---|---|---|---|---|---|---|");
    placed.forEach(({ id, total, quality, speed, cell, rankings }, i) => {
      const seconds = (cell.p50_ms / 1000).toFixed(1);
      const points = [total, quality, speed].map((value) => value.toFixed(1)).join(" | ");
      lines.push(
        `| ${i + 1} | ${safeText(id)} | ${points} | ${cell.passed} of ${cell.n} | ${seconds} | ${rankings} |`
      );
    });
    lines.push("");
    if (others.length)
      lines.push(
        `Without a place: ${others.map(({ id, why }) => `${safeText(id)} (${why})`).join(", ")}`,
        ""
      );
  }
  return lines.join("\n");
}

// ─── The job ────────────────────────────────────────────

const fetchModelList = async ({ url, key, providers }, { fetchImpl, wait, canonicalId }) =>
  readModelList(
    JSON.parse(
      await getText(`${url}/v1/models`, {
        fetchImpl,
        wait,
        init: { headers: { authorization: `Bearer ${key}` } },
      })
    ),
    { providers, canonicalId, names: NAMES }
  );

/**
 * Monthly: fresh copies of the named rankings and a new yardstick for everybody. False when that is not
 * possible today.
 */
async function rankMonth(state, clock, deps, problems, sources) {
  const fetched = await fetchRankings(sources, deps);
  const accepted = acceptRankings(fetched, state.copies);
  for (const source of sources) delete problems[source];
  Object.assign(problems, accepted.problems);
  const failed = Object.keys(accepted.problems);
  if (!accepted.copies.epoch || failed.length === sources.length) return false;
  state.copies = accepted.copies;
  state.month = {
    id: clock.month,
    generated: deps.now().toISOString(),
    failed,
    found: [],
    yardstick: makeYardstick(state.copies, NAMES),
  };
  for (const [key, model] of Object.entries(state.models)) {
    delete model.since;
    model.key = gatewayKey(key, NAMES);
  }
  return true;
}

/** Daily: today's rows for new models that are on too few rankings. Nobody else is touched. */
async function rankNew(state, deps, problems) {
  const scoreOf = scoreReader(state);
  const waiting = waitingModels(state, scoreOf);
  if (!waiting.length) return;
  const fetched = await fetchRankings(ALL, deps);
  for (const [source, { error }] of Object.entries(fetched)) if (error) problems[source] = error;
  lookUp(state, waiting, fetched, scoreOf);
}

/**
 * One run. `options`: profile, state, report (files), url, key, providers and free (Sets), cap, at.
 * `deps`: fetchImpl, now, wait, log, canonicalId, accept, tools, levels.
 * Returns { ran, ok, kind, report }.
 */
export async function runJob(asked, options, deps) {
  const { now } = deps;
  if (options.at) {
    const last = loadState(options.state).state.last_success?.at;
    if (!isDue(now(), options.at, last)) return { ran: false, ok: true };
  }
  const lock = takeLock(`${options.state}.lock`);
  try {
    return await runLocked(asked, options, deps, lock);
  } finally {
    lock.release();
  }
}

async function runLocked(asked, options, deps, lock) {
  const { now, canonicalId, accept, tools, levels } = deps;
  const clock = wallClock(now());
  const notes = [];
  const problems = {};
  const { state, lost } = loadState(options.state);
  const before = readJson(options.profile);
  if (lost) {
    fs.copyFileSync(options.state, `${options.state}.corrupt`);
    notes.push("the state file was unreadable and was started anew.");
  }
  openBook({ state, lost, profile: before, month: clock.month });
  for (const tier of TIERS)
    if (state.packs?.[tier] !== PACK_IDS[tier])
      for (const model of Object.values(state.models)) delete model.tiers[tier];
  state.packs = PACK_IDS;

  const kind = asked === "monthly" || state.month?.id !== clock.month ? "monthly" : "daily";
  const saveState = () => {
    lock.touch();
    writeFile(options.state, `${JSON.stringify(state)}\n`);
  };
  // The money book first: a month that has a profile but no book counts as spent.
  saveState();
  const startCalls = state.ledger.months[clock.month].calls;
  let published = null;
  /** Profile first: a month whose profile could not be written is not done, and is run again. */
  const publish = () => {
    const calls = Math.max(0, (state.ledger.months[clock.month]?.calls ?? 0) - startCalls);
    const profile = buildProfile(state, { now, calls, canonicalId });
    const text = `${JSON.stringify(profile, null, 1)}\n`;
    if (Buffer.byteLength(text) > MAX_PROFILE_BYTES) throw new Error("the profile is over 1 MB");
    accept(text);
    if (!published && before) fs.copyFileSync(options.profile, `${options.profile}.previous`);
    writeFile(options.profile, text);
    saveState();
    published = profile;
  };

  let list = null;
  try {
    const seen = await fetchModelList(options, deps);
    list = applyList(state, seen, clock.day);
    adoptResults(state, before, deps);
    if (list.gone.length > 0.4 * list.known)
      notes.push(`${list.gone.length} of ${list.known} models are missing from the list today.`);
  } catch (error) {
    notes.push(`the model list could not be used (${safeText(error.message)}); nothing changed.`);
  }
  if (!listedModels(state).length) throw new Error(notes.at(-1) ?? "no models are known");

  let monthDone = true;
  if (kind === "daily") await rankNew(state, deps, problems);
  else if (!(monthDone = await rankMonth(state, clock, deps, problems, ALL)))
    notes.push(
      "too few of the five rankings could be read, so the month was not re-ranked. The next start tries again."
    );

  let outcome = null;
  if (state.month) {
    publish();
    if (list) {
      const budget = createBudget({
        ledger: state.ledger,
        cap: options.cap,
        now,
        save: saveState,
        maxTokens: MAX_TOKENS,
        fallback: WORST_CALL,
      });
      const { month } = clock;
      const due = testsDue(state, month, options.cap, tools);
      outcome = await runTests({ state, due, month, budget, options, deps, onResult: publish });
    }
    // Hours later, and still the monthly run: from tomorrow on nobody's number moves any more.
    const { failed } = state.month;
    if (kind === "monthly" && monthDone && failed.length)
      if (await rankMonth(state, clock, deps, problems, failed)) publish();
  }
  const ok = !!list && monthDone;
  if (ok) state.last_success = { at: now().toISOString(), kind };
  saveState();
  const report = writeReport({
    kind,
    state,
    profile: published,
    list,
    problems,
    outcome,
    notes,
    clock,
    levels,
    cap: options.cap,
  });
  // A second run on the same day (a failed one is repeated every hour) must not hide the first news.
  const earlier = fs.existsSync(options.report) ? fs.readFileSync(options.report, "utf8") : "";
  const sameDay = earlier.startsWith(`# Model ranking, ${clock.day}`);
  writeFile(options.report, sameDay ? `${report}\n${earlier}`.slice(0, MAX_REPORT_CHARS) : report);
  return { ran: true, ok, kind, report };
}

// ─── Command line ───────────────────────────────────────

const COMMANDS = ["run", "monthly", "fetch-only", "show"];

export function readOptions(argv, env) {
  const [command, ...rest] = argv;
  if (!COMMANDS.includes(command)) throw new Error(`use one of: ${COMMANDS.join(", ")}`);
  const given = new Map();
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i].startsWith("--") || rest[i + 1] === undefined)
      throw new Error(`"${safeText(rest[i])}" needs a value`);
    given.set(rest[i].slice(2), rest[i + 1]);
  }
  const take = (name, fallback) => {
    const value = given.get(name) ?? fallback;
    given.delete(name);
    return value;
  };
  const names = (name) =>
    take(name, "")
      .split(",")
      .map((provider) => provider.trim())
      .filter(Boolean);
  const profile = take("profile");
  const beside = (name) => path.join(path.dirname(path.resolve(profile ?? ".")), name);
  const options = {
    command,
    profile,
    state: take("state", beside("model-ranking-state.json")),
    report: take("report"),
    url: take("url", "http://127.0.0.1:20128").replace(/\/$/, ""),
    providers: names("providers"),
    free: names("free"),
    cap: Number(take("cap", MAX_CAP_USD)),
    at: take("at"),
    key: env.BENCH_API_KEY,
  };
  if (given.size) throw new Error(`unknown option --${safeText([...given.keys()][0])}`);
  options.report ??= path.join(
    path.dirname(path.resolve(options.state)),
    "model-ranking-report.md"
  );
  if (!(options.cap >= 0 && options.cap <= MAX_CAP_USD))
    throw new Error(`--cap can only lower the $${MAX_CAP_USD}`);
  if (command !== "fetch-only" && !profile) throw new Error("--profile is required");
  if (!["fetch-only", "show"].includes(command)) {
    if (!options.providers.length) throw new Error("--providers is required");
    if (!options.key) throw new Error("BENCH_API_KEY is required");
  }
  return options;
}

async function main() {
  const options = readOptions(process.argv.slice(2), process.env);
  const now = () => new Date();
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  if (options.command === "fetch-only") {
    const copies = loadState(options.state).state.copies;
    const fetched = await fetchRankings(ALL, { fetchImpl: fetch, wait, now });
    const { problems } = acceptRankings(fetched, copies);
    const keys = (rows) => [...bestScores(rows ?? [], NAMES).keys()];
    const epoch = new Set(keys(fetched.epoch.epoch?.rows));
    for (const [source, lists] of Object.entries(SOURCES)) {
      const rows = lists.map((list) => {
        const found = fetched[source][list]?.rows;
        const shared = keys(found).filter((key) => epoch.has(key)).length;
        return `${list} ${found?.length ?? 0} rows, ${shared} models that Epoch lists too`;
      });
      const kept = lists.some((list) => copies[list]) ? "kept" : "failed";
      const verdict = problems[source] ? `${kept} (${safeText(problems[source])})` : "ok";
      console.log(`${source}: ${verdict}; ${rows.join("; ")}`);
    }
    return;
  }
  const bench = await import("../open-sse/services/autoCombo/benchProfile.ts");
  const tiered = await import("../open-sse/services/autoCombo/tieredSelection.ts");
  const levels = {
    weights: tiered.TIER_WEIGHTS,
    anchors: bench.BENCH_SPEED_ANCHORS,
    minShare: bench.BENCH_MIN_PASS_SHARE,
  };
  if (options.command === "show") {
    const profile = readJson(options.profile);
    if (!profile?.models) throw new Error("no profile to show");
    console.log(showPlaces(profile, levels));
    return;
  }
  const canonicalId = (id) =>
    bench.benchKey(id.slice(0, id.indexOf("/")), id.slice(id.indexOf("/") + 1));
  for (const field of ["providers", "free"])
    options[field] = new Set(
      options[field].map((name) => canonicalId(`${name}/x`)?.split("/")[0] ?? name)
    );
  const deps = {
    fetchImpl: fetch,
    now,
    wait,
    log: console.log,
    canonicalId,
    levels,
    tools: tiered,
    accept(text) {
      const parsed = bench.parseBenchProfile(text);
      if (parsed.ok === false)
        throw new Error(`the router would not accept this: ${parsed.reason}`);
    },
  };
  const result = await runJob(options.command, options, deps);
  if (result.report) console.log(result.report);
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(String(error.message).replace(/\p{C}/gu, ""));
    process.exitCode = 1;
  });
