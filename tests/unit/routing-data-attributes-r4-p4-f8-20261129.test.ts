/**
 * R6 F8 + R4 P4 (2026-11-29): routing facts come from DATA, never from a provider or model name.
 *
 * F8: the failover guard, the overload failover, zero-cost admission and catalog negatives
 * branched on `provider === "nvidia"`. They now read per-connection providerSpecificData:
 *   wireErrorEvidence: "unqualified"  (wire errors are not evidence of non-generation)
 *   zeroCostEvidence: "hosted_trial"  (ask the hosted-trial resolver for zero-cost proof)
 * P4: value-level limits the executor enforced by name (Mistral Large 4 efforts) or only at
 * dispatch (native Claude system blocks) are catalog data the compatibility probe reads, so
 * selection skips the target; the executor's own system-block refusal is a typed
 * pre-dispatch refusal.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Never open the real ~/.omniroute database: DATA_DIR is a throwaway temp dir BEFORE any import.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-r4-p4-f8-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "r4-p4-f8-test-secret";
assert.ok(process.env.DATA_DIR.startsWith(os.tmpdir()), "DATA_DIR must be a temp dir");

const { createRoutingAttemptGuard, isRoutingTerminal } =
  await import("../../open-sse/services/combo/routingAttemptSafety.ts");
const { getDbInstance, resetDbInstance } = await import("../../src/lib/db/core.ts");
const { probeRequestCompatibility, RequestCompatibilityError } =
  await import("../../open-sse/services/requestCompatibility.ts");
const { resolveRequestCompatibilityTarget } =
  await import("../../open-sse/services/requestCompatibilityTarget.ts");
const { hasCurrentZeroCostAdmission } =
  await import("../../open-sse/services/autoCombo/zeroCostAdmission.ts");
const { runWithHostedTrialUsage } =
  await import("../../open-sse/services/autoCombo/hostedTrialUsage.ts");
const { validateProviderSpecificData } =
  await import("../../src/shared/validation/providerSpecificData.ts");
const { BaseExecutor } = await import("../../open-sse/executors/base.ts");

test.after(() => {
  resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

function seed(id: string, provider: string, psd: Record<string, unknown> = {}) {
  getDbInstance()
    .prepare(
      `INSERT OR REPLACE INTO provider_connections (id,provider,auth_type,name,is_active,test_status,provider_specific_data,created_at,updated_at) VALUES (?,?,'apikey','fixture',1,'active',?,datetime('now'),datetime('now'))`
    )
    .run(id, provider, JSON.stringify(psd));
}

const chat = () => ({ model: "x", messages: [{ role: "user", content: "hi" }] });
const status = (code: number) => () =>
  Response.json({ error: { message: `upstream ${code}` } }, { status: code });

/** true when the guard STOPPED the request on this failure, false when it may advance. */
async function stops(provider: string, connectionId: string | undefined, make: () => Response) {
  const guard = createRoutingAttemptGuard({ body: chat(), limit: 3 });
  const dispatch = guard.wrap((async () => make()) as never);
  const result = await dispatch(chat(), `${provider}/model-a`, {
    provider,
    connectionId,
  } as never);
  return guard.terminal() !== null && isRoutingTerminal(result);
}

// ── F8: failover guard ──────────────────────────────────────────────────────────────────
test("F8: wireErrorEvidence=unqualified stops on wire errors for ANY provider name", async () => {
  seed("acme-unq", "acme", { wireErrorEvidence: "unqualified" });
  for (const code of [429, 503, 500]) {
    assert.equal(await stops("acme", "acme-unq", status(code)), true, `acme ${code}`);
  }
});

test("F8: the provider NAME no longer decides; a connection without the attribute advances", async () => {
  seed("nv-plain", "nvidia", {});
  assert.equal(await stops("nvidia", "nv-plain", status(429)), false);
  assert.equal(await stops("nvidia", "nv-plain", status(503)), false);
});

test("F8: the live NVIDIA shape with the attribute set behaves as before (stops)", async () => {
  seed("nv-live-shape", "nvidia", { cashClass: "free", wireErrorEvidence: "unqualified" });
  for (const code of [401, 403, 404, 408, 429, 500, 503])
    assert.equal(await stops("nvidia", "nv-live-shape", status(code)), true, `nvidia ${code}`);
});

test("F8: target without a connection id uses any active connection of the provider", async () => {
  seed("beta-unq", "betaprov", { wireErrorEvidence: "unqualified" });
  assert.equal(await stops("betaprov", undefined, status(429)), true);
  seed("gamma-plain", "gammaprov", {});
  assert.equal(await stops("gammaprov", undefined, status(429)), false);
});

test("F8: wireErrorEvidence=qualified and unset are the standard behaviour", async () => {
  seed("acme-q", "acmeq", { wireErrorEvidence: "qualified" });
  assert.equal(await stops("acmeq", "acme-q", status(429)), false);
});

// ── F8: zero-cost admission ─────────────────────────────────────────────────────────────
const trialRequest = (connectionId: string) => ({
  provider: "nvidia",
  model: "fixture/model",
  connectionId,
  body: { model: "fixture/model", messages: [] },
});
const hostedTrialCombo = {
  name: "hosted-trial-fixture",
  config: {
    selectionPolicy: "fit-first-free",
    localFallbackPolicy: "last",
    hostedTrialUsage: "prototype-development",
  },
};

test("F8: zero-cost admission asks the hosted-trial resolver only when the data says so", async () => {
  seed("nv-trial-attr", "nvidia", { zeroCostEvidence: "hosted_trial" });
  seed("nv-trial-noattr", "nvidia", {});
  const saved = process.env.ROUTING_ZERO_COST_BY_CASH_CLASS;
  delete process.env.ROUTING_ZERO_COST_BY_CASH_CLASS;
  try {
    const run = (id: string) =>
      runWithHostedTrialUsage(hostedTrialCombo as never, () =>
        hasCurrentZeroCostAdmission(trialRequest(id) as never)
      );
    assert.equal(await run("nv-trial-attr"), true, "attribute set: hosted-trial proof applies");
    assert.equal(await run("nv-trial-noattr"), false, "no attribute: the name grants nothing");
  } finally {
    if (saved === undefined) delete process.env.ROUTING_ZERO_COST_BY_CASH_CLASS;
    else process.env.ROUTING_ZERO_COST_BY_CASH_CLASS = saved;
  }
});

test("F8: providerSpecificData validates the two attributes", () => {
  const issues = (data: Record<string, unknown>) => {
    const found: unknown[] = [];
    validateProviderSpecificData(data, {
      addIssue: (issue: unknown) => found.push(issue),
    } as never);
    return found.length;
  };
  assert.equal(issues({ wireErrorEvidence: "unqualified", zeroCostEvidence: "hosted_trial" }), 0);
  assert.equal(issues({ wireErrorEvidence: null, zeroCostEvidence: null }), 0);
  assert.equal(issues({ wireErrorEvidence: "nvidia" }), 1);
  assert.equal(issues({ zeroCostEvidence: "free" }), 1);
});

test("F8: routing guard and admission sources carry no provider-name predicate", () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
  assert.doesNotMatch(read("open-sse/services/combo/routingAttemptSafety.ts"), /=== "nvidia"/);
  assert.doesNotMatch(read("open-sse/services/combo/routingAttemptSafety.ts"), /"nvidia\/"/);
  assert.doesNotMatch(read("open-sse/services/autoCombo/zeroCostAdmission.ts"), /=== "nvidia"/);
  assert.doesNotMatch(read("open-sse/services/combo.ts"), /provider === "nvidia"/);
  assert.doesNotMatch(read("open-sse/executors/base/reasoningEffort.ts"), /mistral-large-4/);
});

// ── P4: catalog value limits in the compatibility probe ─────────────────────────────────
const STRICT = { provider: "nvidia", model: "mistralai/mistral-large-4-1t-a52b" };
const probe = (body: Record<string, unknown>, provider: string, model: string) =>
  probeRequestCompatibility(body, resolveRequestCompatibilityTarget(body, provider, model));

test("P4: a strict catalog effort set excludes unsupported effort values at selection", () => {
  for (const body of [
    { ...chat(), reasoning_effort: "medium" },
    { ...chat(), reasoning: { effort: "low" } },
    { ...chat(), output_config: { effort: "max" } },
  ]) {
    const result = probe(body, STRICT.provider, STRICT.model);
    assert.equal(result.ok, false, JSON.stringify(body));
  }
  for (const body of [
    { ...chat(), reasoning_effort: "high" },
    { ...chat(), reasoning_effort: "none" },
    { ...chat(), thinking: { type: "enabled" } },
    chat(),
  ]) {
    assert.equal(probe(body, STRICT.provider, STRICT.model).ok, true, JSON.stringify(body));
  }
});

test("P4: targets without a strict catalog set are unchanged", () => {
  const body = { ...chat(), reasoning_effort: "medium" };
  assert.equal(probe(body, "nvidia", "z-ai/glm-5.2").ok, true);
  assert.equal(probe(body, "mistral", STRICT.model).ok, true);
  assert.equal(probe(body, "openai", "gpt-4o").ok, true);
});

const badSystem = {
  model: "x",
  system: [
    {
      type: "tool_addition",
      tool: {
        type: "tool_definition",
        definition: { name: "t", input_schema: { type: "object" } },
        extra: true,
      },
    },
  ],
  messages: [{ role: "user", content: "hi" }],
};

test("P4: the native system-block shape is excluded at selection for strict targets only", () => {
  assert.equal(probe(badSystem, "claude", "claude-opus-4-8").ok, false);
  assert.equal(
    probe(
      { ...badSystem, system: [{ type: "text", text: "be brief" }] },
      "claude",
      "claude-opus-4-8"
    ).ok,
    true
  );
  assert.equal(probe(badSystem, "openai", "gpt-4o").ok, true);
});

test("P4: the executor's native system-block refusal is a typed pre-dispatch refusal", async () => {
  class FixtureExecutor extends BaseExecutor {
    constructor() {
      super("claude", {
        baseUrls: ["https://fixture.invalid/v1/messages"],
        baseUrl: "https://fixture.invalid/v1/messages",
        headers: { "anthropic-version": "2023-06-01" },
      });
    }
    transformRequest(_model: string, body: unknown): unknown {
      return body;
    }
  }
  const originalFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = (async () => {
    fetched += 1;
    return Response.json({});
  }) as typeof fetch;
  try {
    await assert.rejects(
      new FixtureExecutor().execute({
        model: "fixture-model",
        body: structuredClone(badSystem),
        stream: false,
        credentials: { apiKey: "fixture-only" },
      } as never),
      (error: unknown) =>
        error instanceof RequestCompatibilityError &&
        error.code === "request_required_control_unsupported"
    );
    assert.equal(fetched, 0, "nothing may reach the upstream");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
