/**
 * USAGE_CONTENT_TIMING_V1 (2026-12-05): first_content_ms, first_text_delta_ms, ended_without_content.
 *
 * ttft_ms equals latency_ms on every stream row, and first_event_ms is the first upstream event (for
 * Claude, message_start). Neither says when output existed. These fields are observation only and
 * none of them is "TTFT".
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-content-timing-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const usageHistory = await import("../../src/lib/usage/usageHistory.ts");
const {
  classifyStreamEvent,
  createStreamContentTimer,
  isContentTimingEnabled,
  tapResponseForContentTiming,
  toUsageContentTimingFields,
} = await import("../../open-sse/handlers/chatCore/streamContentTiming.ts");
const { buildFailureUsageRecord } =
  await import("../../open-sse/handlers/chatCore/failureUsage.ts");
const { recordSafeguardsRelayUsage } =
  await import("../../open-sse/handlers/chatCore/safeguardsRelayUsage.ts");
const { relayClaudeServerSafeguardsResponse } =
  await import("../../open-sse/handlers/chatCore/claudeServerSafeguards.ts");

test.beforeEach(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  usageHistory.clearPendingRequests();
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

function clock(start: number) {
  let t = start;
  return {
    now: () => t,
    set: (value: number) => {
      t = value;
    },
  };
}

const sse = (event: unknown, name?: string) =>
  `${name ? `event: ${name}\n` : ""}data: ${JSON.stringify(event)}\n\n`;

// ── classification ────────────────────────────────────────────────────────────────────────────

test("classify: Claude events", () => {
  assert.equal(classifyStreamEvent({ type: "message_start", message: {} }), "none");
  assert.equal(classifyStreamEvent({ type: "ping" }), "none");
  assert.equal(
    classifyStreamEvent({ type: "content_block_start", content_block: { type: "thinking" } }),
    "content"
  );
  assert.equal(
    classifyStreamEvent({
      type: "content_block_delta",
      delta: { type: "thinking_delta", thinking: "hmm" },
    }),
    "content"
  );
  assert.equal(
    classifyStreamEvent({
      type: "content_block_delta",
      delta: { type: "signature_delta", signature: "abc" },
    }),
    "none"
  );
  assert.equal(
    classifyStreamEvent({
      type: "content_block_delta",
      delta: { type: "input_json_delta", partial_json: "{" },
    }),
    "content"
  );
  assert.equal(
    classifyStreamEvent({ type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } }),
    "text"
  );
  assert.equal(
    classifyStreamEvent({ type: "content_block_delta", delta: { type: "text_delta", text: "" } }),
    "none",
    "an empty text delta is not text"
  );
  assert.equal(classifyStreamEvent({ type: "message_delta", usage: { output_tokens: 5 } }), "none");
});

test("classify: OpenAI chat, Responses and Gemini", () => {
  assert.equal(classifyStreamEvent({ choices: [{ delta: { role: "assistant" } }] }), "none");
  assert.equal(classifyStreamEvent({ choices: [{ delta: { content: "" } }] }), "none");
  assert.equal(classifyStreamEvent({ choices: [{ delta: { content: "Hello" } }] }), "text");
  assert.equal(
    classifyStreamEvent({ choices: [{ delta: { reasoning_content: "think" } }] }),
    "content"
  );
  assert.equal(
    classifyStreamEvent({ choices: [{ delta: { tool_calls: [{ index: 0 }] } }] }),
    "content"
  );
  assert.equal(classifyStreamEvent({ type: "response.created", response: {} }), "none");
  assert.equal(classifyStreamEvent({ type: "response.output_text.delta", delta: "Hi" }), "text");
  assert.equal(classifyStreamEvent({ type: "response.output_text.delta", delta: "" }), "none");
  assert.equal(
    classifyStreamEvent({ type: "response.reasoning_summary_text.delta", delta: "t" }),
    "content"
  );
  assert.equal(
    classifyStreamEvent({ type: "response.output_item.added", item: { type: "message" } }),
    "content"
  );
  assert.equal(
    classifyStreamEvent({ candidates: [{ content: { parts: [{ text: "Hi" }] } }] }),
    "text"
  );
  assert.equal(
    classifyStreamEvent({ candidates: [{ content: { parts: [{ text: "hm", thought: true }] } }] }),
    "content"
  );
  assert.equal(
    classifyStreamEvent({
      candidates: [{ content: { parts: [{ functionCall: { name: "f" } }] } }],
    }),
    "content"
  );
  assert.equal(classifyStreamEvent(null), "none");
  assert.equal(classifyStreamEvent([1, 2]), "none");
});

// ── timer ─────────────────────────────────────────────────────────────────────────────────────

test("9 s of thinking then text: first_content is early, first_text_delta is late", () => {
  const c = clock(1000);
  const timer = createStreamContentTimer(1000, c.now);
  c.set(1300);
  timer.observe(sse({ type: "message_start", message: {} }, "message_start"));
  assert.deepEqual(timer.snapshot(), {
    firstContentMs: null,
    firstTextDeltaMs: null,
    sawContent: false,
    closed: false,
  });
  c.set(1500);
  timer.observe(
    sse({ type: "content_block_start", index: 0, content_block: { type: "thinking" } })
  );
  c.set(10500);
  timer.observe(
    sse({ type: "content_block_delta", delta: { type: "text_delta", text: "Answer" } })
  );
  const snap = timer.snapshot();
  assert.equal(snap.firstContentMs, 500);
  assert.equal(snap.firstTextDeltaMs, 9500, "text arrived 9 s after the thinking block started");
  assert.equal(snap.sawContent, true);
});

test("event split across chunks and CRLF framing are handled", () => {
  const c = clock(0);
  const timer = createStreamContentTimer(0, c.now);
  const line = `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "x" } })}`;
  c.set(40);
  timer.observe(line.slice(0, 25));
  assert.equal(timer.snapshot().firstContentMs, null, "partial line is not an event yet");
  c.set(55);
  timer.observe(`${line.slice(25)}\r\n\r\n`);
  assert.equal(timer.snapshot().firstTextDeltaMs, 55);
});

test("a stream that never carries content reports sawContent=false", () => {
  const timer = createStreamContentTimer(0);
  timer.observe(sse({ type: "message_start", message: {} }));
  timer.observe(sse({ type: "ping" }));
  timer.observe(sse({ type: "message_delta", usage: { output_tokens: 0 } }));
  timer.observe("data: [DONE]\n\n");
  timer.observe(": keepalive\n\n");
  timer.observe("data: not json\n\n");
  timer.close();
  const fields = toUsageContentTimingFields(timer);
  assert.deepEqual(fields, {
    firstContentMs: null,
    firstTextDeltaMs: null,
    endedWithoutContent: true,
  });
});

test("no timer means nothing is claimed", () => {
  assert.equal(toUsageContentTimingFields(null), undefined);
  assert.equal(toUsageContentTimingFields(undefined), undefined);
});

test("a huge line without a newline is bounded and later events still work", () => {
  const c = clock(0);
  const timer = createStreamContentTimer(0, c.now);
  timer.observe("x".repeat(2 * 1024 * 1024));
  c.set(7);
  timer.observe(`\n${sse({ choices: [{ delta: { content: "ok" } }] })}`);
  assert.equal(timer.snapshot().firstTextDeltaMs, 7);
});

test("kill switch: USAGE_CONTENT_TIMING_V1", () => {
  assert.equal(isContentTimingEnabled({} as NodeJS.ProcessEnv), true);
  for (const off of ["0", "false", "no", "off", "OFF"]) {
    assert.equal(
      isContentTimingEnabled({ USAGE_CONTENT_TIMING_V1: off } as NodeJS.ProcessEnv),
      false
    );
  }
  assert.equal(isContentTimingEnabled({ USAGE_CONTENT_TIMING_V1: "1" } as NodeJS.ProcessEnv), true);
});

// ── tap ───────────────────────────────────────────────────────────────────────────────────────

test("tap forwards bytes unchanged and in order, split anywhere", async () => {
  const payload =
    sse({ type: "message_start", message: {} }) +
    sse({ type: "content_block_delta", delta: { type: "text_delta", text: "héllo wörld" } }) +
    "data: [DONE]\n\n";
  const bytes = new TextEncoder().encode(payload);
  const pieces: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += 7) pieces.push(bytes.slice(i, i + 7));
  const source = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const p of pieces) controller.enqueue(p);
        controller.close();
      },
    }),
    {
      status: 200,
      statusText: "OK",
      headers: { "x-keep": "1", "content-type": "text/event-stream" },
    }
  );
  const timer = createStreamContentTimer(Date.now());
  const tapped = tapResponseForContentTiming(source, timer);
  assert.equal(tapped.status, 200);
  assert.equal(tapped.headers.get("x-keep"), "1");
  const out = new Uint8Array(await tapped.arrayBuffer());
  assert.deepEqual(Array.from(out), Array.from(bytes));
  assert.notEqual(timer.snapshot().firstTextDeltaMs, null, "multi-byte split text still observed");
});

test("tap: a throwing timer never changes the stream; no body returns the same response", async () => {
  const bytes = new TextEncoder().encode("data: {}\n\n");
  const source = new Response(bytes);
  const tapped = tapResponseForContentTiming(source, {
    observe() {
      throw new Error("boom");
    },
    close() {},
    snapshot() {
      return { firstContentMs: null, firstTextDeltaMs: null, sawContent: false, closed: false };
    },
  });
  assert.deepEqual(Array.from(new Uint8Array(await tapped.arrayBuffer())), Array.from(bytes));
  const empty = new Response(null, { status: 204 });
  assert.equal(
    tapResponseForContentTiming(empty, createStreamContentTimer(0)),
    empty,
    "no body: returned as is"
  );
});

// ── columns ───────────────────────────────────────────────────────────────────────────────────

function rows() {
  return core
    .getDbInstance()
    .prepare(
      "SELECT model, latency_ms, ttft_ms, first_event_ms, first_content_ms, first_text_delta_ms, ended_without_content FROM usage_history ORDER BY id"
    )
    .all() as Array<Record<string, number | string | null>>;
}

test("migration adds the three nullable columns", () => {
  const cols = (
    core.getDbInstance().prepare("PRAGMA table_info(usage_history)").all() as Array<{
      name: string;
    }>
  ).map((c) => c.name);
  for (const c of ["first_content_ms", "first_text_delta_ms", "ended_without_content"]) {
    assert.ok(cols.includes(c), c);
  }
});

test("saveRequestUsage stores the fields; ttft_ms keeps its old meaning", async () => {
  await usageHistory.saveRequestUsage({
    provider: "p",
    model: "with-text",
    tokens: { input: 10, output: 5 },
    success: true,
    latencyMs: 4000,
    timestamp: new Date().toISOString(),
    firstEventMs: 300,
    firstContentMs: 520.4,
    firstTextDeltaMs: 9500.6,
    endedWithoutContent: false,
  });
  await usageHistory.saveRequestUsage({
    provider: "p",
    model: "empty",
    tokens: { input: 10, output: 0 },
    success: true,
    latencyMs: 900,
    timestamp: new Date(Date.now() + 1000).toISOString(),
    endedWithoutContent: true,
  });
  await usageHistory.saveRequestUsage({
    provider: "p",
    model: "unobserved",
    tokens: { input: 1, output: 1 },
    success: true,
    latencyMs: 100,
    timestamp: new Date(Date.now() + 2000).toISOString(),
  });
  const [a, b, c] = rows();
  assert.equal(a.first_content_ms, 520);
  assert.equal(a.first_text_delta_ms, 9501);
  assert.equal(a.ended_without_content, 0);
  assert.equal(a.ttft_ms, 4000, "ttft_ms unchanged");
  assert.equal(b.first_content_ms, null);
  assert.equal(b.ended_without_content, 1);
  assert.equal(c.first_content_ms, null);
  assert.equal(c.ended_without_content, null, "no stream observed is NULL, not 0");
});

test("invalid values are not written", async () => {
  for (const [model, v] of [
    ["neg", -5],
    ["nan", Number.NaN],
    ["str", "abc"],
  ] as const) {
    await usageHistory.saveRequestUsage({
      provider: "p",
      model,
      tokens: { input: 1, output: 1 },
      success: true,
      latencyMs: 10,
      timestamp: new Date(Date.now() + Math.random() * 1000).toISOString(),
      firstContentMs: v as never,
      firstTextDeltaMs: v as never,
    });
  }
  for (const r of rows()) {
    assert.equal(r.first_content_ms, null, String(r.model));
    assert.equal(r.first_text_delta_ms, null, String(r.model));
  }
});

test("failure record carries timing observed before the stream failed", () => {
  const timer = createStreamContentTimer(0);
  timer.close(); // upstream closed cleanly with no content, then the request was failed
  const record = buildFailureUsageRecord({
    provider: "p",
    model: "m",
    connectionId: "c",
    apiKeyInfo: null,
    effectiveServiceTier: "standard",
    isCombo: false,
    comboStrategy: null,
    statusCode: 502,
    errorCode: "x",
    latencyMs: 1200,
    contentTiming: toUsageContentTimingFields(timer),
  }) as Record<string, unknown>;
  assert.equal(record.endedWithoutContent, true);
  const plain = buildFailureUsageRecord({
    provider: "p",
    model: "m",
    connectionId: "c",
    apiKeyInfo: null,
    effectiveServiceTier: "standard",
    isCombo: false,
    comboStrategy: null,
    statusCode: 502,
    errorCode: "x",
    latencyMs: 1,
  }) as Record<string, unknown>;
  assert.equal("endedWithoutContent" in plain, false, "no stream observed: field absent");
});

// ── safeguards relay path ─────────────────────────────────────────────────────────────────────

test("relay tee feeds the timer and the usage row; bytes are untouched", async () => {
  const c = clock(0);
  const timer = createStreamContentTimer(0, c.now);
  const payload =
    sse({ type: "message_start", message: { usage: { input_tokens: 12 } } }, "message_start") +
    sse({ type: "content_block_start", content_block: { type: "text" } }, "content_block_start") +
    sse({ type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } }) +
    sse({ type: "message_delta", usage: { output_tokens: 3 } });
  const bytes = new TextEncoder().encode(payload);
  let finalMeta: unknown;
  const relayed = relayClaudeServerSafeguardsResponse(
    new Response(bytes, { status: 200 }),
    (meta) => {
      finalMeta = meta;
    },
    timer
  );
  c.set(33);
  const out = new Uint8Array(await relayed.arrayBuffer());
  assert.deepEqual(Array.from(out), Array.from(bytes));
  assert.ok(finalMeta, "usage recovered");
  assert.equal(timer.snapshot().firstContentMs, 33);
  assert.equal(timer.snapshot().firstTextDeltaMs, 33);

  const seen: Array<Record<string, unknown>> = [];
  recordSafeguardsRelayUsage(
    { prompt_tokens: 12, completion_tokens: 3 },
    {
      status: 200,
      provider: "claude",
      model: "m",
      startTime: 0,
      connectionId: "c",
      apiKeyInfo: null,
      effectiveServiceTier: "standard",
      isCombo: false,
      comboStrategy: null,
      contentTiming: toUsageContentTimingFields(timer),
      calculateCost: async () => 0,
      recordCost: () => {},
    },
    {
      recordUsageStats: ((_u: unknown, ctx: Record<string, unknown>) => {
        seen.push(ctx);
      }) as never,
      recordCost: (() => {}) as never,
      scheduleQuotaShare: (() => {}) as never,
    }
  );
  assert.deepEqual(seen[0].contentTiming, {
    firstContentMs: 33,
    firstTextDeltaMs: 33,
    endedWithoutContent: false,
  });
});

test("relay without a timer behaves as before", async () => {
  const payload = sse({ type: "message_start", message: { usage: { input_tokens: 1 } } });
  const relayed = relayClaudeServerSafeguardsResponse(new Response(payload), () => {});
  assert.equal(await relayed.text(), payload);
});

// ── review fixes (2026-12-05 challenger) ──────────────────────────────────────────────────────

test("a cancelled, aborted or errored stream is never an empty completion (null, not 1)", () => {
  const timer = createStreamContentTimer(0);
  timer.observe(sse({ type: "message_start", message: {} }));
  // never closed: client Escape, abort or upstream error
  assert.deepEqual(toUsageContentTimingFields(timer), {
    firstContentMs: null,
    firstTextDeltaMs: null,
    endedWithoutContent: null,
  });
});

test("tap: cancel does not mark closed; clean close does", async () => {
  const mk = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode(sse({ type: "message_start", message: {} })));
        },
      })
    );
  const t1 = createStreamContentTimer(0);
  const r1 = tapResponseForContentTiming(mk(), t1);
  const reader = r1.body!.getReader();
  await reader.read();
  await reader.cancel("client gone");
  assert.equal(t1.snapshot().closed, false);

  const t2 = createStreamContentTimer(0);
  const r2 = tapResponseForContentTiming(
    new Response(new TextEncoder().encode(sse({ type: "message_start", message: {} }))),
    t2
  );
  await r2.arrayBuffer();
  assert.equal(t2.snapshot().closed, true);
  assert.equal(toUsageContentTimingFields(t2)?.endedWithoutContent, true);
});

test("relay: cancel is not an empty completion; clean close is", async () => {
  const bytes = new TextEncoder().encode(sse({ type: "message_start", message: {} }));
  const t1 = createStreamContentTimer(0);
  const infinite = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(bytes);
      },
    })
  );
  const relayed = relayClaudeServerSafeguardsResponse(infinite, () => {}, t1);
  const reader = relayed.body!.getReader();
  await reader.read();
  await reader.cancel("client gone");
  assert.equal(toUsageContentTimingFields(t1)?.endedWithoutContent, null);

  const t2 = createStreamContentTimer(0);
  await relayClaudeServerSafeguardsResponse(new Response(bytes), () => {}, t2).arrayBuffer();
  assert.equal(toUsageContentTimingFields(t2)?.endedWithoutContent, true);
});

test("a final unterminated line is still an event (observe tail and close)", async () => {
  const timer = createStreamContentTimer(0);
  timer.observe('data: {"choices":[{"delta":{"content":"hi"}}]}');
  assert.equal(timer.snapshot().sawContent, false, "not an event until the line ends");
  timer.close();
  assert.equal(timer.snapshot().sawContent, true);

  const t2 = createStreamContentTimer(0);
  await tapResponseForContentTiming(
    new Response('data: {"choices":[{"delta":{"content":"hi"}}]}'),
    t2
  ).arrayBuffer();
  assert.equal(toUsageContentTimingFields(t2)?.endedWithoutContent, false);
});

test("classify: shapes the first review found as false 'no content'", () => {
  assert.equal(
    classifyStreamEvent({ type: "chat.completion.chunk", choices: [{ delta: { content: "hi" } }] }),
    "text"
  );
  assert.equal(classifyStreamEvent({ choices: [{ text: "hi" }] }), "text");
  assert.equal(classifyStreamEvent({ choices: [{ delta: { thinking: "hm" } }] }), "content");
  assert.equal(
    classifyStreamEvent({ choices: [{ delta: { reasoning_details: [{ text: "hm" }] } }] }),
    "content"
  );
  assert.equal(
    classifyStreamEvent({ choices: [{ delta: { content: [{ type: "text", text: "hi" }] } }] }),
    "text"
  );
  assert.equal(
    classifyStreamEvent({ type: "response.custom_tool_call_input.delta", delta: "x" }),
    "content"
  );
  assert.equal(
    classifyStreamEvent({ type: "response.mcp_call_arguments.delta", delta: "{" }),
    "content"
  );
  assert.equal(classifyStreamEvent({ type: "response.content_part.added" }), "content");
  assert.equal(classifyStreamEvent({ type: "response.output_text.done", text: "hi" }), "text");
  assert.equal(classifyStreamEvent({ type: "response.audio.delta", delta: "AAAA" }), "content");
  assert.equal(
    classifyStreamEvent({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png" } }] } }],
    }),
    "content"
  );
  assert.equal(
    classifyStreamEvent({
      candidates: [{ content: { parts: [{ executableCode: { code: "1" } }] } }],
    }),
    "content"
  );
  // envelope events stay "none"
  assert.equal(classifyStreamEvent({ type: "message_stop" }), "none");
  assert.equal(classifyStreamEvent({ type: "response.completed", response: {} }), "none");
});

test("tap measures arrival time, not the time the client first reads", async () => {
  const bytes = new TextEncoder().encode(
    sse({ type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } })
  );
  const timer = createStreamContentTimer(Date.now());
  const tapped = tapResponseForContentTiming(
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      })
    ),
    timer
  );
  await new Promise((resolve) => setTimeout(resolve, 250));
  await tapped.arrayBuffer();
  const ms = timer.snapshot().firstTextDeltaMs;
  assert.ok(
    ms !== null && ms < 150,
    `arrival time expected well under the 250 ms read delay, got ${ms}`
  );
});

test("tap: if the Response constructor throws the original response is returned unlocked", async () => {
  const source = {
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
        controller.close();
      },
    }),
    status: 204, // a null-body status: new Response(body, {status: 204}) throws
    statusText: "No Content",
    headers: new Headers(),
  } as unknown as Response;
  const out = tapResponseForContentTiming(source, createStreamContentTimer(0));
  assert.equal(out, source);
  assert.equal(source.body!.locked, false, "source body must not be left locked");
});
