/**
 * GitHub Copilot answers an exhausted plan with HTTP 402 "You have exceeded your monthly quota".
 * The account layer then cools the model for 24 h and returns unavailableResponse(): a JSON body
 * with ONLY error.message ("[github/claude-sonnet-5] [402]: You have exceeded your monthly
 * quota (reset after 24h)") and no error.code. Live 2026-11-29T02:16Z the routing guard did not
 * recognise that text, so a tool request stopped with tool_replay_unqualified instead of moving
 * to the next target. A 402 quota refusal is an admission refusal (nothing generated, no tool
 * ran), the same class as the other credit-exhaustion wording, so it must advance.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-monthly-quota-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "monthly-quota-test-secret";
assert.ok(process.env.DATA_DIR.startsWith(os.tmpdir()), "DATA_DIR must be a temp dir");

const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { isCreditExhaustionText, isCreditExhaustionError } =
  await import("../../open-sse/services/combo/creditExhaustion.ts");
const { unavailableResponse } = await import("../../open-sse/utils/error.ts");

const noop = () => {};
const log = { info: noop, warn: noop, debug: noop, error: noop };

const LIVE_MESSAGE = "[github/claude-sonnet-5] [402]: You have exceeded your monthly quota";

const plainBody = () => ({ model: "test", messages: [{ role: "user", content: "hi" }] });
const toolBody = () => ({
  ...plainBody(),
  tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
});

async function runCombo(body: Record<string, unknown>, first: () => Response) {
  const called: string[] = [];
  const response = await handleComboChat({
    body,
    combo: {
      name: "test-combo-monthly-quota",
      strategy: "priority",
      models: [{ model: "p1/model-a" }, { model: "p2/model-b" }],
    },
    handleSingleModel: async (_b: unknown, modelStr: string) => {
      called.push(modelStr);
      return modelStr === "p1/model-a"
        ? first()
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
  return { response, called };
}

test("monthly-quota wording is credit exhaustion; unrelated quota text is not", () => {
  assert.equal(isCreditExhaustionText("You have exceeded your monthly quota"), true);
  assert.equal(isCreditExhaustionText(`${LIVE_MESSAGE} (reset after 24h)`), true);
  // existing wording still matches
  assert.equal(isCreditExhaustionText("You exceeded your current quota, please check"), true);
  // not credit exhaustion: generic or unrelated quota wording keeps failing closed
  assert.equal(isCreditExhaustionText("monthly quota report generated"), false);
  assert.equal(isCreditExhaustionText("quota exceeded for requests per minute"), false);
  assert.equal(
    isCreditExhaustionError(402, { error: { message: `${LIVE_MESSAGE} (reset after 24h)` } }),
    true
  );
  // only 400/402 qualify
  assert.equal(isCreditExhaustionError(403, { error: { message: LIVE_MESSAGE } }), false);
});

test("tool and plain requests advance past the live cooling-down 402 body", async () => {
  for (const [kind, body] of [
    ["plain", plainBody()],
    ["tools", toolBody()],
  ] as const) {
    const { response, called } = await runCombo(body, () =>
      unavailableResponse(402, LIVE_MESSAGE, new Date(Date.now() + 86_400_000), "reset after 24h")
    );
    assert.equal(response.status, 200, kind);
    assert.deepEqual(called, ["p1/model-a", "p2/model-b"], kind);
    assert.match(await response.text(), /ok from p2\/model-b/, kind);
  }
});

test("tool request with the raw upstream 402 text (no code) advances", async () => {
  const { response, called } = await runCombo(toolBody(), () =>
    Response.json(
      { error: { message: "[402]: You have exceeded your monthly quota" } },
      { status: 402 }
    )
  );
  assert.equal(response.status, 200);
  assert.deepEqual(called, ["p1/model-a", "p2/model-b"]);
});
