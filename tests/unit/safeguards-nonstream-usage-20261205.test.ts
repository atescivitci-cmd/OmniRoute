// @ts-nocheck
/**
 * SAFEGUARDS_NONSTREAM_USAGE_V1. The native Claude safeguards relay serves stream:true and
 * stream:false alike, and returns before the normal response block. Its tee recovered usage only
 * from SSE `data:` lines, so a stream:false JSON body finished with no usage and
 * recordSafeguardsRelayUsage had nothing to record: no usage_history row, no per-key token or cost
 * count, no quota-share consumption.
 *
 * Part 1 pins the collector and the tee. Part 2 drives the real handleChatCore wiring against a
 * temporary database and reads the rows back.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-sg-nonstream-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const { clearPendingRequests } = await import("../../src/lib/usage/usageHistory.ts");
const { flushSpendBatchWriter, resetSpendBatchWriterForTests } =
  await import("../../src/lib/spend/batchWriter.ts");
const { createSafeguardsJsonUsageCollector } =
  await import("../../open-sse/handlers/chatCore/safeguardsJsonUsage.ts");
const { relayClaudeServerSafeguardsResponse } =
  await import("../../open-sse/handlers/chatCore/claudeServerSafeguards.ts");
const { recordSafeguardsRelayUsage } =
  await import("../../open-sse/handlers/chatCore/safeguardsRelayUsage.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");

const originalFetch = globalThis.fetch;

test.afterEach(async () => {
  globalThis.fetch = originalFetch;
  clearPendingRequests();
  resetSpendBatchWriterForTests();
});

test.after(() => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

const enc = (s: string) => new TextEncoder().encode(s);

const JSON_BODY = JSON.stringify({
  id: "msg_guard",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "hello" }],
  safeguard_results: [{ classification: "allow" }],
  usage: {
    input_tokens: 100,
    output_tokens: 30,
    cache_read_input_tokens: 50,
    cache_creation_input_tokens: 20,
  },
});

async function relayJson(chunks: Uint8Array[], contentType = "application/json") {
  let meta: any;
  let calls = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(chunk);
      c.close();
    },
  });
  const out = relayClaudeServerSafeguardsResponse(
    new Response(stream, { headers: { "content-type": contentType } }),
    (m) => {
      calls += 1;
      meta = m;
    }
  );
  return { bytes: new Uint8Array(await out.arrayBuffer()), meta, calls };
}

// ── Part 1: collector and tee ─────────────────────────────────────────────────────────────────

test("collector: Claude JSON usage sums cache tokens into prompt_tokens, same as the SSE merge", () => {
  const c = createSafeguardsJsonUsageCollector("application/json");
  c.observe(JSON_BODY);
  assert.deepEqual(c.usage(), {
    prompt_tokens: 170,
    completion_tokens: 30,
    cache_read_input_tokens: 50,
    cache_creation_input_tokens: 20,
  });
});

test("collector: not JSON, no usage, zero usage and arrays give null", () => {
  for (const body of [
    "not json",
    "{}",
    "[]",
    '{"usage":{"input_tokens":0,"output_tokens":0}}',
    '{"type":"error","error":{"type":"overloaded_error"}}',
  ]) {
    const c = createSafeguardsJsonUsageCollector("application/json");
    c.observe(body);
    assert.equal(c.usage(), null, body);
  }
  assert.equal(createSafeguardsJsonUsageCollector("application/json").usage(), null);
});

test("collector: an SSE content type is never buffered, and an over-cap body yields nothing", () => {
  const sse = createSafeguardsJsonUsageCollector("text/event-stream; charset=utf-8");
  sse.observe(JSON_BODY);
  assert.equal(sse.usage(), null);

  const capped = createSafeguardsJsonUsageCollector("application/json", 16);
  capped.observe(JSON_BODY);
  assert.equal(capped.usage(), null);
});

test("tee: a JSON body is forwarded byte for byte, finalizes once, and carries usage", async () => {
  const input = enc(JSON_BODY);
  const { bytes, meta, calls } = await relayJson([input]);
  assert.deepEqual(Array.from(bytes), Array.from(input));
  assert.equal(calls, 1);
  assert.ok(meta, "finalize must receive the usage recovered from the JSON body");
  assert.equal(meta.usage.prompt_tokens, 170);
  assert.equal(meta.usage.completion_tokens, 30);
  assert.equal(meta.responseBody._nativeClaudeServerSafeguards, true);
  assert.equal(meta.responseBody._streamed, false);
  assert.deepEqual(meta.responseBody.usage, meta.usage);
});

test("tee: a JSON body split across tiny chunks, with a multibyte character, still parses", async () => {
  const body = JSON_BODY.replace("hello", "héllo 世界");
  const all = enc(body);
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < all.length; i += 5) chunks.push(all.slice(i, i + 5));
  const { bytes, meta, calls } = await relayJson(chunks);
  assert.deepEqual(Array.from(bytes), Array.from(all));
  assert.equal(calls, 1);
  assert.equal(meta.usage.prompt_tokens, 170);
});

test("tee: an upstream error body or a body with no usage finalizes with no metadata", async () => {
  for (const body of ['{"type":"error","error":{"type":"overloaded_error"}}', "plain text"]) {
    const { meta, calls } = await relayJson([enc(body)]);
    assert.equal(meta, undefined, body);
    assert.equal(calls, 1);
  }
});

test("tee: an SSE stream is unchanged by the JSON path (still _streamed true)", async () => {
  const sse =
    `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n` +
    `data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 7 } })}\n\n`;
  const { meta, calls } = await relayJson([enc(sse)], "text/event-stream");
  assert.equal(calls, 1);
  assert.equal(meta.usage.prompt_tokens, 10);
  assert.equal(meta.usage.completion_tokens, 7);
  assert.equal(meta.responseBody._streamed, true);
});

test("tee into recordSafeguardsRelayUsage: one call per recorder for a 200 JSON turn, none otherwise", async () => {
  const calls = { stats: 0, cost: 0, share: 0 };
  const recorders = {
    recordUsageStats: () => void (calls.stats += 1),
    recordCost: () => void (calls.cost += 1),
    scheduleQuotaShare: () => void (calls.share += 1),
  };
  const ctx = (status: number) =>
    ({
      status,
      provider: "claude",
      model: "claude-sonnet-4-6",
      startTime: Date.now() - 10,
      connectionId: "c1",
      apiKeyInfo: { id: "k1", name: "n" },
      effectiveServiceTier: "standard",
      isCombo: false,
      comboStrategy: null,
      calculateCost: async () => 0.01,
      recordCost: () => {},
    }) as never;

  // finalize may fire from both the clean end and a later cancel; the tee still hands over once.
  const { meta } = await relayJson([enc(JSON_BODY)]);
  recordSafeguardsRelayUsage(meta?.usage, ctx(200), recorders as never);
  assert.deepEqual(calls, { stats: 1, cost: 1, share: 1 });

  recordSafeguardsRelayUsage(meta?.usage, ctx(429), recorders as never);
  assert.deepEqual(calls, { stats: 1, cost: 1, share: 1 }, "non-200 records nothing");

  const none = await relayJson([enc("{}")]);
  recordSafeguardsRelayUsage(none.meta?.usage, ctx(200), recorders as never);
  assert.deepEqual(calls, { stats: 1, cost: 1, share: 1 }, "no usage records nothing");
});

// ── Part 2: through the real handleChatCore wiring ────────────────────────────────────────────

function noopLog() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 50));
}

async function runSafeguardsTurn({
  stream,
  status = 200,
  responseFactory,
  apiKeyInfo = { id: "key-sg-1", name: "terminal-claude" },
}: any) {
  globalThis.fetch = async (_url, init = {}) => responseFactory(init);
  const body = {
    model: "ac-terminal-continuity",
    stream,
    max_tokens: 64,
    safeguards: [{ type: "tool", name: "Bash", input: { command: "pwd" } }],
    messages: [{ role: "user", content: "classify" }],
  };
  const result = await handleChatCore({
    body: structuredClone(body),
    modelInfo: { provider: "claude", model: "claude-sonnet-4-6", extendedContext: false },
    credentials: { apiKey: "claude-key", providerSpecificData: {} },
    log: noopLog(),
    clientRawRequest: {
      endpoint: "/v1/messages",
      body: structuredClone(body),
      headers: new Headers({
        accept: stream ? "text/event-stream" : "application/json",
        "anthropic-version": "2099-01-01",
      }),
    },
    connectionId: null,
    apiKeyInfo,
    userAgent: "Claude-Code/2.1.278",
    isCombo: false,
    comboStrategy: null,
  } as any);
  const text = await result.response.text();
  await settle();
  await flushSpendBatchWriter();
  return { result, text };
}

function usageRows() {
  return core
    .getDbInstance()
    .prepare(
      "SELECT provider, model, tokens_input, tokens_output, success, api_key_id FROM usage_history ORDER BY id"
    )
    .all();
}

function costRows() {
  return core
    .getDbInstance()
    .prepare("SELECT api_key_id, cost FROM domain_cost_history ORDER BY id")
    .all();
}

test("handleChatCore: a stream:false safeguards turn writes exactly one usage_history row and one cost row", async () => {
  core.resetDbInstance();
  const before = { usage: usageRows().length, cost: costRows().length };
  const { text } = await runSafeguardsTurn({
    stream: false,
    responseFactory: () =>
      new Response(JSON_BODY, { status: 200, headers: { "content-type": "application/json" } }),
  });
  assert.equal(text, JSON_BODY, "client bytes unchanged");

  const rows = usageRows();
  assert.equal(rows.length - before.usage, 1, "exactly one usage_history row");
  assert.equal(rows.at(-1).provider, "claude");
  assert.equal(rows.at(-1).tokens_input, 170);
  assert.equal(rows.at(-1).tokens_output, 30);
  assert.equal(rows.at(-1).success, 1);
  assert.equal(rows.at(-1).api_key_id, "key-sg-1");

  const cost = costRows();
  assert.equal(cost.length - before.cost, 1, "exactly one cost row");
  assert.equal(cost.at(-1).api_key_id, "key-sg-1");
  assert.ok(cost.at(-1).cost > 0);
});

test("handleChatCore: a stream:true safeguards turn still writes exactly one row (no regression, no double count)", async () => {
  core.resetDbInstance();
  const before = usageRows().length;
  const sse =
    `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 40, output_tokens: 1 } } })}\n\n` +
    `data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 9 } })}\n\n` +
    `data: ${JSON.stringify({ type: "message_stop" })}\n\n`;
  await runSafeguardsTurn({
    stream: true,
    responseFactory: () =>
      new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  const rows = usageRows();
  assert.equal(rows.length - before, 1);
  assert.equal(rows.at(-1).tokens_input, 40);
  assert.equal(rows.at(-1).tokens_output, 9);
});

test("handleChatCore: a stream:false upstream failure records no success row and no cost", async () => {
  core.resetDbInstance();
  const before = { usage: usageRows().length, cost: costRows().length };
  await runSafeguardsTurn({
    stream: false,
    responseFactory: () =>
      new Response('{"type":"error","error":{"type":"overloaded_error","message":"x"}}', {
        status: 529,
        headers: { "content-type": "application/json" },
      }),
  });
  const successRows = usageRows()
    .slice(before.usage)
    .filter((r) => r.success === 1);
  assert.equal(successRows.length, 0);
  assert.equal(costRows().length - before.cost, 0);
});
