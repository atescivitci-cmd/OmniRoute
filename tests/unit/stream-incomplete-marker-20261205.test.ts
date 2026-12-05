/**
 * USAGE_STREAM_INCOMPLETE_V1 (writer, observation only) and ROUTING_STREAM_CUT_AS_FAILURE (reader).
 *
 * Live finding 2026-12-05: a stream that ends cleanly after real model content but without the
 * provider's terminal marker is recorded as a 200 success (stream.ts flush paths). The writer flag
 * labels such a row error_code = "stream_incomplete" (status 200 and success 1 stay). The reader
 * flag then reads the label as a failure. Both default OFF.
 *
 * Layers tested, so a helper test alone is not taken for production wiring:
 *   1. the REAL stream transforms (passthrough and translate), five scenarios plus the formats;
 *   2. recordStreamingUsageStats -> the usage_history row;
 *   3. the real route handler -> handleChat -> chatCore -> openai executor -> a local HTTP server;
 *   4. the three readers against real rows.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import test from "node:test";
import assert from "node:assert/strict";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "stream-incomplete-marker-"));
process.env.DATA_DIR = dataDir;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.APP_LOG_TO_FILE = "false";

const core = await import("../../src/lib/db/core.ts");
const usageHistory = await import("../../src/lib/usage/usageHistory.ts");
const { createPassthroughStreamWithLogger, createSSETransformStreamWithLogger } =
  await import("../../open-sse/utils/stream.ts");
const marker = await import("../../open-sse/utils/streamIncompleteMarker.ts");
const { recordStreamingUsageStats } =
  await import("../../open-sse/handlers/chatCore/streamingUsageStats.ts");
const { POST: postChatCompletion } = await import("../../src/app/api/v1/chat/completions/route.ts");
const { createProviderConnection, deleteProviderConnection } =
  await import("../../src/lib/db/providers.ts");
const { resetAllCircuitBreakers } = await import("../../src/shared/utils/circuitBreaker.ts");
const { clearAllModelLockouts } = await import("../../open-sse/services/accountFallback.ts");
const failureEvidence = await import("../../open-sse/services/autoCombo/failureEvidence.ts");
const helpers = await import("../../src/lib/usage/usageHistory/helpers.ts");

const WRITER_FLAG = "USAGE_STREAM_INCOMPLETE_V1";
const READER_FLAG = "ROUTING_STREAM_CUT_AS_FAILURE";

function setEnv(name: string, value: string | null) {
  if (value === null) delete process.env[name];
  else process.env[name] = value;
}

test.beforeEach(() => {
  setEnv(WRITER_FLAG, null);
  setEnv(READER_FLAG, null);
});

test.after(() => {
  setEnv(WRITER_FLAG, null);
  setEnv(READER_FLAG, null);
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// ── 1. flag helpers ──────────────────────────────────────────────────────────────────────────

test("both flags default OFF and turn on only for 1/true/yes/on", () => {
  for (const [fn, name] of [
    [marker.isStreamIncompleteMarkerEnabled, WRITER_FLAG],
    [helpers.isStreamCutAsFailureEnabled, READER_FLAG],
  ] as const) {
    assert.equal(fn({}), false, `${name} unset`);
    for (const on of ["1", "true", "TRUE", "yes", "on", " On "]) {
      assert.equal(fn({ [name]: on } as NodeJS.ProcessEnv), true, `${name}=${on}`);
    }
    for (const off of ["", "0", "false", "no", "off", "2", "enabled"]) {
      assert.equal(fn({ [name]: off } as NodeJS.ProcessEnv), false, `${name}=${off}`);
    }
  }
});

test("the writer and reader share one code string", () => {
  assert.equal(marker.STREAM_INCOMPLETE_CODE, "stream_incomplete");
  assert.equal(helpers.STREAM_INCOMPLETE_CODE, marker.STREAM_INCOMPLETE_CODE);
});

// ── 2. the real stream transforms ────────────────────────────────────────────────────────────

const sse = (event: unknown, name?: string) =>
  `${name ? `event: ${name}\n` : ""}data: ${JSON.stringify(event)}\n\n`;

const oai = (delta: Record<string, unknown>, finish: string | null = null) =>
  sse({
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  });

const claudeStart = sse(
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "m",
      content: [],
      usage: { input_tokens: 5, output_tokens: 0 },
    },
  },
  "message_start"
);
const claudeBlockStart = sse(
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  "content_block_start"
);
const claudeText = (text: string) =>
  sse(
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    "content_block_delta"
  );
const claudeBlockStop = sse({ type: "content_block_stop", index: 0 }, "content_block_stop");
const claudeMsgDelta = sse(
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 3 },
  },
  "message_delta"
);
const claudeStop = sse({ type: "message_stop" }, "message_stop");

type Captured = {
  bytes: string;
  completes: Array<Record<string, unknown>>;
  failures: Array<Record<string, unknown>>;
};

type Drive = {
  mode: "passthrough" | "translate";
  /** translate: provider format -> client format. passthrough: the client format. */
  target?: string;
  source?: string;
  clientFormat?: string | null;
  chunks: string[];
  /** Abort the writable after the chunks instead of closing it cleanly. */
  abort?: boolean;
};

async function drive(spec: Drive, writerFlag: "on" | "off"): Promise<Captured> {
  setEnv(WRITER_FLAG, writerFlag === "on" ? "1" : null);
  const completes: Array<Record<string, unknown>> = [];
  const failures: Array<Record<string, unknown>> = [];
  const onComplete = (payload: unknown) => completes.push(payload as Record<string, unknown>);
  const onFailure = (payload: unknown) => {
    failures.push(payload as Record<string, unknown>);
  };
  const body = { model: "m", stream: true, messages: [{ role: "user", content: "hi" }] };
  const transform =
    spec.mode === "passthrough"
      ? createPassthroughStreamWithLogger(
          "test-provider",
          null,
          null,
          "m",
          "conn-1",
          body,
          onComplete,
          null,
          onFailure,
          spec.clientFormat ?? null
        )
      : createSSETransformStreamWithLogger(
          spec.target as string,
          spec.source as string,
          "test-provider",
          null,
          null,
          "m",
          "conn-1",
          body,
          onComplete,
          null,
          onFailure
        );
  const writer = transform.writable.getWriter();
  const reader = transform.readable.getReader();
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const out: string[] = [];
  const readAll = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        out.push(dec.decode(value));
      }
    } catch {
      // an aborted stream rejects the reader
    }
  })();
  const writeAll = (async () => {
    try {
      for (const chunk of spec.chunks) await writer.write(enc.encode(chunk));
      if (spec.abort) await writer.abort(new Error("socket hang up"));
      else await writer.close();
    } catch {
      // an aborted pipe rejects the writer
    }
  })();
  await Promise.all([writeAll, readAll]);
  return { bytes: out.join(""), completes, failures };
}

/**
 * The completion id is random per stream and the latency comment is a wall-clock reading; neither
 * is a function of the flag. Everything else must match byte for byte.
 */
function normBytes(text: string): string {
  return text
    .replace(/chatcmpl-[A-Za-z0-9_]+/g, "chatcmpl-X")
    .replace(/msg_\d+/g, "msg_N")
    .replace(/"created":\d+/g, '"created":0')
    .replace(/latency_ms=\d+/g, "latency_ms=N")
    .replace(/latency-ms=\d+/g, "latency-ms=N");
}

/** Run with the flag off and on: the client bytes and the recorded body must not differ. */
async function bothFlags(spec: Drive) {
  const off = await drive(spec, "off");
  const on = await drive(spec, "on");
  assert.equal(
    normBytes(on.bytes),
    normBytes(off.bytes),
    "client-visible bytes are identical with the flag on or off"
  );
  assert.equal(on.completes.length, off.completes.length);
  for (let i = 0; i < off.completes.length; i += 1) {
    assert.equal(off.completes[i].incomplete, undefined, "flag off never sets incomplete");
    assert.equal(
      Object.prototype.hasOwnProperty.call(off.completes[i], "incomplete"),
      false,
      "flag off: the payload has no incomplete key at all"
    );
    assert.deepEqual(on.completes[i].responseBody, off.completes[i].responseBody);
    assert.equal(on.completes[i].status, off.completes[i].status);
    assert.equal(on.completes[i].errorCode, off.completes[i].errorCode);
  }
  return { off, on };
}

const OPENAI_COMPLETE = [
  oai({ role: "assistant", content: "" }),
  oai({ content: "hello" }),
  oai({}, "stop"),
  "data: [DONE]\n\n",
];

test("OpenAI passthrough, complete stream: no marker", async () => {
  const { on } = await bothFlags({ mode: "passthrough", chunks: OPENAI_COMPLETE });
  assert.equal(on.completes.length, 1);
  assert.equal(on.completes[0].status, 200);
  assert.equal(on.completes[0].incomplete, undefined);
});

test("OpenAI passthrough, clean EOF after content (no finish_reason, no [DONE]): marker true", async () => {
  const { on, off } = await bothFlags({
    mode: "passthrough",
    chunks: [oai({ role: "assistant", content: "" }), oai({ content: "hello" })],
  });
  assert.equal(on.completes.length, 1);
  assert.equal(on.completes[0].status, 200, "the written status is unchanged");
  assert.equal(on.completes[0].incomplete, true);
  assert.equal(off.completes[0].status, 200);
  // The client still gets the synthesized stop and [DONE] (byte identity above proves both sides).
  assert.match(on.bytes, /finish_reason":"stop"/);
});

test("OpenAI passthrough: [DONE] without finish_reason counts as the provider ending explicitly", async () => {
  const { on } = await bothFlags({
    mode: "passthrough",
    chunks: [oai({ content: "hello" }), "data: [DONE]\n\n"],
  });
  assert.equal(on.completes[0].incomplete, undefined);
});

test("OpenAI passthrough: role-only delta and empty content are not content", async () => {
  const { on } = await bothFlags({
    mode: "passthrough",
    chunks: [oai({ role: "assistant", content: "" }), oai({ content: "" })],
  });
  assert.equal(on.completes[0].incomplete, undefined, "no real content, nothing to call a cut");
});

test("OpenAI passthrough: a tool-call delta is content", async () => {
  const { on } = await bothFlags({
    mode: "passthrough",
    chunks: [
      oai({
        tool_calls: [
          { index: 0, id: "t1", type: "function", function: { name: "f", arguments: "{" } },
        ],
      }),
    ],
  });
  assert.equal(on.completes[0].incomplete, true);
});

test("Claude passthrough, complete stream: no marker", async () => {
  const { on } = await bothFlags({
    mode: "passthrough",
    clientFormat: "claude",
    chunks: [
      claudeStart,
      claudeBlockStart,
      claudeText("hello"),
      claudeBlockStop,
      claudeMsgDelta,
      claudeStop,
    ],
  });
  assert.equal(on.completes[0].status, 200);
  assert.equal(on.completes[0].incomplete, undefined);
});

test("Claude passthrough, clean EOF after content (no message_stop): marker true", async () => {
  const { on } = await bothFlags({
    mode: "passthrough",
    clientFormat: "claude",
    chunks: [claudeStart, claudeBlockStart, claudeText("hello")],
  });
  assert.equal(on.completes.length, 1);
  assert.equal(on.completes[0].status, 200);
  assert.equal(on.completes[0].incomplete, true);
});

test("Claude passthrough: message_start and an empty text block are not content", async () => {
  const { on } = await bothFlags({
    mode: "passthrough",
    clientFormat: "claude",
    chunks: [claudeStart, claudeBlockStart],
  });
  // Whatever the existing empty-stream handling does, nothing here may be labelled.
  for (const done of on.completes) assert.equal(done.incomplete, undefined);
});

test("Claude passthrough: an in-band error event after content is an explicit end, not marked", async () => {
  const { on } = await bothFlags({
    mode: "passthrough",
    clientFormat: "claude",
    chunks: [
      claudeStart,
      claudeBlockStart,
      claudeText("hello"),
      sse({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "error"),
    ],
  });
  for (const done of on.completes) assert.equal(done.incomplete, undefined);
});

test("translate claude -> openai: complete is unmarked, clean EOF after content is marked", async () => {
  const complete = await bothFlags({
    mode: "translate",
    target: "claude",
    source: "openai",
    chunks: [
      claudeStart,
      claudeBlockStart,
      claudeText("hello"),
      claudeBlockStop,
      claudeMsgDelta,
      claudeStop,
    ],
  });
  assert.equal(complete.on.completes.length, 1);
  assert.equal(complete.on.completes[0].incomplete, undefined);

  const cut = await bothFlags({
    mode: "translate",
    target: "claude",
    source: "openai",
    chunks: [claudeStart, claudeBlockStart, claudeText("hello")],
  });
  assert.equal(cut.on.completes.length, 1);
  assert.equal(cut.on.completes[0].status, 200);
  assert.equal(cut.on.completes[0].incomplete, true);
});

test("translate openai -> claude client (Claude Code path): cut is marked, complete is not", async () => {
  const complete = await bothFlags({
    mode: "translate",
    target: "openai",
    source: "claude",
    chunks: OPENAI_COMPLETE,
  });
  assert.equal(complete.on.completes[0].incomplete, undefined);
  const cut = await bothFlags({
    mode: "translate",
    target: "openai",
    source: "claude",
    chunks: [oai({ role: "assistant", content: "" }), oai({ content: "hello" })],
  });
  assert.equal(cut.on.completes.length, 1);
  assert.equal(cut.on.completes[0].incomplete, true);
});

const resp = (type: string, extra: Record<string, unknown> = {}) => sse({ type, ...extra }, type);

test("Responses (translate to openai): completed is unmarked, deltas then EOF are marked", async () => {
  const head = [
    resp("response.created", { response: { id: "r1", status: "in_progress", output: [] } }),
    resp("response.output_item.added", {
      output_index: 0,
      item: { id: "i1", type: "message", role: "assistant", content: [] },
    }),
    resp("response.content_part.added", {
      item_id: "i1",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "" },
    }),
  ];
  const delta = resp("response.output_text.delta", {
    item_id: "i1",
    output_index: 0,
    content_index: 0,
    delta: "hello",
  });
  const completed = resp("response.completed", {
    response: {
      id: "r1",
      status: "completed",
      output: [],
      usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
    },
  });
  const ok = await bothFlags({
    mode: "translate",
    target: "openai-responses",
    source: "openai",
    chunks: [...head, delta, completed],
  });
  assert.equal(ok.on.completes[0].incomplete, undefined);
  const noContent = await bothFlags({
    mode: "translate",
    target: "openai-responses",
    source: "openai",
    chunks: head,
  });
  for (const done of noContent.on.completes) assert.equal(done.incomplete, undefined);
  const cut = await bothFlags({
    mode: "translate",
    target: "openai-responses",
    source: "openai",
    chunks: [...head, delta],
  });
  assert.equal(cut.on.completes[0].incomplete, true);
});

test("Responses passthrough: deltas then EOF are marked, response.completed is not", async () => {
  const delta = resp("response.output_text.delta", {
    item_id: "i1",
    output_index: 0,
    content_index: 0,
    delta: "hello",
  });
  const completed = resp("response.completed", {
    response: {
      id: "r1",
      status: "completed",
      output: [],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  const cut = await bothFlags({
    mode: "passthrough",
    clientFormat: "openai-responses",
    chunks: [delta],
  });
  assert.equal(cut.on.completes[0].incomplete, true);
  const ok = await bothFlags({
    mode: "passthrough",
    clientFormat: "openai-responses",
    chunks: [delta, completed],
  });
  assert.equal(ok.on.completes[0].incomplete, undefined);
});

test("Gemini (translate to openai): a candidate finishReason is the terminal marker", async () => {
  const part = (text: string, finishReason?: string) =>
    sse({
      candidates: [
        {
          content: { role: "model", parts: [{ text }] },
          ...(finishReason ? { finishReason } : {}),
        },
      ],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
    });
  const ok = await bothFlags({
    mode: "translate",
    target: "gemini",
    source: "openai",
    chunks: [part("hel"), part("lo", "STOP")],
  });
  assert.equal(ok.on.completes[0].incomplete, undefined);
  const cut = await bothFlags({
    mode: "translate",
    target: "gemini",
    source: "openai",
    chunks: [part("hel"), part("lo")],
  });
  assert.equal(cut.on.completes[0].incomplete, true);
});

test("a socket error mid-stream keeps the existing path: no 200 completion, never marked", async () => {
  for (const spec of [
    { mode: "passthrough" as const, chunks: [oai({ content: "hello" })], abort: true },
    {
      mode: "translate" as const,
      target: "claude",
      source: "openai",
      chunks: [claudeStart, claudeBlockStart, claudeText("hello")],
      abort: true,
    },
  ]) {
    const off = await drive(spec, "off");
    const on = await drive(spec, "on");
    assert.equal(normBytes(on.bytes), normBytes(off.bytes));
    assert.deepEqual(
      on.completes.map((c) => [c.status, c.incomplete]),
      off.completes.map((c) => [c.status, c.incomplete])
    );
    for (const done of on.completes) {
      assert.notEqual(done.incomplete, true, "an errored stream is not a clean cut");
    }
  }
});

test("tracker unit: content and terminal detection per shape; envelope events are not content", () => {
  const t = () => marker.createStreamCompletionTracker();
  const feed = (...events: unknown[]) => {
    const tracker = t();
    for (const event of events) tracker.observe(event);
    return tracker.snapshot();
  };
  assert.deepEqual(feed({ type: "message_start", message: {} }), {
    sawContent: false,
    sawTerminal: false,
  });
  assert.equal(
    feed({ type: "content_block_start", content_block: { type: "text", text: "" } }).sawContent,
    false
  );
  assert.equal(
    feed({ type: "content_block_start", content_block: { type: "tool_use", name: "f" } })
      .sawContent,
    true
  );
  assert.equal(
    feed({ type: "response.output_item.added", item: { type: "message" } }).sawContent,
    false
  );
  assert.equal(
    feed({ type: "response.output_item.added", item: { type: "function_call" } }).sawContent,
    true
  );
  assert.equal(feed({ choices: [{ delta: { role: "assistant" } }] }).sawContent, false);
  assert.equal(feed({ choices: [{ delta: { content: "x" } }] }).sawContent, true);
  for (const terminal of [
    { type: "message_stop" },
    { type: "error", error: {} },
    { type: "response.completed" },
    { type: "response.incomplete" },
    { type: "response.done" },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
    { candidates: [{ finishReason: "STOP" }] },
    { response: { candidates: [{ finishReason: "STOP" }] } },
    { done: true },
    { error: { message: "x" } },
  ]) {
    assert.equal(feed(terminal).sawTerminal, true, JSON.stringify(terminal));
  }
  assert.equal(feed({ choices: [{ delta: {}, finish_reason: null }] }).sawTerminal, false);
  // observe never throws on junk
  const junk = t();
  for (const value of [null, undefined, 5, "x", [], { choices: "no" }]) junk.observe(value);
  assert.equal(junk.isIncomplete(), false);
});

// ── 3. recordStreamingUsageStats -> usage_history ───────────────────────────────────────────

function resetDb() {
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  usageHistory.clearPendingRequests();
}

type UsageRow = {
  provider: string;
  model: string;
  status: string;
  success: number;
  error_code: string | null;
  latency_ms: number | null;
  ttft_ms: number | null;
  tokens_output: number | null;
};

function usageRowsSync(): UsageRow[] {
  return core
    .getDbInstance()
    .prepare(
      "SELECT provider, model, status, success, error_code, latency_ms, ttft_ms, tokens_output FROM usage_history ORDER BY id"
    )
    .all() as UsageRow[];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function record(streamStatus: number, extra: Record<string, unknown> = {}) {
  recordStreamingUsageStats({ prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }, {
    provider: "p",
    model: "m",
    streamStatus,
    startTime: Date.now() - 1000,
    ttft: 10,
    streamErrorCode: null,
    connectionId: "c",
    apiKeyInfo: null,
    effectiveServiceTier: "standard",
    isCombo: false,
    comboStrategy: null,
    ...extra,
  } as never);
}

test("recordStreamingUsageStats: the label is written only with the flag on, incomplete true, status 200", async () => {
  resetDb();
  const spaced = async (status: number, extra: Record<string, unknown>) => {
    record(status, extra);
    await sleep(150); // saveRequestUsage is fire and forget; keep the writes ordered
  };
  await spaced(200, { streamIncomplete: true }); // flag off
  setEnv(WRITER_FLAG, "1");
  await spaced(200, { streamIncomplete: true }); // labelled
  await spaced(200, { streamIncomplete: false }); // complete
  await spaced(200, {}); // unknown
  await spaced(502, { streamIncomplete: true, streamErrorCode: "stream_terminated" }); // error path
  await sleep(300);
  const rows = usageRowsSync();
  assert.equal(rows.length, 5);
  assert.deepEqual(
    rows.map((r) => [r.status, r.success, r.error_code]),
    [
      ["200", 1, null],
      ["200", 1, "stream_incomplete"],
      ["200", 1, null],
      ["200", 1, null],
      ["502", 0, "stream_terminated"],
    ]
  );
});

// ── 4. production wiring: real route -> chatCore -> executor -> a local HTTP server ─────────

type Behaviour = "complete" | "cut-after-content" | "destroy-after-content";

function startServer(behaviour: () => Behaviour) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(oai({ role: "assistant", content: "" }));
      res.write(oai({ content: "hello from the upstream" }));
      const mode = behaviour();
      if (mode === "complete") {
        res.write(oai({}, "stop"));
        res.write(
          `data: ${JSON.stringify({
            id: "c1",
            object: "chat.completion.chunk",
            created: 1,
            model: "m",
            choices: [],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          })}\n\n`
        );
        res.end("data: [DONE]\n\n");
      } else if (mode === "cut-after-content") {
        setTimeout(() => res.end(), 50); // clean close, nothing after the content
      } else {
        setTimeout(() => res.destroy(), 50); // socket dies mid-stream
      }
    });
  });
  return server;
}

async function viaRoute(behaviour: Behaviour, writerFlag: "on" | "off") {
  resetAllCircuitBreakers();
  clearAllModelLockouts();
  resetDb();
  setEnv(WRITER_FLAG, writerFlag === "on" ? "1" : null);
  const server = startServer(() => behaviour);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const connection = await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: `marker-${stamp}`,
    apiKey: `sk-marker-${stamp}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData: { baseUrl: `http://127.0.0.1:${port}/v1` },
  });
  try {
    const response = await postChatCompletion(
      new Request("http://localhost/api/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-4.1",
          stream: true,
          max_tokens: 16,
          messages: [{ role: "user", content: `marker probe ${stamp}` }],
        }),
      })
    );
    let text = "";
    try {
      text = await response.text();
    } catch {
      /* a destroyed upstream errors the client body */
    }
    await sleep(900); // usage writes are not awaited
    const rows = core
      .getDbInstance()
      .prepare(
        "SELECT status, success, error_code FROM usage_history WHERE connection_id = ? ORDER BY id"
      )
      .all(String(connection.id)) as Array<{
      status: string;
      success: number;
      error_code: string | null;
    }>;
    return { status: response.status, text, rows };
  } finally {
    await deleteProviderConnection(String(connection.id));
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve(null)));
  }
}

test("route wiring: complete stream, flag on: success row, no label", async () => {
  const { status, rows } = await viaRoute("complete", "on");
  assert.equal(status, 200);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.deepEqual([rows[0].status, rows[0].success, rows[0].error_code], ["200", 1, null]);
});

test("route wiring: clean cut after content, flag on: status 200 success 1, error_code stream_incomplete", async () => {
  const { status, rows } = await viaRoute("cut-after-content", "on");
  assert.equal(status, 200);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.deepEqual(
    [rows[0].status, rows[0].success, rows[0].error_code],
    ["200", 1, "stream_incomplete"]
  );
});

test("route wiring: clean cut after content, flag off: the row is exactly what it is today", async () => {
  const { rows } = await viaRoute("cut-after-content", "off");
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.deepEqual([rows[0].status, rows[0].success, rows[0].error_code], ["200", 1, null]);
});

test("route wiring: client-visible bytes are identical with the flag on or off", async () => {
  const off = await viaRoute("cut-after-content", "off");
  const on = await viaRoute("cut-after-content", "on");
  const norm = normBytes; // id, created time and the wall-clock latency comment are not flag effects
  assert.equal(norm(on.text), norm(off.text));
  assert.match(on.text, /hello from the upstream/);
});

test("route wiring: a socket error mid-stream keeps its existing recording and is not labelled", async () => {
  const off = await viaRoute("destroy-after-content", "off");
  const on = await viaRoute("destroy-after-content", "on");
  assert.deepEqual(
    on.rows.map((r) => [r.status, r.success, r.error_code]),
    off.rows.map((r) => [r.status, r.success, r.error_code]),
    "the flag changes nothing on the error path"
  );
  for (const row of on.rows) assert.notEqual(row.error_code, "stream_incomplete");
  assert.equal(on.rows.length, 1, JSON.stringify(on.rows));
  assert.deepEqual(
    [on.rows[0].status, on.rows[0].success, on.rows[0].error_code],
    ["502", 0, "stream_terminated"]
  );
});

// ── 5. readers ───────────────────────────────────────────────────────────────────────────────

function insertRow(args: {
  provider: string;
  model: string;
  success: 0 | 1;
  errorCode: string | null;
  latencyMs: number;
  ttftMs?: number;
  tokensOutput?: number;
  tokensInput?: number;
  ageSeconds?: number;
}) {
  const ts = new Date(Date.now() - (args.ageSeconds ?? 60) * 1000).toISOString();
  core
    .getDbInstance()
    .prepare(
      `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, status, success,
         latency_ms, ttft_ms, error_code, timestamp)
       VALUES (@provider, @model, @tin, @tout, @status, @success, @lat, @ttft, @code, @ts)`
    )
    .run({
      provider: args.provider,
      model: args.model,
      tin: args.tokensInput ?? 10,
      tout: args.tokensOutput ?? 20,
      status: args.success ? "200" : "502",
      success: args.success,
      lat: args.latencyMs,
      ttft: args.ttftMs ?? args.latencyMs,
      code: args.errorCode,
      ts,
    });
}

function seedMixed() {
  resetDb();
  // two clean successes, one labelled cut, one real failure
  insertRow({
    provider: "p",
    model: "m",
    success: 1,
    errorCode: null,
    latencyMs: 2000,
    ageSeconds: 10,
  });
  insertRow({
    provider: "p",
    model: "m",
    success: 1,
    errorCode: null,
    latencyMs: 3000,
    ageSeconds: 20,
  });
  insertRow({
    provider: "p",
    model: "m",
    success: 1,
    errorCode: "stream_incomplete",
    latencyMs: 400,
    ageSeconds: 30,
  });
  insertRow({
    provider: "p",
    model: "m",
    success: 0,
    errorCode: "upstream_stalled",
    latencyMs: 9000,
    ageSeconds: 40,
  });
}

async function readAll() {
  return {
    outcome: await usageHistory.getModelOutcomeRows({ windowHours: 1, emptyAnswerAsFailure: true }),
    evidence: await usageHistory.getModelEvidenceRows({
      windowHours: 1,
      emptyAnswerAsFailure: true,
    }),
    latency: await usageHistory.getModelLatencyStats({
      windowHours: 1,
      emptyAnswerAsFailure: true,
    }),
  };
}

test("readers, flag off: output is what it is today (the label changes nothing)", async () => {
  seedMixed();
  const labelled = await readAll();
  // Same rows, but the label replaced by null: with the flag off the two must be identical
  // except for the errorCode text of that one row.
  core
    .getDbInstance()
    .prepare("UPDATE usage_history SET error_code = NULL WHERE error_code = 'stream_incomplete'")
    .run();
  const unlabelled = await readAll();
  const stripCode = (rows: Array<Record<string, unknown>>) =>
    rows.map((r) => ({
      ...r,
      errorCode: r.errorCode === "stream_incomplete" ? null : r.errorCode,
    }));
  assert.deepEqual(stripCode(labelled.outcome), stripCode(unlabelled.outcome));
  assert.deepEqual(stripCode(labelled.evidence), stripCode(unlabelled.evidence));
  assert.deepEqual(labelled.latency, unlabelled.latency);
  const cut = labelled.outcome.find((r) => r.errorCode === "stream_incomplete");
  assert.ok(cut);
  assert.equal(cut.success, true, "flag off: still a success");
  assert.equal(cut.latencyMs, 400);
});

test("readers, no labelled rows: flag on equals flag off (byte for byte)", async () => {
  resetDb();
  insertRow({ provider: "p", model: "m", success: 1, errorCode: null, latencyMs: 2000 });
  insertRow({
    provider: "p",
    model: "m",
    success: 0,
    errorCode: "upstream_stalled",
    latencyMs: 9000,
  });
  insertRow({
    provider: "q",
    model: "n",
    success: 1,
    errorCode: null,
    latencyMs: 1000,
    tokensOutput: 0,
  });
  const off = await readAll();
  setEnv(READER_FLAG, "1");
  const on = await readAll();
  assert.equal(JSON.stringify(on), JSON.stringify(off));
});

test("readers, flag on: the labelled row is a failure with no latency sample; others unchanged", async () => {
  seedMixed();
  const off = await readAll();
  setEnv(READER_FLAG, "1");
  const on = await readAll();

  const cutOutcome = on.outcome.find((r) => r.errorCode === "stream_incomplete");
  assert.ok(cutOutcome);
  assert.equal(cutOutcome.success, false);
  assert.equal(cutOutcome.latencyMs, null);
  const cutEvidence = on.evidence.find((r) => r.errorCode === "stream_incomplete");
  assert.ok(cutEvidence);
  assert.equal(cutEvidence.success, false);
  assert.equal(cutEvidence.latencyMs, null);
  assert.equal(cutEvidence.ttftMs, null);

  // every other row is identical
  const rest = <T extends { errorCode: string | null }>(rows: T[]) =>
    rows.filter((r) => r.errorCode !== "stream_incomplete");
  assert.deepEqual(rest(on.outcome), rest(off.outcome));
  assert.deepEqual(rest(on.evidence), rest(off.evidence));

  const key = "p/m";
  assert.equal(off.latency[key].totalRequests, 4);
  assert.equal(off.latency[key].successfulRequests, 3);
  assert.equal(on.latency[key].totalRequests, 4, "still a request");
  assert.equal(on.latency[key].successfulRequests, 2, "no longer a success");
  assert.ok(
    on.latency[key].avgLatencyMs !== off.latency[key].avgLatencyMs ||
      JSON.stringify(on.latency[key]) !== JSON.stringify(off.latency[key]),
    "the 400 ms cut is out of the latency samples"
  );
});

test("a labelled row feeds the failure evidence as an ordinary failure, not as a stall or empty answer", () => {
  assert.equal(failureEvidence.STALL_FAILURE_CODES.has("stream_incomplete"), false);
  assert.equal(failureEvidence.EMPTY_ANSWER_FAILURE_CODES.has("stream_incomplete"), false);
  const row = {
    provider: "p",
    model: "m",
    success: false,
    errorCode: "stream_incomplete",
    status: "200",
    timestamp: new Date().toISOString(),
  };
  assert.equal(failureEvidence.modelOutcome(row), false, "counts against the model");
  assert.equal(failureEvidence.modelOutcome({ ...row, success: true }), true, "flag off: success");
});

test("a failed row labelled stream_incomplete is not reread; only success rows are cut rows", () => {
  assert.equal(helpers.isStreamCutRow({ success: 1, errorCode: "stream_incomplete" }), true);
  assert.equal(helpers.isStreamCutRow({ success: true, errorCode: "stream_incomplete" }), true);
  assert.equal(helpers.isStreamCutRow({ success: 0, errorCode: "stream_incomplete" }), false);
  assert.equal(helpers.isStreamCutRow({ success: 1, errorCode: null }), false);
  assert.equal(helpers.isStreamCutRow({ success: 1, errorCode: "empty_answer" }), false);
});
