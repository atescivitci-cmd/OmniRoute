// @ts-nocheck
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Claude -> Claude passthrough (item B3, 2026-12-16): several Claude models return the Bash
// tool_use name in lowercase ("bash") although the client declared "Bash". A client that
// matches tool names exactly then cannot dispatch the call. These tests drive the production
// entry point (handleChatCore) with captured-style Claude upstream responses, streaming SSE and
// non-streaming JSON, and read what the client actually receives (and what the call log stores).
//
// ROUTING_CLAUDE_PASSTHROUGH_TOOLNAME_RESTORE is default off. Off must be byte-identical to the
// behaviour before the flag existed, which these tests pin with the lowercase name coming through.

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-passthrough-toolname-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const FLAG = "ROUTING_CLAUDE_PASSTHROUGH_TOOLNAME_RESTORE";
const originalFlag = process.env[FLAG];

const core = await import("../../src/lib/db/core.ts");
const { clearCache } = await import("../../src/lib/semanticCache.ts");
const { clearIdempotency } = await import("../../src/lib/idempotencyLayer.ts");
const { clearInflight } = await import("../../open-sse/services/requestDedup.ts");
const { resetAll: resetAccountSemaphores } =
  await import("../../open-sse/services/accountSemaphore.ts");
const { clearPendingRequests } = await import("../../src/lib/usage/usageHistory.ts");
const { getCallLogs, getCallLogById } = await import("../../src/lib/usage/callLogs.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const {
  buildClaudePassthroughToolNameMap,
  mergeResponseToolNameMap,
  restoreDeclaredToolNameCase,
  collectDeclaredClaudeToolNames,
  isClaudePassthroughToolNameRestoreEnabled,
} = await import("../../open-sse/handlers/chatCore/passthroughToolNames.ts");

const originalFetch = globalThis.fetch;

function noopLog() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

function setFlag(value) {
  if (value === undefined) delete process.env[FLAG];
  else process.env[FLAG] = value;
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

async function resetStorage() {
  clearCache();
  clearIdempotency();
  clearInflight();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.afterEach(async () => {
  globalThis.fetch = originalFetch;
  setFlag(originalFlag);
  clearPendingRequests();
  resetAccountSemaphores();
  await settle();
  await resetStorage();
});

test.after(async () => {
  globalThis.fetch = originalFetch;
  setFlag(originalFlag);
  clearPendingRequests();
  resetAccountSemaphores();
  await settle();
  await resetStorage();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

const TOOL_INPUT = { command: "ls", description: "list" };

function declaredTools(...names) {
  return names.map((name) => ({
    name,
    description: `tool ${name}`,
    input_schema: { type: "object", properties: {} },
  }));
}

// Shape copied from stored terminal-claude responses (2026-12-12/13): the tool_use block carries
// caller, id, input, name, type; the message carries stop_reason "tool_use" and usage.
function claudeJsonToolUse(toolName) {
  return new Response(
    JSON.stringify({
      id: "msg_01ToolUse",
      type: "message",
      role: "assistant",
      model: "claude-opus-5",
      content: [
        { type: "text", text: "Running it." },
        {
          type: "tool_use",
          id: "toolu_01Abc",
          name: toolName,
          input: TOOL_INPUT,
          caller: { type: "direct" },
        },
      ],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 21, output_tokens: 9 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

function sse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function claudeSseToolUse(toolName) {
  const body =
    sse("message_start", {
      type: "message_start",
      message: {
        id: "msg_01Stream",
        type: "message",
        role: "assistant",
        model: "claude-opus-5",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 21, output_tokens: 1 },
      },
    }) +
    sse("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }) +
    sse("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Running it." },
    }) +
    sse("content_block_stop", { type: "content_block_stop", index: 0 }) +
    sse("content_block_start", {
      type: "content_block_start",
      index: 1,
      content_block: {
        type: "tool_use",
        id: "toolu_01Abc",
        name: toolName,
        input: {},
        caller: { type: "direct" },
      },
    }) +
    sse("content_block_delta", {
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(TOOL_INPUT) },
    }) +
    sse("content_block_stop", { type: "content_block_stop", index: 1 }) +
    sse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 9 },
    }) +
    sse("message_stop", { type: "message_stop" });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

async function invoke({ stream, tools, upstreamToolName, flag, makeResponse, log }) {
  setFlag(flag);
  const upstreamCalls = [];
  globalThis.fetch = async (url, init = {}) => {
    upstreamCalls.push({
      url: String(url),
      body: init.body ? JSON.parse(String(init.body)) : null,
    });
    if (makeResponse) return makeResponse();
    return stream ? claudeSseToolUse(upstreamToolName) : claudeJsonToolUse(upstreamToolName);
  };
  const body = {
    model: "claude-opus-5",
    max_tokens: 1024,
    stream,
    messages: [{ role: "user", content: [{ type: "text", text: "list files" }] }],
    tools,
  };
  try {
    const result = await handleChatCore({
      body: structuredClone(body),
      modelInfo: { provider: "claude", model: "claude-opus-5", extendedContext: false },
      credentials: { apiKey: "claude-key", providerSpecificData: {} },
      log: log ?? noopLog(),
      clientRawRequest: {
        endpoint: "/v1/messages",
        body: structuredClone(body),
        headers: new Headers({ accept: stream ? "text/event-stream" : "application/json" }),
      },
      connectionId: null,
      apiKeyInfo: null,
      userAgent: "claude-cli/2.1.337 (external, cli)",
      isCombo: false,
      comboStrategy: null,
    });
    assert.equal(result.success, true);
    const text = await result.response.text();
    await settle();
    return { result, text, upstreamCalls };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function jsonToolNames(text) {
  return JSON.parse(text)
    .content.filter((block) => block.type === "tool_use")
    .map((block) => block.name);
}

function sseToolStarts(text) {
  const starts = [];
  for (const block of text.split("\n\n")) {
    const dataLine = block.split("\n").find((line) => line.startsWith("data:"));
    if (!dataLine) continue;
    const parsed = JSON.parse(dataLine.slice(5).trim());
    if (parsed.type === "content_block_start" && parsed.content_block?.type === "tool_use") {
      starts.push(parsed.content_block);
    }
  }
  return starts;
}

const ON = "1";

// The gateway appends SSE comment trailers (": x-omniroute-latency-ms=N" and
// ": x-omniroute-decision=...; latency_ms=N") whose N varies with load. Compare only the event and
// data frames, so a run-to-run timing difference cannot fail a byte comparison of the stream.
function eventFrames(text) {
  return text
    .split("\n")
    .filter((line) => !(line.startsWith(":") && /x-omniroute-|latency_ms=/.test(line)))
    .join("\n");
}

// ---------------------------------------------------------------- non-streaming

test("non-streaming: lowercase bash is restored to the declared Bash when the flag is on", async () => {
  const { text, upstreamCalls } = await invoke({
    stream: false,
    tools: declaredTools("Bash", "Read"),
    upstreamToolName: "bash",
    flag: ON,
  });
  assert.equal(upstreamCalls.length, 1);
  assert.deepEqual(jsonToolNames(text), ["Bash"]);

  // Nothing but the name changes: id, input, caller, stop_reason and text are untouched.
  const payload = JSON.parse(text);
  const block = payload.content.find((b) => b.type === "tool_use");
  assert.equal(block.id, "toolu_01Abc");
  assert.deepEqual(block.input, TOOL_INPUT);
  assert.deepEqual(block.caller, { type: "direct" });
  assert.equal(payload.stop_reason, "tool_use");
  assert.equal(payload.content[0].text, "Running it.");
});

test("non-streaming: the stored call log carries the name the client received", async () => {
  const { text } = await invoke({
    stream: false,
    tools: declaredTools("Bash"),
    upstreamToolName: "bash",
    flag: ON,
  });
  const rows = await getCallLogs({ limit: 5 });
  assert.ok(rows.length > 0, "a call log row exists");
  const stored = await getCallLogById(rows[0].id);
  const storedNames = (stored.responseBody?.content ?? [])
    .filter((b) => b.type === "tool_use")
    .map((b) => b.name);
  assert.deepEqual(storedNames, jsonToolNames(text));
  assert.deepEqual(storedNames, ["Bash"]);
});

test("non-streaming, flag off: the stored call log body is the body delivered to the client", async () => {
  // Establishes raw == delivered for the non-streaming claude->claude path: with nothing
  // rewriting names, the lowercase name in the stored log is the lowercase name the client got.
  const { text } = await invoke({
    stream: false,
    tools: declaredTools("Bash"),
    upstreamToolName: "bash",
    flag: undefined,
  });
  const rows = await getCallLogs({ limit: 5 });
  const stored = await getCallLogById(rows[0].id);
  const storedNames = (stored.responseBody?.content ?? [])
    .filter((b) => b.type === "tool_use")
    .map((b) => b.name);
  assert.deepEqual(jsonToolNames(text), ["bash"]);
  assert.deepEqual(storedNames, ["bash"]);
});

test("non-streaming: correct-case Bash is left alone", async () => {
  const { text } = await invoke({
    stream: false,
    tools: declaredTools("Bash"),
    upstreamToolName: "Bash",
    flag: ON,
  });
  assert.deepEqual(jsonToolNames(text), ["Bash"]);
});

test("non-streaming: two declared tools differing only by case is ambiguous and untouched", async () => {
  const { text } = await invoke({
    stream: false,
    tools: declaredTools("Bash", "bASH"),
    upstreamToolName: "bash",
    flag: ON,
  });
  assert.deepEqual(jsonToolNames(text), ["bash"]);
});

test("non-streaming: an exact match is kept even when a case variant is also declared", async () => {
  const { text } = await invoke({
    stream: false,
    tools: declaredTools("Bash", "bash"),
    upstreamToolName: "bash",
    flag: ON,
  });
  assert.deepEqual(jsonToolNames(text), ["bash"]);
});

test("non-streaming: an undeclared name is left alone", async () => {
  const { text } = await invoke({
    stream: false,
    tools: declaredTools("Read", "Write"),
    upstreamToolName: "bash",
    flag: ON,
  });
  assert.deepEqual(jsonToolNames(text), ["bash"]);
});

test("non-streaming: a name that differs by more than case is left alone", async () => {
  const { text } = await invoke({
    stream: false,
    tools: declaredTools("Bash"),
    upstreamToolName: "bash_tool",
    flag: ON,
  });
  assert.deepEqual(jsonToolNames(text), ["bash_tool"]);
});

test("non-streaming: flag off keeps the upstream lowercase name (byte-identical)", async () => {
  const off = await invoke({
    stream: false,
    tools: declaredTools("Bash"),
    upstreamToolName: "bash",
    flag: undefined,
  });
  assert.deepEqual(jsonToolNames(off.text), ["bash"]);

  const zero = await invoke({
    stream: false,
    tools: declaredTools("Bash"),
    upstreamToolName: "bash",
    flag: "0",
  });
  assert.deepEqual(jsonToolNames(zero.text), ["bash"]);
});

// ------------------------------------------------------------------- streaming

test("streaming: lowercase bash in content_block_start is restored when the flag is on", async () => {
  const { text } = await invoke({
    stream: true,
    tools: declaredTools("Bash", "Read"),
    upstreamToolName: "bash",
    flag: ON,
  });
  const starts = sseToolStarts(text);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].name, "Bash");
  assert.equal(starts[0].id, "toolu_01Abc");
  assert.deepEqual(starts[0].caller, { type: "direct" });
  assert.deepEqual(starts[0].input, {});

  // The rest of the stream is untouched: the input_json_delta and the stop reason still arrive.
  assert.ok(text.includes("event: content_block_start\ndata: "), "event prefix lines survive");
  assert.ok(text.includes("input_json_delta"));
  assert.ok(text.includes(JSON.stringify(TOOL_INPUT).replace(/"/g, '\\"')));
  assert.ok(text.includes('"stop_reason":"tool_use"'));
  assert.ok(text.includes("event: message_stop"));
});

test("streaming: correct-case Bash is forwarded byte-for-byte", async () => {
  const on = await invoke({
    stream: true,
    tools: declaredTools("Bash"),
    upstreamToolName: "Bash",
    flag: ON,
  });
  const off = await invoke({
    stream: true,
    tools: declaredTools("Bash"),
    upstreamToolName: "Bash",
    flag: undefined,
  });
  assert.equal(eventFrames(on.text), eventFrames(off.text));
  assert.equal(sseToolStarts(on.text)[0].name, "Bash");
});

test("streaming: ambiguous declared names are untouched", async () => {
  const { text } = await invoke({
    stream: true,
    tools: declaredTools("Bash", "bASH"),
    upstreamToolName: "bash",
    flag: ON,
  });
  assert.equal(sseToolStarts(text)[0].name, "bash");
});

test("streaming: an undeclared name is untouched", async () => {
  const { text } = await invoke({
    stream: true,
    tools: declaredTools("Read"),
    upstreamToolName: "bash",
    flag: ON,
  });
  assert.equal(sseToolStarts(text)[0].name, "bash");
});

test("streaming: flag off forwards the upstream lowercase name unchanged", async () => {
  const off = await invoke({
    stream: true,
    tools: declaredTools("Bash"),
    upstreamToolName: "bash",
    flag: undefined,
  });
  assert.equal(sseToolStarts(off.text)[0].name, "bash");

  // Off is the same bytes as an upstream that was never touched: compare with a stream whose
  // declared tool already matches, which no restoration step can alter.
  const reference = await invoke({
    stream: true,
    tools: declaredTools("bash"),
    upstreamToolName: "bash",
    flag: ON,
  });
  assert.equal(eventFrames(off.text), eventFrames(reference.text));
});

// ------------------------------------------------------------ chunk-split streams

function splitStreamResponse(fullText, cuts) {
  const bytes = new TextEncoder().encode(fullText);
  const pieces = [];
  let prev = 0;
  for (const cut of [...cuts, bytes.length]) {
    pieces.push(bytes.slice(prev, cut));
    prev = cut;
  }
  const body = new ReadableStream({
    async start(controller) {
      for (const piece of pieces) {
        controller.enqueue(piece);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

test("streaming: a chunk boundary inside the tool_use name still restores it", async () => {
  const full = await claudeSseToolUse("bash").text();
  const idx = full.indexOf('"name":"bash"');
  for (const offset of [3, 8, 10, 11, 13]) {
    const { text } = await invoke({
      stream: true,
      tools: declaredTools("Bash"),
      flag: ON,
      makeResponse: () => splitStreamResponse(full, [idx + offset]),
    });
    assert.equal(sseToolStarts(text)[0].name, "Bash", `cut at +${offset}`);
  }
});

test("streaming: the whole stream cut every 7 bytes still restores it", async () => {
  const full = await claudeSseToolUse("bash").text();
  const cuts = [];
  for (let i = 5; i < full.length; i += 7) cuts.push(i);
  const { text } = await invoke({
    stream: true,
    tools: declaredTools("Bash"),
    flag: ON,
    makeResponse: () => splitStreamResponse(full, cuts),
  });
  assert.equal(sseToolStarts(text)[0].name, "Bash");
});

test("streaming: thinking block and three tool_use blocks are each restored", async () => {
  const start = (index, id, name) =>
    sse("content_block_start", {
      type: "content_block_start",
      index,
      content_block: { type: "tool_use", id, name, input: {} },
    }) + sse("content_block_stop", { type: "content_block_stop", index });
  const full =
    sse("message_start", {
      type: "message_start",
      message: { id: "m", type: "message", role: "assistant", model: "x", content: [] },
    }) +
    sse("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    }) +
    sse("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "hmm" },
    }) +
    sse("content_block_stop", { type: "content_block_stop", index: 0 }) +
    start(1, "t1", "bash") +
    start(2, "t2", "read") +
    start(3, "t3", "mcp__one_brain__brain_search") +
    sse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "tool_use" },
      usage: { output_tokens: 3 },
    }) +
    sse("message_stop", { type: "message_stop" });
  const { text } = await invoke({
    stream: true,
    tools: declaredTools("Bash", "Read", "mcp__One_Brain__brain_search"),
    flag: ON,
    makeResponse: () => splitStreamResponse(full, [40, 333, 777]),
  });
  assert.deepEqual(
    sseToolStarts(text).map((b) => b.name),
    ["Bash", "Read", "mcp__One_Brain__brain_search"]
  );
  assert.ok(text.includes('"thinking":"hmm"'));
});

// ------------------------------------------------------- restore observability

function captureLog() {
  const lines = [];
  return {
    lines,
    log: {
      debug() {},
      info: (tag, message) => lines.push({ tag, message: String(message) }),
      warn() {},
      error() {},
    },
  };
}

const restoreLines = (lines) => lines.filter((line) => line.tag === "TOOLNAME_RESTORE");

test("log: a non-streaming restore emits one TOOLNAME_RESTORE line with raw and restored name", async () => {
  const { lines, log } = captureLog();
  await invoke({
    stream: false,
    tools: declaredTools("Bash"),
    upstreamToolName: "bash",
    flag: ON,
    log,
  });
  const found = restoreLines(lines);
  assert.equal(found.length, 1);
  assert.match(found[0].message, /provider=claude model=claude-opus-5 /);
  assert.match(found[0].message, /from="bash" to="Bash" count=1$/);
  // No request or response content in the line.
  assert.equal(found[0].message.includes("list files"), false);
  assert.equal(found[0].message.includes("Running it"), false);
});

test("log: a streaming restore emits one TOOLNAME_RESTORE line", async () => {
  const { lines, log } = captureLog();
  await invoke({
    stream: true,
    tools: declaredTools("Bash"),
    upstreamToolName: "bash",
    flag: ON,
    log,
  });
  const found = restoreLines(lines);
  assert.equal(found.length, 1);
  assert.match(found[0].message, /from="bash" to="Bash" count=1$/);
});

test("log: no line when nothing is renamed or the flag is off", async () => {
  const cases = [
    { upstreamToolName: "Bash", tools: declaredTools("Bash"), flag: ON }, // correct case
    { upstreamToolName: "bash", tools: declaredTools("Read"), flag: ON }, // undeclared
    { upstreamToolName: "bash", tools: declaredTools("Bash", "bASH"), flag: ON }, // ambiguous
    { upstreamToolName: "bash", tools: declaredTools("Bash"), flag: undefined }, // flag off
    { upstreamToolName: "bash", tools: declaredTools("Bash"), flag: "0" }, // flag off
  ];
  for (const stream of [false, true]) {
    for (const testCase of cases) {
      const { lines, log } = captureLog();
      await invoke({ stream, log, ...testCase });
      assert.equal(restoreLines(lines).length, 0, JSON.stringify({ stream, ...testCase }));
    }
  }
});

test("log: an observer that throws cannot break the restore (helper)", () => {
  const declared = collectDeclaredClaudeToolNames({ tools: declaredTools("Bash") });
  const calls = [];
  const map = restoreDeclaredToolNameCase(null, declared, { [FLAG]: "1" }, (raw, restored) => {
    calls.push([raw, restored]);
    throw new Error("observer failure");
  });
  assert.equal(map.get("bash"), "Bash");
  assert.deepEqual(calls, [["bash", "Bash"]]);
  // Not called for non-renames.
  assert.equal(map.get("Bash"), undefined);
  assert.equal(map.get("other"), undefined);
  assert.equal(calls.length, 1);
});

// ------------------------------------------------------------------ helper units

test("helper: flag parsing follows the ROUTING_* convention", () => {
  for (const on of ["1", "true", "TRUE", "on", "yes", " 1 "]) {
    assert.equal(isClaudePassthroughToolNameRestoreEnabled({ [FLAG]: on }), true, on);
  }
  for (const off of [undefined, "", "0", "false", "off", "no", "2"]) {
    assert.equal(isClaudePassthroughToolNameRestoreEnabled({ [FLAG]: off }), false, String(off));
  }
});

test("helper: flag off returns the very same map instance; no declared tools returns it too", () => {
  const base = buildClaudePassthroughToolNameMap({ tools: declaredTools("Bash") });
  const declared = collectDeclaredClaudeToolNames({ tools: declaredTools("Bash") });
  assert.equal(restoreDeclaredToolNameCase(base, declared, { [FLAG]: undefined }), base);
  assert.equal(restoreDeclaredToolNameCase(base, null, { [FLAG]: "1" }), base);
  assert.equal(restoreDeclaredToolNameCase(null, null, { [FLAG]: "1" }), null);
});

test("helper: prefixed-name restoration still wins and survives the case wrapper", () => {
  const body = { tools: declaredTools("Bash") };
  const base = mergeResponseToolNameMap(buildClaudePassthroughToolNameMap(body), {
    _toolNameMap: new Map([["proxy_Read", "Read"]]),
  });
  const wrapped = restoreDeclaredToolNameCase(base, collectDeclaredClaudeToolNames(body), {
    [FLAG]: "1",
  });
  assert.equal(wrapped.get("proxy_Bash"), "Bash");
  assert.equal(wrapped.get("proxy_Read"), "Read");
  assert.equal(wrapped.get("bash"), "Bash");
  assert.equal(wrapped.get("Bash"), undefined);
  assert.equal(wrapped.get("unknown"), undefined);
});
