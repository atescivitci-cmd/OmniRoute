/**
 * R4 P5 (2026-11-29): ROUTING_EMPTY_OUTPUT_FAILOVER, default off.
 *
 * Live 2026-11-27 20:03-20:09Z: a pinned tool turn got 26 consecutive 502
 * `upstream_empty_response` replies (complete upstream reply, no usable output) and the guard
 * stopped each with `tool_replay_unqualified`. With the flag on, ONE failover is allowed for that
 * exact, chatCore-marked outcome on a client-tool request; the failed model is excluded for the
 * request and the pin moves to the model that answers. Flag off: the previous outcome exactly.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-empty-output-p5-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "empty-output-p5-test-secret";
assert.ok(process.env.DATA_DIR.startsWith(os.tmpdir()), "DATA_DIR must be a temp dir");

const safety = (await import("../../open-sse/services/combo/routingAttemptSafety.ts")) as Record<
  string,
  unknown
> &
  typeof import("../../open-sse/services/combo/routingAttemptSafety.ts");
const { createRoutingAttemptGuard, isRoutingTerminal } = safety;
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { getDbInstance, resetDbInstance } = await import("../../src/lib/db/core.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { DefaultExecutor } = await import("../../open-sse/executors/default.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");

test.after(() => {
  resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

const FLAG = "ROUTING_EMPTY_OUTPUT_FAILOVER";
async function withFlag<T>(on: boolean, fn: () => Promise<T>): Promise<T> {
  const saved = process.env[FLAG];
  if (on) process.env[FLAG] = "1";
  else delete process.env[FLAG];
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env[FLAG];
    else process.env[FLAG] = saved;
  }
}

const noop = () => {};
const log = { info: noop, warn: noop, debug: noop, error: noop };
const TOOLS = [{ type: "function", function: { name: "edit", parameters: { type: "object" } } }];
const toolBody = () => ({
  model: "x",
  messages: [{ role: "user", content: "edit the file" }],
  tools: TOOLS,
});
const ok = (text = "served") =>
  Response.json({ choices: [{ message: { role: "assistant", content: text } }] });
const emptyReply = (marked: boolean) => () => {
  const response = Response.json(
    {
      error: {
        message: "[codex/m] upstream returned an empty response without usable output",
        code: "upstream_empty_response",
        type: "upstream_response_error",
      },
    },
    { status: 502 }
  );
  const mark = safety.markEmptyOutputCandidate as ((r: Response) => Response) | undefined;
  return marked && mark ? mark(response) : response;
};

async function attempt(body: Record<string, unknown>, make: () => Response, guard = undefined) {
  const g = guard ?? createRoutingAttemptGuard({ body, limit: 5 });
  const result = await g.wrap((async () => make()) as never)(body, "codex/m", {
    provider: "codex",
    connectionId: "codex-conn",
  } as never);
  return { guard: g, result };
}

test("flag ON: a marked empty reply on a client-tool request may fail over once", async () => {
  await withFlag(true, async () => {
    const { guard, result } = await attempt(toolBody(), emptyReply(true));
    assert.equal(isRoutingTerminal(result), false, "the request may move on");
    assert.equal(guard.terminal(), null);
    // The failed model is excluded for the rest of the request, on every connection.
    const again = await guard.wrap((async () => ok()) as never)(toolBody(), "codex/m", {
      provider: "codex",
      connectionId: "codex-conn-2",
    } as never);
    assert.equal(again.status, 400, "failed model is rejected for this request");
    // A second marked empty reply (another model) is not given a second failover.
    const second = await guard.wrap(emptyReply(true) as never)(toolBody(), "gemini/n", {
      provider: "gemini",
      connectionId: "gemini-conn",
    } as never);
    assert.equal(isRoutingTerminal(second), true, "one failover per request");
  });
});

test("flag OFF (default): the marked empty reply keeps the old tool stop", async () => {
  await withFlag(false, async () => {
    const { result } = await attempt(toolBody(), emptyReply(true));
    assert.equal(isRoutingTerminal(result), true);
  });
});

test("flag ON: an UNMARKED 502 (e.g. after bytes were streamed) keeps the old tool stop", async () => {
  await withFlag(true, async () => {
    const { result } = await attempt(toolBody(), emptyReply(false));
    assert.equal(isRoutingTerminal(result), true);
  });
});

test("flag ON: provider-executed tools keep the stop", async () => {
  await withFlag(true, async () => {
    const body = { ...toolBody(), tools: [{ type: "web_search_20250305", name: "web_search" }] };
    const { result } = await attempt(body, emptyReply(true));
    assert.equal(isRoutingTerminal(result), true);
  });
});

test("flag ON: a provider-bound history without the sanitized switch keeps the stop", async () => {
  await withFlag(true, async () => {
    const body = {
      ...toolBody(),
      messages: [
        { role: "assistant", content: [{ type: "thinking", thinking: "x", signature: "sig" }] },
        { role: "user", content: "go" },
      ],
    };
    const { result } = await attempt(body, emptyReply(true));
    assert.equal(isRoutingTerminal(result), true);
  });
});

// ── End to end: the 11-27 shape (pinned tool turn, empty reply) ─────────────────────────
function seedConnections() {
  for (const provider of ["emptyp5"]) {
    getDbInstance()
      .prepare(
        `INSERT OR IGNORE INTO provider_connections (id,provider,auth_type,name,is_active,test_status,created_at,updated_at) VALUES ('${provider}-conn','${provider}','api_key','fixture',1,'active',datetime('now'),datetime('now'))`
      )
      .run();
  }
}
let seq = 0;
async function pinnedTurn(sessionId: string, combo: Record<string, unknown>, empty: string | null) {
  const calls: string[] = [];
  const res = await handleComboChat({
    body: toolBody(),
    combo,
    allCombos: [combo],
    handleSingleModel: async (_b: Record<string, unknown>, m: string) => {
      calls.push(m);
      return m === empty ? emptyReply(true)() : ok(`served by ${m}`);
    },
    isModelAvailable: async () => true,
    log,
    settings: { modelLockout: { enabled: false } },
    relayOptions: { sessionId },
  });
  await res.text();
  return { status: res.status, calls };
}

test("flag ON: the pinned empty reply fails over and the pin moves; flag OFF stays a 502", async () => {
  seedConnections();
  for (const on of [true, false]) {
    await withFlag(on, async () => {
      const combo = {
        name: `empty-p5-${seq++}`,
        strategy: "priority",
        models: [{ model: "emptyp5/a" }, { model: "emptyp5/b" }],
        context_cache_protection: true,
        config: { maxRetries: 0, retryDelayMs: 0 },
      };
      const sessionId = `empty-p5-session-${seq++}`;
      const first = await pinnedTurn(sessionId, combo, null);
      assert.deepEqual(first.calls, ["emptyp5/a"], "pin a");
      const turn = await pinnedTurn(sessionId, combo, "emptyp5/a");
      if (on) {
        assert.equal(turn.status, 200, `calls=${turn.calls}`);
        assert.deepEqual(turn.calls, ["emptyp5/a", "emptyp5/b"]);
        const next = await pinnedTurn(sessionId, combo, null);
        assert.equal(next.calls[0], "emptyp5/b", "the pin moved to the model that answered");
      } else {
        assert.equal(turn.status, 502, `calls=${turn.calls}`);
        assert.deepEqual(turn.calls, ["emptyp5/a"]);
      }
    });
  }
});

// ── chatCore marks only the empty-reply 502, and only with the flag on ──────────────────
async function chatCoreEmpty(): Promise<{ status: number; response: Response }> {
  initTranslators();
  const original = DefaultExecutor.prototype.execute;
  DefaultExecutor.prototype.execute = async (args: { body: Record<string, unknown> }) => ({
    response: Response.json({
      id: "empty",
      object: "chat.completion",
      // finish_reason "tool_calls" with no tool call passes the raw empty-content check, so the
      // reply reaches the translated-output check, which is the branch the 11-27 incident took.
      // ("length" no longer works here: since 13b, 2026-12-01, a reply that stopped at the token
      // limit is a valid reply even when empty.)
      choices: [
        { index: 0, message: { role: "assistant", content: "" }, finish_reason: "tool_calls" },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 0, total_tokens: 3 },
    }),
    url: "https://fixture.invalid",
    headers: {},
    transformedBody: args.body,
  });
  try {
    const body = { ...toolBody(), model: "openai/gpt-4o", stream: false };
    return (await handleChatCore({
      body: structuredClone(body),
      modelInfo: { provider: "openai", model: "gpt-4o" },
      credentials: { connectionId: "openai-a", apiKey: "fixture-only", providerSpecificData: {} },
      connectionId: "openai-a",
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body: structuredClone(body),
        headers: new Headers(),
      },
      apiKeyInfo: { noLog: true },
      cachedSettings: {},
      log,
      skipUpstreamRetry: true,
    })) as { status: number; response: Response };
  } finally {
    DefaultExecutor.prototype.execute = original;
  }
}

test("chatCore marks the empty-reply 502 as a candidate only when the flag is on", async () => {
  const isCandidate = safety.isEmptyOutputCandidate as ((r: Response) => boolean) | undefined;
  assert.equal(typeof isCandidate, "function", "isEmptyOutputCandidate must exist");
  for (const on of [true, false]) {
    await withFlag(on, async () => {
      const result = await chatCoreEmpty();
      assert.equal(result.status, 502);
      const payload = await result.response.clone().json();
      assert.equal(payload.error.code, "upstream_empty_response");
      assert.equal(isCandidate!(result.response), on, `flag ${on}`);
    });
  }
});
