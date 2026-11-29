/**
 * NONDISPATCH_SWITCH_V1. Live 2026-11-29 04:19Z: a fresh Codex CLI turn (terminal-codex,
 * ac-terminal-continuity) got 422 "Selected target cannot preserve required request features".
 * Ranking picked github/claude-opus-4.8-fast, request compatibility refused it locally before
 * any dispatch, and the routing guard stopped with provider_continuation_unqualified because the
 * {type:"web_search"} tool Codex declares on every request was read as provider-held state. The
 * other 61 targets were never tried.
 *
 * Rule now: a refusal marked known non-dispatch (nothing sent upstream) may move on unless the
 * request carries real provider-held state (stored response, conversation, container,
 * provider-run tool items in the history); a signed history still needs the sanitizing opt-in.
 * After a dispatch, a declared provider-run tool still blocks replay (the tool may have run).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-nondispatch-switch-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "nondispatch-switch-test-secret";
assert.ok(process.env.DATA_DIR.startsWith(os.tmpdir()), "DATA_DIR must be a temp dir");

const guardMod = await import("../../open-sse/services/combo/routingAttemptSafety.ts");
const { createRoutingAttemptGuard, inspectReplayInput, markKnownNonDispatch } = guardMod;
const { handleComboChat } = await import("../../open-sse/services/combo.ts");

const noop = () => {};
const log = { info: noop, warn: noop, debug: noop, error: noop };

// Shape of a fresh Codex CLI Responses request (only the parts the guard reads).
const codexFresh = () => ({
  model: "ac-terminal-continuity",
  instructions: "You are Codex.",
  input: [
    { type: "message", role: "developer", content: [{ type: "input_text", text: "rules" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "Reply LIVEOK" }] },
  ],
  tools: [
    { type: "function", name: "shell", parameters: { type: "object" } },
    { type: "web_search" },
  ],
  tool_choice: "auto",
  reasoning: { effort: "medium" },
  stream: true,
});
// A resumed Codex session: earlier turns carry OpenAI encrypted reasoning items.
const codexResumed = () => {
  const body = codexFresh();
  body.input.splice(1, 0, {
    type: "reasoning",
    summary: [],
    encrypted_content: "gAAAAB-opaque",
  } as never);
  return body;
};
const refusal422 = () =>
  markKnownNonDispatch(
    Response.json(
      {
        error: {
          code: "request_required_control_unsupported",
          message: "Selected target cannot preserve required request features.",
        },
      },
      { status: 422 }
    )
  );

async function twoTargets(
  body: Record<string, unknown>,
  first: () => Response,
  opts: Record<string, unknown> = {}
) {
  const tried: string[] = [];
  const run = createRoutingAttemptGuard({ body, limit: 3, ...opts }).wrap(
    async (_b: unknown, target: string) => {
      tried.push(target);
      return tried.length === 1 ? first() : Response.json({ ok: true });
    }
  );
  const a = await run(body, "github/claude-opus-4.8-fast");
  const b = await run(body, "claude/claude-sonnet-5");
  return { tried, a, b };
}

test("a declared provider-run tool is not provider-held state; history items and ids are", () => {
  const fresh = inspectReplayInput(codexFresh());
  assert.equal(fresh.stateBound, false);
  assert.equal(fresh.signatureBound, false);
  assert.equal(fresh.hardBound, true, "post-dispatch replay stays forbidden for hosted tools");
  assert.equal(fresh.hasTools, true);
  const resumed = inspectReplayInput(codexResumed());
  assert.equal(resumed.stateBound, false);
  assert.equal(resumed.signatureBound, true);
  for (const extra of [
    { previous_response_id: "resp_1" },
    { conversation: "conv_1" },
    { container: "cntr_1" },
  ]) {
    assert.equal(inspectReplayInput({ ...codexFresh(), ...extra }).stateBound, true);
  }
  const withSearchCall = codexFresh();
  withSearchCall.input.push({ type: "web_search_call", id: "ws_1", status: "completed" } as never);
  assert.equal(inspectReplayInput(withSearchCall).stateBound, true);
  assert.equal(
    inspectReplayInput({ ...codexFresh(), tool_choice: { type: "web_search" } }).stateBound,
    false
  );
});

test("fresh Codex body: a pre-dispatch 422 on target 1 moves on to target 2", async () => {
  const { tried, a, b } = await twoTargets(codexFresh(), refusal422);
  assert.equal(a.status, 422);
  assert.equal(b.status, 200);
  assert.deepEqual(tried, ["github/claude-opus-4.8-fast", "claude/claude-sonnet-5"]);
});

test("resumed Codex body with encrypted reasoning moves on only when the combo sanitizes", async () => {
  const sanitized = await twoTargets(codexResumed(), refusal422, { sanitizedSwitch: true });
  assert.deepEqual(sanitized.tried, ["github/claude-opus-4.8-fast", "claude/claude-sonnet-5"]);
  assert.equal(sanitized.b.status, 200);
  const unsanitized = await twoTargets(codexResumed(), refusal422);
  assert.deepEqual(unsanitized.tried, ["github/claude-opus-4.8-fast"]);
});

test("provider-held state never moves, even after a pre-dispatch refusal", async () => {
  for (const extra of [{ previous_response_id: "resp_1" }, { conversation: "conv_1" }]) {
    const { tried } = await twoTargets({ ...codexFresh(), ...extra }, refusal422, {
      sanitizedSwitch: true,
    });
    assert.deepEqual(tried, ["github/claude-opus-4.8-fast"], JSON.stringify(extra));
  }
});

test("after a real dispatch a declared provider-run tool still blocks replay", async () => {
  for (const make of [
    () => Response.json({ error: { message: "boom" } }, { status: 500 }),
    () => Response.json({ error: { message: "nope" } }, { status: 422 }),
  ]) {
    const { tried } = await twoTargets(codexFresh(), make, { sanitizedSwitch: true });
    assert.deepEqual(tried, ["github/claude-opus-4.8-fast"]);
  }
});

test("combo: fresh Codex request reaches target 2 after a pre-dispatch 422 on target 1", async () => {
  const called: string[] = [];
  const response = await handleComboChat({
    body: codexFresh(),
    combo: {
      name: "test-combo-nondispatch",
      strategy: "priority",
      models: [{ model: "p1/model-a" }, { model: "p2/model-b" }],
    },
    handleSingleModel: async (_b: unknown, modelStr: string) => {
      called.push(modelStr);
      return modelStr === "p1/model-a"
        ? refusal422()
        : Response.json({
            id: "ok",
            object: "chat.completion",
            choices: [{ message: { role: "assistant", content: `ok from ${modelStr}` } }],
          });
    },
    log,
    settings: {},
    allCombos: [],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(called, ["p1/model-a", "p2/model-b"]);
});

// DECLARED_TOOL_ADMISSION_V1: live 04:49Z, after the fix above moved a fresh Codex turn off
// target 1, target 2 (Gemini, quota exhausted) answered 429 and the guard stopped again because
// the declared web_search still counted as provider-bound.
test("fresh Codex body: an upstream 429 admission refusal moves on to the next target", async () => {
  const quota429 = () =>
    Response.json(
      { error: { message: "You exceeded your current quota, please check your plan" } },
      { status: 429 }
    );
  const { tried, b } = await twoTargets(codexFresh(), quota429);
  assert.deepEqual(tried, ["github/claude-opus-4.8-fast", "claude/claude-sonnet-5"]);
  assert.equal(b.status, 200);
});

test("fresh Codex body: a dispatched 5xx still stops (the declared tool may have run)", async () => {
  for (const status of [500, 502, 503]) {
    const { tried } = await twoTargets(codexFresh(), () =>
      Response.json({ error: { message: "boom" } }, { status })
    );
    assert.deepEqual(tried, ["github/claude-opus-4.8-fast"], String(status));
  }
});

test("resumed Codex body (signed history): a dispatched 429 still stops", async () => {
  const { tried } = await twoTargets(
    codexResumed(),
    () => Response.json({ error: { message: "rate limited" } }, { status: 429 }),
    { sanitizedSwitch: true }
  );
  assert.deepEqual(tried, ["github/claude-opus-4.8-fast"]);
});
