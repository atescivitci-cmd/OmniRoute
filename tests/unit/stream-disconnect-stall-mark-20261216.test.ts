/**
 * ROUTING_STREAM_DISCONNECT_STALL_MARK: a client that disconnects from a stream the model never
 * produced any content on, after waiting a stall-length time, leaves a stall row for that model,
 * written with the request class captured when the stream started.
 *
 * Live, the stream failure path writes a 499 `client_disconnected` row for every close before
 * completion. Evidence readers treat a 499 as "the client left, not the model", so a model that
 * hung after its first protocol event was never marked as a staller when the client gave up first.
 * With the flag on, a close with no content ever seen, after at least the stall-length wait, is
 * written as the same 504 `upstream_stalled` row the gateway's own stall watch writes. A quick
 * close (a user cancelling) stays a 499, and so does a request whose class cannot be determined.
 *
 * These tests call the chat route against a real local HTTP server and the real fetch. Time is
 * deterministic: the clock (Date only) is mocked and advanced by the test, so the "wait" is a tick,
 * not a sleep, and nothing here can flake under load. The wait for the written row polls the
 * database by iteration count (a mocked Date cannot be used as a deadline).
 */
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { POST as postChatCompletion } from "@/app/api/v1/chat/completions/route";
import { buildInternalChatRequest } from "@/lib/api/modelTestRunner.ts";
import { createProviderConnection } from "@/lib/db/providers";
import { getDbInstance, resetDbInstance } from "@/lib/db/core";

test.after(() => {
  mock.timers.reset();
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
  request_class: string | null;
};

async function disconnectAfter(opts: { label: string; tickMs: number; content: boolean }) {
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
    apiKey: `sk-stall-mark-${opts.label}-${Math.random().toString(36).slice(2)}`,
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
  // Freeze the clock at the real "now": the request start and every later reading come from it.
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const response = await Promise.race([
      postChatCompletion(request),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("the route never answered")), 20_000)
      ),
    ]);
    assert.equal(response.status, 200, "the stream had started");
    reader = response.body ? response.body.getReader() : null;
    // The first chunk reaching the client means the gateway's content timer has already seen it.
    const first = await reader!.read();
    assert.equal(first.done, false);
    mock.timers.tick(opts.tickMs); // the client waited this long
    client.abort();
    await reader!.cancel().catch(() => undefined);
    for (let i = 0; i < 800; i += 1) {
      const rows = getDbInstance()
        .prepare(
          "SELECT status, success, error_code, latency_ms, first_content_ms, request_class " +
            "FROM usage_history WHERE connection_id = ? AND success = 0"
        )
        .all(connectionId) as Row[];
      if (rows.length > 0) return rows;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("the failure row was never written");
  } finally {
    mock.timers.reset();
    await reader?.cancel().catch(() => undefined);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve(null)));
  }
}

const FLAG = "ROUTING_STREAM_DISCONNECT_STALL_MARK";
const MIN_MS = "ROUTING_STREAM_DISCONNECT_STALL_MIN_MS";
const CLASS_WRITE = "ROUTING_REQUEST_CLASS_WRITE";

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

const ON = { [FLAG]: "1", [CLASS_WRITE]: "1", [MIN_MS]: "30000" };

test("flag on: no content after the wait is a stall row carrying the request class", async () => {
  const rows = await withEnv(ON, () =>
    disconnectAfter({ label: "stalled", tickMs: 31_000, content: false })
  );
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].status, "504");
  assert.equal(rows[0].error_code, "upstream_stalled");
  assert.match(String(rows[0].request_class), /^[ct][0-2][sn]$/, "the class is on the mark row");
  assert.ok(rows[0].latency_ms >= 31_000, `the row keeps the real wait: ${rows[0].latency_ms}`);
  assert.equal(rows[0].first_content_ms, null, "no content was seen, none is invented");
});

test("flag on: a request whose class cannot be determined is not marked (fail safe)", async () => {
  const rows = await withEnv({ ...ON, [CLASS_WRITE]: undefined }, () =>
    disconnectAfter({ label: "noclass", tickMs: 31_000, content: false })
  );
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(
    rows[0].status,
    "499",
    "no class, no mark: one unclassed row must not demote every class"
  );
  assert.equal(rows[0].error_code, "client_disconnected");
  assert.equal(rows[0].request_class, null);
});

test("flag on: a quick close and a close below the bar stay 499", async () => {
  const quick = await withEnv(ON, () =>
    disconnectAfter({ label: "quick", tickMs: 1_000, content: false })
  );
  const below = await withEnv(ON, () =>
    disconnectAfter({ label: "below", tickMs: 29_000, content: false })
  );
  for (const rows of [quick, below]) {
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0].status, "499", "a user cancelling is not a stall");
    assert.equal(rows[0].error_code, "client_disconnected");
  }
});

test("flag on: a stream that produced content is not a stall at any wait", async () => {
  const rows = await withEnv(ON, () =>
    disconnectAfter({ label: "content", tickMs: 300_000, content: true })
  );
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].status, "499");
  assert.equal(rows[0].error_code, "client_disconnected");
});

test("flag on, default bar (the 120 s stall deadline fallback): 119 s stays 499, 121 s is a mark", async () => {
  const env = { ...ON, [MIN_MS]: undefined };
  const before = await withEnv(env, () =>
    disconnectAfter({ label: "default-119", tickMs: 119_000, content: false })
  );
  assert.equal(before[0].status, "499");
  const after = await withEnv(env, () =>
    disconnectAfter({ label: "default-121", tickMs: 121_000, content: false })
  );
  assert.equal(after[0].status, "504");
  assert.equal(after[0].error_code, "upstream_stalled");
});

test("flag off (default): the same long disconnect with no content is the unchanged 499 row", async () => {
  const rows = await withEnv({ ...ON, [FLAG]: undefined }, () =>
    disconnectAfter({ label: "off", tickMs: 31_000, content: false })
  );
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].status, "499");
  assert.equal(rows[0].error_code, "client_disconnected");
  assert.ok(rows[0].latency_ms >= 31_000);
  assert.equal(rows[0].first_content_ms, null);
});
