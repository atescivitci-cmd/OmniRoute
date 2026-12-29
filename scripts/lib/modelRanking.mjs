/**
 * Pure logic of scripts/model-ranking.mjs: names, reading the five public rankings, putting them on
 * one scale, comparing model lists, the money book and the New York calendar. No files, no network,
 * no clock of its own. Nothing here favours or names a provider; name spellings are data
 * (scripts/lib/model-ranking-names.json).
 *
 * One scale: every list is linked to Epoch's by the models both list (equipercentile linking: the
 * n-th best of the shared models on one list means the n-th best on the other), then read as the
 * percentage of Epoch's models it beats. The public score is the plain average over the rankings
 * that list the model, so a missing ranking neither helps nor hurts.
 */

/** Each ranking counts once. One with two lists (another scale each) is the average of its lists. */
export const SOURCES = {
  epoch: ["epoch"],
  lmarena: ["lmarena"],
  livebench: ["livebench_2", "livebench_1"],
  terminal_bench: ["terminal_bench"],
  forecastbench: ["forecastbench_plain", "forecastbench_search"],
};
export const LISTS = Object.values(SOURCES).flat();
/** Fewer rows than this is not the list we know, whatever was stored before. */
export const MIN_ROWS = {
  epoch: 150,
  lmarena: 100,
  livebench_2: 15,
  livebench_1: 30,
  terminal_bench: 25,
  forecastbench_plain: 40,
  forecastbench_search: 15,
};
/** A new copy must still hold this share of the rows and models of the last good one. */
export const MIN_KEPT_SHARE = 0.6;
export const MIN_SHARED = 8;
/** A model needs this many rankings to have a place; a new one is looked up daily until then. */
export const MIN_RANKINGS = 2;
/** Share of model pairs that two rankings must put in the same order (real ones: 0.6 to 0.9). */
export const MIN_SAME_ORDER = 0.5;
export const REMEMBER_GONE_DAYS = 35;
/** Hard ceiling in USD per New York calendar month. Options can only lower it. */
export const MAX_CAP_USD = 20;
/** Share of the cap ($2 of $20) that the monthly round leaves for models that come later. */
export const KEPT_SHARE = 0.1;

const DAY_MS = 86_400_000;

// ─── Calendar ───────────────────────────────────────────

/** Wall clock in New York: { month: "2026-12", day: "2026-12-29", time: "06:00" }. */
export function wallClock(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(date)
      .map(({ type, value }) => [type, value])
  );
  const month = `${parts.year}-${parts.month}`;
  return { month, day: `${month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

export const daysBetween = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);

/**
 * Should a scheduled start do anything? Not before the set time, and not again on a day that already
 * had a good run. An hourly trigger therefore catches up a run the machine slept through.
 */
export function isDue(now, at, lastSuccess) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw new Error("--at must be HH:MM");
  const clock = wallClock(now);
  if (clock.time < at) return false;
  return !lastSuccess || wallClock(new Date(lastSuccess)).day !== clock.day;
}

// ─── Names ──────────────────────────────────────────────

/** A model's key from any spelling. A model run without its thinking is another model: "~nr". */
export function modelKey(name, names) {
  const settings = new RegExp(`-(?:${names.settings.join("|")})$`);
  const text = String(name).slice(0, 200).toLowerCase().trim();
  // Also when it stands in brackets, which are dropped below.
  const plain = /(?:non|no)-?(?:reasoning|think)|-none(?:-|\)|$)/.test(
    text.replace(/[ _.]+/g, "-")
  );
  let key = text
    .split("/")
    .at(-1)
    .replace(/^nvidia-/, "")
    .replace(/\([^)]*\)/g, "")
    .trim()
    .replace(/[ _.]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .replace(/-(?:20\d\d-\d\d-\d\d|20\d{6})/g, "");
  for (const [from, to] of names.whole) key = key.replace(new RegExp(from), to);
  key = key.replace(/-web-x-search|-web-search|-code-execution|-non-reasoning/g, "");
  for (let before = ""; before !== key;) {
    before = key;
    key = key
      .replace(settings, "")
      .replace(/-(?:standard|adaptive-thinking|thinking|64k|128k|32k)(?=-|$)/g, "");
  }
  key = key.replaceAll("=", "-");
  for (const [from, to] of names.replace) key = key.replace(new RegExp(from, "g"), to);
  key = Object.hasOwn(names.aliases, key) ? names.aliases[key] : key;
  return plain ? `${key}~nr` : key;
}

/** The key of one of the gateway's ids, whose last part can name sizes the rankings leave out. */
export function gatewayKey(id, names) {
  const key = modelKey(id, names);
  return Object.hasOwn(names.gateway_aliases, key) ? names.gateway_aliases[key] : key;
}

/** Best listed row per model: every ranking lists some models once per effort. */
export function bestScores(rows, names) {
  const best = new Map();
  for (const [name, score] of rows) {
    const key = modelKey(name, names);
    if (key && !(best.get(key) >= score)) best.set(key, score);
  }
  return best;
}

// ─── Reading the rankings ───────────────────────────────

/** Small CSV reader: quotes, commas and line breaks inside quotes. Returns objects by header. */
export function parseCsv(text) {
  const lines = [[]];
  const pattern = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/gy;
  for (let match; (match = pattern.exec(text));) {
    lines.at(-1).push(match[1] === undefined ? match[2] : match[1].replaceAll('""', '"'));
    if (match[3] === "" || pattern.lastIndex >= text.length) break;
    if (match[3] !== ",") lines.push([]);
  }
  const [header, ...body] = lines;
  return body
    .filter((cells) => cells.length === header.length)
    .map((cells) => Object.fromEntries(header.map((column, i) => [column.trim(), cells[i]])));
}

const number = (value) => {
  const parsed = typeof value === "string" && value.trim() === "" ? NaN : Number(value ?? NaN);
  return Number.isFinite(parsed) ? parsed : null;
};
const rowsOf = (records, name, score) =>
  records.flatMap((record) => {
    const [label, value] = [name(record), number(score(record))];
    return typeof label === "string" && label.trim() && value !== null
      ? [[label.trim().slice(0, 200), value]]
      : [];
  });

export const parseEpoch = (csv) =>
  rowsOf(
    parseCsv(csv),
    (row) => row.Model,
    (row) => row.eci
  );

/**
 * LiveBench publishes no overall column: it is the weighted average of the categories, and a
 * category is the average of its tasks (categories.json). A model with a missing task has none.
 */
export function parseLiveBench(csv, categories) {
  const weights = categories?._overall_weights ?? {};
  const groups = Object.entries(categories ?? {}).filter(([label]) => label !== "_overall_weights");
  if (!groups.length || groups.some(([, tasks]) => !Array.isArray(tasks) || !tasks.length))
    throw new Error("the categories are not lists of tasks");
  return rowsOf(
    parseCsv(csv),
    (row) => row.model,
    (row) => {
      let sum = 0;
      let total = 0;
      for (const [label, tasks] of groups) {
        const values = tasks.map((task) => number(row[task]));
        if (values.includes(null)) return null;
        const weight = number(weights[label]) ?? 1;
        sum += (weight * values.reduce((a, b) => a + b, 0)) / values.length;
        total += weight;
      }
      return sum / total;
    }
  );
}

/** Newest release folder, read from the site's own script by pattern only (nothing is executed). */
export function newestLiveBenchRelease(script) {
  const lists = script.match(/\["20\d{6}"(?:,"20\d{6}")*\]/g) ?? [];
  return (
    lists
      .join()
      .match(/20\d{6}/g)
      ?.sort()
      .at(-1) ?? null
  );
}

export function parseTerminalBench(rows, names) {
  const skip = names.not_a_model.terminal_bench;
  const label = (row) => row?.metadata?.model_display?.label;
  return rowsOf(
    rows.filter((row) => {
      const text = String(label(row) ?? "").toLowerCase();
      return text && !skip.some((word) => text.includes(word));
    }),
    label,
    (row) => row.metrics?.accuracy
  );
}

/**
 * ForecastBench: its own runs only, without the prompt variants, people and dummies. Runs with and
 * without web search are two lists: the search helps, and newer models only have runs with it.
 */
export function parseForecastBench(csv) {
  const rows = rowsOf(
    parseCsv(csv).filter((row) => row.Team === "ForecastBench"),
    (row) => row.Model,
    (row) => row.Overall
  ).filter(
    ([name]) =>
      !/scratchpad|news|freeze|superforecaster|forecaster|forecast$|crowd|always|random/i.test(name)
  );
  const searched = ([name]) => name.includes("search");
  return {
    forecastbench_plain: rows.filter((row) => !searched(row)),
    forecastbench_search: rows.filter(searched),
  };
}

/** One page of LMArena's own data set, the "overall" category (compare src/lib/qualityScoreSync.ts). */
export function parseArenaPage(page) {
  if (!Array.isArray(page?.rows) || page.partial === true || !Number.isInteger(page.num_rows_total))
    throw new Error("the page has no complete rows");
  return {
    total: page.num_rows_total,
    rows: page.rows.map((entry) => {
      const row = entry?.row;
      if (typeof row?.model_name !== "string" || row.category !== "overall")
        throw new Error("a row is not an overall row");
      return {
        name: row.model_name.trim(),
        rating: number(row.rating),
        votes: number(row.vote_count) ?? 0,
        date: String(row.leaderboard_publish_date ?? "").slice(0, 10),
      };
    }),
  };
}

/** A name listed twice is an upstream double entry: the one with more votes counts. */
export function arenaRows(entries) {
  const best = new Map();
  for (const row of entries) if (!(best.get(row.name)?.votes >= row.votes)) best.set(row.name, row);
  return rowsOf(
    [...best.values()],
    (row) => row.name,
    (row) => row.rating
  );
}

/** Share of the pairs of shared models that both lists put in the same order. */
export function sameOrder(a, b) {
  const shared = [...a.keys()].filter((key) => b.has(key));
  let same = 0;
  shared.forEach((x, i) => {
    for (const y of shared.slice(i + 1))
      if ((a.get(x) - a.get(y)) * (b.get(x) - b.get(y)) > 0) same += 1;
  });
  return same / ((shared.length * (shared.length - 1)) / 2);
}

/** Why a fresh copy of a list cannot be used, or null. `last` is the last good copy, if any. */
export function listProblem(list, fresh, last, names) {
  const { rows, edition = null } = fresh;
  if (rows.length < MIN_ROWS[list]) return `only ${rows.length} rows`;
  if (!last || (last.edition ?? null) !== edition) return null;
  if (rows.length < MIN_KEPT_SHARE * last.rows.length)
    return `only ${rows.length} rows, the last copy had ${last.rows.length}`;
  const [now, before] = [bestScores(rows, names), bestScores(last.rows, names)];
  const kept = [...before.keys()].filter((key) => now.has(key)).length;
  if (kept < MIN_KEPT_SHARE * before.size) return "most of the known models are not in it";
  return sameOrder(now, before) < MIN_SAME_ORDER ? "its order contradicts the last copy" : null;
}

// ─── One scale ──────────────────────────────────────────

/** The curve from a list's scores to Epoch's scale, or null with too few shared models. */
export function linkCurve(scores, epoch) {
  // A "~nr" entry is one half of a model that Epoch lists once.
  const shared = [...scores.keys()].filter((key) => epoch.has(key) && !key.includes("~"));
  if (shared.length < MIN_SHARED) return null;
  const from = shared.map((key) => scores.get(key)).sort((a, b) => a - b);
  const to = shared.map((key) => epoch.get(key)).sort((a, b) => a - b);
  const ties = new Map();
  from.forEach((score, i) => ties.set(score, [...(ties.get(score) ?? []), to[i]]));
  const average = (values) => values.reduce((a, b) => a + b, 0) / values.length;
  return { x: [...ties.keys()], y: [...ties.values()].map(average) };
}

/** Straight lines between the points, flat outside them. */
const interpolate = ({ x, y }, value) => {
  const i = x.findIndex((point) => value <= point);
  if (i < 0) return y.at(-1);
  if (i === 0) return y[0];
  return y[i - 1] + ((y[i] - y[i - 1]) * (value - x[i - 1])) / (x[i] - x[i - 1]);
};

/** Percentage of Epoch's models that a value on Epoch's scale beats. `ladder` is sorted. */
export function percentBeaten(value, ladder) {
  const i = ladder.findIndex((step) => value <= step);
  if (i < 0) return 100;
  if (i === 0) return 0;
  const share = (value - ladder[i - 1]) / (ladder[i] - ladder[i - 1]);
  return (100 * (i - 1 + share)) / (ladder.length - 1);
}

/**
 * The month's yardstick: Epoch's ladder and one curve per list, plus the edition each belongs to.
 * It is frozen until the next monthly run, so a model added in between is measured with the same
 * ruler and moves nobody else.
 */
export function makeYardstick(copies, names) {
  const epoch = bestScores(copies.epoch.rows, names);
  const links = {};
  for (const list of LISTS) {
    if (!copies[list]) continue;
    const curve =
      list === "epoch" ? "same" : linkCurve(bestScores(copies[list].rows, names), epoch);
    if (curve) links[list] = { curve, edition: copies[list].edition ?? null };
  }
  return { ladder: [...epoch.values()].sort((a, b) => a - b), links };
}

/** { score, rankings } of one model, or null when no ranking lists it. `scoreOf(list)` is raw. */
export function publicScore(yardstick, scoreOf) {
  const average = (values) => values.reduce((a, b) => a + b, 0) / values.length;
  const perSource = [];
  for (const lists of Object.values(SOURCES)) {
    const values = lists.flatMap((list) => {
      const link = yardstick.links[list];
      const raw = link && scoreOf(list);
      if (typeof raw !== "number") return [];
      const onEpoch = link.curve === "same" ? raw : interpolate(link.curve, raw);
      return [percentBeaten(onEpoch, yardstick.ladder)];
    });
    if (values.length) perSource.push(average(values));
  }
  if (!perSource.length) return null;
  return { score: Math.round(average(perSource) * 100) / 100, rankings: perSource.length };
}

// ─── The gateway's model list ───────────────────────────

export const providerOf = (key) => key.slice(0, key.indexOf("/"));

const isChat = (model, names) => {
  if (model.owned_by === "combo") return false;
  if (model.type && model.type !== "chat") return false;
  const endpoints = model.supported_endpoints;
  if (Array.isArray(endpoints) && !endpoints.some((e) => e === "chat" || e === "responses"))
    return false;
  if (Array.isArray(model.output_modalities) && !model.output_modalities.includes("text"))
    return false;
  // Built-in lists carry no type, so a speech or safety model is only known by its name.
  const words = `-${model.id.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-`;
  return !names.not_chat.some((word) => words.includes(`-${word}-`));
};

/**
 * Chat models of the allowed providers from GET /v1/models: Map of canonical id -> id to ask for.
 * The endpoint lists one model under each spelling of its provider; `canonicalId` joins them.
 */
export function readModelList(body, { providers, canonicalId, names }) {
  if (!Array.isArray(body?.data) || body.data.length === 0) throw new Error("the list is empty");
  const models = new Map();
  for (const model of body.data) {
    const id = model?.id;
    if (typeof id !== "string" || id.length > 200 || !/^[^/\s\p{C}]+\/[^\s\p{C}]+$/u.test(id))
      continue;
    const key = canonicalId(id);
    // An id that a second clean-up would change could meet another one in the router's file.
    if (!key || canonicalId(key) !== key || models.has(key)) continue;
    if (providers.has(providerOf(key)) && isChat(model, names)) models.set(key, id);
  }
  if (!models.size) throw new Error("the list has no chat model of the allowed providers");
  return models;
}

/**
 * The levels to test an id for. "-low", "-high" and so on are one model run at several efforts, and
 * the ranker runs one of them per level (tieredSelection.ts, whose two functions are passed in): the
 * others would cost money and never be used at that level.
 */
export function levelsToTest(key, keys, tiers, { effortVariant, pickEffortVariant }) {
  const own = effortVariant(key);
  const efforts = keys.map(effortVariant).filter(({ base }) => base === own.base);
  // An id without an effort word runs at medium, so both spellings of medium are wanted.
  const level = ({ effort }) => effort ?? "medium";
  return tiers.filter((tier) => {
    const chosen =
      efforts[
        pickEffortVariant(
          tier,
          efforts.map(({ effort }) => effort)
        )
      ];
    return level(chosen) === level(own);
  });
}

// ─── Money ──────────────────────────────────────────────

const isAmount = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Is this month's book there, and can it be trusted? */
export function hasMonthBook(ledger, month) {
  const book = ledger?.months?.[month];
  return !!book && isAmount(book.spent) && (!book.open || isAmount(book.open.amount));
}

/** Nobody knows what was spent: the month counts as fully spent (fail closed). */
export const lostBook = () => ({ spent: MAX_CAP_USD, calls: 0, unreported: 0, lost: true });

/**
 * The money book. reserve() books the worst case before a call and refuses when it does not fit;
 * settle() replaces it by the real cost, release() takes it back for a call that was refused. Each
 * is saved at once, so a crash in between leaves the worst case booked (`open`, counted as spent by
 * the next reserve).
 */
export function createBudget({
  ledger,
  cap = MAX_CAP_USD,
  now,
  save,
  maxTokens,
  fallback = 0.25,
  floor = 0.01,
  promptTokens = 8_000,
}) {
  if (!(cap >= 0)) throw new Error("the cap is not an amount");
  const limit = Math.min(cap, MAX_CAP_USD);
  const month = () => wallClock(now()).month;
  const book = () => (ledger.months[month()] ??= { spent: 0, calls: 0, unreported: 0 });
  /** This month's, and that of any later month: then the clock was ahead, and the money is gone. */
  const spent = () =>
    Object.entries(ledger.months).reduce(
      (sum, [id, entry]) => (id >= month() ? sum + entry.spent : sum),
      0
    );
  const costs = (key) => {
    const known = ledger.seen?.[key];
    return known?.month === month() ? known : null;
  };
  /** A call can cost its whole answer budget, whatever the last one did. */
  const worstCase = (key) => {
    const known = costs(key);
    if (!known) return fallback;
    return Math.max(floor, known.max, (known.per_token ?? 0) * (maxTokens + promptTokens));
  };
  /** A crash, or a call that never came back to be settled: it may have cost all of it. */
  const closeOpen = () => {
    for (const entry of Object.values(ledger.months)) {
      if (!entry.open) continue;
      entry.spent += entry.open.amount;
      entry.unreported += 1;
      delete entry.open;
    }
  };
  // A call can cross midnight of the month's end: it is booked where it was reserved.
  const opened = () => Object.entries(ledger.months).find(([, entry]) => entry.open);
  return {
    worstCase,
    /** What an answer of unknown price costs, as dear as the worst case assumes. */
    estimate: (outputTokens) => (outputTokens > 0 ? (fallback * outputTokens) / maxTokens : null),
    /** `kept`: money that this call must leave. */
    reserve(key, kept = 0) {
      closeOpen();
      const current = book();
      const amount = worstCase(key);
      // The first call to a model can be dearer than assumed, so it is not made with the last dollar.
      const room = costs(key) ? amount : Math.max(amount, limit / 20);
      // Written so that an amount that is not a number is refused too.
      if (!(spent() + room + kept <= limit + 1e-9)) return false;
      current.calls += 1;
      current.open = { amount, at: now().toISOString() };
      save();
      return true;
    },
    /** The call was refused before any work. It says nothing about what an answer costs. */
    release() {
      const [, current] = opened();
      delete current.open;
      current.calls -= 1;
      save();
    },
    /** `cost` null: nobody named one, so the worst case stays booked. */
    settle(key, cost, outputTokens) {
      if (!isAmount(cost)) {
        closeOpen();
        return save();
      }
      const [id, current] = opened();
      current.spent += cost;
      delete current.open;
      ledger.seen ??= {};
      const old = ledger.seen[key]?.month === id ? ledger.seen[key] : { max: 0 };
      // cost / output tokens is never below the real price of an output token, so the lowest ratio
      // seen is the tightest one that is still safe.
      const ratio = cost > 0 && outputTokens > 0 ? cost / outputTokens : Infinity;
      const lowest = Math.min(ratio, old.per_token ?? Infinity);
      ledger.seen[key] = {
        month: id,
        max: Math.max(old.max, cost),
        ...(Number.isFinite(lowest) && { per_token: lowest }),
      };
      save();
    },
  };
}

// ─── Places per level ───────────────────────────────────

/**
 * Places of one level: quality (five rankings and our tests, one sixth each) and speed, weighted as
 * the ranker weighs them. Only models that passed our tests of that level and are on at least two
 * rankings have a place; the others are returned with the reason.
 */
export function levelPlaces(profile, tier, { weights, anchors, minShare }) {
  const placed = [];
  const others = [];
  for (const [id, { tiers, public: rating }] of Object.entries(profile.models)) {
    const cell = tiers[tier];
    const share = cell ? cell.passed / cell.n : 0;
    if (!cell) others.push({ id, why: "not tested by us yet" });
    else if (share < minShare - 1e-9)
      others.push({ id, why: `${cell.passed} of ${cell.n} right in our tests` });
    else if (!(rating?.rankings >= MIN_RANKINGS))
      others.push({ id, why: "on fewer than two of the five rankings" });
    else {
      const quality = (5 * rating.score + 100 * share) / 6;
      const { fastMs, slowMs } = anchors[tier];
      const ms = Math.max(cell.p50_ms / (cell.ok / cell.n), fastMs);
      const speed = 100 * Math.max(0, 1 - Math.log(ms / fastMs) / Math.log(slowMs / fastMs));
      const total = weights[tier].quality * quality + weights[tier].speed * speed;
      placed.push({ id, total, quality, speed, rankings: rating.rankings, cell });
    }
  }
  placed.sort((a, b) => b.total - a.total || (a.id < b.id ? -1 : 1));
  return { placed, others };
}

/** A name from outside as harmless text: letters, digits and a few signs, at most 80 of them. */
export const safeText = (value) =>
  String(value)
    .normalize("NFKC")
    .replace(/\p{C}/gu, "")
    .replaceAll("://", ":")
    .replace(/[^\p{L}\p{N} .:/@+,()~_%'"-]/gu, "?")
    .slice(0, 80);
