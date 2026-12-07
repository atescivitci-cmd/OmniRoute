import test from "node:test";
import assert from "node:assert/strict";
import { applyNvidiaInteractiveReasoning } from "../../open-sse/executors/base/nvidiaInteractiveReasoning.ts";
const model = "nvidia/nemotron-3-ultra-550b-a55b";
const url = "https://integrate.api.nvidia.com/v1/chat/completions";
const headers = { "X-OmniRoute-Claude-Low-Effort": "no-thinking" };
const env = { ROUTING_CLAUDE_MANUAL_LOW_EFFORT_REQUEST_OPTIN: "1" };
const body = () => ({
  model,
  reasoning_effort: "low",
  messages: [],
  max_tokens: 1600,
  tools: [{ type: "function" }],
  chat_template_kwargs: { other: 7 },
});
const run = (
  b: unknown,
  p = "nvidia",
  m = model,
  u = url,
  h: Record<string, string> = headers,
  e: Record<string, string> = env
) => applyNvidiaInteractiveReasoning(b, p, m, u, h, e);
test("opted-in exact selected wire uses native disabled thinking without mutating source", () => {
  const input = body();
  const before = JSON.stringify(input);
  Object.freeze(input.chat_template_kwargs);
  Object.freeze(input);
  const out = run(input) as Record<string, unknown>;
  assert.equal(JSON.stringify(input), before);
  assert.notEqual(out, input);
  assert.equal("reasoning_effort" in out, false);
  assert.deepEqual(out.chat_template_kwargs, { other: 7, enable_thinking: false });
  assert.equal(out.tools, input.tools);
  assert.equal(out.max_tokens, 1600);
});
for (const [label, p, m, u, h, e] of [
  ["flag off", "nvidia", model, url, headers, {}],
  ["header absent", "nvidia", model, url, {}, env],
  ["wrong header", "nvidia", model, url, { "X-OmniRoute-Claude-Low-Effort": "yes" }, env],
  ["other provider", "openai", model, url, headers, env],
  ["other selected model", "nvidia", "nvidia/other", url, headers, env],
  ["custom endpoint", "nvidia", model, "https://example.invalid/v1/chat/completions", headers, env],
] as const)
  test(label, () => {
    const b = body();
    assert.equal(run(b, p, m, u, h, e), b);
  });
for (const effort of ["medium", "high", "none", "minimal", undefined])
  test(`preserves effort ${effort}`, () => {
    const b = { ...body(), reasoning_effort: effort };
    assert.equal(run(b), b);
  });
for (const override of [
  { chat_template_kwargs: { enable_thinking: true } },
  { chat_template_kwargs: { enable_thinking: false } },
  { chat_template_kwargs: { reasoning_budget: 200 } },
  { reasoning: { effort: "high" } },
  { thinking: { type: "enabled" } },
  { output_config: { effort: "high" } },
  { reasoning_budget: 100 },
  { nvext: { max_thinking_tokens: 99 } },
  { nvext: null },
  { max_thinking_tokens: 99 },
  { chat_template_kwargs: { max_thinking_tokens: 99 } },
])
  test(`preserves explicit override ${JSON.stringify(override)}`, () => {
    const b = { ...body(), ...override };
    assert.equal(run(b), b);
  });
test("outbound model mismatch and body authorization spoof are ignored", () => {
  const b = { ...body(), model: "other" };
  assert.equal(run(b), b);
  const spoof = { ...body(), _claudeLowEffortNoThinking: true };
  assert.equal(run(spoof, "nvidia", model, url, {}, env), spoof);
});

test("real Base execution applies only opted-in wire, one dispatch each, no cross-request leakage", async () => {
  const { BaseExecutor } = await import("../../open-sse/executors/base.ts");
  const originalFetch = globalThis.fetch;
  const flag = "ROUTING_CLAUDE_MANUAL_LOW_EFFORT_REQUEST_OPTIN";
  const priorFlag = process.env[flag];
  const captures: Record<string, unknown>[] = [];
  globalThis.fetch = async (_input, options) => {
    captures.push(JSON.parse(String(options?.body)) as Record<string, unknown>);
    return new Response('{"choices":[{"message":{"content":"ok"}}]}', {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  process.env[flag] = "1";
  try {
    const executor = new BaseExecutor("nvidia", { baseUrl: url });
    const input = body();
    const before = JSON.stringify(input);
    const [opted, control] = await Promise.all([
      executor.execute({
        model,
        body: input,
        stream: false,
        credentials: {},
        clientHeaders: headers,
      }),
      executor.execute({ model, body: input, stream: false, credentials: {}, clientHeaders: {} }),
    ]);
    assert.ok("response" in opted);
    assert.equal(opted.response.status, 200);
    assert.ok("response" in control);
    assert.equal(control.response.status, 200);
    assert.equal(captures.length, 2);
    assert.equal(captures.filter((b) => b.reasoning_effort === "low").length, 1);
    assert.equal(
      captures.filter(
        (b) => (b.chat_template_kwargs as Record<string, unknown>)?.enable_thinking === false
      ).length,
      1
    );
    assert.equal(JSON.stringify(input), before);
    assert.equal(
      captures.every((b) => b.model === model && b.max_tokens === 1600),
      true
    );
    assert.equal(
      captures.some((b) => JSON.stringify(b).includes("no-thinking")),
      false
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (priorFlag === undefined) delete process.env[flag];
    else process.env[flag] = priorFlag;
  }
});
