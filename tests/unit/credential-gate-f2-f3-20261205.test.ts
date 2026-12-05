/**
 * F2 (ROUTING_CREDENTIAL_GATE_CONFIRM_FAILURES) and F3 (ROUTING_CREDENTIAL_GATE_AUTHORITATIVE_ONLY).
 *
 * Both default OFF. The first block pins today's behaviour with the flags unset; the rest
 * exercise the decision table, the cache/gate wiring, the log lines, and the real dispatch
 * path (handleComboChat -> checkCredentialGate).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-credgate-f2f3-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "credgate-f2f3-test-secret";

const F2 = "ROUTING_CREDENTIAL_GATE_CONFIRM_FAILURES";
const F3 = "ROUTING_CREDENTIAL_GATE_AUTHORITATIVE_ONLY";
const WIN = "ROUTING_CREDENTIAL_GATE_RECENT_SUCCESS_MIN";

const { decideGate, readGateFlags, isAuthoritativeFailure, AUTHORITATIVE_ERROR_TYPES } =
  await import("../../src/lib/credentialHealth/gateDecision.ts");
const cache = await import("../../src/lib/credentialHealth/cache.ts");
const { recordConnectionSuccess, clearConnectionSuccessForTests, getLastConnectionSuccessMs } =
  await import("../../src/lib/credentialHealth/recentSuccess.ts");
const { checkCredentialGate } = await import("../../open-sse/services/credentialGate.ts");
const { isProbeDue } = await import("../../src/lib/credentialHealth/scheduler.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");

function setFlags(f2: boolean, f3: boolean, windowMin?: string) {
  for (const [k, on] of [
    [F2, f2],
    [F3, f3],
  ] as const) {
    if (on) process.env[k] = "1";
    else delete process.env[k];
  }
  if (windowMin === undefined) delete process.env[WIN];
  else process.env[WIN] = windowMin;
}
test.afterEach(() => {
  setFlags(false, false);
  clearConnectionSuccessForTests();
  cache.clearSuppressionMemoForTests();
});

function captureLog<T>(run: () => T): { value: T; lines: string[] } {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  let value: T;
  try {
    value = run();
  } finally {
    console.log = original;
  }
  return { value, lines: lines.filter((l) => l.includes("[CredentialHealth]")) };
}

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const OFF = readGateFlags({});
const F2_ONLY = readGateFlags({ [F2]: "1" });
const F3_ONLY = readGateFlags({ [F3]: "true" });
const BOTH = readGateFlags({ [F2]: "on", [F3]: "yes" });

const TYPES = [
  undefined,
  "unknown",
  "upstream_auth_error",
  "token_expired",
  "token_refresh_failed",
  "reauth_required",
  "account_deactivated",
  "auth_missing",
  "terminal_state_retained",
  "network_error",
  "upstream_unavailable",
  "upstream_rate_limited",
  "upstream_error",
  "upstream_ambiguous_auth_or_quota",
  "runtime_error",
  "unsupported",
  "validation_error",
];

// ── Regression: both flags off equals today's behaviour exactly ────────────

test("flags unset: parsed flags are all off, window defaults to 10 minutes", () => {
  assert.deepEqual(OFF, {
    confirmFailures: false,
    authoritativeOnly: false,
    recentSuccessWindowMs: 10 * MIN,
  });
  assert.equal(readGateFlags({ [WIN]: "3" }).recentSuccessWindowMs, 3 * MIN);
  assert.equal(readGateFlags({ [WIN]: "junk" }).recentSuccessWindowMs, 10 * MIN);
  assert.equal(readGateFlags({ [WIN]: "0" }).recentSuccessWindowMs, 10 * MIN);
  assert.equal(readGateFlags({ [F2]: "0", [F3]: "off" }).confirmFailures, false);
});

test("CURRENT behaviour table: with both flags off, gate iff cached status is error", () => {
  for (const type of TYPES) {
    for (const failures of [1, 2, 5]) {
      for (const lastSuccessMs of [undefined, NOW - MIN, NOW - 60 * MIN]) {
        const err = decideGate(
          { status: "error", lastErrorType: type, consecutiveFailures: failures },
          { nowMs: NOW, lastSuccessMs },
          OFF
        );
        assert.equal(err.gate, true, `error/${type}/${failures}`);
        assert.equal(err.suppressedBy, undefined);
      }
    }
  }
  for (const status of ["active", "unknown"] as const) {
    const d = decideGate(
      { status, lastErrorType: undefined, consecutiveFailures: 0 },
      { nowMs: NOW },
      OFF
    );
    assert.equal(d.gate, false);
  }
});

test("checkCredentialGate with flags off: error gates, active allows, none/stale unknown", () => {
  cache.setCredentialHealth(
    "c-off-err",
    "claude",
    "error",
    "timed out",
    "network_error",
    "upstream"
  );
  recordConnectionSuccess("c-off-err"); // evidence must be ignored while flags are off
  assert.equal(checkCredentialGate("c-off-err", "claude", "m").allowed, false);
  assert.equal(checkCredentialGate("c-off-err", "claude", "m").suppressedBy, undefined);
  cache.setCredentialHealth("c-off-ok", "claude", "active");
  assert.equal(checkCredentialGate("c-off-ok", "claude", "m").allowed, true);
  assert.equal(checkCredentialGate("c-off-none", "claude", "m").allowed, undefined);
  cache.removeCredentialHealth("c-off-err");
  cache.removeCredentialHealth("c-off-ok");
});

// ── F2 decision table ──────────────────────────────────────────────────────

test("F2: first failure with a recent real success is allowed (suppressed_by f2)", () => {
  const d = decideGate(
    { status: "error", lastErrorType: "network_error", consecutiveFailures: 1 },
    { nowMs: NOW, lastSuccessMs: NOW - 2 * MIN },
    F2_ONLY
  );
  assert.deepEqual(d, { gate: false, suppressedBy: "f2", basis: "single_failure_recent_success" });
});

test("F2: first failure with no recent success gates", () => {
  for (const lastSuccessMs of [undefined, NOW - 11 * MIN]) {
    const d = decideGate(
      { status: "error", lastErrorType: "network_error", consecutiveFailures: 1 },
      { nowMs: NOW, lastSuccessMs },
      F2_ONLY
    );
    assert.equal(d.gate, true);
    assert.equal(d.basis, "single_failure_no_recent_success");
  }
});

test("F2: the recent-success window is configurable and inclusive", () => {
  const flags = readGateFlags({ [F2]: "1", [WIN]: "2" });
  const at = (ageMin: number) =>
    decideGate(
      { status: "error", lastErrorType: "upstream_error", consecutiveFailures: 1 },
      { nowMs: NOW, lastSuccessMs: NOW - ageMin * MIN },
      flags
    ).gate;
  assert.equal(at(1.9), false);
  assert.equal(at(2), false);
  assert.equal(at(2.1), true);
});

test("F2: second consecutive failure gates even with a recent success", () => {
  const d = decideGate(
    { status: "error", lastErrorType: "network_error", consecutiveFailures: 2 },
    { nowMs: NOW, lastSuccessMs: NOW - MIN },
    F2_ONLY
  );
  assert.deepEqual(d, { gate: true, basis: "confirmed_failures" });
});

test("F2: authoritative causes and terminal states still gate immediately", () => {
  for (const type of [
    "upstream_auth_error",
    "token_expired",
    "token_refresh_failed",
    "reauth_required",
    "account_deactivated",
    "auth_missing",
    "terminal_state_retained",
  ]) {
    const d = decideGate(
      { status: "error", lastErrorType: type, consecutiveFailures: 1 },
      { nowMs: NOW, lastSuccessMs: NOW - MIN },
      F2_ONLY
    );
    assert.equal(d.gate, true, type);
    assert.equal(d.suppressedBy, undefined, type);
  }
});

// ── F3 decision table ──────────────────────────────────────────────────────

test("F3: timeouts, network, 5xx, 429, ambiguous, runtime and unclassified never gate", () => {
  for (const type of [
    undefined,
    "unknown",
    "network_error",
    "upstream_unavailable",
    "upstream_rate_limited",
    "upstream_error",
    "upstream_ambiguous_auth_or_quota",
    "runtime_error",
    "unsupported",
    "validation_error",
  ]) {
    for (const failures of [1, 2, 9]) {
      const d = decideGate(
        { status: "error", lastErrorType: type, consecutiveFailures: failures },
        { nowMs: NOW },
        F3_ONLY
      );
      assert.equal(d.gate, false, `${type}/${failures}`);
      assert.equal(d.suppressedBy, "f3");
    }
  }
});

test("F3: 401 invalid token, banned/expired/credits_exhausted retained, deactivated all gate", () => {
  for (const type of [
    "upstream_auth_error",
    "token_expired",
    "token_refresh_failed",
    "reauth_required",
    "account_deactivated",
    "auth_missing",
    "terminal_state_retained",
    "credits_exhausted",
    "banned",
    "expired",
  ]) {
    const d = decideGate(
      { status: "error", lastErrorType: type, consecutiveFailures: 1 },
      { nowMs: NOW },
      F3_ONLY
    );
    assert.equal(d.gate, true, type);
  }
  assert.equal(isAuthoritativeFailure(undefined), false);
  assert.equal(isAuthoritativeFailure("network_error"), false);
  assert.ok(AUTHORITATIVE_ERROR_TYPES.has("terminal_state_retained"));
});

test("F2+F3 together: F3 decides first, authoritative still gates, others never do", () => {
  const gate = (type: string, failures: number) =>
    decideGate(
      { status: "error", lastErrorType: type, consecutiveFailures: failures },
      { nowMs: NOW, lastSuccessMs: undefined },
      BOTH
    );
  assert.equal(gate("upstream_auth_error", 1).gate, true);
  assert.equal(gate("network_error", 5).gate, false);
  assert.equal(gate("network_error", 5).suppressedBy, "f3");
});

// ── Cache + gate wiring, including log lines ───────────────────────────────

test("F2 end to end: first probe failure with recent success does not gate; second does", () => {
  setFlags(true, false);
  const id = "c-f2-e2e";
  cache.removeCredentialHealth(id);
  recordConnectionSuccess(id);

  const first = captureLog(() => {
    cache.setCredentialHealth(id, "claude", "error", "boom", "network_error", "upstream", 5, 1);
    return checkCredentialGate(id, "claude", "claude/sonnet");
  });
  assert.equal(first.value.allowed, undefined);
  assert.equal(first.value.suppressedBy, "f2");
  assert.equal(first.lines.filter((l) => l.includes("gate ON")).length, 0);
  assert.equal(first.lines.filter((l) => l.includes("suppressed_by_f2")).length, 1);
  assert.match(
    first.lines.find((l) => l.includes("suppressed_by_f2")) as string,
    /claude\/c-f2-e2e/
  );

  // Per-request reads and an identical re-write log nothing more.
  const quiet = captureLog(() => {
    for (let i = 0; i < 5; i++) checkCredentialGate(id, "claude", "claude/sonnet");
    cache.setCredentialHealth(id, "claude", "error", "boom", "network_error", "upstream", 5, 1);
  });
  assert.equal(quiet.lines.length, 0);

  // Confirmation probe fails (scheduler passes the durable count 2): now it gates and says so.
  const second = captureLog(() => {
    cache.setCredentialHealth(id, "claude", "error", "boom", "network_error", "upstream", 5, 2);
    return checkCredentialGate(id, "claude", "claude/sonnet");
  });
  assert.equal(second.value.allowed, false);
  assert.equal(second.lines.filter((l) => l.includes("gate ON")).length, 1);
  assert.match(second.lines.find((l) => l.includes("gate ON")) as string, /failures=2/);
  cache.removeCredentialHealth(id);
});

test("F2 end to end: first failure and no recent success gates immediately (as today)", () => {
  setFlags(true, false);
  const id = "c-f2-nosuccess";
  cache.removeCredentialHealth(id);
  const r = captureLog(() => {
    cache.setCredentialHealth(id, "claude", "error", "boom", "network_error", "upstream", 5, 1);
    return checkCredentialGate(id, "claude", "m");
  });
  assert.equal(r.value.allowed, false);
  assert.equal(r.lines.filter((l) => l.includes("gate ON")).length, 1);
  cache.removeCredentialHealth(id);
});

test("F2 end to end: terminal_state_retained and 401 gate at failure 1 despite recent success", () => {
  setFlags(true, false);
  for (const [id, type] of [
    ["c-f2-term", "terminal_state_retained"],
    ["c-f2-401", "upstream_auth_error"],
  ] as const) {
    cache.removeCredentialHealth(id);
    recordConnectionSuccess(id);
    cache.setCredentialHealth(id, "claude", "error", "x", type, "local", 1, 1);
    assert.equal(checkCredentialGate(id, "claude", "m").allowed, false, type);
    cache.removeCredentialHealth(id);
  }
});

test("F2 read path: suppression ends when the recent-success window elapses, logged once", () => {
  setFlags(true, false, "10");
  const id = "c-f2-window";
  cache.removeCredentialHealth(id);
  recordConnectionSuccess(id, Date.now() - 9.99 * MIN);
  cache.setCredentialHealth(id, "claude", "error", "boom", "network_error", "upstream", 5, 1);
  assert.equal(checkCredentialGate(id, "claude", "m").suppressedBy, "f2");
  // Age the evidence past the window without touching the cache entry.
  recordConnectionSuccess(id, Date.now() - 11 * MIN);
  const r = captureLog(() => {
    const a = checkCredentialGate(id, "claude", "m");
    const b = checkCredentialGate(id, "claude", "m");
    return [a, b];
  });
  assert.equal(r.value[0].allowed, false);
  assert.equal(r.value[1].allowed, false);
  assert.equal(r.lines.filter((l) => l.includes("gate ON after suppression")).length, 1);
  cache.removeCredentialHealth(id);
});

test("F3 end to end: timeout probe and scheduler exception leave the entry allowed, 401 gates", () => {
  setFlags(false, true);
  const timeout = captureLog(() => {
    cache.setCredentialHealth(
      "c-f3-to",
      "codex",
      "error",
      "Test timed out after 15s",
      "upstream_error",
      "upstream"
    );
    cache.setCredentialHealth("c-f3-ex", "codex", "error", "Scheduler error"); // no type: exception path
    return [
      checkCredentialGate("c-f3-to", "codex", "m"),
      checkCredentialGate("c-f3-ex", "codex", "m"),
    ];
  });
  for (const r of timeout.value) {
    assert.equal(r.allowed, undefined);
    assert.equal(r.suppressedBy, "f3");
  }
  assert.equal(timeout.lines.filter((l) => l.includes("suppressed_by_f3")).length, 2);
  assert.equal(timeout.lines.filter((l) => l.includes("gate ON")).length, 0);

  const auth = captureLog(() => {
    cache.setCredentialHealth(
      "c-f3-401",
      "codex",
      "error",
      "Token invalid or revoked",
      "upstream_auth_error",
      "upstream"
    );
    cache.setCredentialHealth(
      "c-f3-term",
      "codex",
      "error",
      "retained banned",
      "terminal_state_retained",
      "local"
    );
    return [
      checkCredentialGate("c-f3-401", "codex", "m"),
      checkCredentialGate("c-f3-term", "codex", "m"),
    ];
  });
  for (const r of auth.value) assert.equal(r.allowed, false);
  assert.equal(auth.lines.filter((l) => l.includes("gate ON")).length, 2);
  for (const id of ["c-f3-to", "c-f3-ex", "c-f3-401", "c-f3-term"])
    cache.removeCredentialHealth(id);
});

test("suppression then recovery logs a cleared line, not a false 'gate OFF'", () => {
  setFlags(false, true);
  const id = "c-f3-recover";
  cache.removeCredentialHealth(id);
  cache.setCredentialHealth(id, "claude", "error", "slow", "network_error", "upstream");
  const r = captureLog(() => cache.setCredentialHealth(id, "claude", "active"));
  assert.equal(r.lines.filter((l) => l.includes("gate OFF")).length, 0);
  assert.equal(r.lines.filter((l) => l.includes("suppressed gate cleared")).length, 1);
  cache.removeCredentialHealth(id);
});

test("changing flags off at runtime restores the old gate for an existing error entry", () => {
  setFlags(false, true);
  const id = "c-flip";
  cache.removeCredentialHealth(id);
  cache.setCredentialHealth(id, "claude", "error", "slow", "network_error", "upstream");
  assert.equal(checkCredentialGate(id, "claude", "m").allowed, undefined);
  setFlags(false, false);
  assert.equal(checkCredentialGate(id, "claude", "m").allowed, false);
  cache.removeCredentialHealth(id);
});

// ── Scheduler pieces ───────────────────────────────────────────────────────

test("scheduler isProbeDue: failed connections are re-probed only under F2", () => {
  // Current rule: failed once, 600 s backoff, 300 s interval -> never due again.
  assert.equal(isProbeDue(true, 600_000, 300_000, false), false);
  assert.equal(isProbeDue(false, 600_000, 300_000, false), true);
  assert.equal(isProbeDue(true, 300_000, 300_000, false), true);
  // F2 confirmation probe.
  assert.equal(isProbeDue(true, 600_000, 300_000, true), true);
});

test("recent success evidence is memory only and updates on each success", () => {
  assert.equal(getLastConnectionSuccessMs("c-ev"), undefined);
  recordConnectionSuccess("c-ev", 1000);
  recordConnectionSuccess("c-ev", 2000);
  assert.equal(getLastConnectionSuccessMs("c-ev"), 2000);
  recordConnectionSuccess(undefined);
  recordConnectionSuccess(null);
  assert.equal(getLastConnectionSuccessMs("undefined"), undefined);
});

// ── Real dispatch path: handleComboChat -> checkCredentialGate ─────────────

const noop = () => {};
const log = { info: noop, warn: noop, debug: noop, error: noop };
const okResponse = (m: string) =>
  Response.json({
    id: "ok",
    object: "chat.completion",
    choices: [{ message: { role: "assistant", content: `ok from ${m}` } }],
  });

async function dispatch(): Promise<{ called: string[]; status: number }> {
  const called: string[] = [];
  const response = await handleComboChat({
    body: { model: "test", messages: [{ role: "user", content: "hi" }] },
    combo: {
      name: "credgate-f2f3-combo",
      strategy: "priority",
      models: [
        { model: "p1/model-a", connectionId: "conn-dispatch-1" },
        { model: "p2/model-b", connectionId: "conn-dispatch-2" },
      ],
    },
    // p2 always fails, so p1 is reached whenever the gate lets it through, whatever order the
    // combo's own metrics rank the two targets in.
    handleSingleModel: async (_b: unknown, modelStr: string) => {
      called.push(modelStr);
      return modelStr === "p1/model-a"
        ? okResponse(modelStr)
        : Response.json({ error: { message: "upstream down" } }, { status: 503 });
    },
    log,
    settings: {},
    allCombos: [],
  });
  return { called, status: response.status };
}

function assertGated(r: { called: string[]; status: number }, msg?: string) {
  assert.ok(!r.called.includes("p1/model-a"), `p1 must not be dispatched ${msg ?? ""}`);
  assert.equal(r.status, 503);
}
function assertDispatched(r: { called: string[]; status: number }) {
  assert.ok(r.called.includes("p1/model-a"), "p1 must be dispatched");
  assert.equal(r.status, 200);
}

test("dispatch path: combo skips a gated target, and F2/F3 change that through the same function", async () => {
  cache.removeCredentialHealth("conn-dispatch-1");
  cache.setCredentialHealth(
    "conn-dispatch-1",
    "p1",
    "error",
    "timed out",
    "network_error",
    "upstream"
  );

  // Flags off: the probe failure gates the first target (today's behaviour).
  setFlags(false, false);
  assertGated(await dispatch());

  // F3 on: a timeout is not authoritative, so the first target is dispatched.
  setFlags(false, true);
  assertDispatched(await dispatch());

  // F3 off, F2 on, recent success: dispatched; without the success it is gated again.
  setFlags(true, false);
  cache.setCredentialHealth(
    "conn-dispatch-1",
    "p1",
    "error",
    "timed out",
    "network_error",
    "upstream",
    5,
    1
  );
  recordConnectionSuccess("conn-dispatch-1");
  assertDispatched(await dispatch());
  clearConnectionSuccessForTests();
  assertGated(await dispatch());

  // An authoritative 401 gates under every flag combination.
  cache.setCredentialHealth(
    "conn-dispatch-1",
    "p1",
    "error",
    "Token invalid or revoked",
    "upstream_auth_error",
    "upstream",
    5,
    1
  );
  recordConnectionSuccess("conn-dispatch-1");
  for (const [f2, f3] of [
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ] as const) {
    setFlags(f2, f3);
    assertGated(await dispatch(), `f2=${f2} f3=${f3}`);
  }
  cache.removeCredentialHealth("conn-dispatch-1");
});

test("single call site: only combo.ts calls checkCredentialGate and no bypass copy exists", () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === "node_modules" || ent.name === ".next" || ent.name.startsWith(".")) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (/\.(ts|tsx|js|mjs)$/.test(ent.name)) {
        const text = fs.readFileSync(full, "utf8");
        if (/\b(checkCredentialGate|isCredentialHealthy)\s*\(/.test(text)) {
          hits.push(path.relative(root, full));
        }
      }
    }
  };
  walk(path.join(root, "open-sse"));
  walk(path.join(root, "src"));
  assert.deepEqual(hits.sort(), [
    "open-sse/services/combo.ts",
    "open-sse/services/credentialGate.ts",
    "src/lib/credentialHealth/cache.ts",
  ]);
});

// ── Evidence writer is reached from the real request path ──────────────────

test("a successful upstream request through executeChatWithBreaker records connection success", async () => {
  const { executeChatWithBreaker } = await import("../../src/sse/handlers/chatHelpers.ts");
  const { getCircuitBreaker } = await import("../../src/shared/utils/circuitBreaker.ts");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 1,
      model: "gpt-4o-mini",
      choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  try {
    const credentials = {
      connectionId: "conn_f2_writer",
      apiKey: "sk-test",
      providerSpecificData: {},
    };
    assert.equal(getLastConnectionSuccessMs("conn_f2_writer"), undefined);
    const out = await executeChatWithBreaker({
      bypassCircuitBreaker: false,
      breaker: getCircuitBreaker("openai"),
      body: { model: "openai/gpt-4o-mini", messages: [{ role: "user", content: "hi" }] },
      provider: "openai",
      model: "gpt-4o-mini",
      refreshedCredentials: credentials,
      proxyInfo: null,
      log: console,
      clientRawRequest: null,
      credentials,
      apiKeyInfo: null,
      userAgent: "",
      comboName: null,
      comboStrategy: null,
      isCombo: false,
      extendedContext: false,
      comboStepId: null,
      comboExecutionKey: null,
    });
    assert.equal(out.result.success, true);
    assert.ok(getLastConnectionSuccessMs("conn_f2_writer") !== undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
