/**
 * 13b (2026-12-01): a reply that stopped at the caller's token limit is a valid reply, even when
 * it carries no text.
 *
 * Live evidence (gateway call logs, 7 days to 2026-12-01):
 *   - Claude Code's max_tokens:1 probe through ac-terminal-continuity: Claude answered 200 with
 *     content [] and stop_reason "max_tokens" (exactly what the caller asked for). The
 *     post-translation check called it malformed, returned 502 and the combo then tried every
 *     other model (31 failures from one probe on 2026-11-30 23:42Z).
 *   - cammy-route max_tokens:20 to ollama-local and NVIDIA max_tokens:1/16: finish_reason
 *     "length" with no text, same 502.
 * The raw-body check (isEmptyContentResponse) already treated these stops as legitimate; only the
 * post-translation check (detectMalformedNonStream) disagreed.
 *
 * Unchanged on purpose: a completed reply with no output (e.g. Codex "final_answer" with empty
 * text, or a reasoning-only reply that ended with "stop") stays malformed, so the empty-output
 * failover (1a) still applies; tool/content-filter stops with no output also stay malformed.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-token-limit-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const { detectMalformedNonStream } = await import("../../open-sse/utils/diagnostics.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const core = await import("../../src/lib/db/core.ts");

test.after(() => {
  try {
    core.resetDbInstance();
  } catch {}
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

// ─── detector ────────────────────────────────────────────────

test("Claude shape: empty content at max_tokens is valid; other empty stops are not", () => {
  const base = { id: "msg_x", type: "message", role: "assistant", content: [] };
  assert.equal(detectMalformedNonStream({ ...base, stop_reason: "max_tokens" }), null);
  assert.equal(
    detectMalformedNonStream({
      ...base,
      content: [{ type: "text", text: "(empty response)" }],
      stop_reason: "max_tokens",
    }),
    null
  );
  assert.equal(detectMalformedNonStream({ ...base, stop_reason: "end_turn" }), "empty_choices");
  assert.equal(detectMalformedNonStream({ ...base, stop_reason: "tool_use" }), "empty_choices");
  assert.equal(detectMalformedNonStream({ ...base, stop_reason: null }), "empty_choices");
});

test("Chat Completions: empty content with finish_reason length is valid; stop is not", () => {
  const reply = (finish: string, content: unknown = "") => ({
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finish }],
  });
  assert.equal(detectMalformedNonStream(reply("length")), null);
  assert.equal(detectMalformedNonStream(reply("length", null)), null);
  assert.equal(detectMalformedNonStream(reply("stop")), "empty_choices");
  assert.equal(detectMalformedNonStream(reply("content_filter")), "empty_choices");
  assert.equal(
    detectMalformedNonStream({ object: "chat.completion", choices: [] }),
    "empty_choices"
  );
});

test("Responses: incomplete at max_output_tokens is valid; other incomplete or empty is not", () => {
  const atLimit = {
    object: "response",
    status: "incomplete",
    incomplete_details: { reason: "max_output_tokens" },
  };
  assert.equal(detectMalformedNonStream({ ...atLimit, output: [] }), null);
  assert.equal(
    detectMalformedNonStream({
      ...atLimit,
      output: [{ type: "message", content: [{ type: "output_text", text: "partial" }] }],
    }),
    null
  );
  assert.equal(
    detectMalformedNonStream({
      ...atLimit,
      incomplete_details: { reason: "content_filter" },
      output: [{ type: "message", content: [{ type: "output_text", text: "partial" }] }],
    }),
    "no_terminal"
  );
  // Codex's empty final answer (the live 49-turn loop): completed, empty text -> still malformed.
  assert.equal(
    detectMalformedNonStream({
      object: "response",
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: "" }] }],
    }),
    "empty_choices"
  );
});

// ─── the real path: handleChatCore with only the upstream faked ───────────

function noopLog() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

async function invoke(endpoint: string, body: Record<string, unknown>, upstream: () => Response) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => upstream()) as typeof fetch;
  try {
    return (await handleChatCore({
      body: structuredClone(body),
      modelInfo: { provider: "openai", model: String(body.model), extendedContext: false },
      credentials: { apiKey: "sk-test", providerSpecificData: {} },
      log: noopLog(),
      clientRawRequest: {
        endpoint,
        body: structuredClone(body),
        headers: new Headers({ accept: "application/json", "user-agent": "unit-test" }),
      },
      apiKeyInfo: null,
      userAgent: "unit-test",
    } as never)) as { success: boolean; status?: number; response?: Response };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const lengthStop = (model: string) => () =>
  new Response(
    JSON.stringify({
      id: "chatcmpl-len",
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "length" }],
      usage: { prompt_tokens: 23, completion_tokens: 1, total_tokens: 24 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );

test("chat client, max_tokens 20, empty reply at the limit: 200, not a 502", async () => {
  const model = "length-probe-chat";
  const result = await invoke(
    "/v1/chat/completions",
    { model, stream: false, max_tokens: 20, messages: [{ role: "user", content: "hi" }] },
    lengthStop(model)
  );
  assert.equal(result.success, true, `status ${result.status}`);
  const out = await result.response!.json();
  assert.equal(out.choices[0].finish_reason, "length");
});

test("Claude client (/v1/messages), max_tokens 1, empty reply at the limit: 200 max_tokens", async () => {
  const model = "length-probe-claude-client";
  const result = await invoke(
    "/v1/messages",
    { model, stream: false, max_tokens: 1, messages: [{ role: "user", content: "quota" }] },
    lengthStop(model)
  );
  assert.equal(result.success, true, `status ${result.status}`);
  const out = await result.response!.json();
  assert.equal(out.stop_reason, "max_tokens");
});

test("an empty reply that ended normally is still a 502 (empty-output failover unchanged)", async () => {
  const model = "empty-stop";
  const result = await invoke(
    "/v1/chat/completions",
    { model, stream: false, messages: [{ role: "user", content: "hi" }] },
    () =>
      new Response(
        JSON.stringify({
          id: "chatcmpl-empty",
          object: "chat.completion",
          model,
          choices: [
            { index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
  );
  assert.equal(result.success, false);
  assert.equal(result.status, 502);
});
