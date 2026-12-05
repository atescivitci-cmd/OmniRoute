/**
 * ROUTING_CLAUDE_MANUAL_LOW_EFFORT_NO_THINKING (default off): for manual-budget Claude models
 * (not adaptive-only) `reasoning_effort: "low"` must not switch extended thinking on.
 *
 * Uses the real translateRequest(openai -> claude). BASELINE rows were recorded from the clean
 * base (73f6279063) BEFORE the change; flag OFF must reproduce them exactly, flag ON may differ
 * only for low on manual-budget models.
 */
import test from "node:test";
import assert from "node:assert/strict";

const { translateRequest } = await import("../../open-sse/translator/index.ts");
await import("../../open-sse/translator/request/openai-to-claude.ts");
const { isClaudeManualLowEffortNoThinkingEnabled } =
  await import("../../open-sse/translator/request/openai-to-claude/manualLowEffort.ts");

const FLAG = "ROUTING_CLAUDE_MANUAL_LOW_EFFORT_NO_THINKING";

type Row = [
  model: string,
  effort: string | null,
  temp: number | null,
  thinking: Record<string, unknown> | null,
  outputConfig: Record<string, unknown> | null,
  maxTokens: number,
  temperature: number | null,
];

// [model, reasoning_effort, request temperature, thinking, output_config, max_tokens, temperature]
// Recorded from the clean base with caller max_tokens = 2000.
const BASELINE: Row[] = [
  ["claude-opus-4-6", null, null, null, null, 2000, null],
  ["claude-opus-4-6", null, 0.7, null, null, 2000, null],
  ["claude-opus-4-6", "minimal", null, null, null, 2000, null],
  ["claude-opus-4-6", "minimal", 0.7, null, null, 2000, null],
  ["claude-opus-4-6", "low", null, { type: "enabled", budget_tokens: 1024 }, null, 3024, null],
  ["claude-opus-4-6", "low", 0.7, { type: "enabled", budget_tokens: 1024 }, null, 3024, null],
  ["claude-opus-4-6", "medium", null, { type: "enabled", budget_tokens: 10240 }, null, 12240, null],
  ["claude-opus-4-6", "medium", 0.7, { type: "enabled", budget_tokens: 10240 }, null, 12240, null],
  ["claude-opus-4-6", "high", null, { type: "enabled", budget_tokens: 126000 }, null, 128000, null],
  ["claude-opus-4-6", "high", 0.7, { type: "enabled", budget_tokens: 126000 }, null, 128000, null],
  ["claude-opus-4-6", "max", null, { type: "adaptive" }, { effort: "max" }, 2000, null],
  ["claude-opus-4-6", "max", 0.7, { type: "adaptive" }, { effort: "max" }, 2000, null],
  ["claude-sonnet-4-6", null, null, null, null, 2000, null],
  ["claude-sonnet-4-6", null, 0.7, null, null, 2000, null],
  ["claude-sonnet-4-6", "minimal", null, null, null, 2000, null],
  ["claude-sonnet-4-6", "minimal", 0.7, null, null, 2000, null],
  ["claude-sonnet-4-6", "low", null, { type: "enabled", budget_tokens: 1024 }, null, 3024, null],
  ["claude-sonnet-4-6", "low", 0.7, { type: "enabled", budget_tokens: 1024 }, null, 3024, null],
  [
    "claude-sonnet-4-6",
    "medium",
    null,
    { type: "enabled", budget_tokens: 10240 },
    null,
    12240,
    null,
  ],
  [
    "claude-sonnet-4-6",
    "medium",
    0.7,
    { type: "enabled", budget_tokens: 10240 },
    null,
    12240,
    null,
  ],
  ["claude-sonnet-4-6", "high", null, { type: "enabled", budget_tokens: 62000 }, null, 64000, null],
  ["claude-sonnet-4-6", "high", 0.7, { type: "enabled", budget_tokens: 62000 }, null, 64000, null],
  ["claude-sonnet-4-6", "max", null, { type: "adaptive" }, { effort: "max" }, 2000, null],
  ["claude-sonnet-4-6", "max", 0.7, { type: "adaptive" }, { effort: "max" }, 2000, null],
  ["claude-sonnet-5-5", null, null, null, null, 2000, null],
  ["claude-sonnet-5-5", null, 0.7, null, null, 2000, 0.7],
  ["claude-sonnet-5-5", "minimal", null, null, null, 2000, null],
  ["claude-sonnet-5-5", "minimal", 0.7, null, null, 2000, 0.7],
  ["claude-sonnet-5-5", "low", null, { type: "adaptive" }, { effort: "low" }, 2000, null],
  ["claude-sonnet-5-5", "low", 0.7, { type: "adaptive" }, { effort: "low" }, 2000, null],
  ["claude-sonnet-5-5", "medium", null, { type: "adaptive" }, { effort: "medium" }, 2000, null],
  ["claude-sonnet-5-5", "medium", 0.7, { type: "adaptive" }, { effort: "medium" }, 2000, null],
  ["claude-sonnet-5-5", "high", null, { type: "adaptive" }, { effort: "high" }, 2000, null],
  ["claude-sonnet-5-5", "high", 0.7, { type: "adaptive" }, { effort: "high" }, 2000, null],
  ["claude-sonnet-5-5", "max", null, { type: "adaptive" }, { effort: "max" }, 2000, null],
  ["claude-sonnet-5-5", "max", 0.7, { type: "adaptive" }, { effort: "max" }, 2000, null],
  ["claude-opus-4-7", null, null, null, null, 2000, null],
  ["claude-opus-4-7", null, 0.7, null, null, 2000, null],
  ["claude-opus-4-7", "minimal", null, null, null, 2000, null],
  ["claude-opus-4-7", "minimal", 0.7, null, null, 2000, null],
  ["claude-opus-4-7", "low", null, { type: "adaptive" }, { effort: "low" }, 2000, null],
  ["claude-opus-4-7", "low", 0.7, { type: "adaptive" }, { effort: "low" }, 2000, null],
  ["claude-opus-4-7", "medium", null, { type: "adaptive" }, { effort: "medium" }, 2000, null],
  ["claude-opus-4-7", "medium", 0.7, { type: "adaptive" }, { effort: "medium" }, 2000, null],
  ["claude-opus-4-7", "high", null, { type: "adaptive" }, { effort: "high" }, 2000, null],
  ["claude-opus-4-7", "high", 0.7, { type: "adaptive" }, { effort: "high" }, 2000, null],
  ["claude-opus-4-7", "max", null, { type: "adaptive" }, { effort: "max" }, 2000, null],
  ["claude-opus-4-7", "max", 0.7, { type: "adaptive" }, { effort: "max" }, 2000, null],
];

const MANUAL_MODELS = new Set(["claude-opus-4-6", "claude-sonnet-4-6"]);

function run(model: string, effort: string | null, temp: number | null) {
  const body: Record<string, unknown> = {
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 2000,
  };
  if (effort) body.reasoning_effort = effort;
  if (temp !== null) body.temperature = temp;
  return translateRequest("openai", "claude", model, body, true, null, "claude") as Record<
    string,
    unknown
  >;
}

function withFlag<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env[FLAG];
  if (value === undefined) delete process.env[FLAG];
  else process.env[FLAG] = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[FLAG];
    else process.env[FLAG] = prev;
  }
}

function shape(r: Record<string, unknown>) {
  return {
    thinking: r.thinking ?? null,
    output_config: r.output_config ?? null,
    max_tokens: r.max_tokens,
    temperature: r.temperature ?? null,
  };
}

test("flag helper: default off, truthy values on", () => {
  assert.equal(isClaudeManualLowEffortNoThinkingEnabled({}), false);
  assert.equal(isClaudeManualLowEffortNoThinkingEnabled({ [FLAG]: "" }), false);
  assert.equal(isClaudeManualLowEffortNoThinkingEnabled({ [FLAG]: "0" }), false);
  assert.equal(isClaudeManualLowEffortNoThinkingEnabled({ [FLAG]: "1" }), true);
  assert.equal(isClaudeManualLowEffortNoThinkingEnabled({ [FLAG]: "true" }), true);
  assert.equal(isClaudeManualLowEffortNoThinkingEnabled({ [FLAG]: " TRUE " }), true);
});

test("flag OFF (unset, 0, empty): output equals the pre-change baseline for every row", () => {
  for (const flag of [undefined, "0", ""]) {
    for (const [model, effort, temp, thinking, outputConfig, maxTokens, temperature] of BASELINE) {
      const got = withFlag(flag, () => shape(run(model, effort, temp)));
      assert.deepEqual(
        got,
        { thinking, output_config: outputConfig, max_tokens: maxTokens, temperature },
        `OFF(${flag}) ${model} effort=${effort} temp=${temp}`
      );
    }
  }
});

test("flag ON: identical to baseline except low on manual-budget models", () => {
  let changed = 0;
  for (const [model, effort, temp, thinking, outputConfig, maxTokens, temperature] of BASELINE) {
    const got = withFlag("1", () => shape(run(model, effort, temp)));
    if (effort === "low" && MANUAL_MODELS.has(model)) {
      changed++;
      assert.deepEqual(
        got,
        { thinking: null, output_config: null, max_tokens: 2000, temperature },
        `ON ${model} low temp=${temp}`
      );
    } else {
      assert.deepEqual(
        got,
        { thinking, output_config: outputConfig, max_tokens: maxTokens, temperature },
        `ON ${model} effort=${effort} temp=${temp}`
      );
    }
  }
  // 2 manual models x 2 temperature variants
  assert.equal(changed, 4);
});

test("flag ON: low on manual-budget model omits the thinking key entirely and keeps caller max_tokens", () => {
  const r = withFlag("true", () => run("claude-opus-4-6", "low", null));
  assert.equal("thinking" in r, false);
  assert.equal("output_config" in r, false);
  assert.equal(r.max_tokens, 2000);
});

test("flag ON: LOW (any case) is normalized the same way", () => {
  const body = { messages: [{ role: "user", content: "hi" }], max_tokens: 2000 };
  const r = withFlag("1", () =>
    translateRequest(
      "openai",
      "claude",
      "claude-opus-4-6",
      { ...body, reasoning_effort: "LOW" },
      true,
      null,
      "claude"
    )
  ) as Record<string, unknown>;
  assert.equal("thinking" in r, false);
});

test("flag ON: low on adaptive-only models still maps to adaptive + output_config.effort low", () => {
  for (const model of ["claude-sonnet-5-5", "claude-opus-4-7"]) {
    const r = withFlag("1", () => run(model, "low", null));
    assert.deepEqual(r.thinking, { type: "adaptive" }, model);
    assert.deepEqual(r.output_config, { effort: "low" }, model);
  }
});

test("flag ON: an explicit thinking object from the caller is untouched", () => {
  const r = withFlag("1", () =>
    translateRequest(
      "openai",
      "claude",
      "claude-opus-4-6",
      {
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 2000,
        reasoning_effort: "low",
        thinking: { type: "enabled", budget_tokens: 2048 },
      },
      true,
      null,
      "claude"
    )
  ) as Record<string, unknown>;
  assert.deepEqual(r.thinking, { type: "enabled", budget_tokens: 2048 });
});

test("flag ON: the rule is purely isAdaptiveThinkingOnly (haiku-4-5 is manual-budget too)", () => {
  const off = withFlag(undefined, () => shape(run("claude-haiku-4-5", "low", 0.7)));
  assert.deepEqual(off.thinking, { type: "enabled", budget_tokens: 1024 });
  const on = withFlag("1", () => shape(run("claude-haiku-4-5", "low", 0.7)));
  assert.deepEqual(on, { thinking: null, output_config: null, max_tokens: 2000, temperature: 0.7 });
});
