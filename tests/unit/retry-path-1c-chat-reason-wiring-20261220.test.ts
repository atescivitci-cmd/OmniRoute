/**
 * Gap 1a wiring through the REAL src/sse/handlers/chat.ts path (challenger finding, 2026-12-20).
 *
 * handleChat -> combo (fit-first-free, localFallbackPolicy "last" => requireZeroCostAdmission) ->
 * handleSingleModelChat -> hasCurrentCostAdmission -> resolveConfiguredLocalOllama -> a throwaway
 * loopback daemon on 127.0.0.1:<ephemeral> (node:http, the only network used).
 *
 * Admission is evaluated several times per request, so the daemon decides per call index:
 *   /api/ps call n refuses (empty list) from call `refuseFrom`; /api/show call n drops the tools
 *   capability from call `noToolsFrom`. Calls 1 and 2 are the availability pre-checks; calls 3, 4
 *   and 5 reach the three zeroCostErrorResponse sites in chat.ts (observed, asserted below by
 *   message text so a site that stops carrying the reason, or moves, turns a test red).
 *
 * Isolation: the egress-IP stub is required (see retry-path-3); DATA_DIR is the harness temp dir.
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("retry-path-1c");
const { buildRequest, handleChat, resetStorage, seedConnection, combosDb } = harness;
const { _setEgressProbeForTests } = await import("../../src/lib/proxyEgress.ts");
_setEgressProbeForTests(async () => ({ ip: null, latencyMs: 0 }));

const MODEL = "fixture-model:1b";
const DIGEST = "a".repeat(64);
const SITE1 = "Current account entitlement is unverified";
const SITE2 = "Current model/account entitlement is unverified";
const SITE3 = "Account admission expired or changed before dispatch";

let psCalls = 0;
let showCalls = 0;
let refuseFrom = Infinity;
let noToolsFrom = Infinity;

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url ?? "/", "http://x").pathname;
  const send = (value: unknown) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  if (pathname === "/api/ps") {
    psCalls += 1;
    send({
      models:
        psCalls >= refuseFrom
          ? []
          : [{ name: MODEL, model: MODEL, digest: DIGEST, context_length: 32768 }],
    });
  } else if (pathname === "/api/tags") {
    send({ models: [{ name: MODEL, model: MODEL, digest: DIGEST, size: 10 }] });
  } else if (pathname === "/api/show") {
    showCalls += 1;
    send({ capabilities: showCalls >= noToolsFrom ? ["completion"] : ["completion", "tools"] });
  } else {
    res.writeHead(404);
    res.end();
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as AddressInfo).port;

test.beforeEach(async () => {
  await resetStorage();
  psCalls = 0;
  showCalls = 0;
  refuseFrom = Infinity;
  noToolsFrom = Infinity;
});
test.after(async () => {
  _setEgressProbeForTests(null);
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await harness.cleanup();
});

async function seedLocalCombo(name: string) {
  const conn = await seedConnection("ollama-local", {
    providerSpecificData: { baseUrl: `http://127.0.0.1:${port}/v1` },
  });
  await combosDb.createCombo({
    name,
    strategy: "priority",
    config: {
      selectionPolicy: "fit-first-free",
      localFallbackPolicy: "last",
      maxRetries: 0,
      retryDelayMs: 0,
    },
    models: [{ id: "s1", kind: "model", model: `ollama-local/${MODEL}`, connectionId: conn.id }],
  });
}

const TOOLS = [{ type: "function", function: { name: "fixture_tool", parameters: { type: "object" } } }];
async function ask(model: string, extra: Record<string, unknown> = {}) {
  const response = (await handleChat(
    buildRequest({
      body: { model, stream: false, messages: [{ role: "user", content: "hi" }], ...extra },
    })
  )) as Response;
  const body = await response.json();
  return { response, error: body.error as { message?: string; code?: string; details?: { reason?: string } } };
}

for (const [site, message, from] of [
  ["1", SITE1, 3],
  ["2", SITE2, 4],
  ["3", SITE3, 5],
] as const)
  test(`chat.ts site ${site} (${message}): the 503 carries details.reason model_not_resident`, async () => {
    await seedLocalCombo("c-site-" + site);
    refuseFrom = from;
    const { response, error } = await ask("c-site-" + site);
    assert.equal(response.status, 503);
    assert.equal(error.code, "zero_cost_admission_unavailable");
    assert.equal(error.message, message, "this refusal came from the site under test");
    assert.deepEqual(error.details, { reason: "model_not_resident" });
  });

test("chat.ts: a refusal with no observer cause (tools capability missing) carries no details", async () => {
  await seedLocalCombo("c-nodetails");
  noToolsFrom = 3;
  const { response, error } = await ask("c-nodetails", { tools: TOOLS });
  assert.equal(response.status, 503);
  assert.equal(error.message, SITE1);
  assert.equal("details" in (error as object), false);
});

test("chat.ts: a reason recorded by one request is not attached to a later request refused for a different cause", async () => {
  await seedLocalCombo("c-stale");
  // Request A: refused at the availability pre-check because the model is not resident. That
  // records model_not_resident for the connection and never reaches a 503 site that consumes it.
  refuseFrom = 1;
  const first = await ask("c-stale");
  assert.equal(first.response.status, 503);
  assert.notEqual(first.error.code, "zero_cost_admission_unavailable", "pre-check, not a site");
  // Request B: the model is resident; the pre-checks pass, then the tools capability disappears,
  // which the resolver refuses WITHOUT any observer cause. Its 503 must not say model_not_resident.
  psCalls = 0;
  refuseFrom = Infinity;
  showCalls = 0;
  noToolsFrom = 3;
  const second = await ask("c-stale", { tools: TOOLS });
  assert.equal(second.response.status, 503);
  assert.equal(second.error.code, "zero_cost_admission_unavailable");
  assert.equal(second.error.message, SITE1);
  assert.notEqual(second.error.details?.reason, "model_not_resident", "stale reason from request A");
  assert.equal("details" in (second.error as object), false);
});
