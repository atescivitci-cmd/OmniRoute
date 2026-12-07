/**
 * Codex counterpart of ROUTING_CLAUDE_MANUAL_LOW_EFFORT_REQUEST_OPTIN (default off).
 *
 * With the flag on AND the header `X-OmniRoute-Claude-Low-Effort: no-thinking`, an effective
 * reasoning effort of `low` on a GPT-5.6 model is sent upstream as `none`. Every other effort,
 * every other model, and every request without the flag+header is unchanged.
 *
 * Offline: real CodexExecutor.transformRequest and real CodexExecutor.execute (only the shared
 * BaseExecutor.execute network layer is replaced by a recorder). No network, no credentials.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { CodexExecutor } from "../../open-sse/executors/codex.ts";
import { BaseExecutor } from "../../open-sse/executors/base.ts";
import {
  assertRoutingTransportDispatch,
  createRoutingTransportAttempt,
  getRoutingTransportOutcome,
  runWithRoutingTransportAttempt,
} from "../../open-sse/services/routingTransportContext.ts";
import { sanitizeReasoningEffortForProvider } from "../../open-sse/executors/base/reasoningEffort.ts";
import {
  CLAUDE_LOW_EFFORT_REQUEST_HEADER,
  CODEX_LOW_TO_NONE_CREDENTIALS_KEY,
  createCodexLowToNoneState,
  clientHeadersOptIntoLowEffortNoThinking,
  codexModelSupportsLowToNone,
} from "../../open-sse/translator/request/openai-to-claude/manualLowEffort.ts";

const OPTIN = "ROUTING_CLAUDE_MANUAL_LOW_EFFORT_REQUEST_OPTIN";
const HEADER = { [CLAUDE_LOW_EFFORT_REQUEST_HEADER]: "no-thinking" };

// sha256 of the JSON matrix of transformRequest outputs (2 routing modes x 7 models x 9 efforts)
// recorded from the clean base 95dbdf5f38 BEFORE this change (marker absent).
const BASELINE_SHA256 = "6b6e8846c59ff501b9e0d571c4bb85d563cb79ed6a59faf949587646e8eccff7";

const MODELS = [
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
  "gpt-5.6-terra-max",
  "gpt-5.6-sol-high",
  "gpt-5.6-sol-xhigh",
];
const EFFORTS = [null, "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

function withEnv<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env[OPTIN];
  if (value === undefined) delete process.env[OPTIN];
  else process.env[OPTIN] = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[OPTIN];
    else process.env[OPTIN] = prev;
  }
}

async function transform(
  model: string,
  effort: string | null,
  routed: boolean,
  credentials: Record<string, unknown> = {}
) {
  const body: Record<string, unknown> = {
    _nativeCodexPassthrough: true,
    input: [],
    stream: false,
    max_output_tokens: 777,
  };
  if (effort) body.reasoning_effort = effort;
  const call = () =>
    new CodexExecutor().transformRequest(model, body, false, credentials as never) as Record<
      string,
      unknown
    >;
  return routed
    ? await runWithRoutingTransportAttempt(createRoutingTransportAttempt(), async () => call())
    : await call();
}

test("marker absent: transformRequest output equals the pre-change baseline for every row", async () => {
  const rows: unknown[] = [];
  for (const routed of [false, true])
    for (const m of MODELS)
      for (const e of EFFORTS)
        rows.push([routed, m, e, JSON.stringify(await transform(m, e, routed))]);
  assert.equal(createHash("sha256").update(JSON.stringify(rows)).digest("hex"), BASELINE_SHA256);
});

test("marker present: only effective low on GPT-5.6 becomes none; nothing else differs", async () => {
  let changed = 0;
  for (const routed of [false, true])
    for (const m of MODELS)
      for (const e of EFFORTS) {
        const off = (await transform(m, e, routed)) as Record<string, any>;
        const on = (await transform(m, e, routed, {
          [CODEX_LOW_TO_NONE_CREDENTIALS_KEY]: createCodexLowToNoneState(),
        })) as Record<string, any>;
        if (off.reasoning?.effort === "low" && codexModelSupportsLowToNone(m)) {
          changed++;
          assert.equal(on.reasoning.effort, "none", `${routed} ${m} ${e}`);
          // Everything except the effort (and the reasoning summary/include that only apply to
          // non-none efforts) is identical, and the caller's token limit handling is untouched.
          const { reasoning: _a, include: _b, ...offRest } = off;
          const { reasoning: _c, include: _d, ...onRest } = on;
          assert.deepEqual(onRest, offRest, `${routed} ${m} ${e}`);
        } else {
          assert.deepEqual(on, off, `${routed} ${m} ${e}`);
        }
      }
  assert.ok(changed > 0);
});

test("marker present: gpt-5.5 low stays low; sol low becomes none with no reasoning summary", async () => {
  const marker = { [CODEX_LOW_TO_NONE_CREDENTIALS_KEY]: createCodexLowToNoneState() };
  const g55 = (await transform("gpt-5.5", "low", false, marker)) as Record<string, any>;
  assert.equal(g55.reasoning.effort, "low");
  const sol = (await transform("gpt-5.6-sol", "low", false, marker)) as Record<string, any>;
  assert.equal(sol.reasoning.effort, "none");
  assert.equal("summary" in sol.reasoning, false);
  assert.equal(sol.max_output_tokens, undefined); // Codex never takes a token limit (unchanged)
});

test("router-picked suffix under client low: lowered to low first, then none (cap logic unchanged)", async () => {
  const marker = { [CODEX_LOW_TO_NONE_CREDENTIALS_KEY]: createCodexLowToNoneState() };
  const out = (await transform("gpt-5.6-terra-max", "low", true, marker)) as Record<string, any>;
  assert.equal(out.reasoning.effort, "none");
  // Without a client effort the router-picked suffix still wins (nothing to convert).
  const none = (await transform("gpt-5.6-terra-max", null, true, marker)) as Record<string, any>;
  assert.equal(none.reasoning.effort, "max");
});

test("the final dispatch sanitizer accepts the none body for gpt-5.6 (no throw, effort kept)", async () => {
  const marker = { [CODEX_LOW_TO_NONE_CREDENTIALS_KEY]: createCodexLowToNoneState() };
  for (const m of ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]) {
    const t = (await transform(m, "low", false, marker)) as Record<string, any>;
    const s = sanitizeReasoningEffortForProvider(t, "codex", m, null, {
      finalDispatch: true,
      requiredNoThinking: false,
    }) as Record<string, any>;
    assert.equal(s.reasoning.effort, "none", m);
  }
});

// ---- header + flag -> marker, through the real CodexExecutor.execute ----

test("helper: flag off ignores the header; flag on needs the exact value", () => {
  assert.equal(clientHeadersOptIntoLowEffortNoThinking(HEADER, {}), false);
  assert.equal(clientHeadersOptIntoLowEffortNoThinking(HEADER, { [OPTIN]: "0" }), false);
  assert.equal(clientHeadersOptIntoLowEffortNoThinking(HEADER, { [OPTIN]: "1" }), true);
  assert.equal(
    clientHeadersOptIntoLowEffortNoThinking(
      { "X-OmniRoute-Claude-Low-Effort": " No-Thinking " },
      { [OPTIN]: "1" }
    ),
    true
  );
  assert.equal(
    clientHeadersOptIntoLowEffortNoThinking(
      { [CLAUDE_LOW_EFFORT_REQUEST_HEADER]: "yes" },
      { [OPTIN]: "1" }
    ),
    false
  );
  assert.equal(clientHeadersOptIntoLowEffortNoThinking(null, { [OPTIN]: "1" }), false);
  assert.equal(clientHeadersOptIntoLowEffortNoThinking({}, { [OPTIN]: "1" }), false);
});

type Seen = { credentials: Record<string, unknown> | null; wireEffort: unknown };

async function runExecute(opts: {
  flag: string | undefined;
  headers: Record<string, string> | null;
  responses: Response[];
  model?: string;
  body?: Record<string, unknown>;
}) {
  const proto = BaseExecutor.prototype as unknown as { execute: (i: unknown) => Promise<unknown> };
  const original = proto.execute;
  const seen: Seen[] = [];
  const queue = [...opts.responses];
  proto.execute = async function (input: any) {
    // Like the real BaseExecutor.execute: one model dispatch per routing transport attempt. A
    // second call inside the same attempt throws RoutingTransportSafetyError (sticky 503).
    assertRoutingTransportDispatch("model");
    // ...and run the executor's own transformRequest with the
    // request credentials, so the marker state is updated exactly as in production.
    const wire: any = await (this as any).transformRequest(
      input.model,
      input.body,
      true,
      input.credentials
    );
    seen.push({ credentials: input.credentials ?? null, wireEffort: wire?.reasoning?.effort });
    const response = queue.shift() ?? new Response("{}", { status: 200 });
    return { response, url: "u", headers: {}, transformedBody: "{}" };
  };
  try {
    const result: any = await withEnv(opts.flag, () =>
      new CodexExecutor().execute({
        model: opts.model ?? "gpt-5.6-sol",
        body: opts.body ?? { input: [], reasoning_effort: "low" },
        stream: true,
        credentials: { accessToken: "x" },
        clientHeaders: opts.headers,
        log: { warn() {}, info() {}, debug() {}, error() {} },
      } as never)
    );
    return { seen, result };
  } finally {
    proto.execute = original;
  }
}

const ok = () =>
  new Response("data: {}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });

test("execute: flag on + header sets the marker; flag off, no header, or wrong value do not", async () => {
  const on = await runExecute({ flag: "1", headers: HEADER, responses: [ok()] });
  assert.equal(on.seen.length, 1);
  assert.deepEqual(on.seen[0].credentials?.[CODEX_LOW_TO_NONE_CREDENTIALS_KEY], { applied: true });
  assert.equal(on.seen[0].wireEffort, "none");

  for (const c of [
    { flag: undefined, headers: HEADER },
    { flag: "0", headers: HEADER },
    { flag: "1", headers: null },
    { flag: "1", headers: {} },
    { flag: "1", headers: { [CLAUDE_LOW_EFFORT_REQUEST_HEADER]: "maybe" } },
  ]) {
    const r = await runExecute({ ...c, responses: [ok()] });
    assert.equal(r.seen.length, 1);
    assert.equal(
      r.seen[0].credentials && CODEX_LOW_TO_NONE_CREDENTIALS_KEY in r.seen[0].credentials,
      false
    );
  }
});

test("execute: backend 400 about reasoning effort retries ONCE without the marker", async () => {
  const bad = new Response(
    JSON.stringify({ error: { message: "Unsupported value: 'none' for reasoning.effort" } }),
    { status: 400 }
  );
  const r = await runExecute({ flag: "1", headers: HEADER, responses: [bad, ok()] });
  assert.equal(r.seen.length, 2);
  assert.equal(r.seen[0].wireEffort, "none");
  assert.equal(CODEX_LOW_TO_NONE_CREDENTIALS_KEY in (r.seen[1].credentials ?? {}), false);
  assert.equal(r.seen[1].wireEffort, "low"); // the retry sends the original effort
  assert.equal(r.result.response.status, 200);
});

test("execute: opted-in requests where none was NOT applied never retry on a 400 about effort", async () => {
  const bad = () =>
    new Response(JSON.stringify({ error: { message: "invalid reasoning effort" } }), {
      status: 400,
    });
  const cases: Array<[string, string, Record<string, unknown>, string]> = [
    ["non-5.6 model, low", "gpt-5.5", { input: [], reasoning_effort: "low" }, "low"],
    ["5.6, medium", "gpt-5.6-sol", { input: [], reasoning_effort: "medium" }, "medium"],
    ["5.6, high", "gpt-5.6-terra", { input: [], reasoning_effort: "high" }, "high"],
    ["5.6, client already none", "gpt-5.6-sol", { input: [], reasoning_effort: "none" }, "none"],
  ];
  for (const [label, model, body, wire] of cases) {
    const r = await runExecute({
      flag: "1",
      headers: HEADER,
      responses: [bad(), ok()],
      model,
      body,
    });
    assert.equal(r.seen.length, 1, label);
    assert.equal(r.seen[0].wireEffort, wire, label);
    assert.deepEqual(
      r.seen[0].credentials?.[CODEX_LOW_TO_NONE_CREDENTIALS_KEY],
      { applied: false },
      label
    );
    assert.equal(r.result.response.status, 400, label);
  }
});

test("execute: inside one routing transport attempt (combo) a none 400 is returned with no nested second dispatch", async () => {
  const bad = new Response(
    JSON.stringify({ error: { message: "Unsupported value: 'none' for reasoning.effort" } }),
    { status: 400 }
  );
  const token = createRoutingTransportAttempt();
  const r = await runWithRoutingTransportAttempt(token, () =>
    runExecute({ flag: "1", headers: HEADER, responses: [bad, ok()] })
  );
  assert.equal(r.seen.length, 1, "exactly one model dispatch inside the attempt");
  assert.equal(r.seen[0].wireEffort, "none");
  assert.equal(r.result.response.status, 400, "the 400 is returned so the combo can fall back");
  assert.equal(getRoutingTransportOutcome(token).blocked, false, "attempt not replay-blocked");
});

test("execute: the guard really blocks a second dispatch in one attempt (control for the test above)", async () => {
  const token = createRoutingTransportAttempt();
  await assert.rejects(
    runWithRoutingTransportAttempt(token, async () => {
      assertRoutingTransportDispatch("model");
      assertRoutingTransportDispatch("model");
    })
  );
  assert.equal(getRoutingTransportOutcome(token).blocked, true);
});

test("execute: an unrelated 400 or a non-400 is not retried", async () => {
  const unrelated = new Response(JSON.stringify({ error: { message: "bad tool schema" } }), {
    status: 400,
  });
  const a = await runExecute({ flag: "1", headers: HEADER, responses: [unrelated] });
  assert.equal(a.seen.length, 1);
  assert.equal(a.result.response.status, 400);
  const b = await runExecute({
    flag: "1",
    headers: HEADER,
    responses: [new Response("{}", { status: 429 })],
  });
  assert.equal(b.seen.length, 1);
});

test("execute: with the marker off a 400 about effort is never retried", async () => {
  const bad = new Response(JSON.stringify({ error: { message: "invalid reasoning effort" } }), {
    status: 400,
  });
  const r = await runExecute({ flag: undefined, headers: HEADER, responses: [bad] });
  assert.equal(r.seen.length, 1);
});

// ---- scope: nothing in selection/admission/routing mentions the opt-in ----

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next") continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(name)) out.push(p);
  }
  return out;
}

test("Request opt-in helpers are used only by post-selection executors and the leaf module", () => {
  const root = join(import.meta.dirname, "..", "..");
  const files = [...walk(join(root, "open-sse")), ...walk(join(root, "src"))];
  const users = files
    .filter((f) =>
      /CODEX_LOW_TO_NONE_CREDENTIALS_KEY|clientHeadersOptIntoLowEffortNoThinking|_codexLowToNone/.test(
        readFileSync(f, "utf8")
      )
    )
    .map((f) => f.slice(root.length + 1))
    .sort();
  assert.deepEqual(users, [
    "open-sse/executors/base/nvidiaInteractiveReasoning.ts",
    "open-sse/executors/codex.ts",
    "open-sse/translator/request/openai-to-claude/manualLowEffort.ts",
  ]);
  for (const f of files.filter((p) => /open-sse\/services\//.test(p) || /\/combo/i.test(p))) {
    const s = readFileSync(f, "utf8");
    assert.equal(s.includes(OPTIN), false, f);
    assert.equal(s.includes("_codexLowToNone"), false, f);
  }
});
