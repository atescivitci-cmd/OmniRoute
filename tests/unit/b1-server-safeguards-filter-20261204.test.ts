/**
 * B1 (Ates 2026-11-30, "Yes, build B1"; spec _artifacts/auth-automode-20261130/B1-BUILD-SPEC.md):
 * a request that carries server `safeguards` prefers targets that can carry them (provider
 * `claude`, Claude format). Eligibility filter, soft fallback, no model named.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Never open the real ~/.omniroute database: DATA_DIR is a throwaway temp dir BEFORE any import.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-b1-safeguards-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "b1-safeguards-test-secret";
assert.ok(process.env.DATA_DIR.startsWith(os.tmpdir()), "DATA_DIR must be a temp dir");

const { applyServerSafeguardsFilter, providerCarriesServerSafeguards } =
  await import("../../open-sse/services/combo/safeguardsFilter.ts");
const { resolveAutoStrategyOrder } =
  await import("../../open-sse/services/combo/resolveAutoStrategy.ts");
const { tryPinnedModelDispatch } = await import("../../open-sse/services/combo/dispatchPrelude.ts");
const { resolveComboSetupConfig } = await import("../../open-sse/services/comboConfig.ts");
const { getDbInstance, resetDbInstance } = await import("../../src/lib/db/core.ts");

test.after(() => {
  resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

const SAFEGUARDS = { safeguards: [{ type: "classifier" }] };

// ── the pure filter ─────────────────────────────────────────────────────────────────────
test("only provider claude carries server safeguards (GitHub-hosted claude-* does not)", () => {
  assert.equal(providerCarriesServerSafeguards("claude"), true);
  for (const provider of ["github", "nvidia", "openai", "codex", "gemini", "groq", ""]) {
    assert.equal(providerCarriesServerSafeguards(provider), false, provider);
  }
  assert.equal(providerCarriesServerSafeguards(undefined), false);
  assert.equal(
    providerCarriesServerSafeguards("claude", () => {
      throw new Error("registry unavailable");
    }),
    false,
    "a format lookup failure never qualifies a target"
  );
});

test("a request without safeguards is returned untouched", () => {
  const candidates = [{ provider: "openai" }, { provider: "claude" }];
  const r = applyServerSafeguardsFilter(candidates, { messages: [] });
  assert.deepEqual(r.kept, candidates);
  assert.deepEqual(r.dropped, []);
  assert.deepEqual(r.outcome, { required: false, met: false });
});

test("safeguards keeps the qualifying candidates and reports the dropped ones", () => {
  const a = { provider: "openai" };
  const b = { provider: "claude" };
  const c = { provider: "github" };
  const d = { provider: "claude" };
  const r = applyServerSafeguardsFilter([a, b, c, d], SAFEGUARDS);
  assert.deepEqual(r.kept, [b, d]);
  assert.deepEqual(r.dropped, [a, c]);
  assert.deepEqual(r.outcome, { required: true, met: true });
});

test("no qualifying candidate: nothing is filtered and the outcome says unmet", () => {
  const candidates = [{ provider: "openai" }, { provider: "github" }];
  const r = applyServerSafeguardsFilter(candidates, SAFEGUARDS);
  assert.deepEqual(r.kept, candidates);
  assert.deepEqual(r.dropped, []);
  assert.deepEqual(r.outcome, { required: true, met: false });
});

test("an unhealthy qualifying candidate does not count as qualifying", () => {
  const open = { provider: "claude", circuitBreakerState: "OPEN" };
  const other = { provider: "openai", circuitBreakerState: "CLOSED" };
  const r = applyServerSafeguardsFilter([open, other], SAFEGUARDS, {
    healthy: (c) => c.circuitBreakerState !== "OPEN",
  });
  assert.deepEqual(r.outcome, { required: true, met: false });
  assert.deepEqual(r.kept, [open, other]);
});

// ── through the auto strategy ───────────────────────────────────────────────────────────
const noopLog = (events: string[] = []) =>
  ({
    info: (_tag: string, msg: unknown) => events.push(String(msg)),
    warn() {},
    error() {},
    debug() {},
  }) as never;

const target = (provider: string, model: string) =>
  ({
    kind: "model",
    stepId: `s-${provider}-${model}`,
    executionKey: `${provider}>${model}`,
    modelStr: `${provider}/${model}`,
    provider,
    providerId: null,
    connectionId: null,
    weight: 1,
    label: null,
  }) as never;

const candidateFor = (entry: ReturnType<typeof target>, over: Record<string, unknown> = {}) => {
  const t = entry as unknown as {
    stepId: string;
    executionKey: string;
    modelStr: string;
    provider: string;
  };
  return {
    kind: "model",
    stepId: t.stepId,
    executionKey: t.executionKey,
    modelStr: t.modelStr,
    provider: t.provider,
    model: t.modelStr.split("/").slice(1).join("/"),
    quotaRemaining: 100,
    quotaTotal: 100,
    circuitBreakerState: "CLOSED",
    costPer1MTokens: 1,
    p95LatencyMs: 100,
    latencyStdDev: 10,
    errorRate: 0,
    ...over,
  };
};

// The non-Claude targets are deliberately the BETTER scorers (cheaper, faster, no errors), so
// any Claude-first outcome comes from the filter, not from ranking.
const OPENAI = target("openai", "gpt-fixture");
const GITHUB = target("github", "claude-opus-fixture");
const CLAUDE_A = target("claude", "claude-a-fixture");
const CLAUDE_B = target("claude", "claude-b-fixture");

const deps = (body: Record<string, unknown>, candidates: unknown[], events: string[] = []): never =>
  ({
    orderedTargets: [OPENAI, GITHUB, CLAUDE_A, CLAUDE_B],
    body,
    combo: { id: "b1-combo", name: "b1-auto", config: {} },
    settings: null,
    config: {},
    relayOptions: null,
    resilienceSettings: { quotaPreflight: { enabled: false } },
    log: noopLog(events),
    buildAutoCandidates: (async () => candidates) as never,
    expandAutoCandidatePool: async () => [OPENAI, GITHUB, CLAUDE_A, CLAUDE_B],
  }) as never;

const allCandidates = (claudeOver: Record<string, unknown> = {}) => [
  candidateFor(OPENAI, { costPer1MTokens: 0.1, p95LatencyMs: 50 }),
  candidateFor(GITHUB, { costPer1MTokens: 0.2, p95LatencyMs: 60 }),
  candidateFor(CLAUDE_A, { costPer1MTokens: 9, p95LatencyMs: 900, ...claudeOver }),
  candidateFor(CLAUDE_B, { costPer1MTokens: 9, p95LatencyMs: 900, ...claudeOver }),
];

const order = async (
  body: Record<string, unknown>,
  candidates: unknown[],
  events: string[] = []
): Promise<string[]> => {
  const result = await resolveAutoStrategyOrder(deps(body, candidates, events));
  assert.ok("orderedTargets" in result, JSON.stringify(Object.keys(result)));
  return result.orderedTargets.map((t) => t.modelStr);
};

const chat = { messages: [{ role: "user", content: "hi" }] };

test("baseline: without safeguards the cheaper non-Claude targets rank first (proves the setup)", async () => {
  const ranked = await order(chat, allCandidates());
  assert.ok(
    !ranked[0].startsWith("claude/"),
    `a non-Claude target should win on score alone: ${ranked.join(",")}`
  );
});

test("a safeguards request ranks every Claude target before any other, and keeps the rest as the tail", async () => {
  const events: string[] = [];
  const ranked = await order({ ...chat, ...SAFEGUARDS }, allCandidates(), events);
  assert.deepEqual(
    ranked.slice(0, 2).sort(),
    ["claude/claude-a-fixture", "claude/claude-b-fixture"],
    ranked.join(",")
  );
  assert.ok(
    ranked.slice(2).every((m) => !m.startsWith("claude/")),
    "dropped targets come last, after every Claude target"
  );
  assert.ok(ranked.includes("openai/gpt-fixture"), "tail keeps the dropped targets");
  assert.ok(
    ranked.includes("github/claude-opus-fixture"),
    "GitHub-hosted claude-* is never treated as a native Claude target"
  );
  const line = events.find((e) => e.includes('"server_safeguards"'));
  assert.ok(line, "a prefilter receipt is logged");
  const parsed = JSON.parse(line);
  assert.equal(parsed.event, "prefilter_drop");
  assert.deepEqual(parsed.dropped.sort(), ["github/claude-opus-fixture", "openai/gpt-fixture"]);
});

test("a request without safeguards keeps exactly today's order, and logs no safeguards stage", async () => {
  const events: string[] = [];
  const plain = await order(chat, allCandidates(), events);
  const withUndefined = await order({ ...chat, safeguards_note: "x" }, allCandidates());
  assert.deepEqual(withUndefined, plain);
  assert.ok(!events.some((e) => e.includes('"server_safeguards"')));
});

test("every Claude candidate quota-blocked: the request still routes and the stage reports unmet", async () => {
  const events: string[] = [];
  const ranked = await order(
    { ...chat, ...SAFEGUARDS },
    allCandidates({ quotaRemaining: 0, quotaCutoffBlocked: true }),
    events
  );
  assert.ok(ranked.length >= 2, "non-Claude targets still serve the request");
  assert.ok(!ranked[0].startsWith("claude/"));
  const line = events.find((e) => e.includes('"server_safeguards"'));
  assert.ok(line);
  assert.equal(JSON.parse(line).event, "prefilter_unmet");
});

test("every Claude candidate circuit-OPEN: unmet, the request is not stranded on them", async () => {
  const events: string[] = [];
  const ranked = await order(
    { ...chat, ...SAFEGUARDS },
    allCandidates({ circuitBreakerState: "OPEN" }),
    events
  );
  assert.ok(!ranked[0].startsWith("claude/"), ranked.join(","));
  const line = events.find((e) => e.includes('"server_safeguards"'));
  assert.ok(line);
  assert.equal(JSON.parse(line).event, "prefilter_unmet");
});

// ── pin admission ───────────────────────────────────────────────────────────────────────
const receipts: Array<Record<string, unknown>> = [];
const pinLog = {
  info: (_tag: string, msg: unknown) => {
    if (typeof msg === "string" && msg.includes('"context_pin_decision"')) {
      receipts.push(JSON.parse(msg));
    }
  },
  warn() {},
  debug() {},
  error() {},
};

function seedConnections() {
  for (const provider of ["openai", "claude"]) {
    getDbInstance()
      .prepare(
        `INSERT OR IGNORE INTO provider_connections (id,provider,auth_type,name,is_active,test_status,created_at,updated_at) VALUES ('${provider}-b1-conn','${provider}','api_key','fixture',1,'active',datetime('now'),datetime('now'))`
      )
      .run();
  }
}

let seq = 0;
async function pinned(body: Record<string, unknown>, pinnedModel: string) {
  seedConnections();
  const combo = {
    name: `b1-pin-${seq++}`,
    strategy: "priority",
    models: [{ model: pinnedModel }, { model: "claude/claude-opus-4-8" }],
    config: {},
  };
  const dispatched: string[] = [];
  receipts.length = 0;
  const res = await tryPinnedModelDispatch({
    body,
    combo,
    pinnedModel,
    allCombos: [combo],
    config: resolveComboSetupConfig(combo, {}),
    clientRequestedStream: false,
    handleSingleModelWithTimeout: (async (_b: unknown, m: string) => {
      dispatched.push(m);
      return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
    }) as never,
    isModelAvailable: async () => true,
    log: pinLog,
  });
  return { res, dispatched };
}

const turn = (extra: Record<string, unknown> = {}) => ({
  model: "x",
  messages: [{ role: "user", content: "edit the file" }],
  ...extra,
});

test("pin: a safeguards request pinned to a non-Claude model drops the pin, with a receipt", async () => {
  const { res, dispatched } = await pinned(turn(SAFEGUARDS), "openai/gpt-fixture");
  assert.equal(res, null, "the strategy must reselect");
  assert.deepEqual(dispatched, [], "the non-qualifying pin is never dispatched");
  assert.ok(
    receipts.some((r) => r.reason === "server_safeguards_target_required"),
    JSON.stringify(receipts)
  );
});

test("pin: a safeguards request pinned to a Claude model keeps the pin", async () => {
  const { res, dispatched } = await pinned(turn(SAFEGUARDS), "claude/claude-opus-4-8");
  assert.ok(res);
  assert.equal(res.status, 200);
  assert.deepEqual(dispatched, ["claude/claude-opus-4-8"]);
});

test("pin: a request without safeguards keeps a non-Claude pin (unchanged)", async () => {
  const { res, dispatched } = await pinned(turn(), "openai/gpt-fixture");
  assert.ok(res);
  assert.equal(res.status, 200);
  assert.deepEqual(dispatched, ["openai/gpt-fixture"]);
});
