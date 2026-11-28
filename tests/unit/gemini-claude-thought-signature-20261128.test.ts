/**
 * Claude clients (Claude Code over /v1/messages) routed to Gemini 3+ broke on the turn
 * after any Gemini tool call: 400 "Function call is missing a thought_signature in
 * functionCall parts". Both direct translators dropped the signature:
 *   - gemini-to-claude (response) never cached it under the tool_use id, and
 *   - claude-to-gemini (request) never re-attached it, and had no namespace to look in.
 * Live evidence 2026-11-28 03:00Z and 20:49Z: every Gemini success with a tool call was
 * followed by an immediate 400 on the next turn.
 */
import test from "node:test";
import assert from "node:assert/strict";

await import("../../open-sse/translator/bootstrap.ts");
const { geminiToClaudeResponse } =
  await import("../../open-sse/translator/response/gemini-to-claude.ts");
const { claudeToGeminiRequest, GEMINI_SIGNATURE_SKIP_SENTINEL } =
  await import("../../open-sse/translator/request/claude-to-gemini.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const {
  buildGeminiThoughtSignatureKey,
  getGeminiThoughtSignature,
  storeGeminiThoughtSignature,
  clearGeminiThoughtSignatures,
} = await import("../../open-sse/services/geminiThoughtSignatureStore.ts");

const NS = "conn-gemini-1";
const SIG = "EsignatureAAAA";

test.beforeEach(() => clearGeminiThoughtSignatures());

type Part = Record<string, unknown> & {
  functionCall?: { id?: string; name?: string };
  thoughtSignature?: string;
};
type Content = { role: string; parts: Part[] };

function toolTurnMessages(toolUseId: string) {
  return [
    { role: "user", content: "read the file" },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: toolUseId, name: "Read", input: { path: "a.txt" } }],
    },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content: "hello" }],
    },
  ];
}

function functionCallParts(contents: unknown) {
  return (contents as Content[]).flatMap((c) => c.parts.filter((p) => p.functionCall));
}

test("response: signature on the functionCall part is cached under the tool_use id", () => {
  const state: Record<string, unknown> = { signatureNamespace: NS };
  const events = geminiToClaudeResponse(
    {
      candidates: [
        {
          content: {
            parts: [
              { thoughtSignature: SIG, functionCall: { id: "fc_1", name: "Read", args: {} } },
            ],
          },
        },
      ],
    },
    state
  );
  const toolStart = events.find((e) => e.content_block?.type === "tool_use");
  assert.equal(toolStart.content_block.id, "fc_1");
  assert.equal(getGeminiThoughtSignature(buildGeminiThoughtSignatureKey(NS, "fc_1")), SIG);
});

test("response: a standalone signature part before the functionCall is cached too", () => {
  const state: Record<string, unknown> = { signatureNamespace: NS };
  geminiToClaudeResponse(
    { candidates: [{ content: { parts: [{ thoughtSignature: SIG }] } }] },
    state
  );
  const events = geminiToClaudeResponse(
    {
      candidates: [{ content: { parts: [{ functionCall: { name: "Read", args: {} } }] } }],
    },
    state
  );
  const toolId = events.find((e) => e.content_block?.type === "tool_use").content_block.id;
  assert.equal(getGeminiThoughtSignature(buildGeminiThoughtSignatureKey(NS, toolId)), SIG);
  assert.equal(state.pendingThoughtSignature, null, "signature is consumed once");
});

test("request: cached signature is re-attached to the functionCall (namespaced key)", () => {
  storeGeminiThoughtSignature(buildGeminiThoughtSignatureKey(NS, "fc_1"), SIG);
  const out = claudeToGeminiRequest(
    "gemini-3.5-flash",
    { messages: toolTurnMessages("fc_1") },
    true,
    { _signatureNamespace: NS }
  );
  const [call] = functionCallParts(out.contents);
  assert.equal(call.thoughtSignature, SIG);
});

test("request: falls back to the bare-id key written by the non-stream path", () => {
  storeGeminiThoughtSignature("fc_2", SIG);
  const out = claudeToGeminiRequest(
    "gemini-3.5-flash",
    { messages: toolTurnMessages("fc_2") },
    true,
    { _signatureNamespace: NS }
  );
  assert.equal(functionCallParts(out.contents)[0].thoughtSignature, SIG);
});

test("request: a current-turn call with no signature gets the skip value on Gemini 3+", () => {
  const out = claudeToGeminiRequest(
    "gemini-3.5-flash",
    { messages: toolTurnMessages("toolu_from_claude") },
    true,
    { _signatureNamespace: NS }
  );
  assert.equal(functionCallParts(out.contents)[0].thoughtSignature, GEMINI_SIGNATURE_SKIP_SENTINEL);
});

test("request: only the first call of each unsigned step is filled, in every turn", () => {
  const messages = [
    { role: "user", content: "earlier question" },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "old_1", name: "Read", input: {} }],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "old_1", content: "x" }] },
    { role: "assistant", content: [{ type: "text", text: "done" }] },
    { role: "user", content: "new question" },
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "new_1", name: "Read", input: {} },
        { type: "tool_use", id: "new_2", name: "Read", input: {} },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "new_1", content: "a" },
        { type: "tool_result", tool_use_id: "new_2", content: "b" },
      ],
    },
  ];
  const out = claudeToGeminiRequest("gemini-3-flash-preview", { messages }, true, null);
  const calls = functionCallParts(out.contents);
  const byId = Object.fromEntries(calls.map((c) => [c.functionCall.id, c.thoughtSignature]));
  assert.equal(byId.old_1, GEMINI_SIGNATURE_SKIP_SENTINEL);
  assert.equal(byId.new_1, GEMINI_SIGNATURE_SKIP_SENTINEL);
  assert.equal(byId.new_2, undefined, "only the first call of a step needs one");
});

test("request: Claude Code shape (tool_result + text in one user message) is covered", () => {
  const messages = [
    { role: "user", content: "fix the bug" },
    { role: "assistant", content: [{ type: "tool_use", id: "s1", name: "Read", input: {} }] },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "s1", content: "file body" },
        { type: "text", text: "<system-reminder>note</system-reminder>" },
      ],
    },
    { role: "assistant", content: [{ type: "tool_use", id: "s2", name: "Edit", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "s2", content: "ok" }] },
  ];
  const out = claudeToGeminiRequest("gemini-3.5-flash", { messages }, true, null);
  for (const call of functionCallParts(out.contents)) {
    assert.equal(call.thoughtSignature, GEMINI_SIGNATURE_SKIP_SENTINEL, call.functionCall.id);
  }
});

test("response: a signature on a text part is not carried to a later call", () => {
  const state: Record<string, unknown> = { signatureNamespace: NS };
  geminiToClaudeResponse(
    {
      candidates: [
        { content: { parts: [{ text: "thinking out loud", thoughtSignature: "Etext" }] } },
      ],
    },
    state
  );
  const events = geminiToClaudeResponse(
    {
      candidates: [
        { content: { parts: [{ functionCall: { id: "fc_t", name: "Read", args: {} } }] } },
      ],
    },
    state
  );
  assert.ok(events.some((e) => e.content_block?.type === "tool_use"));
  assert.equal(getGeminiThoughtSignature(buildGeminiThoughtSignatureKey(NS, "fc_t")), null);
});

test("request: a real cached signature wins over the skip value", () => {
  storeGeminiThoughtSignature(buildGeminiThoughtSignatureKey(NS, "fc_3"), SIG);
  const out = claudeToGeminiRequest(
    "gemini-3.5-flash",
    { messages: toolTurnMessages("fc_3") },
    true,
    { _signatureNamespace: NS }
  );
  assert.equal(functionCallParts(out.contents)[0].thoughtSignature, SIG);
});

test("request: pre-Gemini-3 models are not given the skip value", () => {
  const out = claudeToGeminiRequest(
    "gemini-2.5-flash",
    { messages: toolTurnMessages("toolu_x") },
    true,
    null
  );
  assert.equal(functionCallParts(out.contents)[0].thoughtSignature, undefined);
});

test("translateRequest threads signatureNamespace into the direct Claude->Gemini path", () => {
  storeGeminiThoughtSignature(buildGeminiThoughtSignatureKey(NS, "fc_4"), SIG);
  const out = translateRequest(
    FORMATS.CLAUDE,
    FORMATS.GEMINI,
    "gemini-3.5-flash",
    { model: "gemini-3.5-flash", messages: toolTurnMessages("fc_4"), max_tokens: 100 },
    true,
    null,
    "gemini",
    null,
    { signatureNamespace: NS }
  );
  assert.equal(functionCallParts(out.contents)[0].thoughtSignature, SIG);
});

test("round trip: response caches, next request re-attaches the same signature", () => {
  const state: Record<string, unknown> = { signatureNamespace: NS };
  const events = geminiToClaudeResponse(
    {
      candidates: [
        {
          content: { parts: [{ thoughtSignature: SIG, functionCall: { name: "Read", args: {} } }] },
          finishReason: "STOP",
        },
      ],
    },
    state
  );
  const toolId = events.find((e) => e.content_block?.type === "tool_use").content_block.id;
  const out = translateRequest(
    FORMATS.CLAUDE,
    FORMATS.GEMINI,
    "gemini-3.5-flash",
    { model: "gemini-3.5-flash", messages: toolTurnMessages(toolId), max_tokens: 100 },
    true,
    null,
    "gemini",
    null,
    { signatureNamespace: NS }
  );
  assert.equal(functionCallParts(out.contents)[0].thoughtSignature, SIG);
});
