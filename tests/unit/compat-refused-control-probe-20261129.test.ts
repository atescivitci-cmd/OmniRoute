/**
 * COMPAT_REFUSED_CONTROL_V1. Live 2026-11-29: ranking kept picking GitHub Claude models for
 * Codex turns and the executor then refused them with request_required_control_unsupported
 * after translation, and the log never said which control. The Responses `reasoning.effort`
 * (or chat `reasoning_effort`) becomes a Claude `thinking` block in translation; GitHub strips
 * `thinking`, so the translated body fails the executor's re-check while the ranking probe on the
 * untranslated body passed. The probe now predicts that `thinking`, and every refusal carries
 * the refused field names (names only) for the log.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-compat-control-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "compat-control-test-secret";

const { resolveRequestCompatibilityTarget } =
  await import("../../open-sse/services/requestCompatibilityTarget.ts");
const { probeRequestCompatibility, requireRequestCompatibility, RequestCompatibilityError } =
  await import("../../open-sse/services/requestCompatibility.ts");
const { StrictReasoningEffortUnsupportedError } =
  await import("../../open-sse/executors/base/reasoningEffort.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");

const GH_CLAUDE = ["claude-fable-5", "claude-opus-4.8-fast", "claude-haiku-4.5", "claude-opus-5"];
const codexBody = (effort = "medium") => ({
  model: "ac-terminal-continuity",
  instructions: "You are Codex.",
  stream: true,
  input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
  tools: [
    { type: "function", name: "shell", parameters: { type: "object" } },
    { type: "web_search" },
  ],
  tool_choice: "auto",
  reasoning: { effort, summary: "auto" },
});
const probe = (body: Record<string, unknown>, provider: string, model: string) =>
  probeRequestCompatibility(body, resolveRequestCompatibilityTarget(body, provider, model));

test("ranking probe refuses GitHub Claude for a Codex body and names the field", () => {
  for (const model of GH_CLAUDE) {
    const result = probe(codexBody(), "github", model);
    assert.equal(result.ok, false, model);
    assert.equal(result.ok === false && result.code, "request_required_control_unsupported");
    assert.deepEqual(result.ok === false && result.controls, ["reasoning"], model);
  }
  const chat = { messages: [{ role: "user", content: "hi" }], reasoning_effort: "high" };
  const chatResult = probe(chat, "github", "claude-fable-5");
  assert.deepEqual(chatResult.ok === false && chatResult.controls, ["reasoning_effort"]);
});

test("ranking probe agrees with the executor's re-check on the translated body", async () => {
  for (const model of GH_CLAUDE) {
    const source = codexBody();
    const translated = await translateRequest(
      "openai-responses",
      "claude",
      model,
      structuredClone(source),
      true,
      null,
      "github"
    );
    const post = probe(translated, "github", model);
    assert.equal(probe(source, "github", model).ok, post.ok, model);
  }
});

test("targets that keep thinking, non-Claude formats and no-thinking efforts are unaffected", () => {
  assert.equal(probe(codexBody(), "claude", "claude-sonnet-5").ok, true);
  assert.equal(probe(codexBody(), "github", "gpt-5.3-codex").ok, true);
  assert.equal(probe(codexBody(), "gemini", "gemini-3.5-flash").ok, true);
  for (const effort of ["none", "minimal"]) {
    assert.equal(probe(codexBody(effort), "github", "claude-fable-5").ok, true, effort);
  }
  const plain = { messages: [{ role: "user", content: "hi" }] };
  assert.equal(probe(plain, "github", "claude-fable-5").ok, true);
});

test("refused controls travel on the error the executor throws", () => {
  const body = codexBody();
  assert.throws(
    () =>
      requireRequestCompatibility(
        body,
        resolveRequestCompatibilityTarget(body, "github", "claude-fable-5")
      ),
    (error: unknown) =>
      error instanceof RequestCompatibilityError &&
      error.code === "request_required_control_unsupported" &&
      JSON.stringify(error.controls) === '["reasoning"]'
  );
  assert.deepEqual(new StrictReasoningEffortUnsupportedError("x").controls, ["reasoning_effort"]);
  assert.deepEqual(new RequestCompatibilityError("request_tool_limit_exceeded").controls, []);
  // names only: anything that is not a short field name is dropped
  assert.deepEqual(
    new RequestCompatibilityError("request_required_control_unsupported", [
      "thinking",
      "Bad Name!",
      "x".repeat(50),
    ]).controls,
    ["thinking"]
  );
});
