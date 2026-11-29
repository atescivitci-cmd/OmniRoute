/**
 * Deadline-aware routes: reserve half the remaining route budget for ONE stall failover in the
 * first-event phase too (headers received, no model output yet), for streaming attempts.
 *
 * Live 2026-11-29, cammy-route (comboTimeoutMs=40000, deadlineAwareRouting=true): a model
 * (gemini-3.5-flash, nvidia kimi-k3.1-pro) sent response headers and then no model output. The
 * first-event wait was max(stream readiness 80 s, ROUTING_STALL_DEADLINE_MS 120 s), so the
 * attempt ate the whole 40 s route deadline and the request ended 504 with no failover. The
 * reservation added by 360aaa9 covered only structured non-streaming attempts without headers.
 *
 * Through the production path (route handler -> combo -> routing guard -> chatCore -> real
 * openai executor -> real fetch against a local server). Readiness (8 s here, 80 s live) and the
 * global stall deadline (120 s, as live) are both longer than the route budget, as live.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import test from "node:test";
import assert from "node:assert/strict";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "combo-stall-deadline-aware-"));
process.env.DATA_DIR = dataDir;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.APP_LOG_TO_FILE = "false";
// Read at module load. Longer than the route budget, like the live 80 s vs 40 s.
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
test.after(() => {
  delete process.env.ROUTING_STALL_DEADLINE_MS;
  delete process.env.ROUTING_STALL_FAILOVER;
  resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

type Behaviour = "headers-then-silent" | "content-then-silent" | "answer";

function chunk(model: string, delta: Record<string, unknown>, finish: string | null = null) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-deadline-aware",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

async function setup(behaviours: Record<string, Behaviour>, deadlineAware: boolean) {
  resetAllCircuitBreakers();
  clearAllModelLockouts();
  const calls: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (part) => (raw += part));
    req.on("end", () => {
      let model = "";
      try {
        model = String(JSON.parse(raw).model || "");
      } catch {
        /* not JSON */
      }
      calls.push(model);
      const behaviour = behaviours[model] ?? "answer";
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.flushHeaders();
      if (behaviour === "headers-then-silent") {
        res.write(": ping\n\n");
        return;
      }
      if (behaviour === "content-then-silent") {
        res.write(chunk(model, { role: "assistant", content: `partial from ${model}` }));
        return;
      }
      res.write(chunk(model, { role: "assistant", content: "" }));
      res.write(chunk(model, { content: `answered by ${model}` }));
      res.write(chunk(model, {}, "stop"));
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const connection = await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: `deadline-aware-${stamp}`,
    apiKey: `sk-deadline-aware-${stamp}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData: { baseUrl: `http://127.0.0.1:${port}/v1` },
  });
  const comboName = `deadline-aware-combo-${stamp}`;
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

function streamRequest(comboName: string, tools?: unknown[]) {
  return new Request("http://localhost/api/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: comboName,
      stream: true,
      max_tokens: 64,
      ...(tools ? { tools } : {}),
      messages: [{ role: "user", content: `deadline-aware probe ${comboName}` }],
    }),
  });
}

async function readAll(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

/** Reads what arrives until the stream ends or errors (a route deadline ends it with an error). */
async function readPartial(response: Response): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    /* the route deadline ended the stream */
  }
  return text;
}

async function usageCodes(connectionId: string): Promise<Array<[string, string | null]>> {
  await new Promise((resolve) => setTimeout(resolve, 800)); // usage writes are not awaited
  return (
    getDbInstance()
      .prepare("SELECT model, error_code FROM usage_history WHERE connection_id = ? ORDER BY id")
      .all(connectionId) as Array<{ model: string; error_code: string | null }>
  ).map((row) => [row.model, row.error_code]);
}

const CLIENT_TOOL = {
  type: "function",
  function: { name: "read_file", parameters: { type: "object", properties: {} } },
};

for (const [label, tools] of [
  ["plain text", undefined],
  ["client-side tools", [CLIENT_TOOL]],
] as const) {
  test(`deadline-aware route, ${label}: headers-then-silent is cut near half budget and a second model answers`, async () => {
    const { connectionId, comboName, calls, stop } = await setup(
      { "gpt-4o": "headers-then-silent", "gpt-4o-mini": "answer" },
      true
    );
    try {
      const startedAt = Date.now();
      const response = await postChat(streamRequest(comboName, tools ? [...tools] : undefined));
      const text = await readAll(response);
      const elapsed = Date.now() - startedAt;
      assert.equal(response.status, 200, text.slice(0, 300));
      assert.match(text, /answered by gpt-4o-mini/);
      assert.doesNotMatch(text, /upstream_stalled|routing_deadline/);
      assert.deepEqual(calls, ["gpt-4o", "gpt-4o-mini"]);
      // Cut at about half the remaining route budget, answered inside the route budget.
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
}

test("route WITHOUT deadlineAwareRouting: unchanged, the attempt runs into the route deadline with no failover", async () => {
  const { comboName, calls, stop } = await setup(
    { "gpt-4.1": "headers-then-silent", "gpt-4.1-mini": "answer" },
    false
  );
  try {
    const startedAt = Date.now();
    const response = await postChat(streamRequest(comboName));
    const text = await readAll(response);
    const elapsed = Date.now() - startedAt;
    assert.ok(
      response.status !== 200 || /error/.test(text),
      `${response.status} ${text.slice(0, 300)}`
    );
    assert.doesNotMatch(text, /answered by/);
    assert.deepEqual(calls, ["gpt-4.1"], "no early cut, so no failover inside the route budget");
    assert.ok(elapsed >= ROUTE_BUDGET_MS - 200, `ran to the route deadline: ${elapsed} ms`);
  } finally {
    await stop();
  }
});

test("deadline-aware route: once model output reached the client it is never cut and replayed", async () => {
  const { comboName, calls, stop } = await setup(
    { o3: "content-then-silent", "o4-mini": "answer" },
    true
  );
  try {
    const response = await postChat(streamRequest(comboName));
    const text = await readPartial(response);
    assert.match(text, /partial from o3/);
    assert.doesNotMatch(text, /answered by/);
    assert.deepEqual(calls, ["o3"], "no replay once content was delivered");
  } finally {
    await stop();
  }
});

test("deadline-aware route: a provider-executed tool keeps today's rule (no cut, no replay)", async () => {
  const { comboName, calls, stop } = await setup(
    { "gpt-4.1-nano": "headers-then-silent", "gpt-4o-2024-08-06": "answer" },
    true
  );
  try {
    const startedAt = Date.now();
    const response = await postChat(
      streamRequest(comboName, [CLIENT_TOOL, { type: "web_search" }])
    );
    const text = await readPartial(response);
    const elapsed = Date.now() - startedAt;
    assert.doesNotMatch(text, /answered by/, `${response.status} ${text.slice(0, 300)}`);
    assert.deepEqual(
      calls,
      ["gpt-4.1-nano"],
      `no replay: ${response.status} ${text.slice(0, 300)}`
    );
    assert.ok(elapsed >= ROUTE_BUDGET_MS - 200, `not cut early: ${elapsed} ms`);
  } finally {
    await stop();
  }
});

// Unit level: the cap only applies while a reservation is the binding bound.
const { createUpstreamStallWatch, resolveFirstEventWait } =
  await import("../../open-sse/handlers/chatCore/upstreamStall.ts");

test("first-event wait: a binding reservation caps the wait below readiness and labels it a stall", () => {
  // Live shape: readiness 80 s, 120 s deadline, ~20 s left of the reserved half budget.
  assert.deepEqual(resolveFirstEventWait(80_000, 20_000, 20_000), {
    timeoutMs: 20_000,
    stallBound: true,
  });
  // No reservation: exactly today's max(readiness, rest of the deadline).
  assert.deepEqual(resolveFirstEventWait(80_000, 110_000), {
    timeoutMs: 110_000,
    stallBound: true,
  });
  assert.deepEqual(resolveFirstEventWait(180_000, 110_000, Infinity), {
    timeoutMs: 180_000,
    stallBound: false,
  });
  // A cap longer than the ordinary wait changes nothing.
  assert.deepEqual(resolveFirstEventWait(80_000, 50_000, 90_000), {
    timeoutMs: 80_000,
    stallBound: false,
  });
});

test("stall watch: reservedCapMs is finite only in the first-event phase of a binding reservation", () => {
  const originalNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    const binding = createUpstreamStallWatch({
      deadlineMs: 120_000,
      fallbackDeadlineAt: now + 40_000,
      provider: "p",
      model: "m",
    });
    binding.beginAttempt();
    assert.equal(binding.deadlineMs, 20_000);
    assert.equal(binding.reservedCapMs(), Infinity, "not in the first-event phase yet");
    now += 5_000;
    binding.markHeaders(true);
    assert.equal(binding.reservedCapMs(), 15_000);
    binding.markFirstEvent();
    assert.equal(binding.reservedCapMs(), Infinity);
    binding.dispose();

    // Half the budget is longer than the deadline: the reservation is not binding.
    const loose = createUpstreamStallWatch({
      deadlineMs: 120_000,
      fallbackDeadlineAt: now + 600_000,
      provider: "p",
      model: "m",
    });
    loose.beginAttempt();
    loose.markHeaders(true);
    assert.equal(loose.reservedCapMs(), Infinity);
    loose.dispose();

    const none = createUpstreamStallWatch({ deadlineMs: 120_000, provider: "p", model: "m" });
    none.beginAttempt();
    none.markHeaders(true);
    assert.equal(none.reservedCapMs(), Infinity);
    none.dispose();
  } finally {
    Date.now = originalNow;
  }
});
