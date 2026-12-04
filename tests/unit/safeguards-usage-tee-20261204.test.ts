/**
 * SAFEGUARDS_USAGE_TEE_V1, ported into the fork source (Lead's queue item, Ates 2026-12-04
 * "Start the metering tee port"). The native Claude server-safeguards relay forwards upstream
 * bytes verbatim and used to log tokens 0 / has_response_body 0, so these turns were invisible
 * to local cost and quota accounting. The tee parses a COPY of the SSE bytes for Claude usage
 * and hands it to onFinalize; the bytes the client receives never change.
 *
 * History: the same patch applied to the installed .ts on 2026-12-02 was inert (the gateway runs
 * compiled chunks). Only a source port plus a fresh build can reach production.
 */
import test from "node:test";
import assert from "node:assert/strict";

const { relayClaudeServerSafeguardsResponse } =
  await import("../../open-sse/handlers/chatCore/claudeServerSafeguards.ts");

type Meta = { usage: Record<string, number>; responseBody: Record<string, unknown> } | undefined;

const sse = (events: Array<Record<string, unknown>>) =>
  events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

const STREAM = sse([
  {
    type: "message_start",
    message: {
      usage: {
        input_tokens: 100,
        cache_read_input_tokens: 50,
        cache_creation_input_tokens: 20,
        output_tokens: 1,
      },
    },
  },
  { type: "content_block_delta", delta: { type: "text_delta", text: "hello" } },
  { type: "message_delta", usage: { output_tokens: 30 } },
  { type: "message_stop" },
]);

async function relay(
  chunks: Uint8Array[],
  contentType = "text/event-stream"
): Promise<{ bytes: Uint8Array; meta: Meta; calls: number }> {
  let meta: Meta;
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
      meta = m as Meta;
    }
  );
  return { bytes: new Uint8Array(await out.arrayBuffer()), meta, calls };
}

const enc = (s: string) => new TextEncoder().encode(s);

test("the client still receives the upstream bytes unchanged, and finalizes once", async () => {
  const input = enc(STREAM);
  const { bytes, calls } = await relay([input]);
  assert.deepEqual(Array.from(bytes), Array.from(input));
  assert.equal(calls, 1);
});

test("usage is recovered from message_start plus message_delta, input and output both kept", async () => {
  const { meta } = await relay([enc(STREAM)]);
  assert.ok(meta, "onFinalize must receive the recovered usage");
  // Claude input_tokens is the non-cached part; cache tokens are summed into prompt_tokens.
  assert.equal(meta.usage.prompt_tokens, 170);
  assert.equal(meta.usage.completion_tokens, 30);
  assert.equal(meta.usage.cache_read_input_tokens, 50);
  assert.equal(meta.usage.cache_creation_input_tokens, 20);
  assert.equal(meta.responseBody._nativeClaudeServerSafeguards, true);
  assert.equal(meta.responseBody._streamed, true);
  assert.deepEqual(meta.responseBody.usage, meta.usage);
});

test("total tokens is input plus output, not just the last event's share", async () => {
  const { meta } = await relay([enc(STREAM)]);
  assert.ok(meta);
  // message_delta carries output only; a naive last-positive merge would report 30 here.
  const total = meta.usage.total_tokens;
  assert.ok(
    total === undefined || total === 200,
    `total_tokens must be 200 (170 in + 30 out) or absent, got ${total}`
  );
});

test("events split across chunk boundaries are still parsed, and bytes are untouched", async () => {
  const all = enc(STREAM);
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < all.length; i += 7) chunks.push(all.slice(i, i + 7));
  const { bytes, meta } = await relay(chunks);
  assert.deepEqual(Array.from(bytes), Array.from(all));
  assert.ok(meta);
  assert.equal(meta.usage.prompt_tokens, 170);
  assert.equal(meta.usage.completion_tokens, 30);
});

test("keepalives, [DONE] and malformed data lines never break forwarding or the parse", async () => {
  const noisy =
    ": keepalive\n\ndata: [DONE]\n\ndata: {not json\n\n" + STREAM + "data: \n\nevent: ping\n\n";
  const input = enc(noisy);
  const { bytes, meta } = await relay([input]);
  assert.deepEqual(Array.from(bytes), Array.from(input));
  assert.ok(meta);
  assert.equal(meta.usage.completion_tokens, 30);
});

test("a stream with no usage finalizes with no metadata (nothing is invented)", async () => {
  const { meta, calls } = await relay([enc(sse([{ type: "message_stop" }]))]);
  assert.equal(meta, undefined);
  assert.equal(calls, 1);
});

test("a later zero never overwrites a recovered positive value", async () => {
  const zeroed = sse([
    { type: "message_start", message: { usage: { input_tokens: 80, output_tokens: 0 } } },
    { type: "message_delta", usage: { output_tokens: 12 } },
    { type: "message_delta", usage: { output_tokens: 0 } },
  ]);
  const { meta } = await relay([enc(zeroed)]);
  assert.ok(meta);
  assert.equal(meta.usage.prompt_tokens, 80);
  assert.equal(meta.usage.completion_tokens, 12);
});

test("a body-less response finalizes once with no metadata", async () => {
  let calls = 0;
  let meta: unknown = "unset";
  const out = relayClaudeServerSafeguardsResponse(new Response(null, { status: 204 }), (m) => {
    calls += 1;
    meta = m;
  });
  assert.equal(out.status, 204);
  assert.equal(calls, 1);
  assert.equal(meta, undefined);
});

test("a client cancel finalizes exactly once", async () => {
  let calls = 0;
  const upstream = new ReadableStream<Uint8Array>({
    pull(c) {
      c.enqueue(enc(STREAM));
    },
  });
  const out = relayClaudeServerSafeguardsResponse(new Response(upstream), () => {
    calls += 1;
  });
  const reader = out.body!.getReader();
  await reader.read();
  await reader.cancel();
  await reader.cancel().catch(() => {});
  assert.equal(calls, 1);
});

test("a very long line with no newline is capped and does not break forwarding", async () => {
  const filler = "x".repeat(3 * 1024 * 1024);
  const input = enc(filler);
  const { bytes, calls } = await relay([input]);
  assert.equal(bytes.length, input.length);
  assert.equal(calls, 1);
});
