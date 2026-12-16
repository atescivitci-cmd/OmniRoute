/**
 * USAGE_TTFT_FIRST_CONTENT, reached the way production reaches it: a streamed chat completion goes
 * through the real route and the real chatCore stream completion, which calls the real usage
 * recorder. The upstream is a local HTTP server that sends a role-only chunk, then the first
 * content, then (later) the final chunk with usage. The row is read back from usage_history.
 *
 * Without the flag ttft_ms is the total latency (the long-standing bug); with it ttft_ms is the
 * first_content_ms the content timer measured, strictly below the total; and a stream that ended
 * without any content stores NULL rather than the first protocol event.
 *
 * No fixed sleeps wait for the row: the test polls usage_history until the row appears.
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { POST as postChatCompletion } from "@/app/api/v1/chat/completions/route";
import { buildInternalChatRequest } from "@/lib/api/modelTestRunner.ts";
import { createProviderConnection } from "@/lib/db/providers";
import { getDbInstance, resetDbInstance } from "@/lib/db/core";

test.after(() => {
  resetDbInstance();
});

const FLAG = "USAGE_TTFT_FIRST_CONTENT";

const chunk = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  `data: ${JSON.stringify({
    id: "ttft",
    object: "chat.completion.chunk",
    created: 1,
    model: "gpt-4o",
    choices: [{ index: 0, delta, finish_reason: extra.finish ?? null }],
    ...(extra.usage ? { usage: extra.usage } : {}),
  })}\n\n`;
const USAGE = { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 };

type Row = {
  status: string;
  success: number;
  ttft_ms: number | null;
  latency_ms: number;
  first_content_ms: number | null;
  ended_without_content: number | null;
};

async function streamOnce(opts: { label: string; withContent: boolean }): Promise<Row> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.flushHeaders();
    res.write(chunk({ role: "assistant", content: "" }));
    // The deliberate gaps make "first content" and "total" different quantities.
    setTimeout(() => {
      if (opts.withContent) res.write(chunk({ content: "hello" }));
      setTimeout(() => {
        res.write(chunk({}, { finish: "stop", usage: USAGE }));
        res.write("data: [DONE]\n\n");
        res.end();
      }, 600);
    }, 300);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const connection = await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: `ttft-route-${opts.label}`,
    apiKey: `sk-ttft-route-${opts.label}-${Date.now()}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData: { baseUrl: `http://127.0.0.1:${port}/v1` },
  });
  const connectionId = String(connection.id);
  try {
    const response = await postChatCompletion(
      buildInternalChatRequest(
        {
          model: "openai/gpt-4o",
          stream: true,
          max_tokens: 16,
          messages: [{ role: "user", content: "ttft route." }],
        },
        new AbortController().signal,
        connectionId
      )
    );
    assert.equal(response.status, 200);
    await response.text(); // read the stream to its natural end
    const deadline = Date.now() + 15_000;
    for (;;) {
      const row = getDbInstance()
        .prepare(
          "SELECT status, success, ttft_ms, latency_ms, first_content_ms, ended_without_content " +
            "FROM usage_history WHERE connection_id = ? AND success = 1"
        )
        .get(connectionId) as Row | undefined;
      if (row) return row;
      assert.ok(Date.now() < deadline, "the usage row was never written");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve(null)));
  }
}

async function withFlag<T>(value: string | undefined, fn: () => Promise<T>) {
  const saved = process.env[FLAG];
  if (value === undefined) delete process.env[FLAG];
  else process.env[FLAG] = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env[FLAG];
    else process.env[FLAG] = saved;
  }
}

test("flag off (default): ttft_ms is the total latency, as today", async () => {
  const row = await withFlag(undefined, () => streamOnce({ label: "off", withContent: true }));
  assert.equal(row.ttft_ms, row.latency_ms);
  assert.ok(row.first_content_ms !== null, "the content timer did measure first content");
});

test("flag on: ttft_ms is the measured first content, below the total", async () => {
  const row = await withFlag("1", () => streamOnce({ label: "on", withContent: true }));
  assert.ok(row.first_content_ms !== null && row.first_content_ms > 0);
  assert.equal(row.ttft_ms, row.first_content_ms);
  assert.ok(row.ttft_ms < row.latency_ms, `ttft ${row.ttft_ms} < total ${row.latency_ms}`);
});

test("flag on: a stream that ended without any content stores NULL", async () => {
  const row = await withFlag("1", () => streamOnce({ label: "on-empty", withContent: false }));
  assert.equal(row.first_content_ms, null);
  assert.equal(row.ended_without_content, 1);
  assert.equal(row.ttft_ms, null);
});
