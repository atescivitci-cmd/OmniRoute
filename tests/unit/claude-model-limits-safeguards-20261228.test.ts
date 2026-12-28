/**
 * Claude reasoning limits per model, on every path that substitutes the model.
 *
 * Live 2026-12-28: a Claude Code auto-mode request (it carries `safeguards`) built for
 * Opus 4.6 was routed to claude-haiku-4-5-20251001 and came back as
 * "400 This model does not support the effort parameter." The native safeguards relay
 * restored the client payload and changed only the model.
 *
 * What each model accepts is from the Messages API docs (effort, extended/adaptive thinking).
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  fitClaudeReasoningToModel,
  fitClaudeSafeguardsRequestToModel,
} from "@omniroute/open-sse/services/claudeModelLimits.ts";
import {
  normalizeClaudeHaikuConstraints,
  rejectsClaudeAdaptiveThinking,
  rejectsClaudeEffort,
} from "@omniroute/open-sse/services/claudeHaikuConstraints.ts";

import { DefaultExecutor } from "../../open-sse/executors/default.ts";
import {
  getThinkingBudgetConfig,
  setThinkingBudgetConfig,
  ThinkingMode,
} from "../../open-sse/services/thinkingBudget.ts";

const HAIKU_45 = "claude-haiku-4-5-20251001";
const SONNET_45 = "claude-sonnet-4-5-20250929";
const OPUS_45 = "claude-opus-4-5-20251101";

function autoModeBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "claude-opus-4-6",
    max_tokens: 64000,
    stream: true,
    system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: [{ type: "text", text: "run pwd" }] }],
    tools: [{ name: "Bash", input_schema: { type: "object" } }],
    safeguards: [{ type: "tool", name: "Bash", input: { command: "pwd" } }],
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
    context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
    future_request_field: { preserve: ["a"] },
    ...overrides,
  };
}

function without(body: Record<string, unknown>, ...keys: string[]) {
  return Object.fromEntries(Object.entries(body).filter(([key]) => !keys.includes(key)));
}

for (const model of [HAIKU_45, "claude-haiku-4.5", SONNET_45, "claude-sonnet-4.5"]) {
  test(`auto mode → ${model}: effort goes, adaptive becomes a budget, the rest stays`, () => {
    const body = autoModeBody();
    const before = structuredClone(body);
    const out = fitClaudeSafeguardsRequestToModel(body, model, "claude");
    assert.equal("output_config" in out, false);
    assert.deepEqual(out.thinking, { type: "enabled", budget_tokens: 10000 });
    assert.deepEqual(
      without(out, "thinking", "output_config"),
      without(before, "thinking", "output_config")
    );
    assert.deepEqual(body, before, "the caller's body is not mutated");
  });
}

test("auto mode → Opus 4.5: adaptive becomes a budget, effort stays (it has effort)", () => {
  const out = fitClaudeSafeguardsRequestToModel(autoModeBody(), OPUS_45, "claude");
  assert.deepEqual(out.thinking, { type: "enabled", budget_tokens: 10000 });
  assert.deepEqual(out.output_config, { effort: "high" });
});

test("effort is removed alone; other output_config fields survive", () => {
  const format = { type: "json_schema", schema: { type: "object" } };
  const out = fitClaudeSafeguardsRequestToModel(
    autoModeBody({ output_config: { effort: "max", format } }),
    HAIKU_45,
    "claude"
  );
  assert.deepEqual(out.output_config, { format });
});

for (const model of [
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "claude-opus-4-7",
  "claude-opus-5",
  "claude-fable-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
]) {
  test(`auto mode → ${model}: accepted as sent, same object back`, () => {
    const body = autoModeBody();
    assert.strictEqual(fitClaudeSafeguardsRequestToModel(body, model, "claude"), body);
  });
}

test("Haiku 5.5 is not treated like Haiku 4.5: adaptive only, effort supported", () => {
  assert.equal(rejectsClaudeAdaptiveThinking("claude-haiku-5-5"), false);
  assert.equal(rejectsClaudeEffort("claude-haiku-5-5"), false);
  const out = fitClaudeReasoningToModel(
    autoModeBody({ thinking: { type: "enabled", budget_tokens: 4000 } }),
    "claude-haiku-5-5",
    "claude"
  );
  assert.deepEqual(out.thinking, { type: "adaptive" });
  assert.deepEqual(out.output_config, { effort: "high" });
});

test("a level the target lacks is lowered, one it has is kept", () => {
  const fit = (model: string, effort: string) =>
    fitClaudeSafeguardsRequestToModel(autoModeBody({ output_config: { effort } }), model, "claude")
      .output_config;
  assert.notDeepEqual(fit("claude-opus-4-6", "xhigh"), { effort: "xhigh" });
  assert.deepEqual(fit("claude-opus-4-7", "xhigh"), { effort: "xhigh" });
  assert.deepEqual(fit("claude-opus-4-6", "max"), { effort: "max" });
});

test("disabled thinking is dropped where it cannot be turned off", () => {
  for (const model of ["claude-fable-5", "claude-sonnet-5-5"]) {
    const out = fitClaudeSafeguardsRequestToModel(
      autoModeBody({ thinking: { type: "disabled" }, context_management: undefined }),
      model,
      "claude"
    );
    assert.notDeepEqual(out.thinking, { type: "disabled" }, model);
  }
});

test("the budget leaves room for the answer, or thinking goes", () => {
  const fit = (max_tokens: number, extra = {}) =>
    normalizeClaudeHaikuConstraints(autoModeBody({ max_tokens, ...extra }), HAIKU_45);
  assert.deepEqual(fit(4096).thinking, { type: "enabled", budget_tokens: 2048 });
  assert.deepEqual(fit(2048).thinking, { type: "enabled", budget_tokens: 1024 });
  const small = fit(2047);
  assert.equal("thinking" in small, false);
  assert.equal("context_management" in small, false, "clear_thinking needs thinking");
  const toolEdit = { type: "clear_tool_uses_20250919" };
  const mixed = fit(64, {
    context_management: { edits: [{ type: "clear_thinking_20251015" }, toolEdit] },
  });
  assert.deepEqual(mixed.context_management, { edits: [toolEdit] });
});

test("a forced tool goes without manual thinking, which cannot be combined with it", () => {
  for (const tool_choice of [{ type: "tool", name: "Bash" }, { type: "any" }]) {
    const out = fitClaudeSafeguardsRequestToModel(
      autoModeBody({ tool_choice }),
      HAIKU_45,
      "claude"
    );
    assert.equal("thinking" in out, false);
    assert.equal("context_management" in out, false);
    assert.deepEqual(out.tool_choice, tool_choice);
  }
  const auto = { type: "auto" };
  assert.deepEqual(
    fitClaudeSafeguardsRequestToModel(autoModeBody({ tool_choice: auto }), HAIKU_45, "claude")
      .thinking,
    { type: "enabled", budget_tokens: 10000 }
  );
});

test("display survives the conversion only when the older model knows it", () => {
  const fit = (display: string) =>
    fitClaudeReasoningToModel(
      autoModeBody({ thinking: { type: "adaptive", display } }),
      SONNET_45,
      "claude"
    ).thinking;
  assert.deepEqual(fit("updates"), { type: "enabled", budget_tokens: 10000 });
  assert.deepEqual(fit("titles"), { type: "enabled", budget_tokens: 10000 });
  assert.deepEqual(fit("omitted"), { type: "enabled", budget_tokens: 10000, display: "omitted" });
});

test("Opus 4.5 stops at high effort", () => {
  for (const effort of ["max", "xhigh"]) {
    for (const fit of [fitClaudeReasoningToModel, fitClaudeSafeguardsRequestToModel]) {
      const out = fit(autoModeBody({ output_config: { effort } }), OPUS_45, "claude");
      assert.deepEqual(out.output_config, { effort: "high" });
    }
  }
});

test("between_tools stays on Sonnet 5.5 and goes elsewhere", () => {
  const body = autoModeBody({ thinking: { type: "between_tools" } });
  assert.strictEqual(fitClaudeSafeguardsRequestToModel(body, "claude-sonnet-5-5", "claude"), body);
  for (const model of [HAIKU_45, "claude-opus-4-6", "claude-haiku-5-5", "claude-fable-5"]) {
    const out = fitClaudeSafeguardsRequestToModel(body, model, "claude");
    assert.equal("thinking" in out, false, model);
    assert.equal("context_management" in out, false, model);
  }
});

test("max_tokens above the older models' 64K is lowered on the relay", () => {
  const body = autoModeBody({ max_tokens: 128000 });
  for (const model of [HAIKU_45, SONNET_45, OPUS_45])
    assert.equal(fitClaudeSafeguardsRequestToModel(body, model, "claude").max_tokens, 64000);
  assert.strictEqual(fitClaudeSafeguardsRequestToModel(body, "claude-opus-4-6", "claude"), body);
});

test("a manual budget is lowered with max_tokens", () => {
  const fit = (budget_tokens: number, model = HAIKU_45) =>
    fitClaudeSafeguardsRequestToModel(
      autoModeBody({ max_tokens: 128000, thinking: { type: "enabled", budget_tokens } }),
      model,
      "claude"
    ).thinking;
  assert.deepEqual(fit(127999), { type: "enabled", budget_tokens: 32000 });
  assert.deepEqual(fit(64000, OPUS_45), { type: "enabled", budget_tokens: 32000 });
  assert.deepEqual(fit(20000), { type: "enabled", budget_tokens: 20000 });
});

test("a clear_thinking edit goes when the target does not think unless asked", () => {
  const { thinking: _thinking, ...body } = autoModeBody();
  for (const model of [HAIKU_45, OPUS_45, "claude-opus-4-6"])
    assert.equal(
      "context_management" in fitClaudeSafeguardsRequestToModel(body, model, "claude"),
      false,
      model
    );
  assert.strictEqual(fitClaudeSafeguardsRequestToModel(body, "claude-opus-5", "claude"), body);
});

test("max effort reaches Haiku 5.5, which has it", () => {
  const body = autoModeBody({ output_config: { effort: "max" } });
  assert.strictEqual(fitClaudeSafeguardsRequestToModel(body, "claude-haiku-5-5", "claude"), body);
});

test("the limits follow family and version, however the id is written", () => {
  // [id, rejects adaptive, rejects effort]
  for (const [id, adaptive, effort] of [
    ["claude-haiku-4.5", true, true],
    ["cc/claude-haiku-4-5-20251001", true, true],
    ["claude-3-5-haiku-20241022", true, true],
    ["claude-4.5-haiku", true, true],
    ["anthropic/claude-sonnet-4.5", true, true],
    ["us.anthropic.claude-sonnet-4-5-20250929-v1:0", true, true],
    ["claude-sonnet-4-20250514", true, true],
    ["claude-3-7-sonnet-20250219", true, true],
    ["claude-opus-4-1-20250805", true, true],
    ["claude-opus-4.5", true, false],
    ["anthropic.claude-opus-4-5-20251101-v1:0", true, false],
    ["claude-opus-4-6", false, false],
    ["claude-opus-4-6[1m]", false, false],
    ["claude-sonnet-4.6", false, false],
    ["claude-sonnet-5", false, false],
    ["claude-opus-5", false, false],
    ["cc/claude-haiku-5-5", false, false],
    ["anthropic.claude-haiku-5-5-v1:0", false, false],
    ["claude-haiku-6", false, false],
    ["claude-fable-5", false, false],
    ["vendor/haiku-compatible-claude-sonnet-4-6", false, false],
  ] as const) {
    assert.equal(rejectsClaudeAdaptiveThinking(id), adaptive, `${id} adaptive`);
    assert.equal(rejectsClaudeEffort(id), effort, `${id} effort`);
  }
});

test("models from other makers are untouched", () => {
  for (const model of ["gpt-oss-120b", "nvidia/nemotron-3-super", "grok-4", "gemini-3-pro"]) {
    const body = { model, max_tokens: 100, messages: [], reasoning_effort: "high" };
    assert.strictEqual(fitClaudeReasoningToModel(body, model, "nvidia"), body);
    assert.equal(rejectsClaudeEffort(model), false);
  }
});

// ── Executor: headers, defaults and the operator budget run after chatCore ───

async function sentBody(
  model: string,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {}
) {
  const original = globalThis.fetch;
  let sent: Record<string, unknown> = {};
  globalThis.fetch = (async (_url: unknown, init: { body?: unknown } = {}) => {
    sent = JSON.parse(String(init.body ?? "{}"));
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  try {
    await new DefaultExecutor("claude").execute({
      model,
      body: { model, max_tokens: 32000, messages: [{ role: "user", content: "hi" }], ...body },
      stream: false,
      credentials: { accessToken: "sk-ant-oat-test-token" },
      clientHeaders: { "user-agent": "claude-cli/2.1.278 (external, cli)", ...headers },
    } as never);
  } finally {
    globalThis.fetch = original;
  }
  return sent;
}

test("executor: effort and thinking headers cannot add what the model rejects", async () => {
  const headers = { "x-omniroute-effort": "high", "x-omniroute-thinking": "adaptive" };
  for (const model of [HAIKU_45, SONNET_45]) {
    const sent = await sentBody(model, {}, headers);
    assert.equal(sent.output_config, undefined, model);
    assert.deepEqual(sent.thinking, { type: "enabled", budget_tokens: 10000 }, model);
  }
  const opus = await sentBody("claude-opus-4-8", {}, headers);
  assert.deepEqual(opus.output_config, { effort: "high" });
  assert.deepEqual(opus.thinking, { type: "adaptive" });
  for (const [model, asked, sent] of [
    ["claude-opus-4-6", "xhigh", "high"],
    [OPUS_45, "max", "high"],
    ["claude-opus-4-8", "xhigh", "xhigh"],
  ]) {
    const out = await sentBody(model, {}, { "x-omniroute-effort": asked });
    assert.deepEqual(out.output_config, { effort: sent }, `${model} ${asked}`);
  }
});

test("executor: another effort carrier in the body does not make the level check throw", async () => {
  const sent = await sentBody(
    "claude-opus-4-8",
    { reasoning_effort: "none" },
    { "x-omniroute-effort": "xhigh" }
  );
  assert.deepEqual(sent.output_config, { effort: "xhigh" });
});

test("executor: the Claude Code default fits the model", async () => {
  const sonnet45 = await sentBody(SONNET_45);
  assert.equal(sonnet45.output_config, undefined);
  assert.equal(sonnet45.thinking, undefined);
  const opus45 = await sentBody(OPUS_45);
  assert.deepEqual(opus45.thinking, { type: "enabled", budget_tokens: 10000 });
  const bareHaiku55 = await sentBody("claude-haiku-5-5");
  assert.equal(bareHaiku55.thinking, undefined, "nothing is added to a bare Haiku request");
  assert.equal(bareHaiku55.output_config, undefined);
  const haiku55 = await sentBody("claude-haiku-5-5", {
    thinking: { type: "adaptive" },
    output_config: { effort: "low" },
  });
  assert.deepEqual(haiku55.thinking, { type: "adaptive" });
  assert.deepEqual(haiku55.output_config, { effort: "low" });
});

test("executor: an operator budget stays a budget on models without adaptive thinking", async () => {
  const before = getThinkingBudgetConfig();
  setThinkingBudgetConfig({ ...before, mode: ThinkingMode.CUSTOM, customBudget: 4000 });
  try {
    const thinking = { type: "enabled", budget_tokens: 4000 };
    for (const model of [HAIKU_45, SONNET_45, OPUS_45]) {
      assert.deepEqual((await sentBody(model, { thinking })).thinking, thinking, model);
    }
    const opus = await sentBody("claude-opus-4-8", { thinking });
    assert.deepEqual(opus.thinking, { type: "adaptive" });
  } finally {
    setThinkingBudgetConfig(before);
  }
});
