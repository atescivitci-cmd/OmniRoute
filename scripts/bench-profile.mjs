#!/usr/bin/env node
/**
 * Equal-test runner for ROUTING_BENCH_PROFILE (open-sse/services/autoCombo/benchProfile.ts).
 *
 * Asks every listed model the same questions, once each, one call at a time. Tier by tier, model by
 * model: one untimed warm-up ask, then the tier's timed tests back to back, so a model that has to
 * be loaded first (any local one) is timed the way it answers in use. Times the full answer, checks
 * it against a fixed right answer and writes the profile.
 *
 *   BENCH_API_KEY=... node --import tsx scripts/bench-profile.mjs --models models.json --out profile.json
 *       [--url http://127.0.0.1:20128] [--timeout-ms 120000] [--max-calls 3000] [--dry-run]
 *
 * models.json: ["provider/model", {"id": "provider/model-low", "tiers": ["simple"], "aliases": []}, ...]
 * Every id is tested as itself. Another effort or thinking variant is another entry; `tiers` limits an
 * entry to the tiers that run that variant (simple low, medium medium, complex high).
 *
 * Use an API key of its own with a spend cap and usageSource "routing-canary", so the runs are marked
 * as tests in every report. The key is read from the environment only and is never printed.
 *
 * The same for every model: questions, answer budget (MAX_TOKENS, wide enough to think first) and time
 * limit. A wrong, cut-off, empty or late answer, or a server error, is a failed test. Three things say
 * nothing about the model, and leave the tier without a result:
 *   - busy now (429, 503, 529, no connection): asked again, and once more at the end of the run;
 *   - no access (401, 402, 403, 404): a login, a budget or an id to repair;
 *   - another model answered (the gateway's emergency fallback). Turn that fallback off for the run.
 *
 * An existing --out file made with the same questions is extended: a tier measured now replaces the old
 * result, a tier without a new result keeps its old one for up to 14 days. So one new model can be
 * tested alone, and a stopped run loses nothing.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const MAX_TOKENS = 8192;
export const PACK_ID = "2026-12-27";
export const KEEP_MS = 14 * 24 * 3_600_000;
export const TIERS = ["simple", "medium", "complex"];

/** Formatting is not what is tested: markdown, quotes, brackets, notes in parentheses are dropped. */
const clean = (text) =>
  text
    .replace(/\\[()]|\\?(?:f?boxed|fbox|text|textbf|mathbf|mathrm)(?=\{)|[{}<>]/g, " ")
    .replace(/(?<=[\p{L}\p{N}.] ?)\([^()\n]*\)/gu, " ")
    .replace(/[*_`"“”$[\]\\()]/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
/** What follows the last "Answer:", else the last line. A one-line reply is its own answer. */
const final = (text) => {
  const plain = clean(text);
  const marked = [...plain.matchAll(/answer ?[:：]/gi)].at(-1);
  const rest = marked ? plain.slice(marked.index + marked[0].length).trim() : plain;
  const lines = rest.split("\n").map((line) => line.trim());
  return (marked ? lines[0] : (lines.at(-1) ?? ""))
    .toLowerCase()
    .replace(/[.!\s]+$/, "")
    .replace(/^(?:the )?(?:final |correct )?answer is:? /, "");
};
const has = (text, w) =>
  new RegExp(`(?:^|[^\\p{L}\\p{N}])${w}(?:$|[^\\p{L}\\p{N}])`, "u").test(text);
/** Names one accepted word and none of the rejected ones; "x or y" and "not x" name nothing. */
const word =
  (accepted, ...rejected) =>
  (text) => {
    const answer = final(text);
    return (
      answer.split(" ").length <= 12 &&
      has(answer, accepted) &&
      !["or", "not", ...rejected].some((w) => has(answer, w))
    );
  };
const yesNo = (accepted) => (text) =>
  new RegExp(`^${accepted}(?:$|[^\\p{L}])`, "u").test(final(text));
/** The first number after the last "=" or "is"; two alternatives name nothing. */
const number = (value) => (text) => {
  const answer = final(text).replace(/(\d),(?=\d{3})/g, "$1");
  const found = answer
    .split(/=|\bis\b|\bequals\b/)
    .filter((part) => /\d/.test(part))
    .at(-1)
    ?.match(/-?\d+(?:\.\d+)?/);
  return (
    !!found &&
    !/\d\S*\s*(?:\bor\b|\bto\b|–)\s*\d/.test(answer) &&
    Math.abs(Number(found[0]) - value) < 0.006
  );
};
const list =
  (...items) =>
  (text) =>
    final(text)
      .split(/\s*(?:,|;|\band\b)\s*/)
      .filter(Boolean)
      .join("|") === items.join("|");

const EXPLAIN =
  "\nExplain your reasoning in about 150 words, then end with one last line: Answer: <your answer>";
const REASON =
  "\nWork through it step by step in 300 words or more, then end with one last line: Answer: <your answer>";
const LOG = Array.from(
  { length: 120 },
  (_, i) =>
    `2026-03-01T10:${String(i % 60).padStart(2, "0")}:00Z node-${(i * 7) % 11} ${i === 78 ? "ERROR disk full" : "INFO ok"} seq=${1000 + i}`
).join("\n");

/** Fixed questions, one right answer each. Changing them starts a new, incomparable profile. */
export const PACK = {
  simple: [
    ["What is the capital of Australia? One word.", word("canberra")],
    ["What is 17 plus 26? Number only.", number(43)],
    ["Which day comes two days after Thursday? One word.", word("saturday")],
    ["How do you say 'thank you' in Spanish? Only the translation.", word("gracias")],
    ["How many minutes are in three hours? Number only.", number(180)],
    ["Which metal has the chemical symbol Au? One word.", word("gold")],
    ["Is 91 a prime number? Answer yes or no.", yesNo("no")],
    ["Which planet is closest to the sun? One word.", word("mercury")],
    ["What is the past tense of the verb 'go'? One word.", word("went")],
    ["Convert 2.5 kilometres to metres. Number only.", number(2500)],
  ],
  medium: [
    ["A train leaves at 14:35 and arrives at 17:10. How many minutes is the trip?", number(155)],
    [
      "A $240 jacket is discounted 15%, then 8% tax is added. What is the final price in dollars?",
      number(220.32),
    ],
    [
      "Sort these by number of letters, shortest first, comma separated: banana, fig, blackberry, kiwi.",
      list("fig", "kiwi", "banana", "blackberry"),
    ],
    ["What does this Python code print? print(sum(x*x for x in range(5) if x % 2))", number(10)],
    [
      "In a race with four runners, Ana beat Ben, Cem finished after Ben, and Dee finished before Ana. Who was third? Answer with the name.",
      word("ben", "ana", "cem", "dee"),
    ],
    [
      "List all prime numbers between 20 and 40, ascending, comma separated.",
      list("23", "29", "31", "37"),
    ],
    ["A shop sells pens at 3 for $2. How many pens can you buy with $14?", number(21)],
    ["Today is Wednesday. What day of the week is it 100 days from now?", word("friday")],
    [
      "All bloops are razzies and no razzies are lazzies. Can a bloop be a lazzy? Answer yes or no.",
      yesNo("no"),
    ],
    [`Which seq number has the line that reports an error in this log?\n${LOG}`, number(1078)],
  ].map(([question, check]) => [question + EXPLAIN, check]),
  complex: [
    [
      "Five people A to E sit in a row of seats 1 to 5. D sits in seat 5. B sits in the seat directly before C. E sits in the seat directly before A. A does not sit next to D. Who sits in seat 1? Answer with the letter.",
      word("e"),
    ],
    [
      "How many positive integers up to 1000 are divisible by 3 or by 5 but not by 15?",
      number(401),
    ],
    [
      "Pipe A fills a tank in 6 hours, pipe B fills it in 4 hours, and pipe C drains it in 12 hours. With all three open and the tank empty, how many hours until it is full?",
      number(3),
    ],
    [
      "def f(a):\n  best = cur = 1\n  for i in range(1, len(a)):\n    if a[i] == a[i-1]:\n      cur += 1\n    else:\n      best = max(best, cur)\n      cur = 1\n  return best\nThis should return the length of the longest run of equal items but has a bug. What does it return for [2, 2, 1, 1, 1]?",
      number(2),
    ],
    [
      "In how many ways can 8 identical balls be put into 3 different boxes with at least one ball in each box?",
      number(21),
    ],
    [
      "With coins worth 1, 7 and 10, what is the smallest number of coins that adds up to exactly 14?",
      number(2),
    ],
    [
      "Task A takes 3 days. B (2 days) and C (4 days) can start once A is done. D (2 days) can start once B and C are both done. E takes 5 days and depends on nothing. Tasks may run side by side. What is the smallest number of days to finish everything?",
      number(9),
    ],
    [
      "Two ordinary dice are rolled. Of the 36 ordered outcomes, how many have a product that is divisible by 6?",
      number(15),
    ],
    [
      "Each of three people either always lies or always tells the truth. Ana says: Ben lies. Ben says: Cem lies. Cem says: Ana and Ben both lie. Who tells the truth? Answer with the name.",
      word("ben", "ana", "cem"),
    ],
    ["f(0) = 0, f(1) = 1 and f(n) = f(n-1) + 2 * f(n-2) for larger n. What is f(7)?", number(43)],
  ].map(([question, check]) => [question + REASON, check]),
};
const WARM_UP = "Reply with the word ready.";

export function normalizeModels(raw) {
  if (!Array.isArray(raw) || raw.length === 0)
    throw new Error("models file must be a non-empty list");
  const seen = new Set();
  return raw.map((entry) => {
    const spec = typeof entry === "string" ? { id: entry } : entry;
    if (typeof spec?.id !== "string" || !/^[^/\s]+\/\S+$/.test(spec.id))
      throw new Error(`not a provider/model id: ${JSON.stringify(entry)}`);
    const tiers = spec.tiers ?? TIERS;
    if (!Array.isArray(tiers) || !tiers.length || tiers.some((tier) => !TIERS.includes(tier)))
      throw new Error(`unknown tier for ${spec.id}`);
    if (seen.has(spec.id.toLowerCase())) throw new Error(`${spec.id} is listed twice`);
    seen.add(spec.id.toLowerCase());
    const aliases = spec.aliases ?? [];
    if (!Array.isArray(aliases)) throw new Error(`aliases of ${spec.id} is not a list`);
    return {
      id: spec.id,
      tiers: TIERS.filter((tier) => tiers.includes(tier)),
      aliases,
    };
  });
}

/** Tests plus one warm-up per tier, before any retry. */
export const plannedCalls = (specs, pack = PACK) =>
  specs.reduce(
    (sum, spec) => sum + spec.tiers.reduce((n, tier) => n + pack[tier].length + 1, 0),
    0
  );

const BUSY = new Set([429, 503, 529]);
const NO_ACCESS = new Set([401, 402, 403, 404]);

/** A model id without provider, decorations and release date, and the effort it names, if any. */
const modelParts = (model) => {
  const plain = model
    .toLowerCase()
    .replaceAll(".", "-")
    .split("/")
    .at(-1)
    .replace(/@.*$|__tier_\w+$|\[[^\]]*\]$/g, "");
  const [, base, effort = null] = plain.match(
    /^(.*?)(?:-(none|minimal|low|medium|high|xhigh|max|ultra))?$/
  );
  return { base: base.replace(/-(?:latest|preview|\d{4,}|\d{4}-\d{2}-\d{2})$/, ""), effort };
};
/**
 * Did the model that was asked give the answer? The gateway names both parts in its headers; the body's
 * model is the fallback. Nothing named: nothing to compare. `canonical` resolves provider aliases.
 * Another effort is another way to run the model, so a different one named is not this model. A name
 * without any effort is accepted: for some providers the gateway turns the suffix into a setting and
 * names the base model.
 */
export function answeredBy(asked, served, canonical = (provider) => provider.toLowerCase()) {
  const provider = asked.slice(0, asked.indexOf("/"));
  if (served.provider && canonical(served.provider) !== canonical(provider)) return false;
  if (!served.model) return true;
  const [want, got] = [modelParts(asked), modelParts(served.model)];
  return want.base === got.base && (got.effort === null || got.effort === want.effort);
}

export async function askOnce({
  url,
  key,
  model,
  prompt,
  timeoutMs,
  canonical,
  fetchImpl = fetch,
  now = () => performance.now(),
}) {
  const started = now();
  try {
    const response = await fetchImpl(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        stream: false,
        max_tokens: MAX_TOKENS,
        messages: [{ role: "user", content: prompt }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await response.json().catch(() => null);
    const ms = now() - started;
    const { status, headers } = response;
    if (!response.ok)
      return {
        kind: BUSY.has(status) ? "busy" : NO_ACCESS.has(status) ? "no_access" : "failed",
        ms,
        status,
      };
    const provider = headers.get("x-omniroute-provider");
    const sibling = headers.get("x-omniroute-served-model");
    const served = { provider, model: headers.get("x-omniroute-model") ?? body?.model };
    if (sibling || !answeredBy(model, served, canonical))
      return { kind: "substituted", ms, by: `${provider ?? "?"}/${sibling ?? served.model}` };
    const choice = body?.choices?.[0];
    const text = typeof choice?.message?.content === "string" ? choice.message.content.trim() : "";
    // Cut off at the answer budget is not an answer: neither right nor a time to compare.
    // The token count is read too: some routes report "stop" for it, or do not pass the budget on.
    const capped =
      choice?.finish_reason === "length" || body?.usage?.completion_tokens >= MAX_TOKENS;
    return { kind: text && !capped ? "answered" : "failed", ms, text, capped };
  } catch (error) {
    // The time limit is the same for everyone: running into it is a failed test.
    return { kind: error?.name === "TimeoutError" ? "failed" : "busy", ms: now() - started };
  }
}

const median = (values) => {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** The profile as far as the run has got: finished cells, then what the previous file still holds. */
function writeUp({ specs, cells, pack, previous, calls, now }) {
  const generated = now().toISOString();
  const tests = Object.fromEntries(TIERS.map((tier) => [tier, pack[tier].length]));
  const models = {};
  if (previous?.pack === PACK_ID && JSON.stringify(previous.tests) === JSON.stringify(tests))
    for (const [id, model] of Object.entries(previous.models)) {
      const kept = Object.entries(model.tiers).filter(
        ([, cell]) => now().getTime() - Date.parse(cell.at) <= KEEP_MS
      );
      if (kept.length) models[id] = { ...model, tiers: Object.fromEntries(kept) };
    }
  for (const { tier, id, rows } of cells) {
    if (!rows.every(isResult)) continue;
    const answered = rows.filter((row) => row.answer.kind === "answered");
    models[id] = models[id] ?? { tiers: {} };
    models[id].tiers[tier] = {
      n: rows.length,
      ok: answered.length,
      passed: rows.filter((row) => row.passed).length,
      p50_ms: answered.length
        ? Math.max(1, Math.round(median(answered.map((row) => row.answer.ms))))
        : null,
      cut_off: rows.filter((row) => row.answer.capped).length,
      at: generated,
    };
  }
  for (const { id, aliases } of specs)
    if (models[id] && aliases.length) models[id].aliases = aliases;
  return {
    version: 1,
    pack: PACK_ID,
    generated,
    source: "scripts/bench-profile.mjs",
    calls,
    tests,
    models,
  };
}

/** Kinds that say something about the model. */
const isResult = (row) => row.answer?.kind === "answered" || row.answer?.kind === "failed";

export async function runBench(specs, options) {
  const {
    pack = PACK,
    retries = 2,
    maxCalls = Infinity,
    log = () => {},
    previous = null,
  } = options;
  const now = options.now ?? (() => new Date());
  const wait = options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let calls = 0;
  const ask = async (question) => {
    if (calls >= maxCalls) return null;
    calls += 1;
    return options.ask(question);
  };
  /** Asks a cell's open questions. A model that is out of reach is not asked the rest of them. */
  const take = async (cell) => {
    if ((await ask({ model: cell.id, prompt: WARM_UP })) === null) return;
    for (const row of cell.rows.filter((entry) => !isResult(entry))) {
      for (let attempt = 0; attempt <= retries; attempt++) {
        if (attempt) await wait(15_000 * attempt);
        const answer = await ask({ model: cell.id, prompt: row.prompt });
        if (answer === null) return;
        row.answer = answer;
        if (answer.kind !== "busy") break;
      }
      const { kind, ms, text, by, status } = row.answer;
      row.passed = kind === "answered" && row.check(text);
      const note = by ? ` by ${by}` : status ? ` ${status}` : "";
      log(
        `${cell.tier} ${cell.id} ${kind}${note}${row.passed ? " right" : ""} ${Math.round(ms)} ms`
      );
      if (!isResult(row)) return;
    }
  };
  const cells = TIERS.flatMap((tier) =>
    specs
      .filter((spec) => spec.tiers.includes(tier))
      .map(({ id }) => ({
        tier,
        id,
        rows: pack[tier].map(([prompt, check]) => ({ prompt, check })),
      }))
  );
  const finish = () => writeUp({ specs, cells, pack, previous, calls, now });
  for (const cell of cells) {
    await take(cell);
    options.save?.(finish());
  }
  const busy = cells.filter((cell) => cell.rows.some((row) => row.answer?.kind === "busy"));
  if (busy.length && calls < maxCalls) await wait(60_000);
  for (const cell of busy) {
    await take(cell);
    options.save?.(finish());
  }

  const missing = cells.filter((cell) => !cell.rows.every(isResult));
  if (missing.length)
    log(`no new result for: ${missing.map((cell) => `${cell.id} ${cell.tier}`).join(", ")}`);
  if (calls >= maxCalls) log("reached --max-calls; what was finished is kept");
  return finish();
}

async function main() {
  const { benchKey, parseBenchProfile } =
    await import("../open-sse/services/autoCombo/benchProfile.ts");
  const args = process.argv.slice(2);
  const option = (name, fallback) =>
    args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
  const specs = normalizeModels(JSON.parse(fs.readFileSync(option("--models"), "utf8")));
  const maxCalls = Number(option("--max-calls", 3000));
  const planned = plannedCalls(specs);
  console.log(`${specs.length} models, ${planned} calls before retries`);
  if (!(planned <= maxCalls)) throw new Error("over --max-calls; nothing was sent");
  const accept = (profile) => {
    const parsed = parseBenchProfile(JSON.stringify(profile));
    if (parsed.ok === false) throw new Error(`the router would not accept this: ${parsed.reason}`);
  };
  const out = option("--out");
  const previous = out && fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null;
  // Everything that could make the finished file unusable is checked before the first call.
  accept(
    await runBench(specs, {
      previous,
      wait: async () => {},
      ask: async () => ({ kind: "failed", ms: 1 }),
    })
  );
  if (args.includes("--dry-run")) return;
  const key = process.env.BENCH_API_KEY;
  if (!key || !out) throw new Error("BENCH_API_KEY and --out are required");
  // Saved after every finished tier of a model, so a stopped run keeps what it has.
  const save = (profile) => {
    if (Object.keys(profile.models).length === 0) return;
    accept(profile);
    const temp = path.join(path.dirname(path.resolve(out)), `.${path.basename(out)}.tmp`);
    fs.writeFileSync(temp, `${JSON.stringify(profile, null, 1)}\n`);
    fs.renameSync(temp, out);
  };
  fs.accessSync(path.dirname(path.resolve(out)), fs.constants.W_OK);
  const url = option("--url", "http://127.0.0.1:20128").replace(/\/$/, "");
  const timeoutMs = Number(option("--timeout-ms", 120_000));
  const canonical = (provider) => benchKey(provider, "x")?.split("/")[0] ?? provider;
  save(
    await runBench(specs, {
      maxCalls,
      previous,
      save,
      log: console.log,
      ask: (question) => askOnce({ url, key, timeoutMs, canonical, ...question }),
    })
  );
  console.log(fs.existsSync(out) ? `wrote ${out}` : "no model finished a tier; no file written");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
