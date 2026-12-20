/**
 * Retry-path test 3 (2026-12-18): upstream answers 200 text/event-stream and then ends (early EOF)
 * before any content event. The gateway reports that as STREAM_EARLY_EOF (HTTP 502).
 *
 * The existing tests/unit/stream-early-eof-retry-3758.test.ts only checks the pure helper plus a
 * hand-written mirror of the loop. This file drives the REAL path instead:
 *   handleChat -> handleSingleModelChat (src/sse/handlers/chat.ts, early-EOF retry guarded by
 *   !hasForcedConnection) -> chatCore -> openai executor -> ensureStreamReadiness
 * and, for combos, the real routing attempt guard (createRoutingAttemptGuard) and its one-dispatch
 * token. Only the upstream fetch is faked (in process, no socket).
 *
 * Three cases are characterized, each with the final status/body/error code, the number of
 * upstream attempts, and a splice check (the first attempt's bytes never reach the client):
 *   (1) direct non-combo request                  -> one same-connection retry, then recovers
 *   (2) combo target PINNED to one connection     -> no inner retry, combo fails over to next target
 *   (3) combo target UNPINNED (no connectionId)   -> TODAY the inner retry is refused and the
 *                                                    request ends in terminal nested_transport_retry_blocked
 *
 * How to read case (3). The one-dispatch rule is by design: chat.ts (~1720-1722) says a combo-owned
 * attempt must never move to a sibling connection inside its loop, and chatCore.ts (~3151) allows
 * one executor invocation per combo attempt. The open question is narrower: the early-EOF retry
 * branch (chat.ts ~2153-2170) is guarded by !hasForcedConnection but not by comboOwnedAttempt, so
 * for an unpinned combo target it fires a retry that is certain to be refused. The result is a
 * terminal stop, a cooldown on a healthy account and no failover to the next target. That looks
 * likely unintended, but it is not provably a bug: the safety design may deliberately treat an EOF
 * after a 200 as execution-uncertain. The tests therefore pin today's behavior (flag off), fixes 3b and 3c
 * are tested behind ROUTING_EARLY_EOF_COMBO_FAILOVER, and 3a stays a `todo` pending an owner decision.
 *
 * A SECOND layer also blocks a second dispatch: the routing transport attempt ("Routing transport
 * attempt stopped; no automatic transport replay is permitted", stop reason execution_uncertain).
 * So the "recover (2 attempts)" todo needs both the token and the transport layer relaxed, while
 * the failover todo and the account-marking todo can be fixed by gating the retry alone.
 *
 * Where the account marking comes from: not from the early-close branch itself (which does not
 * mark). The refused second attempt goes through chatCore's generic catch (~3935+) and then
 * chat.ts's generic failure path (~2432, markAccountUnavailable with isCombo: true).
 *
 * No-splice checks are a regression guard. The EOF response is fully drained (its reader is
 * released in a finally) and a fresh error Response is returned, so attempt one's bytes are not
 * expected to reach the client. A control run showed the marker DOES survive passthrough on a
 * successful stream, so a real splice would be visible to these assertions.
 *
 * Isolation. The egress-IP stub (_setEgressProbeForTests) is REQUIRED: handleChat fires
 * safeLogEvents -> warmEgressIp, which does an undici GET to an IP-echo host (api64.ipify.org),
 * not through globalThis.fetch. Other _chatPipelineHarness users that call handleChat do not stub
 * it and so, by reading plus one control run (not run for those tests), make that real outbound
 * request. Data goes to DATA_DIR from the harness (mkdtemp under the OS temp dir) on top of
 * tests/_setup/isolateDataDir.ts; the harness sets DATA_DIR before any DB module is used.
 *
 * Coverage limits: openai-compatible executor only (openai and groq seeds), stream:true chat
 * completions only, default env with no ROUTING_* flags, strategy "priority" with maxRetries 0.
 * Run against checkout e33991c17, not the installed build b1f73d08+union-8e2728a94124.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { normalizeHeaders } from "../../open-sse/utils/headers.ts";
import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("retry-path-3-early-eof");
const { buildRequest, handleChat, resetStorage, seedConnection, settingsDb, combosDb } = harness;
const { _setEgressProbeForTests } = await import("../../src/lib/proxyEgress.ts");
const { getProviderConnectionById } = await import("../../src/lib/db/providers.ts");

// Required: see the header. Without this stub handleChat makes a real outbound IP-echo GET.
_setEgressProbeForTests(async () => ({ ip: null, latencyMs: 0 }));

const OPENAI_KEY = "sk-retry3-openai";
const GROQ_KEY = "sk-retry3-groq";
const FIRST_ATTEMPT_MARK = "ping-from-attempt-one";
const SECOND_ATTEMPT_CONTENT = "second-attempt-content";

test.beforeEach(async () => {
  await resetStorage();
  await settingsDb.updateSettings({ requestRetry: 0, maxRetryIntervalSec: 0 });
});

test.afterEach(async () => {
  await resetStorage();
});

test.after(async () => {
  _setEgressProbeForTests(null);
  await harness.cleanup();
});

type Upstream = "eof" | "ok";
type Which = "openai" | "groq";

/** 200 SSE that carries only a keep-alive comment (no content event) and then ends. */
function earlyEofResponse(): Response {
  return new Response(`: ${FIRST_ATTEMPT_MARK}\n\n`, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function contentStreamResponse(content: string): Response {
  const chunk = {
    id: "chatcmpl-second",
    object: "chat.completion.chunk",
    created: 1,
    model: "gpt-4o",
    choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
  };
  const done = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
  return new Response(
    `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

/**
 * Fake upstream keyed by the account's API key. `script(which, nth)` says how the nth call to that
 * provider answers. Any request that is not one of the two seeded keys throws, so a stray real
 * call cannot pass silently.
 */
function installFakeUpstream(script: (which: Which, nth: number) => Upstream) {
  const calls: Which[] = [];
  const perProvider: Record<Which, number> = { openai: 0, groq: 0 };
  globalThis.fetch = async (_url: unknown, init: RequestInit = {}) => {
    const headers = normalizeHeaders(init.headers);
    const auth = String(headers.authorization ?? headers.Authorization ?? "");
    let which: Which;
    if (auth === `Bearer ${OPENAI_KEY}`) which = "openai";
    else if (auth === `Bearer ${GROQ_KEY}`) which = "groq";
    else throw new Error(`unexpected upstream call (auth header not one of the seeded keys)`);
    calls.push(which);
    perProvider[which] += 1;
    return script(which, perProvider[which]) === "eof"
      ? earlyEofResponse()
      : contentStreamResponse(which === "groq" ? "groq-content" : SECOND_ATTEMPT_CONTENT);
  };
  return { calls };
}

async function seedOpenai() {
  return seedConnection("openai", { name: "retry3-openai", apiKey: OPENAI_KEY });
}

async function seedGroq() {
  return seedConnection("groq", { name: "retry3-groq", apiKey: GROQ_KEY });
}

type ComboStep = string | { id: string; kind: "model"; model: string; connectionId: string };

async function createCombo(models: ComboStep[]) {
  await combosDb.createCombo({
    name: "retry3-combo",
    strategy: "priority",
    config: { maxRetries: 0, retryDelayMs: 0 },
    models,
  });
  return "retry3-combo";
}

async function ask(model: string, content: string) {
  const response = (await handleChat(
    buildRequest({
      body: { model, stream: true, messages: [{ role: "user", content }] },
    })
  )) as Response;
  const text = await response.text();
  return { response, text };
}

function errorOf(text: string): { code?: string; type?: string; message?: string } {
  return (JSON.parse(text) as { error: { code?: string; type?: string; message?: string } }).error;
}

/** A failure answer is a JSON error, not an SSE stream, and carries none of attempt one's bytes. */
function assertNothingCommitted(response: Response, text: string) {
  assert.equal(response.status, 502);
  assert.ok(
    (response.headers.get("content-type") ?? "").includes("application/json"),
    "a failed request is answered as JSON, never as an event stream"
  );
  assert.ok(!text.startsWith("data:") && !text.startsWith(":"), "no SSE bytes were committed");
  assert.ok(!text.includes(FIRST_ATTEMPT_MARK), "attempt one's bytes never reach the client");
}

/** A recovered stream is one clean stream: only the winning upstream's frames, one terminator. */
function assertSingleCleanStream(response: Response, text: string, expectedContent: string) {
  assert.equal(response.status, 200);
  assert.ok((response.headers.get("content-type") ?? "").includes("text/event-stream"));
  assert.ok(text.includes(expectedContent), "the winning attempt's content is delivered");
  assert.ok(!text.includes(FIRST_ATTEMPT_MARK), "attempt one's bytes were never spliced in");
  assert.equal((text.match(/\[DONE\]/g) ?? []).length, 1, "exactly one stream terminator");
  assert.ok(!text.includes('"error"'), "no error frame inside the stream");
}

async function connectionState(id: string) {
  const row = (await getProviderConnectionById(id)) as Record<string, unknown>;
  return { testStatus: row.testStatus, backoffLevel: row.backoffLevel };
}

// ---------------------------------------------------------------------------
// (1) Direct non-combo request. chat.ts: STREAM_EARLY_EOF, !hasForcedConnection -> one retry.
// ---------------------------------------------------------------------------

test("(1) direct request, early EOF then a good stream: 2 upstream attempts, one clean stream, account untouched", async () => {
  const conn = await seedOpenai();
  const upstream = installFakeUpstream((_which, nth) => (nth === 1 ? "eof" : "ok"));

  const { response, text } = await ask("openai/gpt-4o", "direct eof then ok");

  assert.deepEqual(upstream.calls, ["openai", "openai"], "one re-attempt on the same provider");
  assertSingleCleanStream(response, text, SECOND_ATTEMPT_CONTENT);
  assert.deepEqual(await connectionState(conn.id), { testStatus: "active", backoffLevel: 0 });
});

test("(1) direct request, early EOF twice: bounded at 2 upstream attempts, 502 STREAM_EARLY_EOF, account untouched", async () => {
  const conn = await seedOpenai();
  const upstream = installFakeUpstream(() => "eof");

  const { response, text } = await ask("openai/gpt-4o", "direct eof twice");

  assert.deepEqual(upstream.calls, ["openai", "openai"], "exactly one retry, never a loop");
  assertNothingCommitted(response, text);
  const error = errorOf(text);
  assert.equal(error.code, "STREAM_EARLY_EOF");
  assert.equal(error.type, "stream_early_eof");
  assert.deepEqual(await connectionState(conn.id), { testStatus: "active", backoffLevel: 0 });
});

// ---------------------------------------------------------------------------
// (2) Combo target PINNED to a connection (forcedConnectionId set): no inner retry.
// ---------------------------------------------------------------------------

test("(2) combo, single PINNED target, early EOF: no inner retry (1 upstream attempt), plain 502 bad_gateway", async () => {
  const conn = await seedOpenai();
  const model = await createCombo([
    { id: "pinned-step", kind: "model", model: "openai/gpt-4o", connectionId: conn.id },
  ]);
  // A second call would succeed, so any retry would be visible as a recovery.
  const upstream = installFakeUpstream((_which, nth) => (nth === 1 ? "eof" : "ok"));

  const { response, text } = await ask(model, "pinned single target");

  assert.deepEqual(upstream.calls, ["openai"], "pinned target is not re-attempted inside chat.ts");
  assertNothingCommitted(response, text);
  const error = errorOf(text);
  assert.equal(error.code, "bad_gateway");
  assert.ok(String(error.message).includes("Stream ended before producing a non-ping SSE event"));
  assert.notEqual(error.code, "nested_transport_retry_blocked");
});

test("(2) combo, PINNED first target early EOF, second target healthy: combo fails over, one clean stream from the second", async () => {
  const conn = await seedOpenai();
  await seedGroq();
  const model = await createCombo([
    { id: "pinned-step", kind: "model", model: "openai/gpt-4o", connectionId: conn.id },
    "groq/llama-3.3-70b-versatile",
  ]);
  const upstream = installFakeUpstream((which) => (which === "openai" ? "eof" : "ok"));

  const { response, text } = await ask(model, "pinned then failover");

  assert.deepEqual(
    upstream.calls,
    ["openai", "groq"],
    "one attempt on the pinned target, then the next"
  );
  assertSingleCleanStream(response, text, "groq-content");
});

// ---------------------------------------------------------------------------
// (3) Combo target UNPINNED (plain model string, no connectionId): hasForcedConnection is false,
//     so chat.ts retries on its own, but the combo's routing attempt token allows exactly one
//     executor dispatch and refuses the second. Today that becomes a terminal stop.
// ---------------------------------------------------------------------------

test("(3) TODAY: combo, single UNPINNED target, early EOF: retry refused by the routing token, terminal 502 nested_transport_retry_blocked after 1 upstream attempt", async () => {
  await seedOpenai();
  const model = await createCombo(["openai/gpt-4o"]);
  // A second call would succeed, so a working retry would be visible as a recovery.
  const upstream = installFakeUpstream((_which, nth) => (nth === 1 ? "eof" : "ok"));

  const { response, text } = await ask(model, "unpinned single target");

  assert.deepEqual(
    upstream.calls,
    ["openai"],
    "the refused second dispatch never reaches upstream"
  );
  assertNothingCommitted(response, text);
  const error = errorOf(text);
  assert.equal(error.code, "nested_transport_retry_blocked");
  assert.equal(error.type, "routing_error");
});

test("(3) TODAY: combo, UNPINNED first target early EOF, second target healthy: the request stops, the second target is never tried", async () => {
  await seedOpenai();
  await seedGroq();
  const model = await createCombo(["openai/gpt-4o", "groq/llama-3.3-70b-versatile"]);
  const upstream = installFakeUpstream((which) => (which === "openai" ? "eof" : "ok"));

  const { response, text } = await ask(model, "unpinned then healthy second");

  assert.deepEqual(upstream.calls, ["openai"], "groq is healthy but is never attempted");
  assertNothingCommitted(response, text);
  assert.equal(errorOf(text).code, "nested_transport_retry_blocked");
});

test("(3) TODAY: combo, UNPINNED target early EOF: the account ends up unavailable (cooldown, backoff 1) via the refused attempt's generic failure path, not via the early-close branch", async () => {
  const conn = await seedOpenai();
  const model = await createCombo(["openai/gpt-4o"]);
  installFakeUpstream((_which, nth) => (nth === 1 ? "eof" : "ok"));

  await ask(model, "unpinned account marking");

  assert.deepEqual(await connectionState(conn.id), { testStatus: "unavailable", backoffLevel: 1 });
});

// ---------------------------------------------------------------------------
// Desired behavior for case (3), gap fixes 3b and 3c (flag ROUTING_EARLY_EOF_COMBO_FAILOVER).
// With the flag on, an early EOF on a combo attempt whose routing token already dispatched skips
// the same-connection retry that the token is certain to refuse, so the plain 502 comes back (as
// for a pinned target), the combo fails over, and the account is not marked unavailable.
// Gap 3a (single unpinned target RECOVERS with a second upstream attempt) stays a todo: see the
// reason on that test. Flag off (default) is exactly the TODAY behavior pinned above.
// ---------------------------------------------------------------------------

const FLAG = "ROUTING_EARLY_EOF_COMBO_FAILOVER";
async function withFlag<T>(value: string | undefined, fn: () => Promise<T>) {
  const before = process.env[FLAG];
  if (value === undefined) delete process.env[FLAG];
  else process.env[FLAG] = value;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env[FLAG];
    else process.env[FLAG] = before;
  }
}

test(
  "(3) DESIRED (gap 3a, NOT FIXED): combo, single UNPINNED target, early EOF then good stream recovers (2 attempts, one clean stream), as the direct path does",
  {
    todo: "needs BOTH the one-dispatch routing token and the routing transport attempt (execution_uncertain, no automatic transport replay) relaxed for a 200-then-EOF; owner decision needed on whether an EOF after HTTP 200 may be replayed inside a combo attempt. The failover (3b) and account-marking (3c) gaps are fixed behind ROUTING_EARLY_EOF_COMBO_FAILOVER.",
  },
  async () => {
    await seedOpenai();
    const model = await createCombo(["openai/gpt-4o"]);
    const upstream = installFakeUpstream((_which, nth) => (nth === 1 ? "eof" : "ok"));

    const { response, text } = await ask(model, "desired unpinned recovery");

    assert.deepEqual(upstream.calls, ["openai", "openai"]);
    assertSingleCleanStream(response, text, SECOND_ATTEMPT_CONTENT);
  }
);

test("(3) DESIRED (gap 3b, flag on): combo, UNPINNED first target early EOF fails over to a healthy second target (never a terminal stop)", async () => {
  await withFlag("1", async () => {
    await seedOpenai();
    await seedGroq();
    const model = await createCombo(["openai/gpt-4o", "groq/llama-3.3-70b-versatile"]);
    const upstream = installFakeUpstream((which) => (which === "openai" ? "eof" : "ok"));

    const { response, text } = await ask(model, "desired unpinned failover");

    assert.deepEqual(upstream.calls, ["openai", "groq"]);
    assertSingleCleanStream(response, text, "groq-content");
  });
});

test("(3) DESIRED (gap 3c, flag on): an early EOF on an UNPINNED combo target does not mark the account unavailable (same as direct and pinned)", async () => {
  await withFlag("1", async () => {
    const conn = await seedOpenai();
    const model = await createCombo(["openai/gpt-4o"]);
    installFakeUpstream((_which, nth) => (nth === 1 ? "eof" : "ok"));

    const { response, text } = await ask(model, "desired no account marking");

    assert.deepEqual(await connectionState(conn.id), { testStatus: "active", backoffLevel: 0 });
    // Single target, flag on: same plain 502 as the pinned target, not the terminal routing stop.
    assertNothingCommitted(response, text);
    assert.notEqual(errorOf(text).code, "nested_transport_retry_blocked");
  });
});

test("(3) flag on does not touch the direct path: early EOF then a good stream still recovers with 2 attempts", async () => {
  await withFlag("1", async () => {
    const conn = await seedOpenai();
    const upstream = installFakeUpstream((_which, nth) => (nth === 1 ? "eof" : "ok"));
    const { response, text } = await ask("openai/gpt-4o", "direct with flag on");
    assert.deepEqual(upstream.calls, ["openai", "openai"]);
    assertSingleCleanStream(response, text, SECOND_ATTEMPT_CONTENT);
    assert.deepEqual(await connectionState(conn.id), { testStatus: "active", backoffLevel: 0 });
  });
});

test("(3) flag off values (unset, 0, off, junk) keep today's terminal nested_transport_retry_blocked", async () => {
  for (const value of [undefined, "", "0", "off", "maybe"]) {
    await resetStorage();
    await settingsDb.updateSettings({ requestRetry: 0, maxRetryIntervalSec: 0 });
    await withFlag(value, async () => {
      await seedOpenai();
      const model = await createCombo(["openai/gpt-4o"]);
      installFakeUpstream((_which, nth) => (nth === 1 ? "eof" : "ok"));
      const { text } = await ask(model, `flag value ${String(value)}`);
      assert.equal(errorOf(text).code, "nested_transport_retry_blocked", `value ${String(value)}`);
    });
  }
});
