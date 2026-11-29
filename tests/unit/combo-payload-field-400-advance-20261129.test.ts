/**
 * PAYLOAD_FIELD_REJECTION_V1 (2026-11-29). Live: a Codex request with an image routed to
 * gemini/gemini-3-flash-preview got 400 "Invalid JSON payload received. Unknown name
 * \"encrypted\" at 'tools[0].function_declarations[5].parameters.properties[0].value': Cannot
 * find field." and the combo stopped instead of trying the next model.
 *
 * That 400 is the upstream refusing a FIELD NAME in the payload the gateway translated for
 * that target, at JSON parse time: no generation, no tool run. Another target gets its own
 * translation, so it may advance (plain and tool requests). Every other 400 keeps failing
 * closed, and provider-held state / signed history keeps its existing stop.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-combo-payload-field-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "combo-payload-field-test-secret";

const { handleComboChat } = await import("../../open-sse/services/combo.ts");

const noop = () => {};
const log = { info: noop, warn: noop, debug: noop, error: noop };

const LIVE_TEXT =
  '[400]: Invalid JSON payload received. Unknown name "encrypted" at ' +
  "'tools[0].function_declarations[5].parameters.properties[0].value': Cannot find field.";

const plainBody = () => ({ model: "test", messages: [{ role: "user", content: "hi" }] });
const toolBody = () => ({
  ...plainBody(),
  tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
});
// Codex declares a provider-run tool on every request; declaring it is not provider state.
const codexLikeBody = () => ({
  ...toolBody(),
  tools: [...toolBody().tools, { type: "web_search" }],
});

const okResponse = (modelStr: string) =>
  Response.json({
    id: "ok",
    object: "chat.completion",
    choices: [{ message: { role: "assistant", content: `ok from ${modelStr}` } }],
  });
const errResponse = (status: number, message: string) =>
  Response.json({ error: { message, type: "invalid_request_error" } }, { status });

async function runCombo(body: Record<string, unknown>, firstStatus: number, firstMessage: string) {
  const called: string[] = [];
  const response = await handleComboChat({
    body,
    combo: {
      name: "test-combo-payload-field",
      strategy: "priority",
      models: [{ model: "gemini/model-a" }, { model: "p2/model-b" }],
    },
    handleSingleModel: async (_b: unknown, modelStr: string) => {
      called.push(modelStr);
      return modelStr === "gemini/model-a"
        ? errResponse(firstStatus, firstMessage)
        : okResponse(modelStr);
    },
    log,
    settings: {},
    allCombos: [],
  });
  return { response, called };
}

test("plain, tool and Codex-like requests: unknown-field 400 advances to the next target", async () => {
  for (const body of [plainBody(), toolBody(), codexLikeBody()]) {
    const { response, called } = await runCombo(body, 400, LIVE_TEXT);
    assert.equal(response.status, 200);
    assert.deepEqual(called, ["gemini/model-a", "p2/model-b"]);
  }
});

test("other 400s keep failing closed (plain and tool)", async () => {
  for (const message of [
    "invalid request body",
    "Invalid JSON payload received. Expected , or ] after array value.",
    "Invalid value at 'generation_config.temperature' (TYPE_FLOAT), \"hot\"",
    'Unknown name "x" somewhere',
  ]) {
    for (const body of [plainBody(), toolBody()]) {
      const { response, called } = await runCombo(body, 400, message);
      assert.equal(response.status, 400, message);
      assert.deepEqual(called, ["gemini/model-a"], message);
    }
  }
});

test("the same text on a non-400 status is not this exception", async () => {
  const { response, called } = await runCombo(toolBody(), 422, LIVE_TEXT);
  assert.equal(response.status, 422);
  assert.deepEqual(called, ["gemini/model-a"]);
});

test("provider-held state and signed history keep the existing stop", async () => {
  const stateBody = { ...toolBody(), previous_response_id: "resp_fixture" };
  const signedBody = {
    ...toolBody(),
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "t", signature: "sig_fixture" }],
      },
      { role: "user", content: "again" },
    ],
  };
  for (const body of [stateBody, signedBody]) {
    const { response, called } = await runCombo(body, 400, LIVE_TEXT);
    assert.equal(response.status, 400);
    assert.deepEqual(called, ["gemini/model-a"]);
  }
});
