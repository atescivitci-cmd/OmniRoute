/**
 * ROUTING_MODEL_404_FAILOVER (2026-12-01): Anthropic's exact "model: <id>" not_found_error is a
 * pre-generation refusal, so a tool request may move to the next combo target. Live gap: busola
 * 2026-11-30 22:43Z and cammy-route 2026-12-01 00:00Z ended on one Claude 404 with no failover.
 *
 * The chatCore tests drive the real path (handleChatCore inside the routing attempt guard), with
 * only the provider executor faked, so they cannot pass on a helper that nothing calls.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-404-failover-"));
process.env.DATA_DIR = dir;
process.env.NEXT_PHASE = "phase-production-build";
process.env.API_KEY_SECRET = "fixture-only-nonproduction";
globalThis.fetch = async () => {
  throw new Error("network forbidden in model-404 fixtures");
};

const core = await import("../../src/lib/db/core.ts");
const fallback = await import("../../open-sse/services/accountFallback.ts");
const { isAnthropicModelNotFound, isModel404FailoverEnabled, ROUTING_MODEL_404_FAILOVER_ENV } =
  await import("../../open-sse/services/combo/anthropicModelNotFound.ts");

const MODEL = "claude-sonnet-4-5-20250929";
const ENDPOINT = "https://api.anthropic.com/v1/messages?beta=true";
const exact = {
  provider: "claude",
  nativeExecutor: true,
  status: 404,
  endpoint: ENDPOINT,
  responseUrl: "",
  redirected: false,
  errorType: "not_found_error",
  message: `model: ${MODEL}`,
  model: MODEL,
};

test.after(() => {
  delete process.env[ROUTING_MODEL_404_FAILOVER_ENV];
  core.resetDbInstance();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("exact Anthropic model 404 is evidence; every other shape is not", () => {
  assert.equal(isAnthropicModelNotFound(exact), true);
  assert.equal(isAnthropicModelNotFound({ ...exact, provider: "anthropic" }), true);
  assert.equal(isAnthropicModelNotFound({ ...exact, responseUrl: ENDPOINT }), true);
  const negatives: Array<[string, Record<string, unknown>]> = [
    ["other provider", { provider: "openrouter" }],
    ["compatible/custom executor", { nativeExecutor: false }],
    ["redirected", { redirected: true }],
    ["relay endpoint", { endpoint: "https://relay.example.com/v1/messages" }],
    ["lookalike host", { endpoint: "https://api.anthropic.com.evil.test/v1/messages" }],
    ["plain http", { endpoint: "http://api.anthropic.com/v1/messages" }],
    ["response from another host", { responseUrl: "https://proxy.example.com/v1/messages" }],
    ["missing endpoint", { endpoint: undefined }],
    ["status 400", { status: 400 }],
    ["status 429", { status: 429 }],
    ["other error type", { errorType: "invalid_request_error" }],
    ["missing error type", { errorType: undefined }],
    ["message names another model", { message: "model: claude-opus-4-7" }],
    ["generic not found", { message: "Not Found" }],
    ["file not found", { message: "file_abc not found" }],
    ["message with extra text", { message: `model: ${MODEL} and more` }],
    ["empty model", { model: "", message: "model: " }],
  ];
  for (const [name, change] of negatives)
    assert.equal(isAnthropicModelNotFound({ ...exact, ...change }), false, name);
});

test("flag is off unless explicitly enabled", () => {
  assert.equal(isModel404FailoverEnabled({}), false);
  assert.equal(isModel404FailoverEnabled({ [ROUTING_MODEL_404_FAILOVER_ENV]: "0" }), false);
  assert.equal(isModel404FailoverEnabled({ [ROUTING_MODEL_404_FAILOVER_ENV]: "" }), false);
  for (const on of ["1", "true", "YES", " on "])
    assert.equal(isModel404FailoverEnabled({ [ROUTING_MODEL_404_FAILOVER_ENV]: on }), true, on);
});

const toolBody = {
  model: MODEL,
  messages: [{ role: "user", content: "fixture-only" }],
  tools: [
    {
      type: "function",
      function: { name: "fixtureTool", parameters: { type: "object", properties: {} } },
    },
  ],
  stream: false,
};

async function invokeClaudeCore(body: Record<string, unknown>, token: unknown) {
  const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
  return handleChatCore({
    body: structuredClone(body),
    modelInfo: { provider: "claude", model: MODEL },
    credentials: { connectionId: "claude-a", accessToken: "fixture-only" },
    connectionId: "claude-a",
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body: structuredClone(body),
      headers: new Headers(),
    },
    apiKeyInfo: { noLog: true },
    cachedSettings: {},
    log: { debug() {}, info() {}, warn() {}, error() {} },
    skipUpstreamRetry: true,
    routingAttemptToken: token,
  });
}

/** Runs one tool request: target 1 is Claude (faked executor answer), target 2 always succeeds. */
async function runCombo(upstream: () => Response, url = ENDPOINT) {
  const { getExecutor } = await import("../../open-sse/executors/index.ts");
  const { createRoutingAttemptGuard } =
    await import("../../open-sse/services/combo/routingAttemptSafety.ts");
  const executor = getExecutor("claude");
  const original = executor.execute;
  fallback.clearAllModelLockouts();
  let dispatched = 0;
  executor.execute = async (args: { body: unknown }) => ({
    response: upstream(),
    url,
    headers: {},
    transformedBody: args.body,
  });
  try {
    const guard = createRoutingAttemptGuard({ body: toolBody, limit: 3 });
    const dispatch = guard.wrap(async (b, _m, target) => {
      dispatched++;
      if (dispatched > 1) return Response.json({ choices: [{ message: { content: "OK" } }] });
      return (await invokeClaudeCore(b, target.routingAttemptToken)).response;
    });
    const first = await dispatch(toolBody, "claude/" + MODEL, {
      kind: "model",
      provider: "claude",
      connectionId: "claude-a",
    });
    const second = await dispatch(toolBody, "codex/gpt-fixture", {
      kind: "model",
      provider: "codex",
      connectionId: "codex-a",
    });
    return { first, second, dispatched };
  } finally {
    executor.execute = original;
  }
}

const anthropic404 =
  (message = `model: ${MODEL}`) =>
  () =>
    Response.json({ type: "error", error: { type: "not_found_error", message } }, { status: 404 });

test("flag off: one Claude model 404 ends a tool request (the live gap)", async () => {
  delete process.env[ROUTING_MODEL_404_FAILOVER_ENV];
  const { first, second, dispatched } = await runCombo(anthropic404());
  assert.equal(first.status, 404);
  assert.equal(dispatched, 1, "the next target is never tried");
  assert.equal(second.ok, false);
});

test("flag on: exact Claude model 404 moves a tool request to the next target", async () => {
  process.env[ROUTING_MODEL_404_FAILOVER_ENV] = "1";
  const { first, second, dispatched } = await runCombo(anthropic404());
  // The guard releases the first failure body once it advances; the advance itself is the proof
  // that chatCore marked it (an unmarked 404 stops, see the flag-off and non-exact tests).
  assert.equal(first.status, 404);
  assert.equal(dispatched, 2);
  assert.equal(second.status, 200);
});

test("flag on: a 404 that is not exact native evidence still stops", async () => {
  process.env[ROUTING_MODEL_404_FAILOVER_ENV] = "1";
  for (const [name, upstream, url] of [
    ["another model named", anthropic404("model: claude-opus-4-7"), ENDPOINT],
    ["generic not found text", anthropic404("Not Found"), ENDPOINT],
    ["relay endpoint", anthropic404(), "https://relay.example.com/v1/messages"],
  ] as const) {
    const { dispatched, second } = await runCombo(upstream, url);
    assert.equal(dispatched, 1, name);
    assert.equal(second.ok, false, name);
  }
});
