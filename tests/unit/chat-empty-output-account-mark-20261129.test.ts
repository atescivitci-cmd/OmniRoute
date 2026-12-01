/**
 * R4 P5 (review finding): the empty-output failover candidate mark must survive the chat.ts
 * account loop. chatCore marks the 502 it returns for a complete reply without usable output; the
 * account loop then tries the provider's other accounts and, when none is left, answers with a new
 * "no credentials" response. That answer keeps the mark only when EVERY account tried failed with
 * a marked empty reply (same rule as the overload mark), and never with the flag off.
 *
 * Observed: chat.ts returns chatCore's marked 502 directly (no account fallback for it), so the
 * mark reaches the routing guard. These tests pin that through the real pipeline.
 *
 * Drives the real handleChat -> handleSingleModelChat -> chatCore -> openai executor; only the
 * upstream fetch is faked, keyed by each account's API key.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { normalizeHeaders } from "../../open-sse/utils/headers.ts";
import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("chat-empty-output-account-mark");
const { buildRequest, handleChat, resetStorage, seedConnection, settingsDb } = harness;
const { isEmptyOutputCandidate } =
  await import("../../open-sse/services/combo/routingAttemptSafety.ts");
const { clearAllModelLockouts } = await import("../../open-sse/services/accountFallback.ts");

test.beforeEach(async () => {
  await resetStorage();
  clearAllModelLockouts();
});

test.afterEach(async () => {
  delete process.env.ROUTING_EMPTY_OUTPUT_FAILOVER;
  await resetStorage();
});

test.after(async () => {
  await harness.cleanup();
});

type Reply = "empty" | "server-error";

async function run(replies: Reply[], flag: boolean) {
  if (flag) process.env.ROUTING_EMPTY_OUTPUT_FAILOVER = "1";
  else delete process.env.ROUTING_EMPTY_OUTPUT_FAILOVER;
  await settingsDb.updateSettings({ requestRetry: 0, maxRetryIntervalSec: 0 });
  const names = ["first", "second"].slice(0, replies.length);
  for (const [index, name] of names.entries()) {
    await seedConnection("openai", {
      name: `acct-${name}`,
      apiKey: `sk-acct-${name}`,
      priority: index + 1,
    });
  }
  const seen: string[] = [];
  globalThis.fetch = async (_url: unknown, init: RequestInit = {}) => {
    const headers = normalizeHeaders(init.headers);
    const auth = String(headers.authorization ?? headers.Authorization ?? "");
    const which = auth.includes("sk-acct-first") ? 0 : 1;
    seen.push(names[which]);
    return replies[which] === "empty"
      ? // finish_reason "tool_calls" with no tool call passes the raw empty-content check, so the
        // reply reaches the translated-output check (the branch the 11-27 incident took). Since
        // 13b (2026-12-01) "length" is a valid token-limit stop and no longer reaches it.
        Response.json({
          id: "empty",
          object: "chat.completion",
          choices: [
            { index: 0, message: { role: "assistant", content: "" }, finish_reason: "tool_calls" },
          ],
          usage: { prompt_tokens: 3, completion_tokens: 0, total_tokens: 3 },
        })
      : new Response(JSON.stringify({ error: { message: "internal error" } }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
  };
  const response = (await handleChat(
    buildRequest({
      body: {
        model: "openai/gpt-4o",
        stream: false,
        messages: [{ role: "user", content: "account loop probe" }],
        tools: [{ type: "function", function: { name: "edit", parameters: { type: "object" } } }],
      },
    })
  )) as Response;
  return { response, seen };
}

test("flag on, one account, empty reply: the answer is a marked candidate", async () => {
  const { response, seen } = await run(["empty"], true);
  assert.deepEqual(seen, ["first"]);
  assert.notEqual(response.status, 200);
  assert.equal(isEmptyOutputCandidate(response), true);
});

test("flag on, two accounts: the marked empty reply is returned as is, not replayed on account 2", async () => {
  // chat.ts does not move a 502 malformed reply to the provider's next account, so the routing
  // guard is the only place that may fail over, and it receives chatCore's marked response.
  const { response, seen } = await run(["empty", "empty"], true);
  assert.deepEqual(seen, ["first"], "no same-provider replay inside the account loop");
  assert.equal(isEmptyOutputCandidate(response), true);
});

test("flag on, a 500 instead of an empty reply: no mark", async () => {
  const { response } = await run(["server-error"], true);
  assert.notEqual(response.status, 200);
  assert.equal(isEmptyOutputCandidate(response), false);
});

test("flag off: never marked", async () => {
  const { response } = await run(["empty", "empty"], false);
  assert.equal(isEmptyOutputCandidate(response), false);
});
