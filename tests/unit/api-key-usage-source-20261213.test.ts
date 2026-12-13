/**
 * Per-key usage source: an API key can mark ALL of its requests as probe traffic.
 *
 * Contract pinned here:
 *  - the setting lives in the existing key_value store (no migration), is changed through the
 *    authenticated key-management API, is validated, and is visible in GET /api/keys;
 *  - a request authenticated by a marked key writes every usage_history and call_logs row with
 *    source = routing-canary (success, upstream failure, stream completion, stream cut, client
 *    abort, policy rejection), while the rows keep their api key attribution;
 *  - a key that is not marked, and a request with no key, still write source NULL;
 *  - the tag changes only the label: the request is routed and billed like any other, spend still
 *    counts toward budgets, and the selector's evidence filter (ROUTING_CANARY_NOT_EVIDENCE) is
 *    the same one that already applies to the canary's own rows.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The pino logger writes from a worker thread, so its output cannot be captured from this
// process. Point its file target at a temp file before anything imports the logger, and read that.
const appLogPath = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-usage-source-log-")),
  "app.log"
);
process.env.APP_LOG_TO_FILE = "true";
process.env.APP_LOG_FILE_PATH = appLogPath;

import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("api-key-usage-source");
const { handleChat, buildRequest, buildOpenAIResponse, resetStorage, seedConnection, seedApiKey } =
  harness;

const core = await import("../../src/lib/db/core.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const combosDb = await import("../../src/lib/db/combos.ts");
const costRules = await import("../../src/domain/costRules.ts");
const { getModelLatencyStats } = await import("../../src/lib/usageDb.ts");
const { updateKeyPermissionsSchema } = await import("../../src/shared/validation/schemas/keys.ts");
const keysRoute = await import("../../src/app/api/keys/route.ts");
const keyRoute = await import("../../src/app/api/keys/[id]/route.ts");
const { USAGE_SOURCE_ROUTING_CANARY, API_KEY_USAGE_SOURCES } =
  await import("../../src/shared/constants/usageSource.ts");

const db = () => core.getDbInstance();

type SourceRow = { source: string | null; api_key_id: string | null; api_key_name: string | null };

function usageRows(): SourceRow[] {
  return db()
    .prepare("SELECT source, api_key_id, api_key_name FROM usage_history ORDER BY id")
    .all() as SourceRow[];
}

function callLogRows(): SourceRow[] {
  return db()
    .prepare("SELECT source, api_key_id, api_key_name FROM call_logs ORDER BY rowid")
    .all() as SourceRow[];
}

async function waitForRows(table: "usage" | "calls", min = 1, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const rows = table === "usage" ? usageRows() : callLogRows();
    if (rows.length >= min) {
      // Let any sibling writer for the same request land before the caller asserts.
      await new Promise((r) => setTimeout(r, 60));
      return table === "usage" ? usageRows() : callLogRows();
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return table === "usage" ? usageRows() : callLogRows();
}

async function markedKey(name = "probe-helper-test") {
  const key = await seedApiKey({ name });
  const ok = await apiKeysDb.updateApiKeyPermissions(key.id, {
    usageSource: USAGE_SOURCE_ROUTING_CANARY,
  });
  assert.equal(ok, true);
  return key;
}

function chatBody(extra: Record<string, unknown> = {}) {
  return {
    model: "openai/gpt-4o-mini",
    stream: false,
    messages: [{ role: "user", content: "key usage source probe" }],
    ...extra,
  };
}

function sseChunk(delta: Record<string, unknown>, finish: string | null = null, extra = {}) {
  return `data: ${JSON.stringify({
    id: "chatcmpl_stream",
    object: "chat.completion.chunk",
    model: "gpt-4o-mini",
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  })}\n\n`;
}

function streamingUpstream(opts: { cutAfterFirstChunk?: boolean } = {}) {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(sseChunk({ role: "assistant", content: "hel" })));
        if (opts.cutAfterFirstChunk) {
          await new Promise((r) => setTimeout(r, 20));
          controller.error(new Error("upstream connection reset"));
          return;
        }
        controller.enqueue(encoder.encode(sseChunk({ content: "lo" })));
        controller.enqueue(
          encoder.encode(
            sseChunk({}, "stop", {
              usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
            })
          )
        );
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

test.beforeEach(async () => {
  await resetStorage();
});

test.after(async () => {
  await harness.cleanup();
});

// ───────────────────────────── validation ─────────────────────────────

test("schema accepts the probe source and null, and rejects anything else", () => {
  assert.deepEqual([...API_KEY_USAGE_SOURCES], [USAGE_SOURCE_ROUTING_CANARY]);
  assert.equal(
    updateKeyPermissionsSchema.safeParse({ usageSource: USAGE_SOURCE_ROUTING_CANARY }).success,
    true
  );
  assert.equal(updateKeyPermissionsSchema.safeParse({ usageSource: null }).success, true);
  for (const junk of ["", "other", "ROUTING-CANARY", 5, true, {}, ["routing-canary"]]) {
    assert.equal(
      updateKeyPermissionsSchema.safeParse({ usageSource: junk }).success,
      false,
      `accepted ${JSON.stringify(junk)}`
    );
  }
  // An empty patch is still rejected: usageSource only counts when it is actually present.
  assert.equal(updateKeyPermissionsSchema.safeParse({}).success, false);
});

// ───────────────────────────── storage and API ─────────────────────────────

test("the setting round-trips through the db module and defaults to null", async () => {
  const key = await seedApiKey({ name: "roundtrip" });
  assert.equal((await apiKeysDb.getApiKeyById(key.id))?.usageSource, null);

  assert.equal(
    await apiKeysDb.updateApiKeyPermissions(key.id, { usageSource: USAGE_SOURCE_ROUTING_CANARY }),
    true
  );
  assert.equal((await apiKeysDb.getApiKeyById(key.id))?.usageSource, USAGE_SOURCE_ROUTING_CANARY);
  const listed = (await apiKeysDb.getApiKeys()).find((k: { id?: string }) => k.id === key.id);
  assert.equal(listed?.usageSource, USAGE_SOURCE_ROUTING_CANARY);
  // The metadata the request path reads is invalidated by the write, not served stale.
  const meta = await apiKeysDb.getApiKeyMetadata(key.key);
  assert.equal(meta?.usageSource, USAGE_SOURCE_ROUTING_CANARY);

  assert.equal(await apiKeysDb.updateApiKeyPermissions(key.id, { usageSource: null }), true);
  assert.equal((await apiKeysDb.getApiKeyById(key.id))?.usageSource, null);
  assert.equal((await apiKeysDb.getApiKeyMetadata(key.key))?.usageSource, null);
});

test("it needs no schema change: the value is a key_value row, removed with the key", async () => {
  const key = await seedApiKey({ name: "kv" });
  await apiKeysDb.updateApiKeyPermissions(key.id, { usageSource: USAGE_SOURCE_ROUTING_CANARY });
  const row = db()
    .prepare("SELECT namespace, key, value FROM key_value WHERE key = ?")
    .get(key.id) as { namespace: string; key: string; value: string } | undefined;
  assert.ok(row, "stored in key_value");
  assert.equal(row.namespace, "apiKeyUsageSource");
  assert.equal(row.value, USAGE_SOURCE_ROUTING_CANARY);

  assert.equal(await apiKeysDb.deleteApiKey(key.id), true);
  const after = db().prepare("SELECT 1 FROM key_value WHERE key = ?").get(key.id);
  assert.equal(after, undefined);
});

test("an unknown key id is not created by a usageSource patch", async () => {
  const ok = await apiKeysDb.updateApiKeyPermissions("no-such-key", {
    usageSource: USAGE_SOURCE_ROUTING_CANARY,
  });
  assert.equal(ok, false);
  assert.equal(db().prepare("SELECT 1 FROM key_value WHERE key = 'no-such-key'").get(), undefined);
});

test("a stored value that is not a known source is ignored, never applied", async () => {
  const key = await seedApiKey({ name: "junk-stored" });
  db()
    .prepare("INSERT INTO key_value (namespace, key, value) VALUES ('apiKeyUsageSource', ?, ?)")
    .run(key.id, "something-else");
  apiKeysDb.resetApiKeyState();
  assert.equal((await apiKeysDb.getApiKeyById(key.id))?.usageSource, null);
  assert.equal((await apiKeysDb.getApiKeyMetadata(key.key))?.usageSource, null);
});

test("updateApiKeyPermissions: scopes-only, usageSource-only, both and neither", async () => {
  const key = await seedApiKey({ name: "update-matrix" });

  // scopes only: must still be stored (regression: it was once swallowed by the usageSource branch)
  assert.equal(await apiKeysDb.updateApiKeyPermissions(key.id, { scopes: ["manage"] }), true);
  let row = await apiKeysDb.getApiKeyById(key.id);
  assert.deepEqual(row?.scopes, ["manage"]);
  assert.equal(row?.usageSource, null);

  // usageSource only: stored, scopes untouched
  assert.equal(
    await apiKeysDb.updateApiKeyPermissions(key.id, { usageSource: USAGE_SOURCE_ROUTING_CANARY }),
    true
  );
  row = await apiKeysDb.getApiKeyById(key.id);
  assert.deepEqual(row?.scopes, ["manage"]);
  assert.equal(row?.usageSource, USAGE_SOURCE_ROUTING_CANARY);

  // both together
  assert.equal(
    await apiKeysDb.updateApiKeyPermissions(key.id, { scopes: [], usageSource: null }),
    true
  );
  row = await apiKeysDb.getApiKeyById(key.id);
  assert.deepEqual(row?.scopes, []);
  assert.equal(row?.usageSource, null);
  assert.equal(
    await apiKeysDb.updateApiKeyPermissions(key.id, {
      scopes: ["manage"],
      usageSource: USAGE_SOURCE_ROUTING_CANARY,
    }),
    true
  );
  row = await apiKeysDb.getApiKeyById(key.id);
  assert.deepEqual(row?.scopes, ["manage"]);
  assert.equal(row?.usageSource, USAGE_SOURCE_ROUTING_CANARY);

  // neither: nothing to do
  assert.equal(await apiKeysDb.updateApiKeyPermissions(key.id, {}), false);

  // scopes-only through the PATCH route as well
  const res = await keyRoute.PATCH(
    new Request(`http://localhost/api/keys/${key.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scopes: ["read"] }),
    }),
    { params: Promise.resolve({ id: key.id }) }
  );
  assert.equal(res.status, 200);
  assert.deepEqual((await apiKeysDb.getApiKeyById(key.id))?.scopes, ["read"]);
  assert.equal((await apiKeysDb.getApiKeyById(key.id))?.usageSource, USAGE_SOURCE_ROUTING_CANARY);
});

test("PATCH /api/keys/[id] sets and clears it; GET /api/keys and GET /api/keys/[id] show it", async () => {
  const key = await seedApiKey({ name: "api-roundtrip" });
  const other = await seedApiKey({ name: "api-untouched" });
  const ctx = { params: Promise.resolve({ id: key.id }) };
  const patch = (body: unknown) =>
    keyRoute.PATCH(
      new Request(`http://localhost/api/keys/${key.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      ctx
    );

  const set = await patch({ usageSource: USAGE_SOURCE_ROUTING_CANARY });
  assert.equal(set.status, 200);
  assert.equal((await set.json()).usageSource, USAGE_SOURCE_ROUTING_CANARY);

  const list = await keysRoute.GET(new Request("http://localhost/api/keys"));
  const listBody = (await list.json()) as { keys: Array<{ id: string; usageSource: unknown }> };
  assert.equal(
    listBody.keys.find((k) => k.id === key.id)?.usageSource,
    USAGE_SOURCE_ROUTING_CANARY
  );
  assert.equal(listBody.keys.find((k) => k.id === other.id)?.usageSource, null);

  const one = await keyRoute.GET(new Request(`http://localhost/api/keys/${key.id}`), ctx);
  assert.equal((await one.json()).usageSource, USAGE_SOURCE_ROUTING_CANARY);

  const cleared = await patch({ usageSource: null });
  assert.equal(cleared.status, 200);
  const again = await keyRoute.GET(new Request(`http://localhost/api/keys/${key.id}`), ctx);
  assert.equal((await again.json()).usageSource, null);
});

test("PATCH /api/keys/[id] rejects a junk usageSource with 400 and changes nothing", async () => {
  const key = await seedApiKey({ name: "api-junk" });
  const res = await keyRoute.PATCH(
    new Request(`http://localhost/api/keys/${key.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ usageSource: "totally-made-up" }),
    }),
    { params: Promise.resolve({ id: key.id }) }
  );
  assert.equal(res.status, 400);
  assert.equal((await apiKeysDb.getApiKeyById(key.id))?.usageSource, null);
});

// ───────────────────────────── row tagging on every path ─────────────────────────────

test("a marked key's successful request tags usage_history and call_logs, keeping attribution", async () => {
  await seedConnection("openai", { apiKey: "sk-openai-usage-source-ok" });
  const key = await markedKey("probe-helper-ok");
  globalThis.fetch = async () => buildOpenAIResponse("hello");

  const res = await handleChat(buildRequest({ authKey: key.key, body: chatBody() }));
  assert.equal(res.status, 200);
  await res.text();

  const usage = await waitForRows("usage");
  assert.ok(usage.length >= 1, "a usage_history row was written");
  for (const row of usage) {
    assert.equal(row.source, USAGE_SOURCE_ROUTING_CANARY);
    assert.equal(row.api_key_id, key.id, "still attributable by key id");
    assert.equal(row.api_key_name, "probe-helper-ok", "still attributable by key name");
  }
  const logs = await waitForRows("calls");
  assert.ok(logs.length >= 1, "a call_logs row was written");
  for (const row of logs) {
    assert.equal(row.source, USAGE_SOURCE_ROUTING_CANARY);
    assert.equal(row.api_key_id, key.id);
  }
});

test("a marked key's upstream failure is tagged too, and the error stays honest", async () => {
  await seedConnection("openai", { apiKey: "sk-openai-usage-source-fail" });
  const key = await markedKey("probe-helper-fail");
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ error: { message: "upstream exploded", type: "server_error" } }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }
    );

  const res = await handleChat(buildRequest({ authKey: key.key, body: chatBody() }));
  assert.ok(res.status >= 500, `the failure reaches the caller as a failure, got ${res.status}`);
  await res.text();

  const usage = await waitForRows("usage");
  assert.ok(usage.length >= 1);
  assert.ok(
    usage.some((r) => r.api_key_id === key.id),
    "the failure row is attributed to the key"
  );
  for (const row of usage) assert.equal(row.source, USAGE_SOURCE_ROUTING_CANARY);
  const logs = await waitForRows("calls");
  assert.ok(logs.length >= 1);
  for (const row of logs) assert.equal(row.source, USAGE_SOURCE_ROUTING_CANARY);
});

test("a marked key's completed stream is tagged", async () => {
  await seedConnection("openai", { apiKey: "sk-openai-usage-source-stream" });
  const key = await markedKey("probe-helper-stream");
  globalThis.fetch = async () => streamingUpstream();

  const res = await handleChat(
    buildRequest({ authKey: key.key, body: chatBody({ stream: true }) })
  );
  assert.equal(res.status, 200);
  await res.text();

  const usage = await waitForRows("usage");
  assert.ok(usage.length >= 1);
  for (const row of usage) {
    assert.equal(row.source, USAGE_SOURCE_ROUTING_CANARY);
    assert.equal(row.api_key_id, key.id);
  }
  for (const row of await waitForRows("calls")) {
    assert.equal(row.source, USAGE_SOURCE_ROUTING_CANARY);
  }
});

test("a marked key's stream cut by the upstream is tagged", async () => {
  await seedConnection("openai", { apiKey: "sk-openai-usage-source-cut" });
  const key = await markedKey("probe-helper-cut");
  globalThis.fetch = async () => streamingUpstream({ cutAfterFirstChunk: true });

  const res = await handleChat(
    buildRequest({ authKey: key.key, body: chatBody({ stream: true }) })
  );
  try {
    await res.text();
  } catch {
    /* a cut stream may error the body; the row is what matters */
  }

  const usage = await waitForRows("usage");
  assert.ok(usage.length >= 1, "the cut stream wrote a row");
  for (const row of usage) {
    assert.equal(row.source, USAGE_SOURCE_ROUTING_CANARY);
    assert.equal(row.api_key_id, key.id);
  }
});

test("a marked key's client abort mid-stream is tagged", async () => {
  await seedConnection("openai", { apiKey: "sk-openai-usage-source-abort" });
  const key = await markedKey("probe-helper-abort");
  const encoder = new TextEncoder();
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(sseChunk({ role: "assistant", content: "hel" })));
          // never finishes: the client walks away
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream" } }
    );

  const res = await handleChat(
    buildRequest({ authKey: key.key, body: chatBody({ stream: true }) })
  );
  const reader = res.body!.getReader();
  await reader.read();
  await reader.cancel("client left");

  const usage = await waitForRows("usage", 1, 5000);
  assert.ok(usage.length >= 1, "the abort wrote a row");
  for (const row of usage) {
    assert.equal(row.source, USAGE_SOURCE_ROUTING_CANARY);
    assert.equal(row.api_key_id, key.id);
  }
});

// A disconnect is signalled from outside the request: a socket close, an abort fired by the caller,
// a stream cancelled by the consumer. Those callbacks do not run inside the request's async
// context, so the tag only sticks where the handler binds it again. The harness calls handleChat
// directly, so a signal aborted from test code (never from inside handleChat) is a foreign
// context exactly like a socket that closes.
async function foreignDisconnect(mode: "signal-abort" | "reader-cancel") {
  await seedConnection("openai", { apiKey: `sk-openai-usage-source-${mode}` });
  const key = await markedKey(`probe-helper-${mode}`);
  const encoder = new TextEncoder();
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(sseChunk({ role: "assistant", content: "hel" })));
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream" } }
    );

  const ac = new AbortController();
  const req = new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key.key}` },
    body: JSON.stringify(chatBody({ stream: true })),
    signal: ac.signal,
  });
  const res = await handleChat(req);
  const reader = res.body!.getReader();
  await reader.read();
  // Leave the request's async context entirely before the client goes away.
  await new Promise<void>((resolve) => {
    setTimeout(() => {
      if (mode === "signal-abort") ac.abort(new Error("client gone"));
      else void reader.cancel("client left");
      resolve();
    }, 20);
  });
  const usage = await waitForRows("usage", 1, 5000);
  const calls = await waitForRows("calls", 1, 5000);
  return { key, usage, calls };
}

for (const mode of ["signal-abort", "reader-cancel"] as const) {
  test(`a marked key's foreign-context disconnect (${mode}) tags usage AND call log rows`, async () => {
    const { key, usage, calls } = await foreignDisconnect(mode);
    assert.ok(usage.length >= 1, "the disconnect wrote a usage row");
    assert.ok(calls.length >= 1, "the disconnect wrote a call log row");
    for (const [table, rows] of [
      ["usage_history", usage],
      ["call_logs", calls],
    ] as const) {
      for (const row of rows) {
        assert.equal(row.source, USAGE_SOURCE_ROUTING_CANARY, `${table} row is tagged`);
        assert.equal(row.api_key_id, key.id, `${table} row keeps its key`);
      }
    }
  });
}

test("a failing key metadata lookup logs a warning, serves the request untagged and leaks no key", async () => {
  await seedConnection("openai", { apiKey: "sk-openai-usage-source-lookup" });
  const key = await markedKey("probe-helper-lookup");
  globalThis.fetch = async () => buildOpenAIResponse("served");

  // A transient database error (a busy lock) on the setting lookup, once. The next read works, so
  // the request itself is served normally: only the tag is lost, and that must be said out loud.
  const database = db() as any;
  const realPrepare = database.prepare.bind(database);
  let failures = 0;
  database.prepare = (sql: string) => {
    if (failures === 0 && /key_value/.test(sql) && /apiKeyUsageSource|namespace/.test(sql)) {
      failures += 1;
      throw new Error("SQLITE_BUSY: database is locked");
    }
    return realPrepare(sql);
  };
  let res: Response;
  try {
    res = await handleChat(buildRequest({ authKey: key.key, body: chatBody() }));
  } finally {
    database.prepare = realPrepare;
  }
  assert.equal(failures, 1, "the lookup failed once");
  assert.equal(res.status, 200, "fail open: the request is still served");
  await res.text();

  let logged = "";
  for (let i = 0; i < 80 && !logged.includes("Per-key usage source lookup failed"); i++) {
    await new Promise((r) => setTimeout(r, 50));
    logged = fs.existsSync(appLogPath) ? fs.readFileSync(appLogPath, "utf8") : "";
  }
  assert.match(logged, /Per-key usage source lookup failed/, "a warning is logged");
  assert.match(logged, /SQLITE_BUSY/, "with the error message");
  assert.ok(!logged.includes(key.key), "the key itself is never logged");
});

test("a marked key's policy refusal makes no upstream call and leaves no untagged row", async () => {
  await seedConnection("openai", { apiKey: "sk-openai-usage-source-reject" });
  const key = await markedKey("probe-helper-reject");
  // Only a different model is allowed, so this request is refused before any upstream call.
  await apiKeysDb.updateApiKeyPermissions(key.id, {
    allowedModels: ["anthropic/claude-3-7-sonnet"],
  });
  let upstreamCalls = 0;
  globalThis.fetch = async () => {
    upstreamCalls += 1;
    return buildOpenAIResponse("never");
  };

  const res = await handleChat(buildRequest({ authKey: key.key, body: chatBody() }));
  assert.equal(res.status, 403);
  await res.text();
  assert.equal(upstreamCalls, 0, "the tag does not turn a refusal into an upstream call");
  // Any row a refusal writes carries the tag; none must be written untagged.
  await new Promise((r) => setTimeout(r, 150));
  for (const row of usageRows()) assert.equal(row.source, USAGE_SOURCE_ROUTING_CANARY);
  for (const row of callLogRows()) assert.equal(row.source, USAGE_SOURCE_ROUTING_CANARY);
});

test("a marked key's combo request is tagged on success and when every target fails", async () => {
  await seedConnection("openai", { apiKey: "sk-openai-usage-source-combo" });
  await combosDb.createCombo({
    name: "probe-key-combo",
    strategy: "priority",
    models: [{ model: "openai/gpt-4o-mini", provider: "openai" }],
  });
  const key = await markedKey("probe-helper-combo");

  globalThis.fetch = async () => buildOpenAIResponse("combo ok");
  const ok = await handleChat(
    buildRequest({ authKey: key.key, body: chatBody({ model: "probe-key-combo" }) })
  );
  assert.equal(ok.status, 200);
  await ok.text();
  const okRows = await waitForRows("usage");
  assert.ok(okRows.length >= 1);
  for (const row of okRows) assert.equal(row.source, USAGE_SOURCE_ROUTING_CANARY);

  const before = usageRows().length;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: { message: "combo target down" } }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  const failed = await handleChat(
    buildRequest({ authKey: key.key, body: chatBody({ model: "probe-key-combo" }) })
  );
  assert.notEqual(failed.status, 200, "the combo failure reaches the caller as a failure");
  await failed.text();
  const failRows = await waitForRows("usage", before + 1);
  assert.ok(failRows.length > before, "the failed combo request wrote rows");
  for (const row of failRows) {
    assert.equal(row.source, USAGE_SOURCE_ROUTING_CANARY);
    assert.equal(row.api_key_id, key.id);
  }
  for (const row of await waitForRows("calls")) {
    assert.equal(row.source, USAGE_SOURCE_ROUTING_CANARY);
  }
});

// ───────────────────────────── default off ─────────────────────────────

test("a key that is not marked still writes source NULL on success, failure and stream", async () => {
  await seedConnection("openai", { apiKey: "sk-openai-usage-source-plain" });
  const key = await seedApiKey({ name: "ordinary-client" });

  globalThis.fetch = async () => buildOpenAIResponse("ok");
  const ok = await handleChat(buildRequest({ authKey: key.key, body: chatBody() }));
  assert.equal(ok.status, 200);
  await ok.text();

  globalThis.fetch = async () => streamingUpstream();
  const stream = await handleChat(
    buildRequest({ authKey: key.key, body: chatBody({ stream: true }) })
  );
  await stream.text();

  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: { message: "boom" } }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  const failed = await handleChat(buildRequest({ authKey: key.key, body: chatBody() }));
  await failed.text();

  const usage = await waitForRows("usage", 3);
  assert.ok(usage.length >= 3);
  for (const row of usage) {
    assert.equal(row.source, null);
    assert.equal(row.api_key_id, key.id);
  }
  const logs = await waitForRows("calls", 3);
  for (const row of logs) assert.equal(row.source, null);
});

test("a request with no key at all still writes source NULL", async () => {
  await seedConnection("openai", { apiKey: "sk-openai-usage-source-nokey" });
  globalThis.fetch = async () => buildOpenAIResponse("ok");
  const res = await handleChat(buildRequest({ body: chatBody() }));
  assert.equal(res.status, 200);
  await res.text();
  const usage = await waitForRows("usage");
  assert.ok(usage.length >= 1);
  for (const row of usage) assert.equal(row.source, null);
});

test("marking one key leaves a second key's rows untagged", async () => {
  await seedConnection("openai", { apiKey: "sk-openai-usage-source-two" });
  const probe = await markedKey("probe-helper-two");
  const plain = await seedApiKey({ name: "ordinary-two" });
  globalThis.fetch = async () => buildOpenAIResponse("ok");

  await (await handleChat(buildRequest({ authKey: probe.key, body: chatBody() }))).text();
  await (await handleChat(buildRequest({ authKey: plain.key, body: chatBody() }))).text();
  await waitForRows("usage", 2);

  const rows = usageRows();
  assert.equal(
    rows
      .filter((r) => r.api_key_id === probe.id)
      .every((r) => r.source === USAGE_SOURCE_ROUTING_CANARY),
    true
  );
  assert.equal(
    rows.filter((r) => r.api_key_id === plain.id).every((r) => r.source === null),
    true
  );
  assert.ok(rows.some((r) => r.api_key_id === probe.id));
  assert.ok(rows.some((r) => r.api_key_id === plain.id));
});

// ───────────────────────────── only the label changes ─────────────────────────────

test("a marked key still hits the real upstream and a budget still stops it", async () => {
  await seedConnection("openai", { apiKey: "sk-openai-usage-source-budget" });
  const key = await markedKey("probe-helper-budget");
  let upstreamCalls = 0;
  globalThis.fetch = async () => {
    upstreamCalls += 1;
    return buildOpenAIResponse("ok");
  };

  const first = await handleChat(buildRequest({ authKey: key.key, body: chatBody() }));
  assert.equal(first.status, 200);
  await first.text();
  assert.equal(upstreamCalls, 1, "a marked key's request reaches the real upstream");

  costRules.setBudget(key.id, { dailyLimitUsd: 1, warningThreshold: 0.5 });
  costRules.recordCost(key.id, 2);
  const blocked = await handleChat(buildRequest({ authKey: key.key, body: chatBody() }));
  assert.equal(blocked.status, 429, "a marked key does not escape its budget");
  await blocked.text();
  assert.equal(upstreamCalls, 1, "no upstream call once the budget is exhausted");
});

test("the selector's evidence filter drops marked rows only when asked, like canary rows", async () => {
  await seedConnection("openai", { apiKey: "sk-openai-usage-source-evidence" });
  const probe = await markedKey("probe-helper-evidence");
  globalThis.fetch = async () => buildOpenAIResponse("ok");
  await (await handleChat(buildRequest({ authKey: probe.key, body: chatBody() }))).text();
  await waitForRows("usage");

  const all = await getModelLatencyStats({ windowHours: 24, minSamples: 1 });
  const excluded = await getModelLatencyStats({
    windowHours: 24,
    minSamples: 1,
    excludeRoutingCanary: true,
  });
  const model = Object.keys(all).find((k) => k.includes("gpt-4o-mini"));
  assert.ok(model, "the row is visible to the default reader");
  assert.equal(all[model].totalRequests >= 1, true);
  assert.equal(
    Object.keys(excluded).some((k) => k.includes("gpt-4o-mini")),
    false,
    "the ranking evidence filter drops it"
  );
});
