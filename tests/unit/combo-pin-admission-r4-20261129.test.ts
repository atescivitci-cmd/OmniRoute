/**
 * R4 P1+P2+P3 (2026-11-29): the context-cache pin returned 422s that the strategy would have
 * avoided. Live chain 2026-11-28 23:41Z: a side request (1 message, no tools) succeeded on
 * github/claude-fable-5 and overwrote the session pin; the next tool turn (56 messages, 15
 * tools, thinking) was pinned there, refused before dispatch (thinking unsupported,
 * execution not_dispatched) and the pin path returned that 422 to the client.
 *
 * P1: pin admission runs the request-compatibility probe ranking already runs.
 * P2: a pinned attempt refused before dispatch hands over to the strategy.
 * P3: the pin is keyed by session plus family (tools / no tools).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Never open the real ~/.omniroute database: DATA_DIR is a throwaway temp dir BEFORE any import.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-pin-admission-r4-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "pin-admission-r4-test-secret";
assert.ok(process.env.DATA_DIR.startsWith(os.tmpdir()), "DATA_DIR must be a temp dir");

const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { tryPinnedModelDispatch } = await import("../../open-sse/services/combo/dispatchPrelude.ts");
const { resolveComboSetupConfig } = await import("../../open-sse/services/comboConfig.ts");
const { createRoutingAttemptGuard, markKnownNonDispatch, isRoutingTerminal } =
  await import("../../open-sse/services/combo/routingAttemptSafety.ts");
const { getDbInstance, resetDbInstance } = await import("../../src/lib/db/core.ts");
const { getLastSessionModel, recordSessionModelUsage } =
  await import("../../src/lib/db/contextHandoffs.ts");
// Tolerant import so the same file can be run against the pre-fix tree for the TDD record.
const contextPinKey = (await import("../../open-sse/services/combo/contextPinKey.ts").catch(
  () => null
)) as typeof import("../../open-sse/services/combo/contextPinKey.ts");

test.after(() => {
  resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

const noop = () => {};
const receipts: Array<Record<string, unknown>> = [];
const log = {
  info: (_tag: string, msg: unknown) => {
    if (typeof msg === "string" && msg.includes('"context_pin_decision"')) {
      receipts.push(JSON.parse(msg));
    }
  },
  warn: noop,
  debug: noop,
  error: noop,
};

const PIN_INCOMPATIBLE = "github/claude-fable-5"; // strips `thinking` (catalog data)
const COMPATIBLE = "claude/claude-opus-4-8";

const ok = (text = "served") =>
  Response.json({ choices: [{ message: { role: "assistant", content: text } }] });
const notDispatched422 = () =>
  markKnownNonDispatch(
    Response.json(
      {
        error: {
          code: "request_required_control_unsupported",
          type: "invalid_request_error",
          message: "The selected target cannot preserve a required control.",
          details: { execution_outcome: "not_dispatched" },
        },
      },
      { status: 422 }
    )
  );
const dispatched422 = () =>
  Response.json({ error: { message: "[422]: upstream rejected the body" } }, { status: 422 });

const toolTurn = (extra: Record<string, unknown> = {}) => ({
  model: "x",
  messages: [{ role: "user", content: "edit the file" }],
  tools: [{ type: "function", function: { name: "edit", parameters: { type: "object" } } }],
  ...extra,
});
const sideRequest = () => ({ model: "x", messages: [{ role: "user", content: "title?" }] });
const thinkingToolTurn = () => toolTurn({ thinking: { type: "enabled", budget_tokens: 2048 } });

function seedConnections() {
  for (const provider of ["github", "claude", "pinr4"]) {
    getDbInstance()
      .prepare(
        `INSERT OR IGNORE INTO provider_connections (id,provider,auth_type,name,is_active,test_status,created_at,updated_at) VALUES ('${provider}-r4-conn','${provider}','api_key','fixture',1,'active',datetime('now'),datetime('now'))`
      )
      .run();
  }
}

let seq = 0;
async function direct(
  body: Record<string, unknown>,
  pinnedModel: string,
  make: () => Response,
  guarded = true
) {
  seedConnections();
  const combo = {
    name: `pin-r4-direct-${seq++}`,
    strategy: "priority",
    models: [{ model: pinnedModel }, { model: COMPATIBLE }],
    config: {},
  };
  const dispatched: string[] = [];
  const stub = async (_b: unknown, m: string) => {
    dispatched.push(m);
    return make();
  };
  const handler = guarded
    ? createRoutingAttemptGuard({ body, limit: 3 }).wrap(stub as never)
    : (stub as never);
  receipts.length = 0;
  const res = await tryPinnedModelDispatch({
    body,
    combo,
    pinnedModel,
    allCombos: [combo],
    config: resolveComboSetupConfig(combo, {}),
    clientRequestedStream: false,
    handleSingleModelWithTimeout: handler,
    isModelAvailable: async () => true,
    log,
  });
  return { res, dispatched };
}

test("P1: a pin that cannot carry a required control is dropped before dispatch", async () => {
  const { res, dispatched } = await direct(thinkingToolTurn(), PIN_INCOMPATIBLE, ok);
  assert.equal(res, null, "pin must fall through to the strategy");
  assert.deepEqual(dispatched, [], "the incompatible pin must never be dispatched");
  assert.ok(
    receipts.some((r) => r.reason === "request_compatibility_request_required_control_unsupported"),
    `receipt missing: ${JSON.stringify(receipts)}`
  );
});

test("P1: a compatible pin is still honored", async () => {
  const { res, dispatched } = await direct(thinkingToolTurn(), COMPATIBLE, () => ok("pinned"));
  assert.ok(res);
  assert.equal(res.status, 200);
  assert.deepEqual(dispatched, [COMPATIBLE]);
});

test("P2: a pinned refusal marked not_dispatched falls through (guarded and unguarded)", async () => {
  for (const guarded of [true, false]) {
    const { res, dispatched } = await direct(toolTurn(), COMPATIBLE, notDispatched422, guarded);
    assert.equal(res, null, `guarded=${guarded}`);
    assert.deepEqual(dispatched, [COMPATIBLE]);
    assert.ok(receipts.some((r) => r.reason === "pinned_attempt_not_dispatched"));
  }
});

test("P2: a DISPATCHED 422 on the pin is still returned as is", async () => {
  const { res, dispatched } = await direct(toolTurn(), COMPATIBLE, dispatched422);
  assert.ok(res);
  assert.equal(res.status, 422);
  assert.deepEqual(dispatched, [COMPATIBLE]);
});

test("P2: a provider-bound request whose pin was refused stays terminal", async () => {
  const body = { ...toolTurn(), previous_response_id: "resp_fixture" };
  const { res } = await direct(body, COMPATIBLE, notDispatched422);
  assert.ok(res, "provider-bound refusal must not fall through");
  assert.equal(isRoutingTerminal(res), true);
});

// ── P3, end to end through handleComboChat ──────────────────────────────────────────────
async function turn(
  combo: Record<string, unknown>,
  sessionId: string,
  body: Record<string, unknown>,
  failForChat: string | null = null
): Promise<{ status: number; calls: string[] }> {
  const calls: string[] = [];
  const res = await handleComboChat({
    body,
    combo,
    allCombos: [combo],
    handleSingleModel: async (b: Record<string, unknown>, m: string) => {
      calls.push(m);
      const isChat = !Array.isArray(b.tools) || b.tools.length === 0;
      if (failForChat && isChat && m === failForChat)
        return Response.json({ error: { message: "rate limited" } }, { status: 429 });
      return ok(`served by ${m}`);
    },
    isModelAvailable: async () => true,
    log,
    settings: { modelLockout: { enabled: false } },
    relayOptions: { sessionId },
  });
  await res.text();
  return { status: res.status, calls };
}

test("P3: a side request without tools does not re-pin the tool thread", async () => {
  seedConnections();
  const combo = {
    name: `pin-r4-family-${seq++}`,
    strategy: "priority",
    models: [{ model: "pinr4/a" }, { model: "pinr4/b" }],
    context_cache_protection: true,
    config: { maxRetries: 0, retryDelayMs: 0 },
  };
  const sessionId = `pin-r4-session-${seq++}`;

  const first = await turn(combo, sessionId, toolTurn());
  assert.equal(first.status, 200);
  assert.deepEqual(first.calls, ["pinr4/a"]);

  // The side request fails over to b and succeeds there.
  const side = await turn(combo, sessionId, sideRequest(), "pinr4/a");
  assert.equal(side.status, 200, `side calls=${side.calls}`);
  assert.equal(side.calls.at(-1), "pinr4/b");

  // The next tool turn stays on the tool thread's model.
  const next = await turn(combo, sessionId, toolTurn());
  assert.equal(next.status, 200);
  assert.equal(next.calls[0], "pinr4/a", `tool turn re-pinned by side request: ${next.calls}`);

  // The chat family keeps its own pin.
  const chat = await turn(combo, sessionId, sideRequest());
  assert.equal(chat.calls[0], "pinr4/b", `chat family lost its pin: ${chat.calls}`);

  assert.equal(
    getLastSessionModel(contextPinKey.contextPinSessionKey(sessionId, toolTurn()), combo.name),
    "pinr4/a"
  );
  assert.equal(
    getLastSessionModel(contextPinKey.contextPinSessionKey(sessionId, sideRequest()), combo.name),
    "pinr4/b"
  );
});

test("P3: end to end, the 11-28 chain now serves the tool turn instead of a 422", async () => {
  seedConnections();
  const combo = {
    name: `pin-r4-chain-${seq++}`,
    strategy: "priority",
    models: [{ model: PIN_INCOMPATIBLE }, { model: COMPATIBLE }],
    context_cache_protection: true,
    config: { maxRetries: 0, retryDelayMs: 0 },
  };
  const sessionId = `pin-r4-chain-session-${seq++}`;
  // Side request lands on the github target.
  const side = await turn(combo, sessionId, sideRequest());
  assert.deepEqual(side.calls, [PIN_INCOMPATIBLE]);
  // The thinking tool turn: no pin from the side request, and even when the strategy tries the
  // incompatible target first, its not-dispatched refusal lets the strategy move on.
  const calls: string[] = [];
  const res = await handleComboChat({
    body: thinkingToolTurn(),
    combo,
    allCombos: [combo],
    handleSingleModel: async (_b: Record<string, unknown>, m: string) => {
      calls.push(m);
      return m === PIN_INCOMPATIBLE ? notDispatched422() : ok(`served by ${m}`);
    },
    isModelAvailable: async () => true,
    log,
    settings: { modelLockout: { enabled: false } },
    relayOptions: { sessionId },
  });
  assert.equal(res.status, 200, `calls=${calls}`);
  assert.equal(calls.at(-1), COMPATIBLE);
});

test("contextPinSessionKey: family is read from tool declarations only", () => {
  const { contextPinFamily, contextPinSessionKey } = contextPinKey;
  assert.equal(contextPinFamily(toolTurn()), "tools");
  assert.equal(contextPinFamily({ functions: [{ name: "f" }] }), "tools");
  assert.equal(contextPinFamily({ tools: [] }), "chat");
  assert.equal(contextPinFamily(sideRequest()), "chat");
  assert.equal(contextPinFamily(null), "chat");
  assert.equal(contextPinSessionKey(null, toolTurn()), null);
  assert.equal(contextPinSessionKey("", toolTurn()), null);
  assert.notEqual(contextPinSessionKey("s", toolTurn()), contextPinSessionKey("s", sideRequest()));
  assert.ok(contextPinSessionKey("input:sha256:abc", toolTurn())!.startsWith("input:sha256:abc"));
});

// ── Review findings on #63 ───────────────────────────────────────────────────────────────
test("P1 review: an incompatible pin with provider-held state is refused, not rerouted", async () => {
  // previous_response_id: the stored response lives at the pinned provider; no other target can
  // continue it. The pin is not dropped; the pre-dispatch refusal stays terminal.
  const body = { ...thinkingToolTurn(), previous_response_id: "resp_fixture" };
  const { res, dispatched } = await direct(body, PIN_INCOMPATIBLE, notDispatched422);
  assert.ok(res, "must not fall through to the strategy");
  assert.equal(isRoutingTerminal(res), true);
  assert.equal(res.status, 422);
  assert.deepEqual(dispatched, [PIN_INCOMPATIBLE]);

  seedConnections();
  const combo = {
    name: `pin-r4-hardbound-${seq++}`,
    strategy: "priority",
    models: [{ model: PIN_INCOMPATIBLE }, { model: COMPATIBLE }],
    context_cache_protection: true,
    config: { maxRetries: 0, retryDelayMs: 0 },
  };
  const sessionId = `pin-r4-hardbound-session-${seq++}`;
  const first = await turn(combo, sessionId, toolTurn());
  assert.deepEqual(first.calls, [PIN_INCOMPATIBLE], "pin the tool family on the github target");
  const calls: string[] = [];
  const e2e = await handleComboChat({
    body,
    combo,
    allCombos: [combo],
    handleSingleModel: async (_b: Record<string, unknown>, m: string) => {
      calls.push(m);
      return m === PIN_INCOMPATIBLE ? notDispatched422() : ok(`served by ${m}`);
    },
    isModelAvailable: async () => true,
    log,
    settings: { modelLockout: { enabled: false } },
    relayOptions: { sessionId },
  });
  assert.equal(e2e.status, 422, `calls=${calls}`);
  assert.deepEqual(calls, [PIN_INCOMPATIBLE], "never rerouted to another provider");
});

test("P3 review: early target-resolution failures clear the FAMILY pin after the threshold", async () => {
  seedConnections();
  const combo = {
    name: `pin-r4-early-fail-${seq++}`,
    strategy: "priority",
    // The catalog marks this model toolCalling:false, so the capability filter empties the pool
    // for a tool turn and target resolution fails early every time.
    models: [{ model: "nvidia/openai/gpt-oss-120b" }],
    context_cache_protection: true,
    config: { maxRetries: 0, retryDelayMs: 0 },
  };
  const sessionId = `pin-r4-early-fail-session-${seq++}`;
  const familyKey = contextPinKey.contextPinSessionKey(sessionId, toolTurn())!;
  // A stale family pin (model no longer in the combo), so the request reaches target resolution.
  recordSessionModelUsage(familyKey, combo.name, "gone/model", "gone");
  assert.equal(getLastSessionModel(familyKey, combo.name), "gone/model");
  for (let i = 0; i < 3; i++) {
    const failed = await turn(combo, sessionId, toolTurn());
    assert.notEqual(failed.status, 200, `early failure ${i}`);
    assert.deepEqual(failed.calls, [], "nothing dispatched");
  }
  assert.equal(getLastSessionModel(familyKey, combo.name), null, "family pin cleared");
});

test("P3 review: universal handoff is not triggered by the family key split", async () => {
  // Before P3 the pin write recorded the served model under the plain session id just before
  // universal handoff read it, so prevModel === currModel and no handoff summary was generated on
  // a pinned combo. Keeping that plain-key write preserves that; the pin itself reads the family key.
  seedConnections();
  const combo = {
    name: `pin-r4-handoff-${seq++}`,
    strategy: "priority",
    models: [{ model: "pinr4/a" }, { model: "pinr4/b" }],
    context_cache_protection: true,
    config: { maxRetries: 0, retryDelayMs: 0 },
  };
  const sessionId = `pin-r4-handoff-session-${seq++}`;
  const calls: string[] = [];
  const foreign: string[] = [];
  const turnTexts = new Set(["edit the file", "title?"]);
  const run = (body: Record<string, unknown>, failChatOnA: boolean) =>
    handleComboChat({
      body,
      combo,
      allCombos: [combo],
      handleSingleModel: async (b: Record<string, unknown>, m: string) => {
        calls.push(m);
        // A universal-handoff summary request carries its own prompt, not the client's turn.
        const messages = Array.isArray(b.messages) ? b.messages : [];
        const last = messages[messages.length - 1] as { content?: unknown } | undefined;
        if (!turnTexts.has(String(last?.content))) foreign.push(m);
        const isChat = !Array.isArray(b.tools) || b.tools.length === 0;
        if (failChatOnA && isChat && m === "pinr4/a")
          return Response.json({ error: { message: "rate limited" } }, { status: 429 });
        return ok(`served by ${m}`);
      },
      isModelAvailable: async () => true,
      log,
      settings: { modelLockout: { enabled: false } },
      relayOptions: { sessionId, universalHandoffConfig: { enabled: true } },
    }).then((r) => r.text());
  await run(toolTurn(), false);
  await run(sideRequest(), true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(foreign, [], `no handoff generation: ${calls}`);
  assert.equal(calls.at(-1), "pinr4/b", "the side request was served by b");
});
