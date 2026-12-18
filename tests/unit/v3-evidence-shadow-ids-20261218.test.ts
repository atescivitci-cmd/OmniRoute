/**
 * V3 evidence SHADOW, E1 (2026-12-18): live candidate ids must reach their evidence entry however
 * the combo spells them (provider aliases cx/cc, `__tier_*`, `[1m]`, `-thinking`, effort words,
 * explicit `aliases` in the evidence file), and nothing may be matched by guessing.
 *
 * `keyOf` is the key the flag-on hook gives a candidate. When the policy module has no
 * `v3ShadowKey` (the base tree) it falls back to the base hook's key, the raw combo string, so this
 * file still runs there and every id case fails on its own merits.
 */
import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { resetDbInstance } from "@/lib/db/core";
import { resolveDataDir } from "../../src/lib/dataPaths.ts";
import { replaceModelIntelligenceBySource } from "../../src/lib/db/modelIntelligence.ts";
import {
  QUALITY_CATEGORY_PLAN,
  QUALITY_SOURCE,
  parseLeaderboardPage,
  transformQualitySnapshot,
} from "../../src/lib/qualityScoreSync.ts";
import { invalidateFitnessCache } from "../../open-sse/services/autoCombo/taskFitness.ts";
import * as policy from "../../open-sse/services/autoCombo/fitFirstPolicy.ts";
import { rankFitFirstFreeCandidates } from "../../open-sse/services/autoCombo/fitFirstPolicy.ts";
import { fairSelectionSettings } from "../../open-sse/services/autoCombo/fairSelectionSettings.ts";
import { deriveRequestClass } from "../../open-sse/services/autoCombo/requestClass.ts";
import {
  DEFAULT_SIMPLE_QUALITY_FLOOR,
  type TieredSettings,
} from "../../open-sse/services/autoCombo/tieredSelection.ts";
import * as shadowModule from "../../open-sse/services/autoCombo/v3EvidenceShadow.ts";
import {
  UNMATCHED_REPORT_AFTER_DECISIONS,
  buildDeltaTable,
  createShadowRuntime,
  parseEvidenceFile,
  resetV3ShadowRuntimeForTests,
  v3ShadowEnabled,
  v3ShadowRuntime,
  type ShadowFs,
} from "../../open-sse/services/autoCombo/v3EvidenceShadow.ts";

// Read through the namespace so this file also links on the base tree (where the export is absent).
const MAX_RESOLVE_ID_LENGTH =
  (shadowModule as unknown as { MAX_RESOLVE_ID_LENGTH?: number }).MAX_RESOLVE_ID_LENGTH ?? 512;

type Cand = { provider: string; model: string; modelStr?: string };
const keyOf = (candidate: Cand): string => {
  const fn = (policy as unknown as { v3ShadowKey?: (c: Cand) => string }).v3ShadowKey;
  return fn
    ? fn(candidate)
    : (candidate.modelStr || `${candidate.provider}/${candidate.model}`).toLowerCase();
};

const REAL_FILE_TEXT = fs.readFileSync(
  path.join(import.meta.dirname, "../fixtures/v3/v3_evidence_20261218.json"),
  "utf8"
);
function realTable() {
  const parsed = parseEvidenceFile(REAL_FILE_TEXT);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.reason);
  if (!parsed.ok) throw new Error("unreachable");
  return buildDeltaTable(parsed.evidence);
}
const evidenceText = (models: Record<string, unknown>) =>
  JSON.stringify({ version: 1, source: "test", generated: "2026-12-18", models });
const model = (rate: number, n: number, banded = true) => ({ rate, n, banded, ci: [0.5, 1] });

// ───────────────────────── every id form ─────────────────────────

// [provider, model, modelStr as the combo spells it, expected evidence key, expected delta sign]
const FORMS: Array<[string, string, string | undefined, string, number]> = [
  // provider aliases (canonicalisation: cx -> codex, cc -> claude)
  ["cx", "gpt-5.6-sol", "cx/gpt-5.6-sol", "codex/gpt-5.6-sol", 1],
  ["cx", "gpt-5.6-sol-high", "cx/gpt-5.6-sol-high", "codex/gpt-5.6-sol", 1],
  ["cc", "claude-opus-4-6", "cc/claude-opus-4-6", "claude/claude-opus-4-6", 1],
  ["cc", "claude-sonnet-5-5", "cc/claude-sonnet-5-5", "claude/claude-sonnet-5-5", 1],
  // provider id already canonical but the combo string carries the alias
  ["codex", "gpt-5.6-sol", "cx/gpt-5.6-sol", "codex/gpt-5.6-sol", 1],
  ["claude", "claude-sonnet-5-5", "cc/claude-sonnet-5-5", "claude/claude-sonnet-5-5", 1],
  // nv is not a provider alias anywhere in the repo: matched by the explicit evidence alias
  [
    "nv",
    "poolside/laguna-xs-2.1",
    "nv/poolside/laguna-xs-2.1",
    "nvidia/poolside/laguna-xs-2.1",
    -1,
  ],
  // service-tier suffixes
  [
    "cx",
    "gpt-5.6-sol-low__tier_priority",
    "cx/gpt-5.6-sol-low__tier_priority",
    "codex/gpt-5.6-sol",
    1,
  ],
  ["cx", "gpt-5.6-sol__tier_flex", "cx/gpt-5.6-sol__tier_flex", "codex/gpt-5.6-sol", 1],
  [
    "cc",
    "claude-opus-4-6__tier_priority",
    "cc/claude-opus-4-6__tier_priority",
    "claude/claude-opus-4-6",
    1,
  ],
  [
    "nv",
    "poolside/laguna-xs-2.1__tier_flex",
    "nv/poolside/laguna-xs-2.1__tier_flex",
    "nvidia/poolside/laguna-xs-2.1",
    -1,
  ],
  // bracket and thinking suffixes (model already carrying them, and combo string only)
  ["claude", "claude-sonnet-5-5[1m]", "claude-sonnet-5-5[1m]", "claude/claude-sonnet-5-5", 1],
  ["claude", "claude-sonnet-5-5", "claude-sonnet-5-5[1m]", "claude/claude-sonnet-5-5", 1],
  ["cc", "claude-sonnet-5-5[1m]", "cc/claude-sonnet-5-5[1m]", "claude/claude-sonnet-5-5", 1],
  [
    "claude",
    "claude-sonnet-5-5-thinking",
    "claude/claude-sonnet-5-5-thinking",
    "claude/claude-sonnet-5-5",
    1,
  ],
  [
    "cc",
    "claude-sonnet-5-5-thinking",
    "cc/claude-sonnet-5-5-thinking",
    "claude/claude-sonnet-5-5",
    1,
  ],
  ["claude", "claude-sonnet-5-5-thinking[1m]", undefined, "claude/claude-sonnet-5-5", 1],
  // explicit alias for the measured id with its snapshot date
  [
    "xai",
    "grok-4.20-non-reasoning",
    "xai/grok-4.20-non-reasoning",
    "xai/grok-4.20-0309-non-reasoning",
    -1,
  ],
  [
    "xai",
    "grok-4.20-non-reasoning__tier_priority",
    "xai/grok-4.20-non-reasoning__tier_priority",
    "xai/grok-4.20-0309-non-reasoning",
    -1,
  ],
];

test("E1: every live id form resolves to its evidence entry with that entry's delta", () => {
  const table = realTable();
  for (const [provider, modelId, modelStr, fileKey, sign] of FORMS) {
    const label = `${provider} | ${modelId} | ${modelStr ?? "(no modelStr)"}`;
    const key = keyOf({ provider, model: modelId, ...(modelStr && { modelStr }) });
    const hit = table.resolve(key);
    assert.ok(hit, `${label}: key "${key}" did not match`);
    assert.equal(hit.fileKey, fileKey, label);
    assert.equal(hit.delta, table.resolve(fileKey)!.delta, label);
    assert.equal(Math.sign(hit.delta), sign, `${label}: delta ${hit.delta}`);
    assert.notEqual(hit.delta, 0, label);
  }
});

test("E1: alias matches (also after a suffix is removed) are reported as alias, effort and suffix matches as base", () => {
  const table = realTable();
  const via = (id: string) => [table.resolve(id)!.fileKey, table.resolve(id)!.via];
  assert.deepEqual(via("nv/poolside/laguna-xs-2.1"), ["nvidia/poolside/laguna-xs-2.1", "alias"]);
  assert.deepEqual(via("nv/poolside/laguna-xs-2.1__tier_flex"), [
    "nvidia/poolside/laguna-xs-2.1",
    "alias",
  ]);
  assert.deepEqual(via("xai/grok-4.20-non-reasoning"), [
    "xai/grok-4.20-0309-non-reasoning",
    "alias",
  ]);
  assert.deepEqual(via("codex/gpt-5.6-sol-low__tier_priority"), ["codex/gpt-5.6-sol", "base"]);
  assert.deepEqual(via("claude/claude-sonnet-5-5-thinking"), ["claude/claude-sonnet-5-5", "base"]);
  assert.deepEqual(via("claude/claude-sonnet-5-5[1m]"), ["claude/claude-sonnet-5-5", "base"]);
});

test("E1: ids that matched before still match with the same file key, via and delta", () => {
  const table = realTable();
  const before: Array<[string, string, string]> = [
    ["codex/gpt-5.6-sol", "codex/gpt-5.6-sol", "exact"],
    ["codex/gpt-5.6-sol-high", "codex/gpt-5.6-sol", "base"],
    ["codex/gpt-5.6-sol-medium", "codex/gpt-5.6-sol", "base"],
    ["codex/gpt-5.6-sol-low", "codex/gpt-5.6-sol", "base"],
    ["codex/gpt-5.6-terra-high", "codex/gpt-5.6-terra", "v3_id"],
    ["codex/gpt-5.6-terra-xhigh", "codex/gpt-5.6-terra", "base"],
    ["codex/gpt-5.6-terra-medium", "codex/gpt-5.6-terra", "base"],
    ["codex/gpt-5.6-terra-max", "codex/gpt-5.6-terra", "base"],
    ["codex/gpt-5.6-luna", "codex/gpt-5.6-luna", "exact"],
    ["codex/gpt-5.6-luna-high", "codex/gpt-5.6-luna", "base"],
    ["claude/claude-sonnet-5-5", "claude/claude-sonnet-5-5", "exact"],
    ["claude/claude-opus-4-6", "claude/claude-opus-4-6", "exact"],
    ["nvidia/poolside/laguna-xs-2.1", "nvidia/poolside/laguna-xs-2.1", "exact"],
    ["xai/grok-4.20-0309-non-reasoning", "xai/grok-4.20-0309-non-reasoning", "exact"],
    ["codex/gpt-5.6-sol-high@default", "codex/gpt-5.6-sol", "base"],
    ["codex/gpt-5.6-terra-high@default", "codex/gpt-5.6-terra", "v3_id"],
    ["Codex/GPT-5.6-Terra-HIGH", "codex/gpt-5.6-terra", "v3_id"],
  ];
  for (const [id, fileKey, via] of before) {
    const hit = table.resolve(id);
    assert.ok(hit, id);
    assert.deepEqual([hit.fileKey, hit.via], [fileKey, via], id);
    assert.equal(hit.delta, table.resolve(fileKey)!.delta, id);
  }
  // Deltas the first challenger computed, unchanged by this fix.
  const delta = (id: string) => table.resolve(id)!.delta;
  assert.ok(Math.abs(delta("codex/gpt-5.6-sol") - 0.03) < 1e-9);
  assert.ok(Math.abs(delta("nvidia/poolside/laguna-xs-2.1") + 0.03) < 1e-9);
  assert.ok(Math.abs(delta("claude/claude-sonnet-5-5") - 0.0187) < 5e-4);
});

test("E1: a live key with a canonical provider keeps the candidate model, never the alias spelling", () => {
  // The hook's key is provider/model of the candidate, not the combo string.
  assert.equal(
    keyOf({ provider: "cx", model: "gpt-5.6-sol", modelStr: "cx/gpt-5.6-sol" }),
    "codex/gpt-5.6-sol"
  );
  assert.equal(keyOf({ provider: "Claude", model: "Claude-Opus-4-6" }), "claude/claude-opus-4-6");
});

// ───────────────────────── hostile and ambiguous ─────────────────────────

test("two live ids that resolve to the same entry get the same file key and the same delta", () => {
  const table = realTable();
  const group = [
    keyOf({ provider: "cx", model: "gpt-5.6-sol" }),
    keyOf({ provider: "codex", model: "gpt-5.6-sol-high" }),
    keyOf({ provider: "cx", model: "gpt-5.6-sol-low__tier_priority" }),
    "codex/gpt-5.6-sol@default",
  ].map((id) => table.resolve(id));
  assert.ok(group.every(Boolean));
  assert.equal(new Set(group.map((hit) => hit!.fileKey)).size, 1);
  assert.equal(new Set(group.map((hit) => hit!.delta)).size, 1);
  // And through compareShadow-style use: one delta table key, not one per spelling.
  assert.equal(table.deltas.get("codex/gpt-5.6-sol"), group[0]!.delta);
});

test("alias collisions in the evidence file reject the whole file", () => {
  const withModels = (models: Record<string, unknown>) =>
    parseEvidenceFile(evidenceText(models)).ok;
  const base = { "a/m": { ...model(0.9, 10), aliases: ["x/alias"] } };
  assert.equal(withModels(base), true);
  // alias equals another entry's key
  assert.equal(withModels({ ...base, "x/alias": model(0.8, 10) }), false);
  // alias claimed by two entries (aliases and aliases)
  assert.equal(withModels({ ...base, "b/n": { ...model(0.8, 10), aliases: ["x/alias"] } }), false);
  // alias of one entry equals another entry's v3_id, and the reverse
  assert.equal(withModels({ ...base, "b/n": { ...model(0.8, 10), v3_id: "x/alias" } }), false);
  assert.equal(
    withModels({
      "a/m": { ...model(0.9, 10), v3_id: "x/alias" },
      "b/n": { ...model(0.8, 10), aliases: ["x/alias"] },
    }),
    false
  );
  // the same alias twice in one list
  assert.equal(
    withModels({ "a/m": { ...model(0.9, 10), aliases: ["x/alias", "X/Alias"] } }),
    false
  );
  // an alias equal to its own entry key is a no-op, not an error
  assert.equal(withModels({ "a/m": { ...model(0.9, 10), aliases: ["a/m"] } }), true);
  // malformed aliases
  for (const bad of ["x/alias", 5, null, [5], [""], ["noslash"], ["/lead"], ["trail/"], [["x/y"]]])
    assert.equal(
      withModels({ "a/m": { ...model(0.9, 10), aliases: bad } }),
      false,
      JSON.stringify(bad)
    );
  assert.equal(
    withModels({
      "a/m": { ...model(0.9, 10), aliases: Array.from({ length: 17 }, (_, i) => `x/a${i}`) },
    }),
    false,
    "more than 16 aliases"
  );
  assert.equal(
    withModels({
      "a/m": { ...model(0.9, 10), aliases: ["x/" + "a".repeat(MAX_RESOLVE_ID_LENGTH)] },
    }),
    false,
    "alias longer than the longest matchable id"
  );
});

test("an alias resolves only itself: no fuzzy, prefix or substring matching", () => {
  const parsed = parseEvidenceFile(
    evidenceText({ "a/m": { ...model(0.9, 10), aliases: ["x/alias"] }, "b/n": model(0.7, 10) })
  );
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  const table = buildDeltaTable(parsed.evidence);
  assert.equal(table.resolve("x/alias")!.fileKey, "a/m");
  for (const near of [
    "x/alia",
    "x/alias2",
    "x/Alias-v2",
    "xx/alias",
    "x/alias/extra",
    "alias",
    "a/m2",
  ])
    assert.equal(table.resolve(near), null, near);
});

test("`__tier_` is only stripped at the end of the id, once", () => {
  const table = realTable();
  for (const id of [
    "codex/gpt-5.6-sol__tier_priority/x", // in the middle
    "codex/__tier_priority-gpt-5.6-sol", // in the middle
    "codex/gpt-5.6-sol__tier_priority-high", // something after it: effort stripped, tier not
    "codex/gpt-5.6-sol__tier_priority__tier_flex", // only the last one, remainder is not an entry
    "codex__tier_priority/gpt-5.6-sol", // inside the provider part
    "codex/gpt-5.6-sol__tier_", // no word
    "codex/gpt-5.6-sol__tier_priority_extra", // underscore is not part of the word
    "codex/gpt-5.6-sol__tier_" + "p".repeat(17), // longer than any real tier word
  ])
    assert.equal(table.resolve(id), null, id);
  // The end-anchored forms do resolve, so the null cases above are about position, not about tier words.
  assert.ok(table.resolve("codex/gpt-5.6-sol__tier_priority"));
  assert.ok(table.resolve("codex/gpt-5.6-sol__tier_flex@default"));
});

test("suffixes on a base that is not in the file stay unmatched", () => {
  const table = realTable();
  for (const id of [
    "groq/openai/gpt-oss-120b[1m]",
    "claude/claude-haiku-4-5[1m]",
    "claude/claude-haiku-4-5-thinking",
    "claude/claude-haiku-4-5__tier_priority",
    "claude/claude-haiku-4-5-high@default",
    "cx/gpt-5.6-sol", // the raw alias spelling is only resolved by the hook, never guessed here
    "claude/claude-sonnet-5-5[1m]x",
    "claude/claude-sonnet-5-5[1m]-thinking", // two suffixes in the wrong order: not guessed
    "claude-sonnet-5-5[1m]", // no provider at all
  ])
    assert.equal(table.resolve(id), null, id);
});

test("empty, odd and huge ids never throw and never match", () => {
  const table = realTable();
  const odd: unknown[] = [
    "",
    " ",
    "/",
    "//",
    "@",
    "[1m]",
    "-thinking",
    "__tier_priority",
    "codex/",
    "/gpt-5.6-sol",
    "codex/[1m]",
    "codex/-thinking",
    "codex/__tier_priority",
    "codex/@default",
    "[[[[[[[[[[",
    "\u0000\u0001",
    "💥/💥",
    "x".repeat(MAX_RESOLVE_ID_LENGTH + 1),
    "codex/gpt-5.6-sol" + "[".repeat(100_000),
    "codex/gpt-5.6-sol" + "-high".repeat(50_000),
    "codex/gpt-5.6-sol" + "@a".repeat(50_000),
    "[".repeat(200_000) + "1m]",
    null,
    undefined,
    5,
    {},
    [],
    true,
  ];
  const started = Date.now();
  for (const id of odd) assert.doesNotThrow(() => assert.equal(table.resolve(id as string), null));
  assert.ok(Date.now() - started < 1_000, "hostile ids must not cost regex time");
  // A long id that is still within the limit and genuinely matches still matches.
  const padded = "codex/gpt-5.6-sol" + "@" + "a".repeat(100);
  assert.equal(table.resolve(padded)!.fileKey, "codex/gpt-5.6-sol");
});

test("the hook key never throws on malformed candidates", () => {
  const weird: Cand[] = [
    { provider: "", model: "", modelStr: "" },
    { provider: "", model: "gpt", modelStr: "cx/gpt" },
    { provider: null as never, model: undefined as never },
    { provider: 5 as never, model: {} as never, modelStr: "cx/x" },
    { provider: "cx", model: "x".repeat(100_000) },
    { provider: "unknown", model: "who-knows" },
  ];
  for (const candidate of weird) {
    let key = "";
    assert.doesNotThrow(() => {
      key = keyOf(candidate);
    });
    assert.equal(typeof key, "string");
    assert.equal(key, key.toLowerCase());
  }
  assert.equal(keyOf({ provider: "", model: "gpt", modelStr: "CX/GPT" }), "cx/gpt");
});

test("the hook key returns a string even for a null or undefined candidate", () => {
  for (const candidate of [null, undefined] as unknown as Cand[]) {
    let key: unknown;
    assert.doesNotThrow(() => {
      key = keyOf(candidate);
    });
    assert.equal(key, "");
  }
});

test("whitespace-padded ids resolve like the trimmed id, and an id over the length cap never matches", () => {
  const table = realTable();
  const plain = table.resolve("codex/gpt-5.6-sol")!;
  assert.ok(plain);
  const padded = table.resolve("  codex/gpt-5.6-sol \t")!;
  assert.ok(padded, "padded id must resolve");
  assert.equal(padded.fileKey, plain.fileKey);
  assert.equal(padded.delta, plain.delta);
  const long = `codex/gpt-5.6-sol${"x".repeat(MAX_RESOLVE_ID_LENGTH)}`;
  assert.equal(long.length > MAX_RESOLVE_ID_LENGTH, true);
  assert.equal(table.resolve(long), null);
  // the cap applies to the trimmed id, so padding with spaces alone changes nothing
  const spaces = `codex/gpt-5.6-sol${" ".repeat(MAX_RESOLVE_ID_LENGTH)}`;
  assert.equal(table.resolve(spaces)!.fileKey, plain.fileKey);
});

// ───────────────────────── flag off ─────────────────────────

test("flag off: one env read, false, and no shadow work for any id", () => {
  let reads = 0;
  const env = new Proxy({} as NodeJS.ProcessEnv, {
    get(_target, prop) {
      if (prop === "ROUTING_V3_EVIDENCE_SHADOW") reads += 1;
      return undefined;
    },
  });
  assert.equal(v3ShadowEnabled(env), false);
  assert.equal(reads, 1);
});

// ───────────────────────── unmatchedBanded ─────────────────────────

function fakeFs(text: string): { fs: ShadowFs; appended: string[] } {
  const appended: string[] = [];
  return {
    appended,
    fs: {
      statSync: () => ({ mtimeMs: 1, size: text.length }),
      readFileSync: () => text,
      promises: {
        appendFile: async (_file: string, data: string) => {
          appended.push(data);
        },
        stat: async () => {
          throw new Error("ENOENT");
        },
        rename: async () => undefined,
        mkdir: async () => undefined,
      },
    },
  };
}

test("unmatchedBanded lists banded models with no live candidate even when their delta is 0", async () => {
  // No shrink and binary-exact rates: the mean is exactly 0.5, so the two 0.5 models have delta 0.
  const text = JSON.stringify({
    version: 1,
    source: "test",
    generated: "2026-12-18",
    params: { k: 0.3, clamp: 0.03, shrink_ks: 0 },
    models: {
      "a/live": model(0.75, 100),
      "b/zero-one": model(0.5, 100),
      "c/zero-two": model(0.5, 100),
      "d/scored-unmatched": model(0.25, 100),
      "e/unscored": model(0.1, 100, false),
    },
  });
  const parsed = parseEvidenceFile(text);
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  const table = buildDeltaTable(parsed.evidence);
  assert.equal(table.deltas.has("b/zero-one"), false, "fixture: delta is exactly 0");
  assert.equal(table.deltas.has("c/zero-two"), false);
  assert.equal(table.deltas.has("d/scored-unmatched"), true);
  assert.deepEqual(table.bandedKeys.sort(), [
    "a/live",
    "b/zero-one",
    "c/zero-two",
    "d/scored-unmatched",
  ]);
  const rig = fakeFs(text);
  const runtime = createShadowRuntime({
    fs: rig.fs,
    env: {
      ROUTING_V3_EVIDENCE_FILE: "/virtual/e.json",
      ROUTING_V3_EVIDENCE_SHADOW_LOG: "/virtual/l",
    },
    autoFlush: false,
  });
  const pool = [
    { key: "a/live", group: [0], score: 0.8, tieBreaker: "a" },
    { key: "z/other", group: [0], score: 0.7, tieBreaker: "b" },
  ];
  for (let i = 0; i < UNMATCHED_REPORT_AFTER_DECISIONS; i++)
    runtime.observe({
      entries: pool,
      actualKey: "a/live",
      tier: "medium",
      requestClass: null,
      decisionKey: "k",
    });
  await runtime.flush();
  const line = rig.appended
    .flatMap((chunk) => chunk.trim().split("\n"))
    .map((l) => JSON.parse(l))
    .find((l) => l.type === "unmatched");
  assert.ok(line, "an unmatched line was written");
  assert.deepEqual(line.unmatchedBanded.sort(), ["b/zero-one", "c/zero-two", "d/scored-unmatched"]);
  assert.deepEqual(line.unmatchedBandedNonzero, ["d/scored-unmatched"]);
  assert.ok(line.unmatchedFileKeys.includes("e/unscored"));
  assert.ok(!line.unmatchedBanded.includes("e/unscored"));
});

// ───────────────────────── report script default path ─────────────────────────

const REPORT = path.join(import.meta.dirname, "../../scripts/v3-shadow-report.mjs");
function runReport(env: Record<string, string | undefined>) {
  const clean: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  for (const [name, value] of Object.entries(env)) if (value !== undefined) clean[name] = value;
  const result = spawnSync(process.execPath, [REPORT, "--json"], { env: clean, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as { log: string; flips: number };
}

test("report script: a missing log fails loudly in text mode and says so in --json", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3-report-missing-"));
  try {
    const gone = path.join(dir, "nope.jsonl");
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
    const text = spawnSync(process.execPath, [REPORT, gone], { env, encoding: "utf8" });
    assert.equal(text.status, 1);
    assert.match(text.stderr, /log not found:/);
    const json = spawnSync(process.execPath, [REPORT, gone, "--json"], { env, encoding: "utf8" });
    assert.equal(json.status, 0, json.stderr);
    assert.equal(JSON.parse(json.stdout).logFound, false);
    fs.writeFileSync(gone, "");
    const present = spawnSync(process.execPath, [REPORT, gone, "--json"], {
      env,
      encoding: "utf8",
    });
    assert.equal(JSON.parse(present.stdout).logFound, true);
    const presentText = spawnSync(process.execPath, [REPORT, gone], { env, encoding: "utf8" });
    assert.equal(presentText.status, 0, presentText.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("report default log follows the gateway data dir (DATA_DIR, legacy dir, XDG)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "v3-report-"));
  try {
    const home = path.join(tmp, "home");
    fs.mkdirSync(home);
    // DATA_DIR set (with surrounding spaces, as resolveDataDir() trims): that directory.
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(dataDir);
    const flip = JSON.stringify({
      type: "flip",
      tier: "simple",
      baselinePick: "a/x",
      shadowPick: "b/y",
    });
    fs.writeFileSync(path.join(dataDir, "v3_evidence_shadow.jsonl"), flip + "\n");
    const withDataDir = runReport({ HOME: home, DATA_DIR: `  ${dataDir}  ` });
    assert.equal(withDataDir.log, path.join(dataDir, "v3_evidence_shadow.jsonl"));
    assert.equal(withDataDir.flips, 1, "it really read the file in DATA_DIR");
    // The same answer resolveDataDir() gives in this process for the same env.
    const keep = {
      DATA_DIR: process.env.DATA_DIR,
      HOME: process.env.HOME,
      XDG: process.env.XDG_CONFIG_HOME,
    };
    try {
      process.env.DATA_DIR = `  ${dataDir}  `;
      assert.equal(withDataDir.log, path.join(resolveDataDir(), "v3_evidence_shadow.jsonl"));
      // No DATA_DIR, XDG set, no legacy dir: <xdg>/omniroute.
      delete process.env.DATA_DIR;
      process.env.HOME = home;
      process.env.XDG_CONFIG_HOME = path.join(tmp, "xdg");
      const xdg = runReport({ HOME: home, XDG_CONFIG_HOME: path.join(tmp, "xdg") });
      assert.equal(
        xdg.log,
        path.join(path.join(tmp, "xdg"), "omniroute", "v3_evidence_shadow.jsonl")
      );
      if (process.platform !== "win32")
        assert.equal(xdg.log, path.join(resolveDataDir(), "v3_evidence_shadow.jsonl"));
      // Legacy ~/.omniroute exists: it wins over XDG, as in getDefaultDataDir().
      fs.mkdirSync(path.join(home, ".omniroute"));
      const legacy = runReport({ HOME: home, XDG_CONFIG_HOME: path.join(tmp, "xdg") });
      assert.equal(legacy.log, path.join(home, ".omniroute", "v3_evidence_shadow.jsonl"));
      assert.equal(legacy.log, path.join(resolveDataDir(), "v3_evidence_shadow.jsonl"));
    } finally {
      for (const [name, value] of [
        ["DATA_DIR", keep.DATA_DIR],
        ["HOME", keep.HOME],
        ["XDG_CONFIG_HOME", keep.XDG],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    // Explicit env log and explicit argument still win over the data dir.
    const explicit = path.join(tmp, "explicit.jsonl");
    assert.equal(
      runReport({ HOME: home, DATA_DIR: dataDir, ROUTING_V3_EVIDENCE_SHADOW_LOG: explicit }).log,
      explicit
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ───────────────────────── through the real ranking ─────────────────────────

// The same quality snapshot the ranking test uses: tiered selection needs measured candidates.
const SNAPSHOT = JSON.parse(
  fs.readFileSync(
    path.join(
      import.meta.dirname,
      "../fixtures/quality/lmarena-snapshot-20261122-live-models.json"
    ),
    "utf8"
  )
) as { categories: Record<string, Array<Record<string, unknown>>> };
replaceModelIntelligenceBySource(
  QUALITY_SOURCE,
  transformQualitySnapshot(
    Object.fromEntries(
      QUALITY_CATEGORY_PLAN.map(({ category }) => [
        category,
        parseLeaderboardPage(
          { rows: SNAPSHOT.categories[category].map((row) => ({ row })), num_rows_total: 0 },
          category
        ).rows,
      ])
    )
  )
);
invalidateFitnessCache();

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "v3-shadow-ids-"));
const EVIDENCE = path.join(TMP, "evidence.json");
const LOG = path.join(TMP, "shadow.jsonl");
const ENV_NAMES = [
  "ROUTING_QUALITY_FIRST",
  "ROUTING_TIERED_WEIGHTS",
  "ROUTING_V3_EVIDENCE_SHADOW",
  "ROUTING_V3_EVIDENCE_FILE",
  "ROUTING_V3_EVIDENCE_SHADOW_LOG",
];
function setEnv(env: Record<string, string>) {
  for (const name of ENV_NAMES) delete process.env[name];
  Object.assign(process.env, env);
  resetV3ShadowRuntimeForTests();
}
test.after(() => {
  setEnv({});
  resetDbInstance();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const TIERED: TieredSettings = {
  enabled: true,
  evidenceFloor: false,
  simpleQualityFloor: DEFAULT_SIMPLE_QUALITY_FLOOR,
  explorationShare: 0,
};
const BODY = { stream: true, messages: [{ role: "user", content: "hi, how are you?" }] };

async function rankTargets(targets: Array<{ provider: string; modelStr: string }>) {
  const { buildAutoCandidates } = await import("../../open-sse/services/combo.ts");
  const candidates = (await buildAutoCandidates(
    targets.map(({ provider, modelStr }) => ({
      kind: "model",
      provider,
      modelStr,
      stepId: modelStr,
      executionKey: modelStr,
      connectionId: null,
    })) as never,
    "shadow-ids-test",
    null,
    undefined,
    null,
    true,
    { requestClass: deriveRequestClass(BODY) }
  )) as never as Parameters<typeof rankFitFirstFreeCandidates>[0]["candidates"];
  return rankFitFirstFreeCandidates({
    candidates,
    body: BODY,
    zeroAdditionalCostProviders: [...new Set(targets.map((t) => t.provider))],
    settings: fairSelectionSettings(),
    tiered: TIERED,
    conversationKey: "ids-conv",
    now: 1_800_000_000_000,
  });
}

test("through the real ranking: combo strings with aliases and suffixes reach their evidence", async () => {
  fs.writeFileSync(EVIDENCE, REAL_FILE_TEXT);
  setEnv({
    ROUTING_QUALITY_FIRST: "1",
    ROUTING_TIERED_WEIGHTS: "1",
    ROUTING_V3_EVIDENCE_SHADOW: "1",
    ROUTING_V3_EVIDENCE_FILE: EVIDENCE,
    ROUTING_V3_EVIDENCE_SHADOW_LOG: LOG,
  });
  const decision = await rankTargets([
    { provider: "codex", modelStr: "cx/gpt-5.6-sol-high" },
    { provider: "claude", modelStr: "cc/claude-sonnet-5-5" },
    { provider: "claude", modelStr: "cc/claude-opus-4-7" },
  ]);
  assert.ok(decision.ranked.length >= 2, "the tiered ranking ran on the pool");
  const counters = v3ShadowRuntime().counters();
  assert.equal(counters.decisions, 1, "the shadow observed the decision");
  assert.equal(counters.noMatchDecisions, 0, "at least one live id reached an evidence entry");
  assert.equal(counters.touched, 1, "a scored model was matched by its combo spelling");
});

test("through the real ranking, flag off: no shadow work and no files, whatever the ids", async () => {
  fs.writeFileSync(EVIDENCE, REAL_FILE_TEXT);
  setEnv({
    ROUTING_QUALITY_FIRST: "1",
    ROUTING_TIERED_WEIGHTS: "1",
    ROUTING_V3_EVIDENCE_FILE: EVIDENCE,
    ROUTING_V3_EVIDENCE_SHADOW_LOG: LOG,
  });
  fs.rmSync(LOG, { force: true });
  await rankTargets([
    { provider: "codex", modelStr: "cx/gpt-5.6-sol-high" },
    { provider: "claude", modelStr: "cc/claude-sonnet-5-5" },
  ]);
  const counters = v3ShadowRuntime().counters();
  assert.equal(counters.decisions, 0);
  assert.equal(counters.evidenceLoads, 0);
  assert.equal(fs.existsSync(LOG), false);
});
