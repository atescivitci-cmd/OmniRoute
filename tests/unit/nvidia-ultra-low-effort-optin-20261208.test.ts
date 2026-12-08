// @ts-nocheck
/**
 * Request-scoped no-thinking opt-in for hosted NVIDIA Nemotron 3 Ultra.
 *
 * Offline: the real DefaultExecutor.execute and handleComboChat run; only global fetch is a
 * recorder. No network, no credentials.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nvidia-ultra-optin-"));
process.env.DATA_DIR = dir;
let sent = [];
let respond = () => ok();

const { DefaultExecutor } = await import("../../open-sse/executors/default.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { nativeDeadlineControls } = await import("../../open-sse/utils/nativeDispatchEvidence.ts");
const core = await import("../../src/lib/db/core.ts");

// Installed AFTER the imports: loading the executors patches globalThis.fetch (proxyFetch), so a
// recorder installed earlier is silently replaced and requests would leave the machine.
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
  return respond(sent.length);
};

const OPTIN = "ROUTING_CLAUDE_MANUAL_LOW_EFFORT_REQUEST_OPTIN";
const FLAG = "ROUTING_NVIDIA_ULTRA_LOW_EFFORT_NO_THINKING";
const HEADER = { "x-omniroute-claude-low-effort": "no-thinking" };
const ULTRA = "nvidia/nemotron-3-ultra-550b-a55b";
const log = { info() {}, warn() {}, error() {}, debug() {} };

const ok = () =>
  Response.json({
    choices: [{ message: { role: "assistant", content: "fine" }, finish_reason: "stop" }],
  });

const request = (extra = {}) => ({
  model: ULTRA,
  stream: false,
  max_tokens: 400,
  reasoning_effort: "low",
  messages: [{ role: "user", content: "Say one short sentence." }],
  ...extra,
});

async function dispatch({
  body = request(),
  model = ULTRA,
  provider = "nvidia",
  clientHeaders = HEADER,
  optin = "1",
  flag = "1",
} = {}) {
  const previous = [process.env[OPTIN], process.env[FLAG]];
  const set = (key, value) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  set(OPTIN, optin ?? undefined);
  set(FLAG, flag ?? undefined);
  sent = [];
  respond = () => ok();
  try {
    const result = await new DefaultExecutor(provider).execute({
      model,
      body,
      stream: false,
      credentials: { apiKey: "fixture-not-a-key", connectionId: "fixture" },
      clientHeaders,
      log,
    });
    assert.equal(sent.length, 1);
    return { wire: sent[0].body, recorded: result.transformedBody };
  } finally {
    set(OPTIN, previous[0]);
    set(FLAG, previous[1]);
  }
}

const off = (options) => dispatch({ ...options, flag: null });

test.after(() => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("opted-in low on Ultra is sent with thinking off and no reasoning_effort", async () => {
  const body = request();
  const before = structuredClone(body);
  const { wire, recorded } = await dispatch({ body });
  assert.deepEqual(wire.chat_template_kwargs, { enable_thinking: false });
  assert.equal("reasoning_effort" in wire, false);
  assert.deepEqual(nativeDeadlineControls(recorded), { enableThinking: false });
  assert.deepEqual(body, before, "the caller's body is not mutated");
});

test("with the NVIDIA flag absent the wire body still carries the caller's low", async () => {
  const { wire } = await off();
  assert.equal(wire.reasoning_effort, "low");
  assert.equal("chat_template_kwargs" in wire, false);
});

test("other template kwargs are merged, not overwritten", async () => {
  const { wire } = await dispatch({
    body: request({ chat_template_kwargs: { custom_switch: true } }),
  });
  assert.deepEqual(wire.chat_template_kwargs, { custom_switch: true, enable_thinking: false });
});

const untouched = {
  "request opt-in flag off": { optin: null },
  "no header": { clientHeaders: {} },
  "wrong header value": { clientHeaders: { "x-omniroute-claude-low-effort": "yes" } },
  "medium effort": { body: request({ reasoning_effort: "medium" }) },
  "no effort": { body: request({ reasoning_effort: undefined }) },
  "declared tools": {
    body: request({
      tools: [{ type: "function", function: { name: "f", parameters: { type: "object" } } }],
    }),
  },
  "tool history": {
    body: request({
      messages: [
        { role: "user", content: "q" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "c1", content: "r" },
      ],
    }),
  },
  "explicit enable_thinking": {
    body: request({ chat_template_kwargs: { enable_thinking: true } }),
  },
  "explicit nested budget": { body: request({ chat_template_kwargs: { reasoning_budget: 64 } }) },
  "explicit budget": { body: request({ reasoning_budget: 64 }) },
  "explicit top-level thinking_token_budget": { body: request({ thinking_token_budget: 256 }) },
  "explicit nested thinking_token_budget": {
    body: request({ chat_template_kwargs: { thinking_token_budget: 256 } }),
  },
  "explicit top-level budget_tokens": { body: request({ budget_tokens: 256 }) },
  "explicit nested budget_tokens": {
    body: request({ chat_template_kwargs: { budget_tokens: 256 } }),
  },
  "explicit top-level thinking_budget": { body: request({ thinking_budget: 256 }) },
  "explicit nested thinking_budget": {
    body: request({ chat_template_kwargs: { thinking_budget: 256 } }),
  },
  "another NVIDIA model": {
    model: "nvidia/nemotron-3-super-120b-a12b",
    body: request({ model: "nvidia/nemotron-3-super-120b-a12b" }),
  },
};

for (const [name, options] of Object.entries(untouched)) {
  test(`byte-identical to the flag-off body: ${name}`, async () => {
    const on = await dispatch(options);
    const baseline = await off(options);
    assert.equal(JSON.stringify(on.wire), JSON.stringify(baseline.wire));
  });
}

test("the same model id on another provider is untouched", async () => {
  const options = { provider: "openrouter" };
  const on = await dispatch(options);
  const baseline = await off(options);
  assert.equal(JSON.stringify(on.wire), JSON.stringify(baseline.wire));
});

test("combo fallback: after a failed Ultra attempt the next target still receives low", async () => {
  const previous = [process.env[OPTIN], process.env[FLAG]];
  process.env[OPTIN] = "1";
  process.env[FLAG] = "1";
  sent = [];
  respond = (n) => (n === 1 ? new Response("upstream down", { status: 503 }) : ok());
  const second = "openai/gpt-oss-120b";
  const body = request({ model: "fixture-two-targets" });
  try {
    const response = await handleComboChat({
      body,
      combo: {
        name: "fixture-two-targets",
        strategy: "priority",
        models: [`nvidia/${ULTRA}`, `openrouter/${second}`],
        config: { maxRetries: 0 },
      },
      handleSingleModel: async (targetBody, modelStr) => {
        const provider = modelStr.split("/")[0];
        const model = modelStr.slice(provider.length + 1);
        const result = await new DefaultExecutor(provider).execute({
          model,
          body: { ...targetBody, model },
          stream: false,
          credentials: { apiKey: "fixture-not-a-key", connectionId: "fixture" },
          clientHeaders: HEADER,
          log,
        });
        return result.response;
      },
      isModelAvailable: () => true,
      log,
      settings: null,
      allCombos: null,
      relayOptions: null,
    });
    assert.equal(response.status, 200);
  } finally {
    for (const [key, value] of [
      [OPTIN, previous[0]],
      [FLAG, previous[1]],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.deepEqual(
    sent.map((s) => s.body.model),
    [ULTRA, second]
  );
  assert.deepEqual(sent[0].body.chat_template_kwargs, { enable_thinking: false });
  assert.equal(sent[1].body.reasoning_effort, "low");
  assert.equal("chat_template_kwargs" in sent[1].body, false);
  assert.equal(body.reasoning_effort, "low");
});
