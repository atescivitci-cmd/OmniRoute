/**
 * ROUTING_QUALITY_BAND_FIRST_TEXT (with ROUTING_QUALITY_FIRST + ROUTING_QUALITY_BAND): a conversation with no
 * prior model orders the quality band by measured class first-text time instead of the hash, all-or-nothing.
 * Same fixture and pool as quality-band-20261126.test.ts.
 */
import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { resetDbInstance } from "@/lib/db/core";
import { replaceModelIntelligenceBySource } from "../../src/lib/db/modelIntelligence.ts";
import {
  QUALITY_CATEGORY_PLAN,
  QUALITY_SOURCE,
  parseLeaderboardPage,
  transformQualitySnapshot,
} from "../../src/lib/qualityScoreSync.ts";
import { invalidateFitnessCache } from "../../open-sse/services/autoCombo/taskFitness.ts";
import { saveModelsDevCapabilities } from "../../src/lib/modelsDevSync.ts";
import { rankFitFirstFreeCandidates } from "../../open-sse/services/autoCombo/fitFirstPolicy.ts";
import { fairSelectionSettings } from "../../open-sse/services/autoCombo/fairSelectionSettings.ts";
import {
  computeClassFirstText,
  FIRST_TEXT_MIN_SAMPLES,
} from "../../open-sse/services/autoCombo/firstTextEvidence.ts";
import { USAGE_SOURCE_ROUTING_CANARY } from "../../src/shared/constants/usageSource.ts";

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
// Tool verdicts as the live catalog resolves them (read-only check of the live DB, 2026-11-26:
// these three resolve supportsTools = true there; the test DB has no catalog of its own).
const toolRow = {
  tool_call: true,
  reasoning: true,
  attachment: false,
  structured_output: null,
  temperature: null,
  modalities_input: null,
  modalities_output: null,
  knowledge_cutoff: null,
  release_date: null,
  last_updated: null,
  status: null,
  family: null,
  open_weights: null,
  limit_context: 131_072,
  limit_input: null,
  limit_output: 32_768,
  interleaved_field: null,
};
saveModelsDevCapabilities({
  nvidia: { "moonshotai/kimi-k3.1-pro": toolRow },
  groq: { "openai/gpt-oss-120b": toolRow, "qwen/qwen3.8-27b": toolRow },
});
test.after(() => resetDbInstance());

// The terminal (t2s) pool on a coding ask, with Gemini and Groq now allowed.
const POOL = [
  "claude/claude-opus-5-5",
  "claude/claude-opus-4-8",
  "github/claude-fable-5",
  "codex/gpt-5.6-sol",
  "gemini/gemini-3.5-flash",
  "nvidia/z-ai/glm-5.3-flash",
  "nvidia/moonshotai/kimi-k3.1-pro",
  "nvidia/mistralai/mistral-large-4-1t-a52b",
  "groq/qwen/qwen3.8-27b",
  "groq/openai/gpt-oss-120b",
];
const TOOLS = [
  {
    name: "Bash",
    description: "Run a shell command",
    input_schema: { type: "object", properties: { command: { type: "string" } } },
  },
];
const codingBody = (conversation: string, turn = 0) => ({
  stream: true,
  tools: TOOLS,
  metadata: { session_id: conversation },
  messages: [
    { role: "user", content: "Implement a function that parses a CSV line." },
    ...Array.from({ length: turn }, (_, i) => [
      { role: "assistant", content: `Step ${i} done.` },
      { role: "user", content: `Now implement step ${i + 1} of the parser.` },
    ]).flat(),
  ],
});

let candidates: Parameters<typeof rankFitFirstFreeCandidates>[0]["candidates"];
async function pool() {
  if (candidates) return candidates;
  const { buildAutoCandidates } = await import("../../open-sse/services/combo.ts");
  candidates = (await buildAutoCandidates(
    POOL.map((id) => ({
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
    true
  )) as never;
  return candidates;
}

type Evidence = Record<string, { medianMs: number; samples: number } | null>;
function rank(
  flag: boolean,
  evidence: Evidence | null,
  conversationKey = "conv-a",
  priorModel?: string
) {
  const settings = fairSelectionSettings({
    ROUTING_QUALITY_FIRST: "1",
    ROUTING_QUALITY_BAND: "0.05",
    ...(flag && { ROUTING_QUALITY_BAND_FIRST_TEXT: "1" }),
  });
  const withEvidence = candidates.map((c) =>
    evidence ? { ...c, firstTextEvidence: evidence[`${c.provider}/${c.model}`] ?? null } : c
  );
  return rankFitFirstFreeCandidates({
    candidates: withEvidence as never,
    body: codingBody(conversationKey),
    zeroAdditionalCostProviders: [...new Set(POOL.map((id) => id.slice(0, id.indexOf("/"))))],
    settings,
    conversationKey,
    ...(priorModel && { priorModel }),
  });
}
const id = (e: { candidate: { provider: string; model: string } }) =>
  `${e.candidate.provider}/${e.candidate.model}`;

const members = (d: ReturnType<typeof rank>) =>
  d.ranked.filter((e) => e.factors.qualityBandMember).map((e) => id(e));
const evidenceFor = (ids: string[], medians: number[], samples = 12): Evidence =>
  Object.fromEntries(ids.map((m, i) => [m, { medianMs: medians[i], samples }]));

test("settings: ROUTING_QUALITY_BAND_FIRST_TEXT defaults off", () => {
  assert.equal(fairSelectionSettings({}).qualityBandFirstText, false);
  assert.equal(
    fairSelectionSettings({ ROUTING_QUALITY_BAND_FIRST_TEXT: "1" }).qualityBandFirstText,
    true
  );
});

test("flag off: evidence attached changes nothing, byte-identical order and factors", async () => {
  await pool();
  const base = rank(false, null);
  const m = members(base);
  assert.ok(m.length >= 2, "needs a band of at least two");
  const ev = evidenceFor(
    m,
    m.map((_, i) => 5000 - i * 1000)
  );
  const off = rank(false, ev);
  assert.deepEqual(off.ranked.map(id), base.ranked.map(id));
  assert.equal(off.ranked[0].factors.qualityBandOrder, undefined);
});

test("flag on, all members timed: fastest first-text wins, band and eligibility unchanged", async () => {
  await pool();
  const base = rank(true, null);
  const m = members(base);
  assert.ok(m.length >= 2);
  // The last hash-ordered member is the fastest, so the order must reverse the hash winner away.
  const ev = evidenceFor(
    m,
    m.map((_, i) => 6000 - i * 1000)
  );
  const on = rank(true, ev);
  assert.equal(id(on.ranked[0]), m[m.length - 1]);
  assert.equal(on.ranked[0].factors.qualityBandOrder, "first_text");
  assert.equal(on.ranked[0].factors.qualityBandFirstTextMs, 6000 - (m.length - 1) * 1000);
  // Same members, same eligibility: only the order inside the band moved.
  assert.deepEqual([...members(on)].sort(), [...m].sort());
  assert.deepEqual(on.ranked.map(id).sort(), base.ranked.map(id).sort());
  assert.deepEqual(
    on.excluded.map((e) => `${e.provider}/${e.model}:${e.reason}`),
    base.excluded.map((e) => `${e.provider}/${e.model}:${e.reason}`)
  );
  // Everything outside the band keeps its place after the band.
  assert.deepEqual(on.ranked.slice(m.length).map(id), base.ranked.slice(m.length).map(id));
});

test("flag on, one member short of the floor or untimed: the whole band keeps the hash order", async () => {
  await pool();
  const base = rank(true, null);
  const m = members(base);
  const timed = evidenceFor(
    m,
    m.map((_, i) => 6000 - i * 1000)
  );
  for (const broken of [
    { ...timed, [m[0]]: { medianMs: 100, samples: FIRST_TEXT_MIN_SAMPLES - 1 } },
    { ...timed, [m[1]]: null },
  ]) {
    const d = rank(true, broken as Evidence);
    assert.deepEqual(d.ranked.map(id), base.ranked.map(id));
    assert.equal(d.ranked[0].factors.qualityBandOrder, "hash");
  }
});

test("flag on, equal first-text medians: the hash order stays (stable tie)", async () => {
  await pool();
  const base = rank(true, null);
  const m = members(base);
  const d = rank(
    true,
    evidenceFor(
      m,
      m.map(() => 1500)
    )
  );
  assert.deepEqual(d.ranked.map(id), base.ranked.map(id));
  assert.equal(d.ranked[0].factors.qualityBandOrder, "first_text");
});

test("flag on with a prior model: the prior stays first whatever the first-text times", async () => {
  await pool();
  const base = rank(true, null);
  const m = members(base);
  assert.ok(m.length >= 2);
  const prior = m[0];
  const ev = evidenceFor(
    m,
    m.map((_, i) => 6000 - i * 1000)
  );
  const d = rank(true, ev, "conv-a", prior);
  assert.equal(id(d.ranked[0]), prior);
  assert.equal(d.ranked[0].factors.qualityBandOrder, "hash");
  assert.equal(d.ranked[0].factors.qualityBandKeptPrior, true);
});

test("computeClassFirstText: only successful, in-class, timed, in-window rows count", () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  const row = (over: Record<string, unknown> = {}) => ({
    provider: "claude",
    model: "claude-sonnet-5-5",
    success: true,
    errorCode: null,
    requestClass: "c0s",
    firstTextDeltaMs: 700,
    timestamp: "2026-12-13T11:00:00Z",
    ...over,
  });
  const rows = [
    row({ firstTextDeltaMs: 600 }),
    row({ firstTextDeltaMs: 800 }),
    row({ firstTextDeltaMs: 900 }),
    row({ success: false, errorCode: "502", firstTextDeltaMs: 5 }),
    row({ requestClass: "t2s", firstTextDeltaMs: 5 }),
    row({ requestClass: null, firstTextDeltaMs: 5 }),
    row({ firstTextDeltaMs: null }),
    row({ firstTextDeltaMs: Number.NaN }),
    row({ firstTextDeltaMs: -1 }),
    row({ timestamp: "2026-12-01T11:00:00Z", firstTextDeltaMs: 5 }),
    row({ source: USAGE_SOURCE_ROUTING_CANARY, firstTextDeltaMs: 5 }),
  ] as never[];
  const got = computeClassFirstText(rows, {
    requestClass: "c0s",
    now,
    excludeRoutingCanary: true,
  });
  assert.deepEqual(got.get("claude/claude-sonnet-5-5"), { medianMs: 800, samples: 3 });
  assert.equal(computeClassFirstText(rows, { requestClass: null, now }).size, 0);
});
