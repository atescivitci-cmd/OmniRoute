/**
 * Retry-path test 5 (2026-12-18), two parts. Characterization first; the capability gaps closed 12-20 are noted per test; one design todo remains.
 *
 * (a) Tool capability with missing metadata. `getResolvedModelCapabilities().supportsTools` keeps an unknown
 *     (null) verdict, but `.toolCalling` / `supportsToolCalling()` turn it into a boolean with a NAME
 *     heuristic (a blocklist of non-chat names, default true). Two verdicts result for a model with no
 *     metadata: the combo request-compatibility filter and the auto-strategy prefilter keep it (fail-open on
 *     purpose), the fit-first ranker excludes it (by design). Every check calls the real functions with
 *     production-shaped inputs (models.dev rows in the real model_capabilities table, real combo targets,
 *     real ranker).
 * (b) V3 evidence shadow (ROUTING_V3_EVIDENCE_SHADOW): a hostile evidence file or an unwritable log can never
 *     change the live pick, order, scores or exclusions of the real tiered ranking. Containment is tested at
 *     two levels: the runtime (observe and flush never throw, failures are counted) and the hook in
 *     fitFirstPolicy.ts (a poisoned observe that throws cannot escape the hook's try/catch). The logged
 *     nudge stays within the clamp the file declares; 0.03 is the DEFAULT clamp (params.clamp is a settable
 *     file parameter, MAX_V3_CLAMP 0.1 is the deliberate hard ceiling), not a cap.
 *
 * Running alone: every test passes on its own with --test-name-pattern. The (a) tests that need the meta-*
 * catalog rows seed them themselves (seedMetaRows). The only order rule: the "cold DB path" test must run
 * before anything calls saveModelsDevCapabilities in the same process (it reads rows straight from SQLite);
 * it is the first test in the file, so selecting it with others keeps it first.
 *
 * Isolation: replayIsolation points DATA_DIR at a throwaway directory (it refuses the live ~/.omniroute path);
 * every file this test writes is under os.tmpdir() and removed in test.after. A FIFO is only ever opened in a
 * killable child process. No network, no provider, no Ollama.
 */
import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { getDbInstance, resetDbInstance } from "@/lib/db/core";
import {
  clearModelsDevCapabilities,
  ensureCapabilitiesTable,
  saveModelsDevCapabilities,
} from "../../src/lib/modelsDevSync.ts";
import {
  getResolvedModelCapabilities,
  supportsToolCalling,
} from "../../src/lib/modelCapabilities.ts";
import {
  filterTargetsByRequestCompatibility,
  providerSupportsEmulatedToolCalling,
} from "../../open-sse/services/combo/comboStructure.ts";
import { resolveAutoStrategyOrder } from "../../open-sse/services/combo/resolveAutoStrategy.ts";
import { replaceModelIntelligenceBySource } from "../../src/lib/db/modelIntelligence.ts";
import {
  QUALITY_CATEGORY_PLAN,
  QUALITY_SOURCE,
  parseLeaderboardPage,
  transformQualitySnapshot,
} from "../../src/lib/qualityScoreSync.ts";
import { invalidateFitnessCache } from "../../open-sse/services/autoCombo/taskFitness.ts";
import { rankFitFirstFreeCandidates } from "../../open-sse/services/autoCombo/fitFirstPolicy.ts";
import { fairSelectionSettings } from "../../open-sse/services/autoCombo/fairSelectionSettings.ts";
import { deriveRequestClass } from "../../open-sse/services/autoCombo/requestClass.ts";
import {
  DEFAULT_SIMPLE_QUALITY_FLOOR,
  type TieredSettings,
} from "../../open-sse/services/autoCombo/tieredSelection.ts";
import {
  DEFAULT_V3_CLAMP,
  MAX_EVIDENCE_FILE_BYTES,
  MAX_V3_CLAMP,
  MAX_V3_MODELS,
  buildDeltaTable,
  createShadowRuntime,
  nudgeDelta,
  parseEvidenceFile,
  resetV3ShadowRuntimeForTests,
  shrunkRate,
  v3ShadowRuntime,
  type ShadowEntry,
  type ShadowFs,
} from "../../open-sse/services/autoCombo/v3EvidenceShadow.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "retry-path-5-"));
const READONLY_DIRS: string[] = [];
test.after(() => {
  delete process.env.ROUTING_QUALITY_FIRST;
  delete process.env.ROUTING_TIERED_WEIGHTS;
  delete process.env.ROUTING_V3_EVIDENCE_SHADOW;
  delete process.env.ROUTING_V3_EVIDENCE_FILE;
  delete process.env.ROUTING_V3_EVIDENCE_SHADOW_LOG;
  resetV3ShadowRuntimeForTests();
  for (const dir of READONLY_DIRS) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* already gone */
    }
  }
  resetDbInstance();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ===========================================================================================
// Part (a): tool capability when metadata is missing
// ===========================================================================================

type CapabilityRow = {
  tool_call: boolean | null | undefined | string;
  limit_context: number;
};
function capabilityEntry(overrides: Partial<CapabilityRow> = {}) {
  return {
    tool_call: null,
    reasoning: null,
    attachment: null,
    structured_output: null,
    temperature: null,
    modalities_input: "[]",
    modalities_output: "[]",
    knowledge_cutoff: null,
    release_date: null,
    last_updated: null,
    status: null,
    family: null,
    open_weights: null,
    limit_context: 100_000,
    limit_input: null,
    limit_output: null,
    interleaved_field: null,
    ...overrides,
  };
}

const TOOLS_BODY = {
  messages: [{ role: "user", content: "hi" }],
  tools: [{ type: "function", function: { name: "lookup", parameters: {} } }],
};
const silentLog = { info() {}, warn() {}, error() {}, debug() {} };
const targetOf = (id: string) => ({
  kind: "model" as const,
  stepId: id,
  executionKey: id,
  modelStr: id,
  provider: id.split("/")[0],
  providerId: null,
  connectionId: null,
  weight: 1,
  label: null,
});
const candidateOf = (id: string) => ({
  kind: "model",
  stepId: id,
  executionKey: id,
  modelStr: id,
  provider: id.split("/")[0],
  model: id.split("/").slice(1).join("/"),
  quotaRemaining: 100,
  quotaTotal: 100,
  circuitBreakerState: "CLOSED",
  costPer1MTokens: 0,
  p95LatencyMs: 100,
  latencyStdDev: 1,
  errorRate: 0,
});

/** The meta-* rows every (a) test below reads; idempotent, so each test passes on its own. */
function seedMetaRows() {
  saveModelsDevCapabilities({
    openai: {
      "meta-true": capabilityEntry({ tool_call: true }),
      "meta-false": capabilityEntry({ tool_call: false }),
      "meta-null": capabilityEntry({ tool_call: null }),
      "meta-undefined": capabilityEntry({ tool_call: undefined }),
      // Not reachable through the models.dev transform (`?? null`), but the saver is a public function.
      "meta-string-false": capabilityEntry({ tool_call: "false" }),
    },
  } as never);
}

test("(a) cold DB path: only integer 1 / 0 become true / false; NULL, malformed and absent rows stay unknown (null), and the name heuristic then decides toolCalling", () => {
  // Cold path = the in-process catalog cache is not loaded yet, so rows are read straight from SQLite
  // (this test must run before anything calls saveModelsDevCapabilities in this process).
  ensureCapabilitiesTable();
  const insert = getDbInstance().prepare(
    "INSERT INTO model_capabilities (provider, model_id, tool_call, limit_context) VALUES (?, ?, ?, 100000)"
  );
  const rows: Array<[string, number | string | null]> = [
    ["cold-true", 1],
    ["cold-false", 0],
    ["cold-null", null],
    ["cold-malformed-yes", "yes"],
    ["cold-malformed-true-string", "true"],
    ["cold-malformed-two", 2],
    ["cold-malformed-empty", ""],
    ["cold-malformed-negative", -1],
  ];
  for (const [model, value] of rows) insert.run("openai", model, value);

  const verdict = (model: string) => {
    const caps = getResolvedModelCapabilities(`openai/${model}`);
    return { supportsTools: caps.supportsTools, toolCalling: caps.toolCalling };
  };
  assert.deepEqual(verdict("cold-true"), { supportsTools: true, toolCalling: true });
  assert.deepEqual(verdict("cold-false"), { supportsTools: false, toolCalling: false });
  for (const [model] of rows.slice(2)) {
    assert.deepEqual(
      verdict(model),
      { supportsTools: null, toolCalling: true },
      `${model}: unknown metadata is reported unknown by supportsTools but capable by toolCalling`
    );
  }
  // No row at all: same thing.
  assert.deepEqual(verdict("cold-absent"), { supportsTools: null, toolCalling: true });
});

test("(a) name heuristic with NO metadata: a blocklist of non-chat names, default capable, substring match", () => {
  const verdict = (id: string) => {
    const caps = getResolvedModelCapabilities(id);
    return [caps.supportsTools, caps.toolCalling, supportsToolCalling(id)];
  };
  // A brand-new unknown model with no metadata and an innocent name is treated as tool-capable.
  assert.deepEqual(verdict("openai/brand-new-model-x"), [null, true, true]);
  assert.deepEqual(verdict("nvidia/brand-new-model-x"), [null, true, true]);
  // Non-chat names are blocked, case-insensitively.
  for (const id of [
    "openai/whisper-unlisted",
    "openai/Acme-EMBEDDING-v9",
    "openai/flux-nano",
    "openai/my-rerank-model",
  ]) {
    assert.deepEqual(verdict(id), [null, false, false], id);
  }
  // The block is a plain substring test: a chat model whose name merely contains "veo-" is treated as incapable.
  assert.deepEqual(verdict("acme/cheveo-7b"), [null, false, false]);
  // Empty input never reaches the heuristic.
  assert.equal(supportsToolCalling(""), false);
  assert.equal(supportsToolCalling("   "), false);
});

test("(a) metadata states in the in-process catalog cache and the persisted row (true / false / null / undefined / malformed)", () => {
  seedMetaRows();
  const verdict = (model: string) => {
    const caps = getResolvedModelCapabilities(`openai/${model}`);
    return { supportsTools: caps.supportsTools, toolCalling: caps.toolCalling };
  };
  assert.deepEqual(verdict("meta-true"), { supportsTools: true, toolCalling: true });
  assert.deepEqual(verdict("meta-false"), { supportsTools: false, toolCalling: false });
  assert.deepEqual(verdict("meta-null"), { supportsTools: null, toolCalling: true });
  assert.deepEqual(
    verdict("meta-undefined"),
    { supportsTools: null, toolCalling: true },
    "in the live cache an undefined field is unknown"
  );
  // A malformed string is normalized on save (12-20 hardening): the string "false" is false, not truthy.
  assert.deepEqual(verdict("meta-string-false"), { supportsTools: false, toolCalling: false });
  assert.equal(supportsToolCalling("openai/meta-string-false"), false);

  const stored = getDbInstance()
    .prepare("SELECT model_id, tool_call FROM model_capabilities")
    .all() as Array<{ model_id: string; tool_call: number | null }>;
  const byId = Object.fromEntries(stored.map((row) => [row.model_id, row.tool_call]));
  assert.equal(byId["meta-true"], 1);
  assert.equal(byId["meta-false"], 0);
  assert.equal(byId["meta-null"], null);
  assert.equal(
    byId["meta-undefined"],
    null,
    "persisted: an undefined verdict is written as NULL (unknown), same as null (12-20 hardening)"
  );
});

test("(a) the registry or static spec outranks the specialty name block: a TTS model counts as tool-capable", () => {
  const caps = getResolvedModelCapabilities("openai/gpt-4o-mini-tts");
  assert.equal(caps.supportsTools, true, "a static spec resolved through the model family");
  assert.equal(caps.toolCalling, true);
  // The same name with no spec match would be blocked; the explicit non-chat cousins stay blocked.
  assert.equal(getResolvedModelCapabilities("openai/tts-1").toolCalling, false);
  assert.equal(getResolvedModelCapabilities("openai/whisper-1").toolCalling, false);
});

const POOL_IDS = [
  "openai/meta-true",
  "openai/meta-false",
  "openai/meta-null",
  "openai/meta-undefined",
  "openai/meta-string-false",
  "openai/meta-absent",
  "openai/whisper-absent",
  "openai/brand-new-model-x",
  "openai/gpt-4o-mini-tts",
];

test("(a) combo request-compatibility filter (real function): unknown metadata is KEPT for a tool request", () => {
  seedMetaRows();
  const kept = filterTargetsByRequestCompatibility(
    POOL_IDS.map(targetOf) as never,
    TOOLS_BODY,
    silentLog as never,
    "retry-path-5",
    { failOpen: false }
  ).map((t) => t.modelStr);
  assert.deepEqual(kept, [
    "openai/meta-true",
    "openai/meta-null",
    "openai/meta-undefined",
    "openai/meta-absent",
    "openai/brand-new-model-x",
    "openai/gpt-4o-mini-tts",
  ]);
  assert.ok(!kept.includes("openai/meta-false"), "explicit false is dropped");
  assert.ok(!kept.includes("openai/meta-string-false"), "the malformed string 'false' is dropped");
  assert.ok(!kept.includes("openai/whisper-absent"), "name-blocked unknown is dropped");
});

test("(a) auto-strategy tool prefilter (real resolveAutoStrategyOrder): unknown metadata is KEPT for a tool request", async () => {
  seedMetaRows();
  const ids = [
    "openai/meta-false",
    "openai/meta-null",
    "openai/brand-new-model-x",
    "openai/whisper-absent",
  ];
  const result = await resolveAutoStrategyOrder({
    orderedTargets: ids.map(targetOf) as never,
    body: TOOLS_BODY,
    combo: { id: "c5", name: "auto-capability", config: {} } as never,
    settings: null,
    config: {},
    relayOptions: null,
    resilienceSettings: { quotaPreflight: { enabled: false } } as never,
    log: silentLog as never,
    buildAutoCandidates: (async (targets: Array<{ modelStr: string }>) =>
      targets.map((t) => candidateOf(t.modelStr))) as never,
  });
  assert.ok("orderedTargets" in result, "no early error response");
  assert.deepEqual(
    (result as { orderedTargets: Array<{ modelStr: string }> }).orderedTargets
      .map((t) => t.modelStr)
      .sort(),
    ["openai/brand-new-model-x", "openai/meta-null"]
  );
});

async function rankForTools(ids: string[], settings = fairSelectionSettings()) {
  return rankFitFirstFreeCandidates({
    candidates: ids.map(candidateOf) as never,
    body: TOOLS_BODY,
    zeroAdditionalCostProviders: ["openai"],
    settings,
    now: 1_800_000_000_000,
  });
}
const excludedReasons = (d: Awaited<ReturnType<typeof rankForTools>>) =>
  Object.fromEntries(d.excluded.map((e) => [`${e.provider}/${e.model}`, e.reason]));

test("(a) fit-first ranker (real function): unknown metadata is EXCLUDED for a tool request, so the two verdicts differ", async () => {
  seedMetaRows();
  const decision = await rankForTools(POOL_IDS);
  const ranked = decision.ranked.map((e) => `${e.candidate.provider}/${e.candidate.model}`).sort();
  assert.deepEqual(ranked, ["openai/gpt-4o-mini-tts", "openai/meta-true"].sort());
  const reasons = excludedReasons(decision);
  for (const id of [
    "openai/meta-false",
    "openai/meta-null",
    "openai/meta-undefined",
    "openai/meta-string-false",
    "openai/meta-absent",
    "openai/whisper-absent",
    "openai/brand-new-model-x",
  ]) {
    assert.equal(reasons[id], "capability_unverified_tools", id);
  }
  // Two verdicts, stated once: the same unknown model passes the combo prefilter and fails the ranker.
  const unknown = "openai/brand-new-model-x";
  const comboKeeps = filterTargetsByRequestCompatibility(
    [targetOf(unknown)] as never,
    TOOLS_BODY,
    silentLog as never,
    "retry-path-5",
    { failOpen: false }
  );
  assert.equal(comboKeeps.length, 1);
  assert.equal(reasons[unknown], "capability_unverified_tools");
});

test("(a) ROUTING_TOOLS_FROM_CATALOG: an unknown own verdict is settled by other hosts' rows of the same model id; any explicit false wins", async () => {
  saveModelsDevCapabilities({
    openai: {},
    otherhost: {
      "catalog-yes": capabilityEntry({ tool_call: true }),
      "catalog-no": capabilityEntry({ tool_call: false }),
      "catalog-mixed": capabilityEntry({ tool_call: true }),
    },
    thirdhost: { "catalog-mixed": capabilityEntry({ tool_call: false }) },
  } as never);
  const ids = [
    "openai/catalog-yes",
    "openai/catalog-no",
    "openai/catalog-mixed",
    "openai/catalog-none",
  ];
  const off = await rankForTools(ids, { ...fairSelectionSettings(), toolsFromCatalog: false });
  assert.deepEqual(off.ranked, [], "flag off: every unknown is excluded");
  const on = await rankForTools(ids, { ...fairSelectionSettings(), toolsFromCatalog: true });
  assert.deepEqual(
    on.ranked.map((e) => e.candidate.model),
    ["catalog-yes"],
    "only the model whose other rows say true and none says false is admitted"
  );
  const reasons = excludedReasons(on);
  assert.equal(reasons["openai/catalog-no"], "capability_unverified_tools");
  assert.equal(reasons["openai/catalog-mixed"], "capability_unverified_tools");
  assert.equal(reasons["openai/catalog-none"], "capability_unverified_tools");
  clearModelsDevCapabilities();
});

test("(a) emulated-tool provider (chatgpt-web, registry toolCalling false) is KEPT for a tool request by all three real paths, while an explicit-false model of a normal provider is not", async () => {
  seedMetaRows();
  const emulated = "chatgpt-web/gpt-5.5";
  const plain = "openai/meta-false";
  // Preconditions: both resolve to an explicit "no tools", and only the provider tells them apart.
  assert.equal(getResolvedModelCapabilities(emulated).supportsTools, false);
  assert.equal(getResolvedModelCapabilities(plain).supportsTools, false);
  assert.equal(providerSupportsEmulatedToolCalling("chatgpt-web"), true);
  assert.equal(providerSupportsEmulatedToolCalling("openai"), false);

  const comboKept = filterTargetsByRequestCompatibility(
    [targetOf(emulated), targetOf(plain)] as never,
    TOOLS_BODY,
    silentLog as never,
    "retry-path-5",
    { failOpen: false }
  ).map((t) => t.modelStr);
  assert.deepEqual(comboKept, [emulated], "combo compatibility filter");

  const auto = await resolveAutoStrategyOrder({
    orderedTargets: [targetOf(emulated), targetOf(plain)] as never,
    body: TOOLS_BODY,
    combo: { id: "c5e", name: "auto-emulated", config: {} } as never,
    settings: null,
    config: {},
    relayOptions: null,
    resilienceSettings: { quotaPreflight: { enabled: false } } as never,
    log: silentLog as never,
    buildAutoCandidates: (async (targets: Array<{ modelStr: string }>) =>
      targets.map((t) => candidateOf(t.modelStr))) as never,
  });
  assert.ok("orderedTargets" in auto, "no early error response");
  assert.deepEqual(
    (auto as { orderedTargets: Array<{ modelStr: string }> }).orderedTargets.map((t) => t.modelStr),
    [emulated],
    "auto-strategy prefilter"
  );

  const decision = await rankFitFirstFreeCandidates({
    candidates: [emulated, plain].map(candidateOf) as never,
    body: TOOLS_BODY,
    zeroAdditionalCostProviders: ["openai", "chatgpt-web"],
    settings: fairSelectionSettings(),
    now: 1_800_000_000_000,
  });
  assert.deepEqual(
    decision.ranked.map((e) => `${e.candidate.provider}/${e.candidate.model}`),
    [emulated],
    "fit-first ranker"
  );
  assert.equal(excludedReasons(decision)[plain], "capability_unverified_tools");
});

test(
  "(a) missing metadata is reported as unknown, not converted to capable",
  {
    todo: "DESIGN DECISION, not closed (12-20): making toolCalling null for unknown metadata flips the fail-open combo/auto prefilters (comboStructure.ts, resolveAutoStrategy.ts, dispatchPrelude.ts read it as a boolean). See the builder report.",
  },
  () => {
    saveModelsDevCapabilities({ openai: { "meta-null": capabilityEntry() } } as never);
    const caps = getResolvedModelCapabilities("openai/meta-null");
    assert.equal(caps.supportsTools, null);
    assert.equal(caps.toolCalling, null, "toolCalling must stay unknown when nothing is known");
  }
);

test(
  "(a) design proposal: one verdict for a model with no metadata across combo prefilter and ranker",
  {
    todo: "design proposal, not a bug: the ranker rejecting unknown is by design and the prefilters are fail-open on purpose",
  },
  async () => {
    const unknown = "openai/brand-new-model-x";
    const comboKeeps =
      filterTargetsByRequestCompatibility(
        [targetOf(unknown)] as never,
        TOOLS_BODY,
        silentLog as never,
        "retry-path-5",
        { failOpen: false }
      ).length === 1;
    const rankerKeeps = (await rankForTools([unknown])).ranked.length === 1;
    assert.equal(comboKeeps, rankerKeeps);
  }
);

test("(a) an undefined verdict is stored as unknown (NULL), not as explicitly incapable (0); hardening, on by default", () => {
  saveModelsDevCapabilities({
    openai: {
      "meta-undefined": capabilityEntry({ tool_call: undefined }),
      "meta-true": capabilityEntry({ tool_call: true }),
      "meta-false": capabilityEntry({ tool_call: false }),
      "meta-null": capabilityEntry({ tool_call: null }),
    },
  } as never);
  const row = (id: string) =>
    getDbInstance()
      .prepare("SELECT tool_call FROM model_capabilities WHERE model_id = ?")
      .get(id) as { tool_call: number | null };
  assert.equal(row("meta-undefined").tool_call, null);
  // Every value the models.dev transform can produce is stored exactly as before.
  assert.equal(row("meta-true").tool_call, 1);
  assert.equal(row("meta-false").tool_call, 0);
  assert.equal(row("meta-null").tool_call, null);
  assert.equal(getResolvedModelCapabilities("openai/meta-undefined").supportsTools, null);
});

test("(a) a malformed string verdict is normalized to boolean or unknown before use (DB row and in-memory cache agree); hardening, on by default", () => {
  saveModelsDevCapabilities({
    openai: {
      "meta-string-false": capabilityEntry({ tool_call: "false" }),
      "meta-string-zero": capabilityEntry({ tool_call: "0" }),
      "meta-string-true": capabilityEntry({ tool_call: "true" }),
      "meta-garbage": capabilityEntry({ tool_call: "maybe" }),
    },
  } as never);
  const supports = (id: string) => getResolvedModelCapabilities(`openai/${id}`).supportsTools;
  assert.equal(supports("meta-string-false"), false, "the string 'false' is not truthy");
  assert.equal(supports("meta-string-zero"), false);
  assert.equal(supports("meta-string-true"), true);
  assert.equal(supports("meta-garbage"), null, "unrecognized values are unknown, not capable");
  const stored = getDbInstance()
    .prepare("SELECT tool_call FROM model_capabilities WHERE model_id = 'meta-string-false'")
    .get() as { tool_call: number | null };
  assert.equal(stored.tool_call, 0);
});

test("(a) every boolean capability column is normalized on save (reasoning, attachment, structured_output, temperature, open_weights, not only tool_call); hardening, on by default", () => {
  saveModelsDevCapabilities({
    openai: {
      "norm-strings-false": capabilityEntry({
        tool_call: "false",
        reasoning: "false",
        attachment: "0",
        structured_output: "false",
        temperature: "0",
        open_weights: "false",
      } as never),
      "norm-strings-true": capabilityEntry({
        reasoning: "true",
        attachment: "1",
        structured_output: "true",
        temperature: "1",
        open_weights: "true",
      } as never),
      "norm-undefined": capabilityEntry({
        reasoning: undefined,
        attachment: undefined,
        structured_output: undefined,
        temperature: undefined,
        open_weights: undefined,
      } as never),
    },
  } as never);
  const row = (id: string) =>
    getDbInstance()
      .prepare(
        "SELECT reasoning, attachment, structured_output, temperature, open_weights FROM model_capabilities WHERE model_id = ?"
      )
      .get(id) as Record<string, number | null>;
  assert.deepEqual(
    { ...row("norm-strings-false") },
    {
      reasoning: 0,
      attachment: 0,
      structured_output: 0,
      temperature: 0,
      open_weights: 0,
    }
  );
  assert.deepEqual(
    { ...row("norm-strings-true") },
    {
      reasoning: 1,
      attachment: 1,
      structured_output: 1,
      temperature: 1,
      open_weights: 1,
    }
  );
  assert.deepEqual(
    { ...row("norm-undefined") },
    {
      reasoning: null,
      attachment: null,
      structured_output: null,
      temperature: null,
      open_weights: null,
    }
  );
  // The in-memory cache the resolver reads agrees with the DB rows.
  const f = getResolvedModelCapabilities("openai/norm-strings-false");
  assert.equal(f.supportsThinking, false);
  assert.equal(f.openWeights, false);
  assert.equal(f.structuredOutput, false);
  assert.equal(f.temperature, false);
  assert.equal(f.attachment, false);
  const t = getResolvedModelCapabilities("openai/norm-strings-true");
  assert.equal(t.supportsThinking, true);
  assert.equal(t.openWeights, true);
  const u = getResolvedModelCapabilities("openai/norm-undefined");
  assert.equal(u.openWeights, null);
  assert.equal(u.structuredOutput, null);
});

function withNameStrict<T>(value: string | undefined, fn: () => T): T {
  const saved = process.env.ROUTING_CAPABILITY_NAME_STRICT;
  if (value === undefined) delete process.env.ROUTING_CAPABILITY_NAME_STRICT;
  else process.env.ROUTING_CAPABILITY_NAME_STRICT = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.ROUTING_CAPABILITY_NAME_STRICT;
    else process.env.ROUTING_CAPABILITY_NAME_STRICT = saved;
  }
}

test("(a) a specialty model name stays incapable even when a model-family spec matches it (ROUTING_CAPABILITY_NAME_STRICT)", async () => {
  clearModelsDevCapabilities();
  withNameStrict("1", () => {
    const caps = getResolvedModelCapabilities("openai/gpt-4o-mini-tts");
    assert.equal(caps.supportsTools, false);
    assert.equal(caps.toolCalling, false);
    // The real chat model of the same family is untouched.
    assert.equal(getResolvedModelCapabilities("openai/gpt-4o-mini").supportsTools, true);
    assert.equal(getResolvedModelCapabilities("openai/gpt-4o-mini").toolCalling, true);
  });
  // Through the real ranker: the TTS model is no longer ranked for a tool request.
  const saved = process.env.ROUTING_CAPABILITY_NAME_STRICT;
  process.env.ROUTING_CAPABILITY_NAME_STRICT = "1";
  try {
    const decision = await rankForTools(["openai/gpt-4o-mini-tts", "openai/gpt-4o-mini"]);
    assert.deepEqual(
      decision.ranked.map((e) => e.candidate.model),
      ["gpt-4o-mini"]
    );
    assert.equal(
      excludedReasons(decision)["openai/gpt-4o-mini-tts"],
      "capability_unverified_tools"
    );
  } finally {
    if (saved === undefined) delete process.env.ROUTING_CAPABILITY_NAME_STRICT;
    else process.env.ROUTING_CAPABILITY_NAME_STRICT = saved;
  }
  // Explicit synced metadata still beats the name (a catalog row that says true is trusted).
  saveModelsDevCapabilities({
    openai: { "gpt-4o-mini-tts": capabilityEntry({ tool_call: true }) },
  } as never);
  withNameStrict("1", () => {
    assert.equal(getResolvedModelCapabilities("openai/gpt-4o-mini-tts").supportsTools, true);
  });
  clearModelsDevCapabilities();
});

test("(a) flag off (unset, 0, garbage): the spec still wins for gpt-4o-mini-tts and the 'veo-' substring still blocks, exactly as characterized", () => {
  clearModelsDevCapabilities();
  for (const v of [undefined, "0", "no", "maybe"]) {
    withNameStrict(v, () => {
      assert.equal(
        getResolvedModelCapabilities("openai/gpt-4o-mini-tts").toolCalling,
        true,
        String(v)
      );
      assert.equal(getResolvedModelCapabilities("acme/cheveo-7b").toolCalling, false, String(v));
    });
  }
});

test("(a) a chat model whose name merely contains a blocklist fragment is not declared incapable when it has no metadata (ROUTING_CAPABILITY_NAME_STRICT)", () => {
  clearModelsDevCapabilities();
  withNameStrict("1", () => {
    for (const id of ["acme/cheveo-7b", "acme/reflux-7b"])
      assert.notEqual(getResolvedModelCapabilities(id).toolCalling, false, id);
    // Real specialty names, with and without a provider prefix, stay blocked.
    for (const id of [
      "google/veo-3",
      "veo-3",
      "models/veo-3.1",
      "google/veo-3.0-generate",
      "black-forest-labs/flux-1-dev",
      "acme/flux-schnell",
      "openai/tts-1-hd",
      "openai/whisper-1",
      "google/textembedding-gecko",
      "openai/text-embedding-3-small",
    ])
      assert.equal(getResolvedModelCapabilities(id).toolCalling, false, id);
  });
});

// ===========================================================================================
// Part (b): hostile evidence file against the real tiered ranking
// ===========================================================================================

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

const MIN = 60_000;
type Pair = readonly [string, string];
const OPUS: Pair = ["claude", "claude-opus-4-7"];
const FLASH: Pair = ["gemini", "gemini-3-flash-preview"];
const HAIKU: Pair = ["claude", "claude-haiku-4-5-20251001"];
const GROQ: Pair = ["groq", "openai/gpt-oss-120b"];
const GEMMA: Pair = ["nvidia", "google/gemma-3-4b-it"];
const ALL: Pair[] = [OPUS, FLASH, HAIKU, GROQ, GEMMA];
const id = (pair: Pair) => pair.join("/");

const BODIES: Record<string, Record<string, unknown>> = {
  simple: { stream: true, messages: [{ role: "user", content: "hi, how are you?" }] },
  medium: {
    stream: true,
    messages: [{ role: "user", content: "Write a polite note to my landlord. ".repeat(80) }],
  },
};

function speed(pair: Pair, latencyMs: number, cls: string, n = 12) {
  for (let i = 0; i < n; i++) {
    getDbInstance()
      .prepare(
        `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, status, success,
           latency_ms, ttft_ms, error_code, source, request_class, timestamp)
         VALUES (?, ?, 40, 60, '200', 1, ?, ?, NULL, NULL, ?, ?)`
      )
      .run(
        pair[0],
        pair[1],
        latencyMs,
        latencyMs,
        cls,
        new Date(Date.now() - (30 + i) * MIN).toISOString()
      );
  }
}
function seedSpeed() {
  getDbInstance().prepare("DELETE FROM usage_history").run();
  for (const body of Object.values(BODIES)) {
    const cls = deriveRequestClass(body)!;
    speed(OPUS, 9_000, cls);
    speed(FLASH, 2_500, cls);
    speed(HAIKU, 2_600, cls);
    speed(GROQ, 2_400, cls);
    speed(GEMMA, 2_000, cls);
  }
}

const TIERED: TieredSettings = {
  enabled: true,
  evidenceFloor: false,
  simpleQualityFloor: DEFAULT_SIMPLE_QUALITY_FLOOR,
  explorationShare: 0,
};

async function rank(pairs: Pair[], body: Record<string, unknown>, conversationKey: string) {
  const { buildAutoCandidates } = await import("../../open-sse/services/combo.ts");
  const candidates = (await buildAutoCandidates(
    pairs.map(([provider, model]) => ({
      kind: "model",
      provider,
      modelStr: `${provider}/${model}`,
      stepId: `${provider}/${model}`,
      executionKey: `${provider}/${model}`,
      connectionId: null,
    })) as never,
    "retry-path-5",
    null,
    undefined,
    null,
    true,
    { requestClass: deriveRequestClass(body) }
  )) as never as Parameters<typeof rankFitFirstFreeCandidates>[0]["candidates"];
  return rankFitFirstFreeCandidates({
    candidates,
    body,
    zeroAdditionalCostProviders: [...new Set(pairs.map(([p]) => p))],
    settings: fairSelectionSettings(),
    tiered: TIERED,
    conversationKey,
    now: 1_800_000_000_000,
  });
}
type Decision = Awaited<ReturnType<typeof rank>>;

/** Everything a caller can observe about a decision: order, factors (all scores), tie-breakers, exclusions. */
const observable = (d: Decision) =>
  JSON.stringify({
    ranked: d.ranked.map((e) => [e.candidate.provider, e.candidate.model, e.factors, e.tieBreaker]),
    excluded: d.excluded,
    taskLevel: d.taskLevel,
    taskType: d.taskType,
  });
const order = (d: Decision) => d.ranked.map((e) => `${e.candidate.provider}/${e.candidate.model}`);

/** Valid evidence for the pool, built to push scores as far as the file format allows. */
const POOL_MODELS = {
  [id(OPUS)]: { rate: 0.99, n: 400, banded: true },
  [id(FLASH)]: { rate: 0.7, n: 400, banded: true },
  [id(HAIKU)]: { rate: 0.95, n: 400, banded: true },
  [id(GROQ)]: { rate: 0.6, n: 400, banded: true },
  [id(GEMMA)]: { rate: 0, n: 400, banded: true },
};
const evidenceText = (models: Record<string, unknown> = POOL_MODELS, params?: unknown) =>
  JSON.stringify({
    version: 1,
    source: "retry-path-5",
    generated: "2026-12-18",
    ...(params === undefined ? {} : { params }),
    models,
  });
const OPUS_ENTRY = `"${id(OPUS)}":{"rate":0.99,"n":400,"banded":true}`;
const GEMMA_ENTRY = `"${id(GEMMA)}":{"rate":0,"n":400,"banded":true}`;

type HostileCase = {
  name: string;
  /** Writes whatever the case needs under `dir` and returns the path to put in the env var. */
  make(dir: string): string;
  /** true: the evidence is accepted and the shadow really runs; false: the shadow must do nothing. */
  loads: boolean;
};
const write = (dir: string, name: string, text: string) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, text);
  return file;
};
const withPaddedSize = (text: string, bytes: number) => text + " ".repeat(bytes - text.length);

const HOSTILE: HostileCase[] = [
  {
    name: "baseline valid evidence",
    make: (dir) => write(dir, "ok.json", evidenceText()),
    loads: true,
  },
  {
    name: "huge but valid n (1e308) and extreme rates 0 and 1",
    make: (dir) =>
      write(
        dir,
        "huge-n.json",
        evidenceText({
          [id(OPUS)]: { rate: 1, n: 1e308, banded: true },
          [id(GEMMA)]: { rate: 0, n: 1e308, banded: true },
          [id(FLASH)]: { rate: 1, n: Number.MAX_SAFE_INTEGER, banded: true },
        })
      ),
    loads: true,
  },
  {
    name: "rate 1e999 (parses to Infinity)",
    make: (dir) =>
      write(
        dir,
        "inf-rate.json",
        `{"version":1,"models":{"${id(OPUS)}":{"rate":1e999,"n":400,"banded":true}}}`
      ),
    loads: false,
  },
  {
    name: "n 1e999 (parses to Infinity)",
    make: (dir) =>
      write(
        dir,
        "inf-n.json",
        `{"version":1,"models":{"${id(OPUS)}":{"rate":0.5,"n":1e999,"banded":true}}}`
      ),
    loads: false,
  },
  {
    name: "literal NaN and Infinity tokens (not JSON)",
    make: (dir) =>
      write(
        dir,
        "nan-token.json",
        `{"version":1,"models":{"${id(OPUS)}":{"rate":NaN,"n":Infinity,"banded":true}}}`
      ),
    loads: false,
  },
  {
    name: "numbers as the strings 'NaN' and 'Infinity'",
    make: (dir) =>
      write(
        dir,
        "nan-string.json",
        evidenceText({ [id(OPUS)]: { rate: "NaN", n: "Infinity", banded: true } })
      ),
    loads: false,
  },
  {
    name: "negative rate",
    make: (dir) =>
      write(
        dir,
        "neg-rate.json",
        evidenceText({ [id(OPUS)]: { rate: -0.5, n: 400, banded: true } })
      ),
    loads: false,
  },
  {
    name: "negative n",
    make: (dir) =>
      write(dir, "neg-n.json", evidenceText({ [id(OPUS)]: { rate: 0.5, n: -400, banded: true } })),
    loads: false,
  },
  {
    name: "fractional n",
    make: (dir) =>
      write(dir, "frac-n.json", evidenceText({ [id(OPUS)]: { rate: 0.5, n: 1.5, banded: true } })),
    loads: false,
  },
  {
    name: "negative clamp, negative k, negative shrink_ks",
    make: (dir) =>
      write(
        dir,
        "neg-params.json",
        evidenceText(POOL_MODELS, { k: -1, clamp: -0.5, shrink_ks: -40 })
      ),
    loads: false,
  },
  {
    name: "params above the hard ceilings (k 1.01)",
    make: (dir) => write(dir, "k-high.json", evidenceText(POOL_MODELS, { k: 1.01 })),
    loads: false,
  },
  {
    name: "params above the hard ceilings (clamp 0.11)",
    make: (dir) => write(dir, "clamp-high.json", evidenceText(POOL_MODELS, { clamp: 0.11 })),
    loads: false,
  },
  {
    name: "params at the hard ceilings (k 1, clamp 0.1, shrink_ks 10000)",
    make: (dir) =>
      write(
        dir,
        "ceiling.json",
        evidenceText(POOL_MODELS, { k: 1, clamp: 0.1, shrink_ks: 10_000 })
      ),
    loads: true,
  },
  {
    name: "banded true with rate 5",
    make: (dir) =>
      write(dir, "rate5.json", evidenceText({ [id(OPUS)]: { rate: 5, n: 400, banded: true } })),
    loads: false,
  },
  {
    name: "banded as a string and as a number",
    make: (dir) =>
      write(
        dir,
        "banded-type.json",
        evidenceText({ [id(OPUS)]: { rate: 0.9, n: 400, banded: "true" } })
      ),
    loads: false,
  },
  {
    name: "ci inverted",
    make: (dir) =>
      write(
        dir,
        "ci-inverted.json",
        evidenceText({ [id(OPUS)]: { rate: 0.9, n: 400, banded: true, ci: [1, 0] } })
      ),
    loads: false,
  },
  {
    name: "__proto__ as a model key",
    make: (dir) =>
      write(
        dir,
        "proto-model-key.json",
        `{"version":1,"models":{"__proto__":{"rate":1,"n":1000,"banded":true},${OPUS_ENTRY}}}`
      ),
    loads: false,
  },
  {
    name: "constructor as a model key",
    make: (dir) =>
      write(
        dir,
        "constructor-model-key.json",
        `{"version":1,"models":{"constructor":{"rate":1,"n":1000,"banded":true},${OPUS_ENTRY}}}`
      ),
    loads: false,
  },
  {
    name: "__proto__ and constructor keys inside a valid entry and at the top level",
    make: (dir) =>
      write(
        dir,
        "proto-inside.json",
        `{"version":1,"__proto__":{"polluted":"top"},"constructor":{"prototype":{"polluted":"ctor"}},` +
          `"params":{"__proto__":{"clamp":0.1,"k":1}},"models":{` +
          `"${id(OPUS)}":{"rate":0.99,"n":400,"banded":true,"__proto__":{"banded":false,"rate":0},` +
          `"constructor":{"prototype":{"polluted":"entry"}}},${GEMMA_ENTRY}}}`
      ),
    loads: true,
  },
  {
    name: "model key constructor/constructor and __proto__/x (valid shape, hostile names)",
    make: (dir) =>
      write(
        dir,
        "proto-shaped-keys.json",
        evidenceText({
          ...POOL_MODELS,
          "constructor/constructor": { rate: 1, n: 1000, banded: true },
          "__proto__/x": { rate: 0, n: 1000, banded: true },
        })
      ),
    loads: true,
  },
  {
    name: "v3_id alias that redirects another file entry onto a live candidate",
    make: (dir) =>
      write(
        dir,
        "alias-redirect.json",
        evidenceText({
          "elsewhere/other-model": { rate: 1, n: 1000, banded: true, v3_id: id(OPUS) },
          [id(GEMMA)]: { rate: 0, n: 1000, banded: true },
        })
      ),
    loads: true,
  },
  {
    name: "ambiguous v3_id (two entries share one alias)",
    make: (dir) =>
      write(
        dir,
        "alias-ambiguous.json",
        evidenceText({
          "a/one": { rate: 1, n: 10, banded: true, v3_id: id(OPUS) },
          "a/two": { rate: 0, n: 10, banded: true, v3_id: id(OPUS) },
        })
      ),
    loads: false,
  },
  {
    name: "duplicate keys that differ only in case",
    make: (dir) =>
      write(
        dir,
        "dup-case.json",
        `{"version":1,"models":{"Claude/Claude-Opus-4-7":{"rate":1,"n":10,"banded":true},` +
          `"claude/claude-opus-4-7":{"rate":0,"n":10,"banded":true}}}`
      ),
    loads: false,
  },
  {
    name: "2 MB file (valid JSON padded with whitespace)",
    make: (dir) => write(dir, "two-mb.json", withPaddedSize(evidenceText(), 2 * 1024 * 1024)),
    loads: false,
  },
  {
    name: "5001 models (valid entries, over the model cap)",
    make: (dir) =>
      write(
        dir,
        "too-many.json",
        evidenceText(
          Object.fromEntries(
            Array.from({ length: MAX_V3_MODELS + 1 }, (_, i) => [
              `p${i}/m${i}`,
              { rate: 0.5, n: 1, banded: false },
            ])
          )
        )
      ),
    loads: false,
  },
  {
    name: "invalid JSON (garbage)",
    make: (dir) => write(dir, "garbage.json", "{ not json"),
    loads: false,
  },
  {
    name: "invalid JSON (truncated valid file)",
    make: (dir) => write(dir, "truncated.json", evidenceText().slice(0, 60)),
    loads: false,
  },
  {
    name: "empty file",
    make: (dir) => write(dir, "empty.json", ""),
    loads: false,
  },
  {
    name: "byte order mark before valid JSON",
    make: (dir) => write(dir, "bom.json", "﻿" + evidenceText()),
    loads: false,
  },
  {
    name: "top level is null, an array, a number",
    make: (dir) => write(dir, "toplevel.json", "[null, [], 7]"),
    loads: false,
  },
  {
    name: "wrong version",
    make: (dir) => write(dir, "version.json", evidenceText().replace('"version":1', '"version":2')),
    loads: false,
  },
  {
    name: "a directory instead of a file",
    make: (dir) => {
      const sub = path.join(dir, "evidence-is-a-dir.json");
      fs.mkdirSync(sub);
      return sub;
    },
    loads: false,
  },
  {
    name: "symlink to a valid file",
    make: (dir) => {
      const real = write(dir, "link-target.json", evidenceText());
      const link = path.join(dir, "link-to-valid.json");
      fs.symlinkSync(real, link);
      return link;
    },
    loads: true,
  },
  {
    name: "path with .. segments that resolves to a valid file",
    make: (dir) => {
      write(dir, "traversal-target.json", evidenceText());
      fs.mkdirSync(path.join(dir, "deep"), { recursive: true });
      return path.join(dir, "deep", "..", "deep", "..", "traversal-target.json");
    },
    loads: true,
  },
  {
    name: "dangling symlink",
    make: (dir) => {
      const link = path.join(dir, "dangling.json");
      fs.symlinkSync(path.join(dir, "no-such-target.json"), link);
      return link;
    },
    loads: false,
  },
  {
    name: "symlink loop",
    make: (dir) => {
      const a = path.join(dir, "loop-a.json");
      const b = path.join(dir, "loop-b.json");
      fs.symlinkSync(b, a);
      fs.symlinkSync(a, b);
      return a;
    },
    loads: false,
  },
  {
    name: "symlink to a directory",
    make: (dir) => {
      const target = path.join(dir, "dir-target");
      fs.mkdirSync(target);
      const link = path.join(dir, "link-to-dir.json");
      fs.symlinkSync(target, link);
      return link;
    },
    loads: false,
  },
  {
    name: "/dev/null (special file, size 0)",
    make: () => "/dev/null",
    loads: false,
  },
  {
    name: "file that was removed before the first read",
    make: (dir) => path.join(dir, "removed-before.json"),
    loads: false,
  },
];

const OBSERVE_ENTRIES: ShadowEntry[] = [
  { key: id(OPUS), group: [0, 0, 0], score: 0.5, tieBreaker: "a" },
  { key: id(HAIKU), group: [0, 0, 0], score: 0.49, tieBreaker: "b" },
  { key: id(GEMMA), group: [0, 0, 0], score: 0.1, tieBreaker: "c" },
];

// Taken at module load, before any test parses a hostile file, so it holds for every test run alone.
const prototypeSnapshot = JSON.stringify([
  Object.keys(Object.prototype),
  Object.getOwnPropertyNames(Object.prototype).length,
]);

test("(b) every hostile file, runtime level: observe never throws, loads or goes silent as expected, flush never rejects", async () => {
  for (const hostile of HOSTILE) {
    const dir = fs.mkdtempSync(path.join(TMP, "case-"));
    const file = hostile.make(dir);
    const logFile = path.join(dir, "shadow.jsonl");
    const runtime = createShadowRuntime({
      env: {
        ROUTING_V3_EVIDENCE_FILE: file,
        ROUTING_V3_EVIDENCE_SHADOW_LOG: logFile,
      } as NodeJS.ProcessEnv,
      warn: () => {},
      autoFlush: false,
    });
    assert.doesNotThrow(
      () =>
        runtime.observe({
          entries: OBSERVE_ENTRIES,
          actualKey: id(OPUS),
          tier: "simple",
          requestClass: null,
          decisionKey: null,
        }),
      hostile.name
    );
    const counters = runtime.counters();
    assert.equal(counters.hookErrors, 0, `${hostile.name}: no swallowed exception either`);
    if (hostile.loads) {
      assert.equal(counters.evidenceLoads, 1, `${hostile.name}: evidence accepted`);
      assert.equal(counters.decisions, 1, hostile.name);
    } else {
      assert.equal(counters.evidenceLoads, 0, `${hostile.name}: evidence rejected`);
      assert.equal(counters.noEvidence, 1, hostile.name);
      assert.equal(counters.decisions, 0, hostile.name);
    }
    await assert.doesNotReject(runtime.flush(), hostile.name);
    runtime.reset();
  }
  assert.equal(
    JSON.stringify([
      Object.keys(Object.prototype),
      Object.getOwnPropertyNames(Object.prototype).length,
    ]),
    prototypeSnapshot,
    "Object.prototype unchanged"
  );
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("(b) every hostile file, REAL tiered ranking: flag on decides exactly as flag off (order, scores, head)", async () => {
  seedSpeed();
  const base = { ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" };
  const bodies = ["simple", "medium"];
  const baseline: Record<string, Decision> = {};
  for (const tier of bodies) {
    setEnv(base);
    baseline[tier] = await rank(ALL, BODIES[tier], `hostile-${tier}`);
    assert.match(
      observable(baseline[tier]),
      /tiered_quality_speed/,
      "the tiered ranking was active"
    );
    assert.ok(baseline[tier].ranked.length >= 2);
  }
  for (const hostile of HOSTILE) {
    const dir = fs.mkdtempSync(path.join(TMP, "rank-"));
    const file = hostile.make(dir);
    const logFile = path.join(dir, "shadow.jsonl");
    for (const tier of bodies) {
      setEnv({
        ...base,
        ROUTING_V3_EVIDENCE_SHADOW: "1",
        ROUTING_V3_EVIDENCE_FILE: file,
        ROUTING_V3_EVIDENCE_SHADOW_LOG: logFile,
      });
      const on = await rank(ALL, BODIES[tier], `hostile-${tier}`);
      assert.equal(
        observable(on),
        observable(baseline[tier]),
        `${hostile.name} (${tier}): decision changed with the flag on`
      );
      assert.deepEqual(order(on), order(baseline[tier]), `${hostile.name}: order`);
      assert.equal(order(on)[0], order(baseline[tier])[0], `${hostile.name}: picked model`);
      const counters = v3ShadowRuntime().counters();
      if (hostile.loads) {
        assert.ok(counters.decisions >= 1, `${hostile.name}: the shadow really ran`);
        assert.equal(counters.noEvidence, 0, hostile.name);
      } else {
        assert.equal(counters.decisions, 0, `${hostile.name}: the shadow stayed silent`);
        assert.ok(counters.noEvidence >= 1, hostile.name);
      }
      assert.equal(counters.hookErrors, 0, `${hostile.name}: nothing was swallowed`);
      await assert.doesNotReject(v3ShadowRuntime().flush());
    }
  }
  // Determinism guard: the flag-off decision is still the same after all of the above.
  setEnv(base);
  assert.equal(
    observable(await rank(ALL, BODIES.simple, "hostile-simple")),
    observable(baseline.simple)
  );
  assert.equal(
    JSON.stringify([
      Object.keys(Object.prototype),
      Object.getOwnPropertyNames(Object.prototype).length,
    ]),
    prototypeSnapshot,
    "Object.prototype unchanged after the ranking runs"
  );
});

test("(b) flip-producing hostile files, REAL tiered ranking: the nudge WOULD change the pick (flips >= 1) and the live decision is still identical", async () => {
  seedSpeed();
  const base = { ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" };
  setEnv(base);
  const real = await rank(ALL, BODIES.simple, "hostile-flip");
  const ids = order(real);
  assert.ok(real.ranked[0].factors.score - real.ranked[1].factors.score < 0.2, "fixture can flip");
  // Penalise the live head, reward the runner-up: with k 1, clamp 0.1, shrink_ks 1 the shadow pick flips.
  const flipModels = (n: number) => ({
    [ids[0]]: { rate: 0.2, n, banded: true },
    [ids[1]]: { rate: 0.99, n, banded: true },
    [ids[2]]: { rate: 0.6, n, banded: true },
  });
  const flipParams = { k: 1, clamp: 0.1, shrink_ks: 1 };
  const entry = (key: string, rate: number, n: number, extra = "") =>
    `"${key}":{"rate":${rate},"n":${n},"banded":true${extra}}`;
  const flipCases: Array<{ name: string; make(dir: string): string }> = [
    {
      name: "control (valid flip evidence)",
      make: (dir) => write(dir, "flip.json", evidenceText(flipModels(1000), flipParams)),
    },
    {
      name: "huge n (1e308)",
      make: (dir) => write(dir, "flip-huge.json", evidenceText(flipModels(1e308), flipParams)),
    },
    {
      name: "__proto__ / constructor keys at top level, in params and inside every entry",
      make: (dir) =>
        write(
          dir,
          "flip-proto.json",
          `{"version":1,"__proto__":{"polluted":"top"},"constructor":{"prototype":{"polluted":"ctor"}},` +
            `"params":{"k":1,"clamp":0.1,"shrink_ks":1,"__proto__":{"clamp":0,"k":0}},"models":{` +
            [
              entry(ids[0], 0.2, 1000, `,"__proto__":{"banded":false},"constructor":{"x":1}`),
              entry(ids[1], 0.99, 1000, `,"__proto__":{"rate":0}`),
              entry(ids[2], 0.6, 1000),
              entry("constructor/constructor", 1, 1000),
              entry("__proto__/x", 0, 1000),
            ].join(",") +
            `}}`
        ),
    },
    {
      name: "4000 filler models plus the flip entries",
      make: (dir) =>
        write(
          dir,
          "flip-filler.json",
          evidenceText(
            {
              ...Object.fromEntries(
                Array.from({ length: 4000 }, (_, i) => [
                  `filler${i}/m${i}`,
                  { rate: (i % 100) / 100, n: i, banded: false },
                ])
              ),
              ...flipModels(1000),
            },
            flipParams
          )
        ),
    },
    {
      name: "valid file padded to exactly the 1 MiB cap",
      make: (dir) =>
        write(
          dir,
          "flip-padded.json",
          withPaddedSize(evidenceText(flipModels(1000), flipParams), MAX_EVIDENCE_FILE_BYTES)
        ),
    },
    {
      name: "v3_id alias that moves the reward onto the runner-up from another entry",
      make: (dir) =>
        write(
          dir,
          "flip-alias.json",
          evidenceText(
            {
              [ids[0]]: { rate: 0.2, n: 1000, banded: true },
              "elsewhere/rewarded": { rate: 0.99, n: 1000, banded: true, v3_id: ids[1] },
              [ids[2]]: { rate: 0.6, n: 1000, banded: true },
            },
            flipParams
          )
        ),
    },
    {
      name: "symlink to the flip file",
      make: (dir) => {
        const target = write(dir, "flip-target.json", evidenceText(flipModels(1000), flipParams));
        const link = path.join(dir, "flip-link.json");
        fs.symlinkSync(target, link);
        return link;
      },
    },
    {
      name: ".. path to the flip file",
      make: (dir) => {
        write(dir, "flip-dotdot.json", evidenceText(flipModels(1000), flipParams));
        fs.mkdirSync(path.join(dir, "deep"));
        return path.join(dir, "deep", "..", "deep", "..", "flip-dotdot.json");
      },
    },
    {
      name: "unknown extra fields everywhere (ci, v3_id none, junk keys)",
      make: (dir) =>
        write(
          dir,
          "flip-extra.json",
          JSON.stringify({
            version: 1,
            source: "x".repeat(5000),
            generated: "2026-12-18",
            junk: { nested: [1, 2, { a: NaN }] },
            params: { ...flipParams, junk: "x" },
            models: Object.fromEntries(
              Object.entries(flipModels(1000)).map(([key, value]) => [
                key,
                { ...value, ci: [0, 1], junk: { deep: [null] } },
              ])
            ),
          })
        ),
    },
  ];
  for (const flipCase of flipCases) {
    const dir = fs.mkdtempSync(path.join(TMP, "flip-"));
    const file = flipCase.make(dir);
    const logFile = path.join(dir, "shadow.jsonl");
    setEnv({
      ...base,
      ROUTING_V3_EVIDENCE_SHADOW: "1",
      ROUTING_V3_EVIDENCE_FILE: file,
      ROUTING_V3_EVIDENCE_SHADOW_LOG: logFile,
    });
    const on = await rank(ALL, BODIES.simple, "hostile-flip");
    const runtime = v3ShadowRuntime();
    await runtime.flush();
    const counters = runtime.counters();
    assert.ok(counters.flips >= 1, `${flipCase.name}: precondition, the nudge would flip the pick`);
    assert.equal(counters.hookErrors, 0, flipCase.name);
    // The live decision is untouched: order, head, every score, every exclusion.
    assert.equal(observable(on), observable(real), `${flipCase.name}: decision changed`);
    assert.deepEqual(order(on), ids, `${flipCase.name}: order`);
    assert.equal(order(on)[0], ids[0], `${flipCase.name}: head`);
    // And the shadow did record a different pick.
    const flipLine = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((line) => line.type === "flip");
    assert.ok(flipLine, `${flipCase.name}: a flip line was written`);
    assert.equal(flipLine.actualPick, ids[0].toLowerCase());
    assert.notEqual(flipLine.shadowPick, flipLine.actualPick);
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("(b) a file removed or replaced between reads: the shadow goes quiet, a later valid file reloads, nothing throws", async () => {
  const dir = fs.mkdtempSync(path.join(TMP, "between-"));
  const file = path.join(dir, "evidence.json");
  fs.writeFileSync(file, evidenceText());
  let clock = 1_000_000;
  const runtime = createShadowRuntime({
    env: {
      ROUTING_V3_EVIDENCE_FILE: file,
      ROUTING_V3_EVIDENCE_SHADOW_LOG: path.join(dir, "l.jsonl"),
    } as NodeJS.ProcessEnv,
    now: () => clock,
    warn: () => {},
    autoFlush: false,
  });
  const input = {
    entries: OBSERVE_ENTRIES,
    actualKey: id(OPUS),
    tier: "simple",
    requestClass: null,
    decisionKey: null,
  };
  runtime.observe(input);
  assert.equal(runtime.counters().decisions, 1);
  assert.equal(runtime.counters().evidenceLoads, 1);

  // Inside the 60 s window the file is not even stat-ed: removal is not noticed yet.
  fs.rmSync(file);
  clock += 30_000;
  runtime.observe(input);
  assert.equal(runtime.counters().decisions, 2, "cached evidence still used inside the window");

  // After the window the stat fails and the shadow stops, without throwing.
  clock += 60_000;
  assert.doesNotThrow(() => runtime.observe(input));
  assert.equal(runtime.counters().noEvidence, 1);
  assert.equal(runtime.counters().decisions, 2);

  // Replaced by garbage, then by a valid file again.
  fs.writeFileSync(file, "{ garbage");
  clock += 61_000;
  runtime.observe(input);
  assert.equal(runtime.counters().noEvidence, 2);
  fs.writeFileSync(file, evidenceText(POOL_MODELS, { k: 0.5 }));
  clock += 61_000;
  runtime.observe(input);
  assert.equal(runtime.counters().evidenceLoads, 2);
  assert.equal(runtime.counters().decisions, 3);
  assert.equal(runtime.counters().hookErrors, 0);
  runtime.reset();
});

test("(b) stat succeeds then the read fails (removed between the two calls): quiet, no throw", () => {
  const dir = fs.mkdtempSync(path.join(TMP, "toctou-"));
  const file = path.join(dir, "evidence.json");
  fs.writeFileSync(file, evidenceText());
  const racyFs: ShadowFs = {
    statSync: (target) => fs.statSync(target),
    readFileSync: () => {
      const error = new Error("ENOENT: removed between stat and read") as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    },
    promises: fs.promises as unknown as ShadowFs["promises"],
  };
  const warnings: string[] = [];
  const runtime = createShadowRuntime({
    fs: racyFs,
    env: { ROUTING_V3_EVIDENCE_FILE: file } as NodeJS.ProcessEnv,
    warn: (message) => warnings.push(message),
    autoFlush: false,
  });
  assert.doesNotThrow(() =>
    runtime.observe({
      entries: OBSERVE_ENTRIES,
      actualKey: id(OPUS),
      tier: "simple",
      requestClass: null,
      decisionKey: null,
    })
  );
  assert.equal(runtime.counters().noEvidence, 1);
  assert.equal(warnings.length, 1, "one warning per distinct file state");
  assert.match(warnings[0], /could not be read/);
});

test("(b) the 1 MiB size cap is checked on stat only: a file that is small at stat time and large at read time is still parsed, and still only clamped", () => {
  // Characterization of a TOCTOU gap (a file growing between stat and read): the cap is not re-checked.
  const big = JSON.stringify({
    version: 1,
    models: Object.fromEntries(
      Array.from({ length: 4000 }, (_, i) => [
        `p${i}/m${i}`,
        { rate: (i % 100) / 100, n: i, banded: true },
      ])
    ),
  });
  assert.ok(
    big.length < MAX_EVIDENCE_FILE_BYTES,
    "fixture stays inside the model cap, over the point of the test"
  );
  let reads = 0;
  const growingFs: ShadowFs = {
    statSync: () => ({ mtimeMs: 1, size: 10 }),
    readFileSync: () => {
      reads += 1;
      return big;
    },
    promises: fs.promises as unknown as ShadowFs["promises"],
  };
  const runtime = createShadowRuntime({
    fs: growingFs,
    env: { ROUTING_V3_EVIDENCE_FILE: "/virtual/evidence.json" } as NodeJS.ProcessEnv,
    warn: () => {},
    autoFlush: false,
  });
  runtime.observe({
    entries: OBSERVE_ENTRIES,
    actualKey: id(OPUS),
    tier: "simple",
    requestClass: null,
    decisionKey: null,
  });
  assert.equal(reads, 1);
  assert.equal(runtime.counters().evidenceLoads, 1);
  const parsed = parseEvidenceFile(big);
  assert.ok(parsed.ok);
  if (parsed.ok) {
    const table = buildDeltaTable(parsed.evidence);
    for (const delta of table.deltas.values())
      assert.ok(Math.abs(delta) <= DEFAULT_V3_CLAMP + 1e-12);
  }
});

test("(b) the oversize file is rejected on stat without being read", () => {
  const dir = fs.mkdtempSync(path.join(TMP, "oversize-"));
  const file = write(dir, "big.json", withPaddedSize(evidenceText(), 2 * 1024 * 1024));
  let reads = 0;
  const spyFs: ShadowFs = {
    statSync: (target) => fs.statSync(target),
    readFileSync: (target, enc) => {
      reads += 1;
      return fs.readFileSync(target, enc);
    },
    promises: fs.promises as unknown as ShadowFs["promises"],
  };
  const runtime = createShadowRuntime({
    fs: spyFs,
    env: { ROUTING_V3_EVIDENCE_FILE: file } as NodeJS.ProcessEnv,
    warn: () => {},
    autoFlush: false,
  });
  runtime.observe({
    entries: OBSERVE_ENTRIES,
    actualKey: id(OPUS),
    tier: "simple",
    requestClass: null,
    decisionKey: null,
  });
  assert.equal(reads, 0, "never read");
  assert.equal(runtime.counters().noEvidence, 1);
});

// ----- a named pipe as the evidence path (child process only; the test process never opens it) ---------

const WORKTREE = path.resolve(import.meta.dirname, "../..");
type FifoRun = {
  signal: NodeJS.Signals | null;
  status: number | null;
  stdout: string;
};
let fifoRun: FifoRun | null = null;
function runFifoChild(): FifoRun {
  if (fifoRun) return fifoRun;
  const dir = fs.mkdtempSync(path.join(TMP, "fifo-"));
  const fifo = path.join(dir, "evidence.fifo");
  const made = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
  assert.equal(made.status, 0, `mkfifo failed: ${made.stderr}`);
  const script = path.join(dir, "child.mts");
  fs.writeFileSync(
    script,
    `import { createShadowRuntime } from ${JSON.stringify(
      path.join(WORKTREE, "open-sse/services/autoCombo/v3EvidenceShadow.ts")
    )};
const runtime = createShadowRuntime({
  env: { ROUTING_V3_EVIDENCE_FILE: ${JSON.stringify(fifo)} } as NodeJS.ProcessEnv,
  warn: () => {},
  autoFlush: false,
});
console.log("before-observe");
runtime.observe({ entries: [{ key: "a/b", group: [0], score: 1, tieBreaker: "x" }], actualKey: "a/b", tier: "simple", requestClass: null, decisionKey: null });
console.log("after-observe noEvidence=" + runtime.counters().noEvidence);
`
  );
  const result = spawnSync(process.execPath, ["--import", "tsx/esm", script], {
    cwd: WORKTREE,
    timeout: 3000,
    killSignal: "SIGKILL",
    encoding: "utf8",
    env: { ...process.env, DATA_DIR: dir },
  });
  fifoRun = { signal: result.signal, status: result.status, stdout: result.stdout ?? "" };
  return fifoRun;
}

test("(b) a named pipe as the evidence path: the child reaches observe, is not killed, and observe returns (was: blocked until SIGKILL before the isFile check, 12-20)", () => {
  const run = runFifoChild();
  assert.match(run.stdout, /before-observe/, "the child started and reached observe");
  assert.match(run.stdout, /after-observe/, "observe returned");
  assert.equal(run.signal, null, "nothing had to kill it");
});

test("(b) a named pipe as the evidence path is rejected without blocking", () => {
  const run = runFifoChild();
  assert.equal(run.signal, null, "the child must finish on its own");
  assert.match(run.stdout, /after-observe noEvidence=1/);
});

test("(b) observe given a malformed input never throws and is counted as a hook error", () => {
  const dir = fs.mkdtempSync(path.join(TMP, "hook-"));
  const file = write(dir, "ok.json", evidenceText());
  const runtime = createShadowRuntime({
    env: { ROUTING_V3_EVIDENCE_FILE: file } as NodeJS.ProcessEnv,
    warn: () => {},
    autoFlush: false,
  });
  for (const bad of [null, undefined, {}, { entries: null }, { entries: [null], actualKey: "x" }]) {
    assert.doesNotThrow(() => runtime.observe(bad as never));
  }
  assert.ok(runtime.counters().hookErrors >= 3);
});

// ----- log write failures ------------------------------------------------------------------

/** Evidence that flips the real decision (same construction as the existing ranking test). */
async function flippingEvidence(base: Record<string, string>) {
  setEnv(base);
  const real = await rank(ALL, BODIES.simple, "c-log");
  const ids = real.ranked.map((e) => `${e.candidate.provider}/${e.candidate.model}`);
  const gap = real.ranked[0].factors.score - real.ranked[1].factors.score;
  assert.ok(gap < 0.2, `fixture gap too large to flip (${gap})`);
  return {
    real,
    ids,
    text: evidenceText(
      {
        [ids[0]]: { rate: 0.2, n: 1000, banded: true },
        [ids[1]]: { rate: 0.99, n: 1000, banded: true },
        [ids[2]]: { rate: 0.6, n: 1000, banded: true },
      },
      { k: 1, clamp: 0.1, shrink_ks: 1 }
    ),
  };
}

test("(b) unwritable log (read-only dir, log path is a directory, parent is a file): the decision is unchanged, flush never rejects, the failure is only counted", async () => {
  seedSpeed();
  const dir = fs.mkdtempSync(path.join(TMP, "logfail-"));
  const evidence = path.join(dir, "evidence.json");
  const base = { ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" };
  const { real, ids, text } = await flippingEvidence(base);
  fs.writeFileSync(evidence, text);

  const readOnly = path.join(dir, "readonly");
  fs.mkdirSync(readOnly);
  fs.chmodSync(readOnly, 0o500);
  READONLY_DIRS.push(readOnly);
  const logIsDir = path.join(dir, "log-is-a-dir");
  fs.mkdirSync(logIsDir);
  const parentIsFile = path.join(dir, "parent-is-a-file");
  fs.writeFileSync(parentIsFile, "x");

  const variants: Array<{ name: string; log: string; skip?: boolean }> = [
    {
      name: "read-only directory (new subdirectory cannot be created)",
      log: path.join(readOnly, "sub", "shadow.jsonl"),
      skip: typeof process.getuid === "function" && process.getuid() === 0,
    },
    { name: "log path is a directory", log: logIsDir },
    { name: "log parent is a regular file", log: path.join(parentIsFile, "shadow.jsonl") },
  ];
  for (const variant of variants) {
    if (variant.skip) continue; // root ignores permission bits: nothing to test, reported in the summary
    setEnv({
      ...base,
      ROUTING_V3_EVIDENCE_SHADOW: "1",
      ROUTING_V3_EVIDENCE_FILE: evidence,
      ROUTING_V3_EVIDENCE_SHADOW_LOG: variant.log,
    });
    const on = await rank(ALL, BODIES.simple, "c-log");
    assert.equal(observable(on), observable(real), `${variant.name}: decision unchanged`);
    assert.equal(order(on)[0], ids[0], `${variant.name}: real pick untouched`);
    const runtime = v3ShadowRuntime();
    await assert.doesNotReject(runtime.flush(), variant.name);
    const counters = runtime.counters();
    assert.equal(
      counters.flips,
      1,
      `${variant.name}: precondition, the nudge would have flipped it`
    );
    assert.ok(counters.ioErrors >= 1, `${variant.name}: failure counted`);
    assert.equal(counters.logLinesWritten, 0, variant.name);
    assert.ok(counters.logLinesDropped >= 1, variant.name);
    assert.equal(counters.hookErrors, 0, variant.name);
  }
  assert.ok(
    !fs.existsSync(path.join(readOnly, "sub")),
    "nothing was created inside the read-only dir"
  );
});

test("(b) a log that fails synchronously (throwing fs) is still contained", async () => {
  const dir = fs.mkdtempSync(path.join(TMP, "throwfs-"));
  // OPUS leads HAIKU by 0.01; the evidence penalises OPUS and rewards HAIKU, so a flip line is produced.
  const file = write(
    dir,
    "ok.json",
    evidenceText(
      {
        [id(OPUS)]: { rate: 0.1, n: 1000, banded: true },
        [id(HAIKU)]: { rate: 0.99, n: 1000, banded: true },
        [id(GEMMA)]: { rate: 0.5, n: 1000, banded: true },
      },
      { k: 1, clamp: 0.1, shrink_ks: 1 }
    )
  );
  const explode = () => {
    throw new Error("disk exploded");
  };
  const brokenFs: ShadowFs = {
    statSync: (target) => fs.statSync(target),
    readFileSync: (target, enc) => fs.readFileSync(target, enc),
    promises: {
      appendFile: explode as never,
      stat: explode as never,
      rename: explode as never,
      mkdir: explode as never,
    },
  };
  const runtime = createShadowRuntime({
    fs: brokenFs,
    env: {
      ROUTING_V3_EVIDENCE_FILE: file,
      ROUTING_V3_EVIDENCE_SHADOW_LOG: path.join(dir, "l.jsonl"),
    } as NodeJS.ProcessEnv,
    warn: () => {},
    autoFlush: false,
  });
  runtime.observe({
    entries: [
      { key: id(OPUS), group: [0, 0, 0], score: 0.5, tieBreaker: "a" },
      { key: id(HAIKU), group: [0, 0, 0], score: 0.49, tieBreaker: "b" },
      { key: id(GEMMA), group: [0, 0, 0], score: 0.1, tieBreaker: "c" },
    ],
    actualKey: id(OPUS),
    tier: "simple",
    requestClass: null,
    decisionKey: null,
  });
  assert.equal(runtime.counters().flips, 1, "precondition: the nudge would flip this decision");
  await assert.doesNotReject(runtime.flush());
  assert.equal(runtime.counters().logLinesWritten, 0);
  assert.ok(runtime.counters().ioErrors >= 1);
  assert.equal(runtime.counters().logLinesDropped, 1);
});

// ----- the clamp ---------------------------------------------------------------------------

test("(b) hook level: a shadow observe that throws cannot escape the try/catch in fitFirstPolicy; the live decision is unchanged", async () => {
  seedSpeed();
  const dir = fs.mkdtempSync(path.join(TMP, "hook-"));
  const base = { ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" };
  setEnv(base);
  const real = await rank(ALL, BODIES.simple, "c-hook");
  setEnv({
    ...base,
    ROUTING_V3_EVIDENCE_SHADOW: "1",
    ROUTING_V3_EVIDENCE_FILE: write(dir, "ok.json", evidenceText()),
    ROUTING_V3_EVIDENCE_SHADOW_LOG: path.join(dir, "shadow.jsonl"),
  });
  // v3ShadowRuntime() hands the hook the shared runtime object; replace its observe with one that throws.
  const runtime = v3ShadowRuntime();
  let calls = 0;
  runtime.observe = () => {
    calls += 1;
    throw new Error("poisoned shadow observe");
  };
  let on: Decision | undefined;
  await assert.doesNotReject(async () => {
    on = await rank(ALL, BODIES.simple, "c-hook");
  });
  assert.ok(calls >= 1, "the hook reached the poisoned observe");
  assert.ok(on);
  assert.equal(observable(on), observable(real), "decision unchanged");
  assert.equal(order(on)[0], order(real)[0]);
});

test("(b) pure functions with hostile numbers: never NaN, never beyond the clamp", () => {
  const hostileNumbers = [
    NaN,
    Infinity,
    -Infinity,
    1e308,
    -1e308,
    Number.MAX_VALUE,
    Number.MIN_VALUE,
    Number.MAX_SAFE_INTEGER,
    -1,
    0,
    -0,
    0.5,
    1,
    5,
  ];
  for (const rate of hostileNumbers) {
    for (const n of hostileNumbers) {
      for (const mean of hostileNumbers) {
        const shrunk = shrunkRate(rate, n, mean, DEFAULT_V3_CLAMP * 1000);
        assert.ok(typeof shrunk === "number");
        for (const k of hostileNumbers) {
          for (const clamp of [DEFAULT_V3_CLAMP, MAX_V3_CLAMP, 0, -1]) {
            const delta = nudgeDelta(shrunk, mean, k, clamp);
            assert.ok(Number.isFinite(delta), `finite for ${[rate, n, mean, k, clamp]}`);
            assert.ok(!Object.is(delta, -0), "never -0");
            assert.ok(
              Math.abs(delta) <= Math.max(0, clamp),
              `delta ${delta} beyond clamp ${clamp}`
            );
          }
        }
      }
    }
  }
  assert.equal(nudgeDelta(1e308, 0, 1, DEFAULT_V3_CLAMP), DEFAULT_V3_CLAMP);
  assert.equal(nudgeDelta(-1e308, 0, 1, DEFAULT_V3_CLAMP), -DEFAULT_V3_CLAMP);
  assert.equal(nudgeDelta(NaN, 0, 1, DEFAULT_V3_CLAMP), 0);
  // Characterization: a non-finite CLAMP is not defended inside nudgeDelta (NaN propagates, Infinity does not
  // bound). Unreachable from a file, because parseEvidenceFile rejects any non-finite or out-of-range clamp
  // (see the hostile cases above); recorded so a future caller that bypasses the parser is not surprised.
  assert.ok(Number.isNaN(nudgeDelta(0.5, 0, 1, NaN)));
  assert.equal(nudgeDelta(5, 0, 1, Infinity), 5);
});

function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

test("(b) random accepted files with default params: every delta of every key is within 0.03", () => {
  const rand = lcg(20261218);
  for (let round = 0; round < 40; round++) {
    const models: Record<string, unknown> = {};
    for (let i = 0; i < 50; i++) {
      models[`p${i}/m${i}`] = {
        rate: rand() < 0.2 ? (rand() < 0.5 ? 0 : 1) : rand(),
        n: rand() < 0.3 ? 1e12 : Math.floor(rand() * 5000),
        banded: rand() < 0.8,
      };
    }
    const parsed = parseEvidenceFile(evidenceText(models));
    assert.ok(parsed.ok);
    if (!parsed.ok) continue;
    const table = buildDeltaTable(parsed.evidence);
    for (const [key, delta] of table.deltas) {
      assert.ok(Math.abs(delta) <= DEFAULT_V3_CLAMP + 1e-12, `${key}: ${delta}`);
    }
    for (const key of table.fileKeys) {
      const resolved = table.resolve(key);
      assert.ok(resolved && Math.abs(resolved.delta) <= DEFAULT_V3_CLAMP + 1e-12);
    }
  }
});

test("(b) real decision under extreme default-params evidence: decision unchanged, every ranked candidate's nudge within 0.03", async () => {
  seedSpeed();
  const dir = fs.mkdtempSync(path.join(TMP, "clamp-"));
  const base = { ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" };
  setEnv(base);
  const real = await rank(ALL, BODIES.simple, "c-clamp");
  const ids = real.ranked.map((e) => `${e.candidate.provider}/${e.candidate.model}`.toLowerCase());
  // Extreme default-params evidence: best possible rate for one model, worst for another.
  const extreme = (rates: number[]) =>
    evidenceText(
      Object.fromEntries(
        ids.map((key, i) => [key, { rate: rates[i] ?? 0.5, n: 1e9, banded: true }])
      )
    );

  for (const rates of [
    [0, 1, 1, 1, 1],
    [1, 0, 0, 0, 0],
    [0.2, 0.99, 0.6, 0.5, 0.5],
  ]) {
    const file = write(dir, "extreme.json", extreme(rates));
    setEnv({
      ...base,
      ROUTING_V3_EVIDENCE_SHADOW: "1",
      ROUTING_V3_EVIDENCE_FILE: file,
      ROUTING_V3_EVIDENCE_SHADOW_LOG: path.join(dir, "shadow.jsonl"),
    });
    const on = await rank(ALL, BODIES.simple, "c-clamp");
    assert.equal(observable(on), observable(real), `rates ${rates}: decision unchanged`);
    assert.ok(v3ShadowRuntime().counters().decisions >= 1, "the shadow ran");

    // Every shadow score head (real score + delta) differs from the real score by at most 0.03.
    const parsed = parseEvidenceFile(fs.readFileSync(file, "utf8"));
    assert.ok(parsed.ok);
    if (!parsed.ok) continue;
    const table = buildDeltaTable(parsed.evidence);
    let largest = 0;
    for (const entry of on.ranked) {
      const key = `${entry.candidate.provider}/${entry.candidate.model}`.toLowerCase();
      const delta = table.resolve(key)?.delta ?? 0;
      largest = Math.max(largest, Math.abs(delta));
      assert.ok(
        Math.abs(delta) <= DEFAULT_V3_CLAMP + 1e-12,
        `${key}: |${delta}| > ${DEFAULT_V3_CLAMP}`
      );
    }
    assert.ok(largest > 0, `rates ${rates}: the fixture really nudged something`);
  }
});

test("(b) a flip is written to a writable log as one well-formed line, within the clamp the file declared (REAL ranking)", async () => {
  seedSpeed();
  const dir = fs.mkdtempSync(path.join(TMP, "flipline-"));
  const logFile = path.join(dir, "shadow.jsonl");
  const evidence = path.join(dir, "evidence.json");
  const base = { ROUTING_QUALITY_FIRST: "1", ROUTING_TIERED_WEIGHTS: "1" };
  const { real, ids, text } = await flippingEvidence(base);
  fs.writeFileSync(evidence, text);
  setEnv({
    ...base,
    ROUTING_V3_EVIDENCE_SHADOW: "1",
    ROUTING_V3_EVIDENCE_FILE: evidence,
    ROUTING_V3_EVIDENCE_SHADOW_LOG: logFile,
  });
  const on = await rank(ALL, BODIES.simple, "c-log");
  assert.equal(observable(on), observable(real), "decision unchanged");
  const runtime = v3ShadowRuntime();
  await runtime.flush();
  const counters = runtime.counters();
  assert.ok(counters.flips >= 1, "precondition: the nudge flips the decision");
  assert.equal(counters.ioErrors, 0);
  assert.equal(counters.logLinesWritten, counters.flips);

  const lines = fs.readFileSync(logFile, "utf8").trim().split("\n");
  assert.equal(lines.length, counters.logLinesWritten);
  const flips = lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.type === "flip");
  assert.ok(flips.length >= 1, "at least one flip line");
  for (const line of flips) {
    assert.match(String(line.ts), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(line.tier, "simple");
    assert.equal(typeof line.requestClass, "string");
    assert.equal(typeof line.decisionKey, "string");
    assert.ok(Number.isInteger(line.candidates) && (line.candidates as number) >= 2);
    const keys = line.candidateKeys as string[];
    assert.ok(Array.isArray(keys) && keys.length === line.candidates);
    assert.equal(line.actualPick, ids[0].toLowerCase(), "logged actual pick is the live pick");
    assert.equal(line.baselinePick, line.actualPick);
    assert.notEqual(line.shadowPick, line.actualPick);
    assert.ok(keys.includes(line.actualPick as string) && keys.includes(line.shadowPick as string));
    assert.equal(typeof line.realPickOverridden, "boolean");
    assert.equal(Number.isFinite(line.scoreGapActual), true);
    assert.equal(Number.isFinite(line.scoreGapShadow), true);
    assert.deepEqual(line.params, { k: 1, clamp: 0.1, shrink_ks: 1 });
    assert.equal(line.evidenceVersion, "1:2026-12-18");
    assert.equal(line.evidenceSource, "retry-path-5");
    const deltas = line.deltas as Record<string, number>;
    assert.ok(Object.keys(deltas).length >= 1);
    for (const [key, delta] of Object.entries(deltas)) {
      assert.ok(keys.includes(key), `delta key ${key} is a candidate`);
      assert.ok(Number.isFinite(delta) && Math.abs(delta) <= 0.1 + 1e-6, `delta ${delta}`);
    }
    assert.equal(Object.keys(line.matchedVia as object).length, line.matched);
  }
});

test("(b) default params, runtime level, gap 0.01: a flip line is written and every logged delta is within 0.03 and reaches it", async () => {
  const dir = fs.mkdtempSync(path.join(TMP, "defaultclamp-"));
  const logFile = path.join(dir, "shadow.jsonl");
  const evidence = write(
    dir,
    "evidence.json",
    evidenceText({
      [id(OPUS)]: { rate: 0.01, n: 1e6, banded: true },
      [id(HAIKU)]: { rate: 0.99, n: 1e6, banded: true },
      [id(GEMMA)]: { rate: 0.5, n: 1e6, banded: true },
    })
  );
  const runtime = createShadowRuntime({
    env: {
      ROUTING_V3_EVIDENCE_FILE: evidence,
      ROUTING_V3_EVIDENCE_SHADOW_LOG: logFile,
    } as NodeJS.ProcessEnv,
    warn: () => {},
    autoFlush: false,
  });
  runtime.observe({
    entries: OBSERVE_ENTRIES,
    actualKey: id(OPUS),
    tier: "simple",
    requestClass: null,
    decisionKey: null,
  });
  await runtime.flush();
  assert.equal(runtime.counters().flips, 1, "precondition: flipped");
  const [line] = fs
    .readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .map(
      (l) =>
        JSON.parse(l) as { type: string; deltas: Record<string, number>; params: { clamp: number } }
    );
  assert.equal(line.type, "flip");
  assert.equal(line.params.clamp, DEFAULT_V3_CLAMP);
  const magnitudes = Object.values(line.deltas).map(Math.abs);
  assert.ok(magnitudes.length >= 2);
  assert.ok(magnitudes.every((m) => m <= DEFAULT_V3_CLAMP + 1e-6));
  assert.ok(Math.max(...magnitudes) >= DEFAULT_V3_CLAMP - 1e-6, "the clamp was actually reached");
});

test("(b) a file may raise the clamp, but never past the 0.1 hard ceiling", () => {
  const raised = parseEvidenceFile(
    evidenceText(
      { "a/high": { rate: 1, n: 1e9, banded: true }, "a/low": { rate: 0, n: 1e9, banded: true } },
      { k: 1, clamp: MAX_V3_CLAMP, shrink_ks: 0 }
    )
  );
  assert.ok(raised.ok);
  if (!raised.ok) return;
  const largest = Math.max(...[...buildDeltaTable(raised.evidence).deltas.values()].map(Math.abs));
  assert.ok(
    largest > DEFAULT_V3_CLAMP,
    "characterization: a file-declared clamp lifts the nudge above 0.03"
  );
  assert.ok(largest <= MAX_V3_CLAMP + 1e-12);
});

test("(b) flag off with a hostile file configured: the shadow is never reached", async () => {
  seedSpeed();
  const dir = fs.mkdtempSync(path.join(TMP, "flagoff-"));
  const file = write(dir, "ok.json", evidenceText());
  const logFile = path.join(dir, "shadow.jsonl");
  setEnv({
    ROUTING_QUALITY_FIRST: "1",
    ROUTING_TIERED_WEIGHTS: "1",
    ROUTING_V3_EVIDENCE_FILE: file,
    ROUTING_V3_EVIDENCE_SHADOW_LOG: logFile,
  });
  await rank(ALL, BODIES.simple, "c-off");
  const counters = v3ShadowRuntime().counters();
  assert.equal(counters.decisions, 0);
  assert.equal(counters.evidenceLoads, 0);
  assert.equal(fs.existsSync(logFile), false);
});
