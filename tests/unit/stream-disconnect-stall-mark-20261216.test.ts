/**
 * ROUTING_STREAM_DISCONNECT_STALL_MARK: a client that disconnects from a stream the model never
 * produced any content on, after waiting a stall-length time, leaves a stall row for that model.
 *
 * Live, the stream failure path writes a 499 `client_disconnected` row for every close before
 * completion. Evidence readers treat a 499 as "the client left, not the model", so a model that
 * hung after its first protocol event was never marked as a staller when the client gave up first.
 * With the flag on, a close with no content ever seen, after at least the stall-length wait, is
 * written as the same 504 `upstream_stalled` row the gateway's own stall watch writes, which the
 * existing stall readers already consume. A quick close (a user cancelling) stays a 499.
 *
 * These tests call the chat route directly against a real local HTTP server and the real fetch.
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

// A first protocol event that passes stream readiness (a non-ping structured payload) but carries
// no content: only the assistant role and an empty delta.
const ROLE_ONLY_CHUNK =
  'data: {"id":"stall","object":"chat.completion.chunk","created":1,"model":"gpt-4o",' +
  '"choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n';
const CONTENT_CHUNK =
  'data: {"id":"stall","object":"chat.completion.chunk","created":1,"model":"gpt-4o",' +
  '"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n';

type Row = {
  status: string;
  success: number;
  error_code: string | null;
  latency_ms: number;
  first_content_ms: number | null;
};

async function disconnectAfter(opts: { label: string; abortAfterMs: number; content: boolean }) {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.flushHeaders();
    res.write(opts.content ? CONTENT_CHUNK : ROLE_ONLY_CHUNK);
    // then silent
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const connection = await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: `stall-mark-${opts.label}`,
    apiKey: `sk-stall-mark-${opts.label}-${Date.now()}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData: { baseUrl: `http://127.0.0.1:${port}/v1` },
  });
  const connectionId = String(connection.id);
  const client = new AbortController();
  const request = buildInternalChatRequest(
    {
      model: "openai/gpt-4o",
      stream: true,
      max_tokens: 16,
      messages: [{ role: "user", content: "Stall mark." }],
    },
    client.signal,
    connectionId
  );
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    const response = await Promise.race([
      postChatCompletion(request),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("the route never answered")), 6000)
      ),
    ]);
    assert.equal(response.status, 200, "the stream had started");
    reader = response.body ? response.body.getReader() : null;
    // Drain like a client that is still reading when it gives up.
    const drain = reader
      ? (async () => {
          for (;;) {
            const { done } = await reader.read();
            if (done) return;
          }
        })().catch(() => null)
      : null;
    await new Promise((resolve) => setTimeout(resolve, opts.abortAfterMs));
    client.abort();
    await reader?.cancel().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 2500)); // abort, then the unawaited write
    await Promise.race([drain, new Promise((resolve) => setTimeout(resolve, 500))]);
    const rows = getDbInstance()
      .prepare(
        "SELECT status, success, error_code, latency_ms, first_content_ms FROM usage_history WHERE connection_id = ?"
      )
      .all(connectionId) as Row[];
    return rows.filter((row) => row.success === 0);
  } finally {
    await reader?.cancel().catch(() => undefined);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve(null)));
  }
}

const FLAG = "ROUTING_STREAM_DISCONNECT_STALL_MARK";
const MIN_MS = "ROUTING_STREAM_DISCONNECT_STALL_MIN_MS";
const LONG_WAIT_MS = 10_800; // above the 10 s floor of the stall-length wait

async function withEnv<T>(values: Record<string, string | undefined>, fn: () => Promise<T>) {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(values)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("flag on: a disconnect with no content after the stall-length wait is a stall row; quick and content closes stay 499", async () => {
  const [stalled, quick, withContent] = await withEnv({ [FLAG]: "1", [MIN_MS]: "10000" }, () =>
    Promise.all([
      disconnectAfter({ label: "on-stalled", abortAfterMs: LONG_WAIT_MS, content: false }),
      disconnectAfter({ label: "on-quick", abortAfterMs: 1000, content: false }),
      disconnectAfter({ label: "on-content", abortAfterMs: LONG_WAIT_MS, content: true }),
    ])
  );

  assert.equal(stalled.length, 1, `expected one failure row: ${JSON.stringify(stalled)}`);
  assert.equal(stalled[0].status, "504");
  assert.equal(stalled[0].error_code, "upstream_stalled");
  assert.ok(
    stalled[0].latency_ms >= 10_000,
    `the row keeps the real wait: ${stalled[0].latency_ms}`
  );
  assert.equal(stalled[0].first_content_ms, null, "no content was seen, none is invented");

  assert.equal(quick.length, 1, `expected one failure row: ${JSON.stringify(quick)}`);
  assert.equal(quick[0].status, "499", "a user cancelling quickly is not a stall");
  assert.equal(quick[0].error_code, "client_disconnected");

  assert.equal(withContent.length, 1, `expected one failure row: ${JSON.stringify(withContent)}`);
  assert.equal(withContent[0].status, "499", "a stream that produced content is not a stall");
  assert.equal(withContent[0].error_code, "client_disconnected");
});

test("flag off (default): the same long disconnect with no content is the unchanged 499 row", async () => {
  const rows = await withEnv({ [FLAG]: undefined, [MIN_MS]: "10000" }, () =>
    disconnectAfter({ label: "off-stalled", abortAfterMs: LONG_WAIT_MS, content: false })
  );
  assert.equal(rows.length, 1, `expected one failure row: ${JSON.stringify(rows)}`);
  assert.equal(rows[0].status, "499");
  assert.equal(rows[0].error_code, "client_disconnected");
  assert.ok(rows[0].latency_ms >= 10_000);
  assert.equal(rows[0].first_content_ms, null);
});
