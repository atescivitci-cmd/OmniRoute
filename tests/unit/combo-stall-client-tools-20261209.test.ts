/**
 * ROUTING_STALL_DEADLINE_CLIENT_TOOLS end to end (production path: route handler -> combo ->
 * routing guard -> chatCore -> real openai executor -> real fetch, local server as the provider).
 *
 * Live 2026-12-08: Headroom adds its headroom_retrieve function tool to every non-streaming chat.
 * A tool made the request ineligible for the first-attempt fallback reservation, so a silent first
 * target held the whole 65 s and the caller saw a 504 with no failover. With the flag on, plain
 * client function tools no longer block the reservation; every other tool shape, tool history and
 * the flag-off case keep the old refusal.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import test from "node:test";
import assert from "node:assert/strict";

// Never touch a real data directory: this file writes usage rows.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "combo-stall-client-tools-"));
process.env.DATA_DIR = dataDir;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.APP_LOG_TO_FILE = "false";
// Readiness's own timeout is read at module load; keep it below the stall deadline.
process.env.STREAM_READINESS_TIMEOUT_MS = "500";

const { POST: postChat } = await import("../../src/app/api/v1/chat/completions/route.ts");
const { createProviderConnection, deleteProviderConnection } =
  await import("../../src/lib/db/providers.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const { getDbInstance, resetDbInstance } = await import("../../src/lib/db/core.ts");
const { resetAllCircuitBreakers } = await import("../../src/shared/utils/circuitBreaker.ts");
const { clearAllModelLockouts } = await import("../../open-sse/services/accountFallback.ts");

test.after(() => {
  delete process.env.ROUTING_STALL_DEADLINE_MS;
  delete process.env.ROUTING_STALL_FAILOVER;
  delete process.env.ROUTING_STALL_DEADLINE_CLIENT_TOOLS;
  resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

type Behaviour =
  | "hold-headers" // accepts the request, never sends headers
  | "headers-then-silent" // 200 + event-stream headers and a ping, then nothing
  | "content-then-silent" // one real content event, then nothing
  | "answer";

function chunk(model: string, delta: Record<string, unknown>, finish: string | null = null) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-failover",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

async function setup(
  behaviours: Record<string, Behaviour>,
  comboExtra: Record<string, unknown> = {}
) {
  resetAllCircuitBreakers();
  clearAllModelLockouts();
  // Each test starts from a clean outcome history too: since 2026-11-29 a recent stall of a model
  // demotes it for the same request class (failureEvidence.ts), so an earlier test's stall rows
  // would otherwise reorder this test's targets.
  getDbInstance().prepare("DELETE FROM usage_history").run();
  const calls: string[] = [];
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (part) => (raw += part));
    req.on("end", () => {
      let model = "";
      let streaming = true;
      try {
        model = String(JSON.parse(raw).model || "");
        streaming = JSON.parse(raw).stream !== false;
      } catch {
        /* not JSON */
      }
      calls.push(model);
      bodies.push(raw);
      const behaviour = behaviours[model] ?? "answer";
      if (behaviour === "hold-headers") return;
      if (!streaming && behaviour === "answer") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "json-test",
            object: "chat.completion",
            model,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: JSON.stringify({ reply: "real alternative reply" }),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 8, total_tokens: 13 },
          })
        );
        return;
      }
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
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-failover",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        })}\n\n`
      );
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const connection = await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: `failover-${stamp}`,
    apiKey: `sk-failover-${stamp}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData: { baseUrl: `http://127.0.0.1:${port}/v1` },
  });
  const comboName = `failover-combo-${stamp}`;
  await createCombo({
    name: comboName,
    strategy: "priority",
    models: Object.keys(behaviours).map((model) => ({
      model: `openai/${model}`,
      provider: "openai",
    })),
    config: { maxRetries: 1 },
    ...comboExtra,
  });
  const stop = async () => {
    await deleteProviderConnection(String(connection.id));
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve(null)));
  };
  return { connectionId: String(connection.id), comboName, calls, bodies, stop };
}

const { isStallDeadlineClientToolsEnabled, withoutPlainClientFunctionTools } =
  await import("../../open-sse/services/combo/stallFailover.ts");

/** Reads what arrives until the stream ends or errors (a client abort ends it with an error). */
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
    /* the client left */
  }
  return text;
}

async function readAll(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

const HEADROOM_TOOL = {
  type: "function",
  function: {
    name: "headroom_retrieve",
    description: "Retrieve compressed content",
    parameters: { type: "object", properties: { hash: { type: "string" } }, required: ["hash"] },
  },
};
const HOSTED_TOOL = { type: "web_search_20250305", name: "web_search", max_uses: 1 };

type UsageRow = { model: string; status: string; success: number; error_code: string | null };

async function usageRows(connectionId: string): Promise<UsageRow[]> {
  await new Promise((resolve) => setTimeout(resolve, 800)); // usage writes are not awaited
  return getDbInstance()
    .prepare(
      "SELECT model, status, success, error_code FROM usage_history WHERE connection_id = ? ORDER BY id"
    )
    .all(connectionId) as UsageRow[];
}

function setFlags(clientTools: boolean) {
  process.env.ROUTING_STALL_DEADLINE_MS = "120000";
  process.env.ROUTING_STALL_FAILOVER = "1";
  if (clientTools) process.env.ROUTING_STALL_DEADLINE_CLIENT_TOOLS = "1";
  else delete process.env.ROUTING_STALL_DEADLINE_CLIENT_TOOLS;
}

function structuredRequest(comboName: string, extra: Record<string, unknown>) {
  return new Request("http://localhost/api/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: comboName,
      stream: false,
      max_tokens: 64,
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "Return a JSON trip reply" }],
      ...extra,
    }),
  });
}

const COMBO_CONFIG = {
  config: { maxRetries: 1, comboTimeoutMs: 5000, deadlineAwareRouting: true },
};

test("flag on, plain client function tool: a silent first target is cut and ONE failover keeps the tool", async () => {
  setFlags(true);
  const run = await setup({ "gpt-4o": "hold-headers", "gpt-4o-mini": "answer" }, COMBO_CONFIG);
  try {
    const start = Date.now();
    const response = await postChat(structuredRequest(run.comboName, { tools: [HEADROOM_TOOL] }));
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    assert.match(data.choices[0].message.content, /real alternative reply/);
    assert.deepEqual(run.calls, ["gpt-4o", "gpt-4o-mini"]);
    assert.ok(Date.now() - start < 5000, "answered inside the route budget");
    const first = JSON.parse(run.bodies[0]);
    const second = JSON.parse(run.bodies[1]);
    assert.equal(first.tools?.[0]?.function?.name, "headroom_retrieve");
    assert.equal(
      second.tools?.[0]?.function?.name,
      "headroom_retrieve",
      "tool intact on the replay"
    );
    const rows = await usageRows(run.connectionId);
    assert.ok(rows.some((r) => r.model === "gpt-4o" && r.error_code === "upstream_stalled"));
  } finally {
    setFlags(false);
    await run.stop();
  }
});

test("flag on, both targets silent: exactly one failover, never a third attempt", async () => {
  setFlags(true);
  const run = await setup(
    { "gpt-4o": "hold-headers", "gpt-4o-mini": "hold-headers", "gpt-4.1": "answer" },
    { config: { maxRetries: 1, comboTimeoutMs: 3000, deadlineAwareRouting: true } }
  );
  try {
    const response = await postChat(structuredRequest(run.comboName, { tools: [HEADROOM_TOOL] }));
    assert.notEqual(response.status, 200);
    await readAll(response);
    assert.deepEqual(run.calls, ["gpt-4o", "gpt-4o-mini"]);
  } finally {
    setFlags(false);
    await run.stop();
  }
});

test("flag OFF: the same request is not cut and not replayed (byte-identical to before)", async () => {
  setFlags(false);
  const run = await setup(
    { "gpt-4o": "hold-headers", "gpt-4o-mini": "answer" },
    { config: { maxRetries: 1, comboTimeoutMs: 2500, deadlineAwareRouting: true } }
  );
  try {
    const response = await postChat(structuredRequest(run.comboName, { tools: [HEADROOM_TOOL] }));
    assert.notEqual(response.status, 200);
    await readAll(response);
    assert.deepEqual(run.calls, ["gpt-4o"]);
  } finally {
    await run.stop();
  }
});

const REFUSED: Array<[string, Record<string, unknown>]> = [
  ["a provider-executed tool", { tools: [HEADROOM_TOOL, HOSTED_TOOL] }],
  [
    "a function tool with extra keys",
    { tools: [{ ...HEADROOM_TOOL, cache_control: { type: "ephemeral" } }] },
  ],
  [
    "tool history in the conversation",
    {
      tools: [HEADROOM_TOOL],
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: { name: "headroom_retrieve", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: "c1", content: "result" },
        { role: "user", content: "Return a JSON trip reply" },
      ],
    },
  ],
];
for (const [label, extra] of REFUSED) {
  test(`flag on, ${label}: no reservation, no replay`, async () => {
    setFlags(true);
    const run = await setup(
      { "gpt-4o": "hold-headers", "gpt-4o-mini": "answer" },
      { config: { maxRetries: 1, comboTimeoutMs: 2500, deadlineAwareRouting: true } }
    );
    try {
      const response = await postChat(structuredRequest(run.comboName, extra));
      assert.notEqual(response.status, 200);
      await readAll(response);
      assert.deepEqual(run.calls, ["gpt-4o"]);
    } finally {
      setFlags(false);
      await run.stop();
    }
  });
}

test("flag helper: needs the stall failover too; plain function tools only", () => {
  assert.equal(isStallDeadlineClientToolsEnabled({}), false);
  assert.equal(
    isStallDeadlineClientToolsEnabled({ ROUTING_STALL_DEADLINE_CLIENT_TOOLS: "1" }),
    false,
    "no stall failover configured"
  );
  assert.equal(
    isStallDeadlineClientToolsEnabled({
      ROUTING_STALL_DEADLINE_CLIENT_TOOLS: "1",
      ROUTING_STALL_FAILOVER: "1",
      ROUTING_STALL_DEADLINE_MS: "1000",
    }),
    true
  );
  const base = { model: "m", messages: [] };
  assert.deepEqual(withoutPlainClientFunctionTools({ ...base, tools: [HEADROOM_TOOL] }), base);
  assert.equal(withoutPlainClientFunctionTools(base), null);
  assert.equal(withoutPlainClientFunctionTools({ ...base, tools: [] }), null);
  assert.equal(withoutPlainClientFunctionTools({ ...base, tools: [HOSTED_TOOL] }), null);
  assert.equal(
    withoutPlainClientFunctionTools({ ...base, tools: [{ type: "function", function: {} }] }),
    null
  );
  assert.equal(
    withoutPlainClientFunctionTools({ ...base, tools: [{ name: "x", input_schema: {} }] }),
    null
  );
});
