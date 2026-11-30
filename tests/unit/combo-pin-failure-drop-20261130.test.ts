/**
 * ROUTING_PIN_FAILURE_DROP (2026-11-30): a pinned model that fails a conversation is dropped.
 *
 * Incident 2026-11-29 17:41-17:50Z (call_logs, model_pinned=1, ac-terminal-continuity,
 * /v1/messages): one terminal conversation hit 49 upstream 502s malformed_translated_response
 * from its pinned model. The routing guard made each 502 terminal, tryPinnedModelDispatch
 * returned it, and handleComboChat returned it without recordComboFailure, so the existing
 * threshold-3 pin clear was unreachable and every next turn went straight back to the
 * failing model.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Never open the real ~/.omniroute database: DATA_DIR is a throwaway temp dir BEFORE any import.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-pin-failure-drop-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "pin-failure-drop-test-secret";
assert.ok(process.env.DATA_DIR.startsWith(os.tmpdir()), "DATA_DIR must be a temp dir");

const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { markRoutingTerminal } =
  await import("../../open-sse/services/combo/routingAttemptSafety.ts");
const { getDbInstance, resetDbInstance } = await import("../../src/lib/db/core.ts");
const tracker = await import("../../open-sse/services/combo/failureTracker.ts");

test.after(() => {
  delete process.env.ROUTING_PIN_FAILURE_DROP;
  resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

const noop = () => {};
const log = { info: noop, warn: noop, debug: noop, error: noop };

const A = "pinfd/a";
const B = "pinfd/b";

const ok = (text: string) =>
  Response.json({ choices: [{ message: { role: "assistant", content: text } }] });
// What the incident returned: an upstream 502 the routing guard had already made terminal.
const terminal502 = () =>
  markRoutingTerminal(
    Response.json(
      {
        error: { message: "malformed translated response", code: "malformed_translated_response" },
      },
      { status: 502 }
    )
  );
const terminal400 = () =>
  markRoutingTerminal(Response.json({ error: { message: "bad request" } }, { status: 400 }));

const toolTurn = () => ({
  model: "x",
  messages: [{ role: "user", content: "edit the file" }],
  tools: [{ type: "function", function: { name: "edit", parameters: { type: "object" } } }],
});

function seedConnections() {
  getDbInstance()
    .prepare(
      `INSERT OR IGNORE INTO provider_connections (id,provider,auth_type,name,is_active,test_status,created_at,updated_at) VALUES ('pinfd-conn','pinfd','api_key','fixture',1,'active',datetime('now'),datetime('now'))`
    )
    .run();
}

let seq = 0;
function makeCombo() {
  seedConnections();
  return {
    name: `pin-failure-drop-${seq++}`,
    strategy: "priority",
    models: [{ model: A }, { model: B }],
    context_cache_protection: true,
    config: { maxRetries: 0, retryDelayMs: 0 },
  };
}

async function turn(
  combo: ReturnType<typeof makeCombo>,
  sessionId: string,
  respond: (model: string) => Response
): Promise<{ status: number; calls: string[] }> {
  const calls: string[] = [];
  const res = await handleComboChat({
    body: toolTurn(),
    combo,
    allCombos: [combo],
    handleSingleModel: async (_b: Record<string, unknown>, m: string) => {
      calls.push(m);
      return respond(m);
    },
    isModelAvailable: async () => true,
    log,
    settings: { modelLockout: { enabled: false } },
    relayOptions: { sessionId },
  });
  await res.text();
  return { status: res.status, calls };
}

const aFails = (m: string) => (m === A ? terminal502() : ok(`served by ${m}`));

test("flag off (live behaviour before the fix): the failing pinned model is retried every turn", async () => {
  delete process.env.ROUTING_PIN_FAILURE_DROP;
  tracker.__resetPinFailureAvoidForTests();
  const combo = makeCombo();
  const session = `pfd-off-${seq++}`;
  assert.deepEqual((await turn(combo, session, (m) => ok(m))).calls, [A]);
  for (let i = 0; i < 4; i++) {
    const r = await turn(combo, session, aFails);
    assert.equal(r.status, 502);
    assert.deepEqual(r.calls, [A], `turn ${i}: still pinned to the failing model`);
  }
});

test("flag on: the loop ends after one failed turn; the next turn leaves the failing model", async () => {
  process.env.ROUTING_PIN_FAILURE_DROP = "1";
  tracker.__resetPinFailureAvoidForTests();
  const combo = makeCombo();
  const session = `pfd-on-${seq++}`;
  assert.deepEqual((await turn(combo, session, (m) => ok(m))).calls, [A]);

  const failed = await turn(combo, session, aFails);
  assert.equal(failed.status, 502, "the failing turn itself is still reported");
  assert.deepEqual(failed.calls, [A]);

  const next = await turn(combo, session, aFails);
  assert.equal(next.status, 200, `next calls=${next.calls}`);
  assert.equal(next.calls[0], B, "the failed model is no longer first for this conversation");

  // The conversation is now pinned to B and stays there.
  const after = await turn(combo, session, aFails);
  assert.deepEqual(after.calls, [B]);
});

test("flag on: another conversation pinned to the same model keeps it", async () => {
  process.env.ROUTING_PIN_FAILURE_DROP = "1";
  tracker.__resetPinFailureAvoidForTests();
  const combo = makeCombo();
  const broken = `pfd-broken-${seq++}`;
  const healthy = `pfd-healthy-${seq++}`;
  await turn(combo, broken, (m) => ok(m));
  await turn(combo, healthy, (m) => ok(m));
  await turn(combo, broken, aFails);
  const other = await turn(combo, healthy, (m) => ok(m));
  assert.deepEqual(other.calls, [A], "the healthy conversation is unaffected");
});

test("flag on: a client-side 4xx does not drop the pin", async () => {
  process.env.ROUTING_PIN_FAILURE_DROP = "1";
  tracker.__resetPinFailureAvoidForTests();
  const combo = makeCombo();
  const session = `pfd-4xx-${seq++}`;
  await turn(combo, session, (m) => ok(m));
  const rejected = await turn(combo, session, (m) => (m === A ? terminal400() : ok(m)));
  assert.equal(rejected.status, 400);
  const next = await turn(combo, session, (m) => ok(m));
  assert.deepEqual(next.calls, [A], "a 4xx says nothing about the model's health");
});

test("avoid list: per conversation, expires, and demotion never drops a target", () => {
  tracker.__resetPinFailureAvoidForTests();
  const now = 1_900_000_000_000;
  tracker.recordPinnedModelFailure("s1::tools", "c", A, now);
  assert.deepEqual([...tracker.getAvoidedModels("s1::tools", "c", now + 1)], [A]);
  assert.equal(tracker.getAvoidedModels("s2::tools", "c", now + 1).size, 0);
  assert.equal(tracker.getAvoidedModels("s1::tools", "other-combo", now + 1).size, 0);
  assert.equal(
    tracker.getAvoidedModels("s1::tools", "c", now + tracker.PIN_FAILURE_AVOID_TTL_MS + 1).size,
    0,
    "the avoidance lapses with the idle expiry"
  );

  const targets = [{ modelStr: A }, { modelStr: B }, { modelStr: "pinfd/c" }];
  assert.deepEqual(
    tracker.demoteAvoidedTargets(targets, new Set([A])).map((t) => t.modelStr),
    [B, "pinfd/c", A]
  );
  assert.deepEqual(
    tracker.demoteAvoidedTargets([{ modelStr: A }], new Set([A])).map((t) => t.modelStr),
    [A],
    "a sole target is still tried"
  );
});

test("flag parsing and the failure-status filter", () => {
  assert.equal(tracker.isPinFailureDropEnabled({ ROUTING_PIN_FAILURE_DROP: "1" }), true);
  assert.equal(tracker.isPinFailureDropEnabled({ ROUTING_PIN_FAILURE_DROP: "on" }), true);
  assert.equal(tracker.isPinFailureDropEnabled({}), false);
  assert.equal(tracker.isPinFailureDropEnabled({ ROUTING_PIN_FAILURE_DROP: "0" }), false);
  assert.equal(tracker.isPinFailureStatus(502), true);
  assert.equal(tracker.isPinFailureStatus(504), true);
  assert.equal(tracker.isPinFailureStatus(429), false);
  assert.equal(tracker.isPinFailureStatus(400), false);
});
