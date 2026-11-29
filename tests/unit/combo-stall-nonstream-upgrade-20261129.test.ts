/**
 * Deadline-aware routes, NON-STREAMING client calls (ROUTING_DEADLINE_STREAM_UPGRADE).
 *
 * Live 2026-11-29 15:50:40Z, cammy-route (comboTimeoutMs=40000, deadlineAwareRouting=true):
 * Cammy's reasoner sends stream:false. nvidia/stepfun-ai/step-5-preview produced nothing for
 * 39.4 s, the route deadline fired, the request ended 504 and the orchestrator fell back to its
 * local model. DEADLINE_AWARE_FIRST_EVENT_V1 caps the wait for the first model event at half the
 * remaining route budget, but only when the upstream call streams, so a stream:false caller never
 * got the cut. Earlier the same day gemini-3.5-flash did the same (39.5 s, 0 tokens, no failover).
 *
 * With the flag on, a stream:false attempt that would get the streaming reservation is sent to the
 * upstream as a stream; the gateway waits for the first model event under the same half-budget
 * cap, then drains the stream server-side and returns ordinary JSON. A model that starts answering
 * keeps the whole route budget; a silent one is cut and the combo fails over.
 *
 * Through the production path (route handler -> combo -> routing guard -> chatCore -> real
 * openai executor -> real fetch against a local server).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import test from "node:test";
import assert from "node:assert/strict";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "combo-stall-nonstream-upgrade-"));
process.env.DATA_DIR = dataDir;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.APP_LOG_TO_FILE = "false";
process.env.STREAM_READINESS_TIMEOUT_MS = "8000";

const { POST: postChat } = await import("../../src/app/api/v1/chat/completions/route.ts");
const { createProviderConnection, deleteProviderConnection } =
  await import("../../src/lib/db/providers.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const { getDbInstance, resetDbInstance } = await import("../../src/lib/db/core.ts");
const { resetAllCircuitBreakers } = await import("../../src/shared/utils/circuitBreaker.ts");
const { clearAllModelLockouts } = await import("../../open-sse/services/accountFallback.ts");

const ROUTE_BUDGET_MS = 4000;

test.before(() => {
  process.env.ROUTING_STALL_DEADLINE_MS = "120000";
  process.env.ROUTING_STALL_FAILOVER = "1";
});
test.beforeEach(() => {
  process.env.ROUTING_DEADLINE_STREAM_UPGRADE = "1";
});
test.after(() => {
  delete process.env.ROUTING_STALL_DEADLINE_MS;
  delete process.env.ROUTING_STALL_FAILOVER;
  delete process.env.ROUTING_DEADLINE_STREAM_UPGRADE;
  resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** silent: sends nothing useful (stream: ping only; JSON: never answers). slow: first token at
 * once, the rest after 60% of the route budget. answer: answers at once. */
type Behaviour = "silent" | "slow" | "answer";

function chunk(model: string, delta: Record<string, unknown>, finish: string | null = null) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-nonstream-upgrade",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(finish ? { usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } } : {}),
  })}\n\n`;
}

async function setup(behaviours: Record<string, Behaviour>, deadlineAware: boolean) {
  resetAllCircuitBreakers();
  clearAllModelLockouts();
  const calls: Array<{ model: string; stream: boolean }> = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (part) => (raw += part));
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(raw);
      } catch {
        /* not JSON */
      }
      const model = String(parsed.model || "");
      const streamed = parsed.stream === true;
      calls.push({ model, stream: streamed });
      const behaviour = behaviours[model] ?? "answer";
      if (!streamed) {
        // A non-streaming upstream sends nothing, headers included, until it is done.
        if (behaviour === "silent") return;
        const send = () => {
          if (res.writableEnded) return;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "chatcmpl-json",
              object: "chat.completion",
              created: 1,
              model,
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: `answered by ${model}` },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
            })
          );
        };
        if (behaviour === "slow") setTimeout(send, ROUTE_BUDGET_MS * 0.6);
        else send();
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.flushHeaders();
      if (behaviour === "silent") {
        res.write(": ping\n\n");
        return;
      }
      res.write(chunk(model, { role: "assistant", content: "answered " }));
      const finish = () => {
        if (res.writableEnded) return;
        res.write(chunk(model, { content: `by ${model}` }));
        res.write(chunk(model, {}, "stop"));
        res.end("data: [DONE]\n\n");
      };
      if (behaviour === "slow") setTimeout(finish, ROUTE_BUDGET_MS * 0.6);
      else finish();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const connection = await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: `nonstream-upgrade-${stamp}`,
    apiKey: `sk-nonstream-upgrade-${stamp}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData: { baseUrl: `http://127.0.0.1:${port}/v1` },
  });
  const comboName = `nonstream-upgrade-combo-${stamp}`;
  await createCombo({
    name: comboName,
    strategy: "priority",
    models: Object.keys(behaviours).map((model) => ({
      model: `openai/${model}`,
      provider: "openai",
    })),
    config: {
      maxRetries: 1,
      comboTimeoutMs: ROUTE_BUDGET_MS,
      ...(deadlineAware ? { deadlineAwareRouting: true } : {}),
    },
  });
  const stop = async () => {
    await deleteProviderConnection(String(connection.id));
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve(null)));
  };
  return { connectionId: String(connection.id), comboName, calls, stop };
}

function jsonRequest(comboName: string) {
  return new Request("http://localhost/api/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: comboName,
      stream: false,
      max_tokens: 64,
      messages: [{ role: "user", content: `non-stream probe ${comboName}` }],
    }),
  });
}

async function usageCodes(connectionId: string): Promise<Array<[string, string | null]>> {
  await new Promise((resolve) => setTimeout(resolve, 800)); // usage writes are not awaited
  return (
    getDbInstance()
      .prepare("SELECT model, error_code FROM usage_history WHERE connection_id = ? ORDER BY id")
      .all(connectionId) as Array<{ model: string; error_code: string | null }>
  ).map((row) => [row.model, row.error_code]);
}

test("stream:false on a deadline-aware route: a silent model is cut near half budget and the next answers as JSON", async () => {
  const { connectionId, comboName, calls, stop } = await setup(
    { "gpt-4o": "silent", "gpt-4o-mini": "answer" },
    true
  );
  try {
    const startedAt = Date.now();
    const response = await postChat(jsonRequest(comboName));
    const text = await response.text();
    const elapsed = Date.now() - startedAt;
    assert.equal(response.status, 200, text.slice(0, 300));
    assert.match(response.headers.get("content-type") || "", /application\/json/);
    const body = JSON.parse(text);
    assert.equal(body.object, "chat.completion");
    assert.match(body.choices[0].message.content, /answered by gpt-4o-mini/);
    assert.deepEqual(
      calls.map((c) => c.model),
      ["gpt-4o", "gpt-4o-mini"]
    );
    assert.ok(calls[0].stream, "the first attempt was upgraded to an upstream stream");
    assert.ok(
      elapsed >= ROUTE_BUDGET_MS * 0.4 && elapsed < ROUTE_BUDGET_MS,
      `answered after a half-budget cut: ${elapsed} ms`
    );
    const rows = await usageCodes(connectionId);
    assert.deepEqual(rows[0], ["gpt-4o", "upstream_stalled"], JSON.stringify(rows));
  } finally {
    await stop();
  }
});

test("stream:false on a deadline-aware route: a model that starts answering keeps the full budget", async () => {
  const { comboName, calls, stop } = await setup({ o3: "slow", "o4-mini": "answer" }, true);
  try {
    const response = await postChat(jsonRequest(comboName));
    const text = await response.text();
    assert.equal(response.status, 200, text.slice(0, 300));
    const body = JSON.parse(text);
    assert.equal(body.choices[0].message.content, "answered by o3");
    assert.deepEqual(
      calls.map((c) => c.model),
      ["o3"],
      "not cut once the first model event arrived"
    );
  } finally {
    await stop();
  }
});

test("flag off: stream:false is unchanged (no upgrade, the silent attempt runs into the route deadline)", async () => {
  process.env.ROUTING_DEADLINE_STREAM_UPGRADE = "0";
  const { comboName, calls, stop } = await setup(
    { "gpt-4.1": "silent", "gpt-4.1-mini": "answer" },
    true
  );
  try {
    const startedAt = Date.now();
    const response = await postChat(jsonRequest(comboName));
    const text = await response.text();
    const elapsed = Date.now() - startedAt;
    assert.notEqual(response.status, 200, text.slice(0, 300));
    assert.deepEqual(calls, [{ model: "gpt-4.1", stream: false }]);
    assert.ok(elapsed >= ROUTE_BUDGET_MS - 200, `ran to the route deadline: ${elapsed} ms`);
  } finally {
    await stop();
  }
});

test("route without deadlineAwareRouting: stream:false is never upgraded", async () => {
  const { comboName, calls, stop } = await setup({ "gpt-4.1-nano": "answer" }, false);
  try {
    const response = await postChat(jsonRequest(comboName));
    const text = await response.text();
    assert.equal(response.status, 200, text.slice(0, 300));
    assert.deepEqual(calls, [{ model: "gpt-4.1-nano", stream: false }]);
  } finally {
    await stop();
  }
});
