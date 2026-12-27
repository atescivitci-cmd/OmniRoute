/**
 * X-OmniRoute-Served-Model: when a sibling of the asked model's family answered, the body and
 * X-OmniRoute-Model still name the asked model. The header names the real one, and is absent otherwise.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resetDbInstance } from "@/lib/db/core";
import { handleChatCore } from "../../open-sse/handlers/chatCore.ts";
import { askOnce } from "../../scripts/bench-profile.mjs";

const MODEL = "gpt-5.1";
const realFetch = globalThis.fetch;
test.after(() => {
  globalThis.fetch = realFetch;
  resetDbInstance();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const completion = (content: string) =>
  json({
    id: "x",
    object: "chat.completion",
    model: "upstream-name",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });

/** Sends one request whose first upstream answer is `first`; later ones are fine. */
async function send(first: () => Response, question: string) {
  const models: string[] = [];
  globalThis.fetch = (async (_url: unknown, init: RequestInit = {}) => {
    models.push(JSON.parse(String(init.body)).model);
    return models.length === 1 ? first() : completion("Canberra");
  }) as typeof fetch;
  const body = {
    model: `openai/${MODEL}`,
    stream: false,
    messages: [{ role: "user", content: question }],
  };
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const result = (await handleChatCore({
    body: structuredClone(body),
    modelInfo: { provider: "openai", model: MODEL, extendedContext: false },
    credentials: { apiKey: "sk-test", providerSpecificData: {} },
    log: quiet,
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body,
      headers: new Headers({ accept: "application/json" }),
    },
    connectionId: null,
    apiKeyInfo: null,
    userAgent: "unit-test",
    isCombo: false,
    comboStrategy: null,
  } as never)) as { response: Response };
  const served = result.response.headers.get("x-omniroute-served-model");
  const asked = result.response.headers.get("x-omniroute-model");
  const answer = await askOnce({
    url: "http://x",
    key: "k",
    model: body.model,
    prompt: "q",
    timeoutMs: 5000,
    canonical: undefined,
    fetchImpl: async () => result.response,
  });
  return { models, asked, served, kind: answer.kind };
}

test("a sibling's answer is named, and the test runner does not credit the asked model", async () => {
  for (const [name, first] of [
    ["not found", () => json({ error: { message: "model not found" } }, 404)],
    ["empty answer", () => completion("")],
  ] as const) {
    const { models, asked, served, kind } = await send(first, name);
    assert.equal(models[0], MODEL, name);
    assert.equal(asked, MODEL, name);
    assert.ok(served && served !== MODEL, name);
    assert.equal(served, models.at(-1), name);
    assert.equal(kind, "substituted", name);
  }
});

test("an ordinary answer carries no such header", async () => {
  const { served, kind } = await send(() => completion("Canberra"), "ordinary");
  assert.equal(served, null);
  assert.equal(kind, "answered");
});
