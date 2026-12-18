#!/usr/bin/env node
/**
 * Read-only summary of the V3 evidence shadow log (ROUTING_V3_EVIDENCE_SHADOW).
 * Usage: node scripts/v3-shadow-report.mjs [log.jsonl] [--json]
 * Default log: $ROUTING_V3_EVIDENCE_SHADOW_LOG or ~/.omniroute/v3_evidence_shadow.jsonl.
 * Also reads `<log>.1` (the single rollover file) when present. Never writes anything.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const positional = args.filter((a) => !a.startsWith("--"));
const logPath =
  positional[0] ||
  process.env.ROUTING_V3_EVIDENCE_SHADOW_LOG ||
  path.join(os.homedir(), ".omniroute", "v3_evidence_shadow.jsonl");

function readLines(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n");
  } catch {
    return [];
  }
}

const rows = [];
let bad = 0;
for (const file of [`${logPath}.1`, logPath]) {
  for (const line of readLines(file)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      bad += 1;
    }
  }
}

const flips = rows.filter((r) => r && r.type === "flip");
const counterRows = rows.filter((r) => r && r.type === "counters");
const latestCounters = counterRows.length ? counterRows[counterRows.length - 1] : null;
const unmatchedRows = rows.filter((r) => r && r.type === "unmatched");
const latestUnmatched = unmatchedRows.length ? unmatchedRows[unmatchedRows.length - 1] : null;
// Counters are per gateway process: a restart resets them, so this reflects the latest process only.
const num = (value) => (Number.isFinite(value) ? value : 0);

const bump = (map, key) => map.set(key, (map.get(key) || 0) + 1);
const byTier = new Map();
const byClass = new Map();
const byTierClass = new Map();
const pairs = new Map();
const gains = new Map();
const losses = new Map();
let overridden = 0;
for (const f of flips) {
  const tier = f.tier ?? "unknown";
  const cls = f.requestClass ?? "unknown";
  bump(byTier, tier);
  bump(byClass, cls);
  bump(byTierClass, `${tier} / ${cls}`);
  bump(pairs, `${f.baselinePick} -> ${f.shadowPick}`);
  bump(gains, f.shadowPick);
  bump(losses, f.baselinePick);
  if (f.realPickOverridden) overridden += 1;
}

const sorted = (map) => [...map.entries()].sort((a, b) => b[1] - a[1]);
const summary = {
  log: logPath,
  lines: rows.length,
  unparseableLines: bad,
  flips: flips.length,
  flipsWhereRealPickWasOverridden: overridden,
  firstFlipAt: flips[0]?.ts ?? null,
  lastFlipAt: flips[flips.length - 1]?.ts ?? null,
  perTier: Object.fromEntries(sorted(byTier)),
  perClass: Object.fromEntries(sorted(byClass)),
  perTierAndClass: Object.fromEntries(sorted(byTierClass)),
  topFlips: sorted(pairs).slice(0, 15),
  wouldGainPicks: sorted(gains).slice(0, 10),
  wouldLosePicks: sorted(losses).slice(0, 10),
  latestCounters: latestCounters
    ? {
        ts: latestCounters.ts,
        decisions: latestCounters.decisions,
        same: latestCounters.same,
        flips: latestCounters.flips,
        touched: num(latestCounters.touched),
        untouched: num(latestCounters.decisions) - num(latestCounters.touched),
        noMatchDecisions: num(latestCounters.noMatchDecisions),
        // Flip rate is flips per TOUCHED decision (at least one candidate had a nonzero delta).
        flipRateOfTouched: num(latestCounters.touched)
          ? latestCounters.flips / latestCounters.touched
          : null,
        overridden: latestCounters.overridden,
        noEvidence: latestCounters.noEvidence,
        logLinesDropped: latestCounters.logLinesDropped,
        ioErrors: latestCounters.ioErrors,
      }
    : null,
  latestUnmatched: latestUnmatched
    ? {
        ts: latestUnmatched.ts,
        afterDecisions: latestUnmatched.afterDecisions,
        fileKeys: latestUnmatched.fileKeys,
        unmatchedFileKeys: latestUnmatched.unmatchedFileKeys,
        unmatchedBanded: latestUnmatched.unmatchedBanded,
      }
    : null,
};

if (asJson) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  const out = [];
  out.push(`V3 evidence shadow report: ${summary.log}`);
  out.push(
    `lines ${summary.lines} (unparseable ${summary.unparseableLines}), flips ${summary.flips}`
  );
  if (summary.firstFlipAt) out.push(`window ${summary.firstFlipAt} .. ${summary.lastFlipAt}`);
  if (latestCounters) {
    const c = summary.latestCounters;
    const rate = c.touched ? ((100 * c.flips) / c.touched).toFixed(2) : "n/a";
    out.push(
      `counters @ ${c.ts} (latest gateway process only): decisions ${c.decisions}, ` +
        `touched ${c.touched}, untouched ${c.untouched} (of which no evidence match ${c.noMatchDecisions}), ` +
        `same ${c.same}, flips ${c.flips}`
    );
    out.push(
      `flip rate: ${rate}% of touched decisions (denominator is touched, not all decisions); ` +
        `real pick overridden ${c.overridden}, no evidence ${c.noEvidence}, dropped ${c.logLinesDropped}, io errors ${c.ioErrors}`
    );
  } else {
    out.push(
      "counters: no counters line yet (written at most every 5 minutes when decisions change)"
    );
  }
  if (latestUnmatched) {
    out.push(
      `evidence keys never seen in the live pool after ${latestUnmatched.afterDecisions} decisions: ` +
        `${latestUnmatched.unmatchedFileKeys.length} of ${latestUnmatched.fileKeys} ` +
        `(scored ones: ${latestUnmatched.unmatchedBanded.length})`
    );
    for (const key of latestUnmatched.unmatchedBanded) out.push(`  unmatched scored key: ${key}`);
  }
  out.push(
    "note: decisionKey is the hashed conversation key, shared by every turn of a conversation; it is not a request id."
  );
  const section = (title, entries) => {
    out.push("", title);
    if (!entries.length) out.push("  (none)");
    for (const [key, count] of entries) out.push(`  ${String(count).padStart(6)}  ${key}`);
  };
  section("Flips per tier", sorted(byTier));
  section("Flips per request class", sorted(byClass));
  section("Flips per tier / class", sorted(byTierClass));
  section("Top flips (baseline -> shadow)", summary.topFlips);
  section("Models that would gain picks", summary.wouldGainPicks);
  section("Models that would lose picks", summary.wouldLosePicks);
  console.log(out.join("\n"));
}
