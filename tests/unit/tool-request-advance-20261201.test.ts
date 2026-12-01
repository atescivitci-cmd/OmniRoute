/**
 * Tool requests that stopped after one refusal that proves nothing ran (2026-12-01).
 *
 * Live, 24 h to 2026-12-01 16:5xZ, nine `tool_replay_unqualified` stops with three causes:
 *  A. 2x Anthropic 404 "model: claude-sonnet-4-5-20250929" (00:00Z cammy-route, 11:47Z 730d6fbe).
 *     ROUTING_MODEL_404_FAILOVER was on, but `claude`/`anthropic` run in upstream-proxy "fallback"
 *     mode, so chatCore's executor is the CLIProxyAPI fallback wrapper and the evidence check
 *     `executor === native` was false: the refusal was never marked. Inside a central routing
 *     attempt that wrapper only ever runs the native executor (buildFixedFallbackExecute), so the
 *     reply is the native reply; the host/redirect checks still bind it to api.anthropic.com.
 *  B. 2x our own RATE_LIMIT_QUEUE_TIMEOUT 503 (02:41Z): "the request was not dispatched", but the
 *     result was not marked as non-dispatch, so it looked like a possible upstream 5xx.
 *  C. 5x upstream 413 (11:49Z, Groq "Request too large ... tokens per minute (TPM): Limit 8000,
 *     Requested ~40000"): the upstream refused the request entity before any generation; 413 was
 *     on no advance list, so every request (tools or not) stopped with no_safe_fallback/tool stop.
 *  D. Groq 400 "json mode cannot be combined with tool/function calling" (11-30 22:18Z, 12-01
 *     16:31Z): a parameter-combination refusal at validation, before generation.
 *
 * Unchanged on purpose: post-dispatch failures (5xx, our own execution timeout) still stop a tool
 * request, provider-held state still stops, other 400s still stop.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tool-request-advance-"));
process.env.DATA_DIR = dir;
process.env.NEXT_PHASE = "phase-production-build";
process.env.API_KEY_SECRET = "fixture-only-nonproduction";
globalThis.fetch = async () => {
  throw new Error("network forbidden in tool-advance fixtures");
};

const core = await import("../../src/lib/db/core.ts");
const fallback = await import("../../open-sse/services/accountFallback.ts");
const upstreamProxy = await import("../../src/lib/db/upstreamProxy.ts");
const { clearUpstreamProxyConfigCache } =
  await import("../../open-sse/handlers/chatCore/comboContextCache.ts");
const { ROUTING_MODEL_404_FAILOVER_ENV } =
  await import("../../open-sse/services/combo/anthropicModelNotFound.ts");
const { createRoutingAttemptGuard } =
  await import("../../open-sse/services/combo/routingAttemptSafety.ts");
const { isPayloadFieldRejectionText } =
  await import("../../open-sse/services/combo/payloadFieldRejection.ts");

const MODEL = "claude-sonnet-4-5-20250929";
const ENDPOINT = "https://api.anthropic.com/v1/messages?beta=true";

test.after(() => {
  delete process.env[ROUTING_MODEL_404_FAILOVER_ENV];
  core.resetDbInstance();
  fs.rmSync(dir, { recursive: true, force: true });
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

type Execute = (args: { body: unknown }) => Promise<unknown>;

/** One tool request through the real guard: target 1 is Claude via chatCore, target 2 succeeds. */
async function runClaudeFirst(execute: Execute) {
  const { getExecutor } = await import("../../open-sse/executors/index.ts");
  const executor = getExecutor("claude");
  const original = executor.execute;
  fallback.clearAllModelLockouts();
  let dispatched = 0;
  executor.execute = execute as typeof executor.execute;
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

const reply = (response: () => Response, url = ENDPOINT) =>
  (async (args: { body: unknown }) => ({
    response: response(),
    url,
    headers: {},
    transformedBody: args.body,
  })) as Execute;
const anthropic404 = () =>
  Response.json(
    { type: "error", error: { type: "not_found_error", message: `model: ${MODEL}` } },
    { status: 404 }
  );
const throwsCode = (code: string, status?: number) =>
  (async () => {
    throw Object.assign(new Error(`fixture ${code}`), { code, ...(status ? { status } : {}) });
  }) as Execute;

async function withClaudeMode(mode: "fallback" | "native", fn: () => Promise<void>) {
  // The build-phase fixture DB skips migrations; create the one table this fixture needs.
  core.getDbInstance().exec(`CREATE TABLE IF NOT EXISTS upstream_proxy_config (
    id INTEGER PRIMARY KEY AUTOINCREMENT, provider_id TEXT NOT NULL UNIQUE,
    mode TEXT NOT NULL DEFAULT 'native', cliproxyapi_model_mapping TEXT,
    native_priority INTEGER NOT NULL DEFAULT 1, cliproxyapi_priority INTEGER NOT NULL DEFAULT 2,
    enabled INTEGER NOT NULL DEFAULT 1, family TEXT NOT NULL DEFAULT 'auto',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  await upstreamProxy.upsertUpstreamProxyConfig({ providerId: "claude", mode, enabled: true });
  clearUpstreamProxyConfigCache();
  try {
    await fn();
  } finally {
    await upstreamProxy.deleteUpstreamProxyConfig("claude");
    clearUpstreamProxyConfigCache();
  }
}

// ─── A: exact model 404 through the fallback-mode wrapper ───────────────────

test("A: claude in fallback mode (live config): exact model 404 moves a tool request on", async () => {
  process.env[ROUTING_MODEL_404_FAILOVER_ENV] = "1";
  await withClaudeMode("fallback", async () => {
    const { second, dispatched } = await runClaudeFirst(reply(anthropic404));
    assert.equal(dispatched, 2, "730d6fbe stopped here after one attempt");
    assert.equal(second.status, 200);
  });
});

test("A: fallback mode still refuses a 404 that did not come from api.anthropic.com", async () => {
  process.env[ROUTING_MODEL_404_FAILOVER_ENV] = "1";
  await withClaudeMode("fallback", async () => {
    const { dispatched } = await runClaudeFirst(
      reply(anthropic404, "http://127.0.0.1:8317/v1/messages")
    );
    assert.equal(dispatched, 1);
  });
});

test("A: fallback mode with the switch off is unchanged (stops)", async () => {
  delete process.env[ROUTING_MODEL_404_FAILOVER_ENV];
  await withClaudeMode("fallback", async () => {
    const { dispatched } = await runClaudeFirst(reply(anthropic404));
    assert.equal(dispatched, 1);
  });
});

test("A: the wrapper counts as native only inside a central routing attempt", async () => {
  const { resolveExecutorWithProxy, isNativeExecutorForAttempt } =
    await import("../../open-sse/handlers/chatCore/executorProxy.ts");
  const { getExecutor } = await import("../../open-sse/executors/index.ts");
  await withClaudeMode("fallback", async () => {
    const wrapper = await resolveExecutorWithProxy("claude");
    assert.notEqual(wrapper, getExecutor("claude"), "fixture must exercise the wrapper");
    assert.equal(isNativeExecutorForAttempt(wrapper, getExecutor("claude")), false);
    assert.equal(isNativeExecutorForAttempt(getExecutor("claude"), getExecutor("claude")), true);
    assert.equal(
      isNativeExecutorForAttempt(getExecutor("cliproxyapi"), getExecutor("claude")),
      false
    );
  });
});

// ─── B: our own local queue refusals ────────────────────────────────────────

test("B: local queue timeout and queue full (never dispatched) move a tool request on", async () => {
  // Shapes as thrown by rateLimitManager.ts (timeout: no status, chatCore maps it to 503) and
  // rateLimitManager/admission.ts (queue full: status 429).
  for (const [code, thrownStatus, status] of [
    ["RATE_LIMIT_QUEUE_TIMEOUT", undefined, 503],
    ["RATE_LIMIT_QUEUE_FULL", 429, 429],
  ] as const) {
    const { first, second, dispatched } = await runClaudeFirst(throwsCode(code, thrownStatus));
    assert.equal(first.status, status, code);
    assert.equal(dispatched, 2, code);
    assert.equal(second.status, 200, code);
  }
});

test("B: our execution timeout after dispatch still stops a tool request", async () => {
  const { dispatched } = await runClaudeFirst(throwsCode("RATE_LIMIT_EXECUTION_TIMEOUT", 504));
  assert.equal(dispatched, 1);
});

// ─── C and D: guard-level upstream refusals ─────────────────────────────────

async function runGuard(first: () => Response, body: Record<string, unknown> = toolBody) {
  let dispatched = 0;
  const guard = createRoutingAttemptGuard({ body, limit: 3 });
  const dispatch = guard.wrap(async () => {
    dispatched++;
    return dispatched === 1
      ? first()
      : Response.json({ choices: [{ message: { content: "OK" } }] });
  });
  const a = await dispatch(body, "groq/openai/gpt-oss-120b", {
    kind: "model",
    provider: "groq",
    connectionId: "groq-a",
  });
  const b = await dispatch(body, "codex/gpt-fixture", {
    kind: "model",
    provider: "codex",
    connectionId: "codex-a",
  });
  return { a, b, dispatched };
}
const groq413 = () =>
  Response.json(
    {
      error: {
        message:
          "Request too large for model `openai/gpt-oss-120b` in organization `org_fixture` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Requested 39948, please reduce your message size and try again.",
        type: "tokens",
        code: "rate_limit_exceeded",
      },
    },
    { status: 413 }
  );

test("C: an upstream 413 moves a tool request on", async () => {
  const { b, dispatched } = await runGuard(groq413);
  assert.equal(dispatched, 2);
  assert.equal(b.status, 200);
});

test("C: an upstream 413 moves a plain request on too", async () => {
  const plain = { ...toolBody, tools: undefined };
  const { b, dispatched } = await runGuard(groq413, plain);
  assert.equal(dispatched, 2);
  assert.equal(b.status, 200);
});

test("C: a 502 after dispatch still stops a tool request", async () => {
  const { dispatched } = await runGuard(() =>
    Response.json({ error: { message: "bad gateway" } }, { status: 502 })
  );
  assert.equal(dispatched, 1);
});

const jsonModeTools = () =>
  Response.json(
    {
      error: {
        message: "json mode cannot be combined with tool/function calling",
        type: "invalid_request_error",
      },
    },
    { status: 400 }
  );

test("D: the json-mode-with-tools 400 is a pre-generation refusal and moves on", async () => {
  assert.equal(
    isPayloadFieldRejectionText("json mode cannot be combined with tool/function calling"),
    true
  );
  const { b, dispatched } = await runGuard(jsonModeTools);
  assert.equal(dispatched, 2);
  assert.equal(b.status, 200);
});

test("D: other 400s still stop a tool request", async () => {
  for (const message of [
    "Invalid request body",
    "json mode is great",
    "tool/function calling is not supported",
  ]) {
    assert.equal(isPayloadFieldRejectionText(message), false, message);
    const { dispatched } = await runGuard(() =>
      Response.json({ error: { message, type: "invalid_request_error" } }, { status: 400 })
    );
    assert.equal(dispatched, 1, message);
  }
});
