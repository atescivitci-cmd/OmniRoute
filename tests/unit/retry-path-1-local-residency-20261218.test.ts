// Retry-path test 1 (2026-12-18): local residency admission and the tool-request stop.
//
// Characterization first: every non-todo test asserts what the checkout does TODAY. Tests marked
// `todo` assert the DESIRED behavior the retry audit asked for; they fail on purpose today and are
// reported as TODO by node:test, so the suite stays green and the gap stays machine-visible.
//
// Seam A: open-sse/services/localContext.mjs (resident metadata -> capacity or a distinct code).
// Seam B: open-sse/services/autoCombo/observeLocalOllama.ts (zero-cost admission observer).
// Seam C: createRoutingAttemptGuard (open-sse/services/combo/routingAttemptSafety.ts) given the
//         local residency refusal as src/sse/handlers/chat.ts builds it. The catch block at
//         chat.ts:1428-1439 (continuationFailure at 1429, Response.json at 1438) is extracted
//         with the TypeScript AST at run time and executed in vm, so a change to chat.ts is seen
//         by these tests (same technique as routing-resident-callsite-20261104.test.ts). Two
//         sentinel tests also assert that catch block does not call markKnownNonDispatch.
//
// Isolation: no provider, no real Ollama, no ~/.omniroute (isolateDataDir.ts gives a temp
// DATA_DIR; a test below asserts it is not the live directory). The global fetch stub only guards
// code that calls fetch (Seam A, the guard). observeLocalOllama uses node:http and is NOT covered
// by that stub: it is protected by its own literal loopback check (only http://127.0.0.1:PORT or
// http://[::1]:PORT URLs are accepted), and Seam B talks to a throwaway listener on
// 127.0.0.1:<ephemeral port> created inside this process.
//
// Seam C "plain request advances" relies on the isolated DB having NO wireErrorEvidence
// "unqualified" row for the target connection (guard calls wireErrorsUnqualified for 5xx). That
// is asserted below. In production the same holds only while the live ollama-local connection is
// not marked unqualified; if it is, a plain request would also stop (no_safe_fallback).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import type { AddressInfo } from "node:net";
import {
  LOCAL_MODEL,
  LOCAL_MODEL_DIGEST,
  DEFAULT_LOCAL_ORIGIN,
  MAX_CONTEXT,
  readResidentCapacity,
  waitForResidentCapacity,
  assertSameCapacity,
  assertNativeCapacity,
  residentModelName,
  validateCapacity,
} from "../../open-sse/services/localContext.mjs";
import {
  prepareResidentContinuation,
  continuationFailure,
} from "../../open-sse/services/localArchiveContinuation.mjs";
import {
  createRoutingAttemptGuard,
  isRoutingTerminal,
  markKnownNonDispatch,
} from "../../open-sse/services/combo/routingAttemptSafety.ts";
import { getConnectionWireErrorEvidence } from "../../src/lib/db/providers.ts";
import { zeroCostErrorResponse } from "../../open-sse/services/autoCombo/zeroCostAdmission.ts";
import { observeLocalOllama } from "../../open-sse/services/autoCombo/observeLocalOllama.ts";

// ---------------------------------------------------------------------------------------------
// Seam A: localContext.mjs residency / capacity
// ---------------------------------------------------------------------------------------------

const OTHER_DIGEST = "b".repeat(64);
const ALIAS = "cammy-chat:latest";
type PsRow = { name?: string; model?: string; digest?: string; context_length?: number };
const psRow = (over: PsRow = {}): PsRow => ({
  name: LOCAL_MODEL,
  digest: LOCAL_MODEL_DIGEST,
  context_length: 65536,
  ...over,
});
// Production-shaped /api/ps fetcher; also asserts the request shape readResidentCapacity sends.
const psFetcher =
  (models: unknown, status = 200) =>
  async (url: string, init: { method?: string; cache?: string }) => {
    assert.equal(url, DEFAULT_LOCAL_ORIGIN + "/api/ps");
    assert.equal(init.method, "GET");
    assert.equal(init.cache, "no-store");
    return status === 200
      ? Response.json({ models })
      : Response.json({ error: "fixture" }, { status });
  };
const reasonOf = (value: string) => (error: LocalError) => {
  assert.equal(error.code, "local_context_unavailable");
  assert.equal(error.status, 503);
  assert.equal(error.details.reason, value);
  assert.equal(error.details.failure_phase, "admission");
  assert.equal(error.details.execution_outcome, "not_dispatched");
  return true;
};
type LocalError = {
  code?: string;
  status?: number;
  details: {
    reason: string;
    failure_phase?: string;
    execution_outcome?: string;
    context_limit?: number;
  };
};
type ObsRequest = Parameters<typeof observeLocalOllama>[0];
type ObsBinding = Parameters<typeof observeLocalOllama>[1];
const LIVE_DATA_DIR = path.join(os.homedir(), ".omniroute");
test("isolation: DATA_DIR is a temp directory, not the live ~/.omniroute", () => {
  const dataDir = process.env.DATA_DIR ?? "";
  assert.ok(dataDir.length > 0, "isolateDataDir.ts must have set DATA_DIR");
  const resolved = path.resolve(dataDir);
  assert.notEqual(resolved, LIVE_DATA_DIR);
  assert.equal(resolved.startsWith(LIVE_DATA_DIR + path.sep), false);
  assert.equal(resolved.startsWith(path.resolve(os.tmpdir())), true);
});
// Guards global fetch only (Seam A and the guard). See the header for node:http (Seam B).
const realFetch = globalThis.fetch;
let stray = 0;
test.before(() => {
  globalThis.fetch = (async () => {
    stray++;
    throw new Error("fixture_network_forbidden");
  }) as typeof fetch;
});
test.after(() => {
  globalThis.fetch = realFetch;
});
test.afterEach(() => assert.equal(stray, 0, "no test may fall through to global fetch"));

test("A: no resident match (empty list, and only unrelated models) is model_not_resident", async () => {
  await assert.rejects(
    readResidentCapacity(undefined, psFetcher([])),
    reasonOf("model_not_resident")
  );
  await assert.rejects(
    readResidentCapacity(
      undefined,
      psFetcher([psRow({ name: "nomic-embed-text:latest", digest: OTHER_DIGEST })])
    ),
    reasonOf("model_not_resident")
  );
  // Non-object rows are ignored, not counted as matches.
  await assert.rejects(
    readResidentCapacity(undefined, psFetcher([null, 7, "x"])),
    reasonOf("model_not_resident")
  );
});

test("A: exactly one resident match returns frozen capacity with the observed context", async () => {
  const capacity = await readResidentCapacity(undefined, psFetcher([psRow()]));
  assert.deepEqual(capacity, {
    model: LOCAL_MODEL,
    context: 65536,
    digest: LOCAL_MODEL_DIGEST,
    origin: DEFAULT_LOCAL_ORIGIN,
  });
  assert.equal(Object.isFrozen(capacity), true);
  assert.equal(residentModelName(capacity), LOCAL_MODEL);
});

test("A: an alias carrying the pinned digest is the pinned model and is dispatched by alias", async () => {
  const capacity = await readResidentCapacity(
    undefined,
    psFetcher([psRow({ name: ALIAS }), psRow({ name: "other:1", digest: OTHER_DIGEST })])
  );
  assert.equal(capacity.model, LOCAL_MODEL);
  assert.equal(capacity.digest, LOCAL_MODEL_DIGEST);
  assert.equal(residentModelName(capacity), ALIAS);
});

test("A: two or more matches (exact name plus alias, or two rows) is model_residency_ambiguous", async () => {
  await assert.rejects(
    readResidentCapacity(undefined, psFetcher([psRow(), psRow({ name: ALIAS })])),
    reasonOf("model_residency_ambiguous")
  );
  await assert.rejects(
    readResidentCapacity(undefined, psFetcher([psRow(), psRow()])),
    reasonOf("model_residency_ambiguous")
  );
  await assert.rejects(
    readResidentCapacity(undefined, psFetcher([psRow(), psRow({ digest: OTHER_DIGEST })])),
    reasonOf("model_residency_ambiguous")
  );
});

test("A: an alias with a different digest is not the pinned model (model_not_resident)", async () => {
  await assert.rejects(
    readResidentCapacity(undefined, psFetcher([psRow({ name: ALIAS, digest: OTHER_DIGEST })])),
    reasonOf("model_not_resident")
  );
});

test("A: changed digest or context between plan and dispatch is resident_capacity_changed", async () => {
  const planned = await readResidentCapacity(undefined, psFetcher([psRow()]));
  // Characterization: the EXACT pinned NAME with a different (well-formed) digest is still
  // accepted by readResidentCapacity; only the planned-versus-current comparison catches it.
  const redigested = await readResidentCapacity(
    undefined,
    psFetcher([psRow({ digest: OTHER_DIGEST })])
  );
  assert.equal(redigested.digest, OTHER_DIGEST);
  assert.throws(
    () => assertSameCapacity(planned, redigested),
    reasonOf("resident_capacity_changed")
  );
  const resized = await readResidentCapacity(
    undefined,
    psFetcher([psRow({ context_length: 131072 })])
  );
  assert.throws(() => assertSameCapacity(planned, resized), reasonOf("resident_capacity_changed"));
  // Unchanged identity passes and returns the current capacity.
  assert.deepEqual(
    assertSameCapacity(planned, await readResidentCapacity(undefined, psFetcher([psRow()]))),
    planned
  );
});

test("A: malformed resident metadata is invalid_resident_metadata, not absence", async () => {
  for (const models of [
    undefined, // data.models missing
    { not: "an array" },
  ])
    await assert.rejects(
      readResidentCapacity(undefined, async () => Response.json({ models })),
      reasonOf("invalid_resident_metadata")
    );
  for (const row of [
    psRow({ context_length: undefined }),
    psRow({ context_length: 0 }),
    psRow({ context_length: MAX_CONTEXT + 1 }),
    psRow({ digest: "malformed" }),
  ])
    await assert.rejects(
      readResidentCapacity(undefined, psFetcher([row])),
      reasonOf("invalid_resident_metadata")
    );
  assert.throws(
    () =>
      validateCapacity({
        model: LOCAL_MODEL,
        context: 1024,
        digest: OTHER_DIGEST,
        origin: DEFAULT_LOCAL_ORIGIN,
        residentName: ALIAS,
      }),
    reasonOf("invalid_resident_metadata"),
    "an alias is only valid with the pinned digest"
  );
});

test("A: metadata transport failures are distinct from absence", async () => {
  await assert.rejects(
    readResidentCapacity(undefined, psFetcher([], 503)),
    reasonOf("resident_metadata_unavailable")
  );
  await assert.rejects(
    readResidentCapacity(undefined, async () => {
      throw new TypeError("fetch failed");
    }),
    reasonOf("resident_metadata_unavailable")
  );
  await assert.rejects(
    readResidentCapacity(undefined, async () => {
      throw new DOMException("fixture", "TimeoutError");
    }),
    reasonOf("resident_metadata_timeout")
  );
  // A non-loopback origin never reaches the fetcher.
  await assert.rejects(
    readResidentCapacity("http://example.invalid:11434", psFetcher([psRow()])),
    reasonOf("non_loopback_endpoint")
  );
});

test("A: insufficient context capacity is a distinct 422 (local_context_capacity_exceeded), not a 503 residency code", async () => {
  const capacity = await readResidentCapacity(
    undefined,
    psFetcher([psRow({ context_length: 16384 })])
  );
  const request = {
    messages: [{ role: "user", content: "x".repeat(40000) }],
    options: { num_ctx: capacity.context, num_predict: 512 },
  };
  assert.throws(
    () => assertNativeCapacity(request, capacity),
    (error: LocalError) => {
      assert.equal(error.code, "local_context_capacity_exceeded");
      assert.equal(error.status, 422);
      assert.equal(error.details.context_limit, 16384);
      return true;
    }
  );
  // Same request against a capacity that fits is admitted.
  const roomy = await readResidentCapacity(
    undefined,
    psFetcher([psRow({ context_length: 262144 })])
  );
  assert.ok(
    assertNativeCapacity(
      { ...request, options: { num_ctx: roomy.context, num_predict: 512 } },
      roomy
    ) > 0
  );
  // A request not built for the observed context is a third, different refusal.
  assert.throws(
    () =>
      assertNativeCapacity({ ...request, options: { num_ctx: 4096, num_predict: 512 } }, capacity),
    reasonOf("unverified_request_capacity")
  );
});

test("A: the settle wrapper re-observes only absence and ends in resident_settle_timeout, never model_not_resident", async () => {
  let tick = 0;
  let gets = 0;
  const pauses: number[] = [];
  await assert.rejects(
    waitForResidentCapacity(
      undefined,
      async () => {
        gets++;
        return Response.json({ models: [] });
      },
      undefined,
      {
        now: () => tick,
        pause: async (ms: number) => {
          pauses.push(ms);
          tick += ms;
        },
      }
    ),
    reasonOf("resident_settle_timeout")
  );
  assert.ok(gets > 1, "absence was re-observed");
  assert.ok(pauses.every((ms) => ms <= 250));
});

test("A: outcomes are distinct per situation (none / one / ambiguous / invalid metadata)", async () => {
  const reasons = new Set<string>();
  const capture = async (models: unknown) => {
    try {
      await readResidentCapacity(undefined, psFetcher(models));
      return "ok";
    } catch (thrown) {
      const error = thrown as LocalError;
      reasons.add(error.details.reason);
      return error.details.reason;
    }
  };
  assert.equal(await capture([]), "model_not_resident");
  assert.equal(await capture([psRow()]), "ok");
  assert.equal(await capture([psRow(), psRow({ name: ALIAS })]), "model_residency_ambiguous");
  assert.equal(await capture({ nope: 1 }), "invalid_resident_metadata");
  assert.equal(reasons.size, 3);
});

// The audit's handover string does not exist in this checkout. Built from parts so this file
// itself does not contain the literal.
const GHOST_CODE = ["model", "not", "uniquely", "resident"].join("_");
test(`A: the string ${GHOST_CODE} does not appear anywhere in open-sse, src or scripts sources (ts/mts/cts/mjs/js/cjs/json/sh)`, () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (
        /\.(ts|tsx|mts|cts|mjs|js|cjs|json|sh)$/.test(entry.name) &&
        fs.readFileSync(full, "utf8").includes(GHOST_CODE)
      )
        hits.push(path.relative(root, full));
    }
  };
  for (const dir of ["open-sse", "src", "scripts"]) walk(path.join(root, dir));
  assert.deepEqual(hits, []);
});

// ---------------------------------------------------------------------------------------------
// Seam B: observeLocalOllama (zero-cost admission observer), real function, loopback fixture
// ---------------------------------------------------------------------------------------------

const MODEL = "fixture-model:1b";
const DIGEST = "c".repeat(64);
type Route = (req: http.IncomingMessage, res: http.ServerResponse) => void;
type Routes = Partial<Record<"/api/ps" | "/api/tags" | "/api/show", Route>>;
const json =
  (value: unknown, status = 200): Route =>
  (_req, res) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(typeof value === "string" ? value : JSON.stringify(value));
  };
const psModel = (over: Record<string, unknown> = {}) => ({
  name: MODEL,
  model: MODEL,
  digest: DIGEST,
  context_length: 32768,
  ...over,
});
const tagModel = (over: Record<string, unknown> = {}) => ({
  name: MODEL,
  model: MODEL,
  digest: DIGEST,
  size: 123456,
  ...over,
});
const goodRoutes = (): Routes => ({
  "/api/ps": json({ models: [psModel()] }),
  "/api/tags": json({ models: [tagModel()] }),
  "/api/show": json({ capabilities: ["completion", "tools"] }),
});

async function withDaemon<T>(routes: Routes, run: (port: number, hits: string[]) => Promise<T>) {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://x").pathname as keyof Routes;
    hits.push(`${req.method} ${pathname}`);
    const route = routes[pathname];
    if (route) route(req, res);
    else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await run((server.address() as AddressInfo).port, hits);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
const requestFor = (over: Record<string, unknown> = {}) => ({
  provider: "ollama-local",
  model: MODEL,
  connectionId: "fixture-conn",
  body: { messages: [{ role: "user", content: "x" }] },
  ...over,
});
const bindingFor = (port: number, over: Record<string, unknown> = {}) => ({
  connectionId: "fixture-conn",
  connectionRevision: "rev-1",
  effectiveChatUrl: `http://127.0.0.1:${port}/v1/chat/completions`,
  nativeDaemonIdentity: `ollama-local:http://127.0.0.1:${port}`,
  directTransport: true as const,
  ...over,
});
const observe = (routes: Routes, requestOver = {}, signal?: AbortSignal) =>
  withDaemon(routes, (port) =>
    observeLocalOllama(
      requestFor(requestOver) as ObsRequest,
      bindingFor(port) as ObsBinding,
      signal
    )
  );

test("B: one resident match, matching tags digest and a completion capability returns the observation", async () => {
  await withDaemon(goodRoutes(), async (port, hits) => {
    const request = requestFor() as ObsRequest;
    const result = await observeLocalOllama(request, bindingFor(port) as ObsBinding);
    assert.ok(result);
    assert.equal(result.contextLength, 32768);
    assert.deepEqual(result.capabilities, ["completion", "tools"]);
    assert.equal(result.observation.model.digest, DIGEST);
    assert.equal(result.observation.model.localWeightsPresent, true);
    assert.equal(result.observation.transport, "direct");
    assert.equal(
      result.observation.request,
      request,
      "evidence is bound to this exact request object"
    );
    assert.deepEqual([...hits].sort(), ["GET /api/ps", "GET /api/tags", "POST /api/show"]);
  });
});

// Every failure below returns null today. Table-driven so a future change that returns a reason
// has to touch this table, and the todo test further down names the desired behavior.
const FAILURE_CASES: Array<[string, () => Routes, Record<string, unknown>?]> = [
  ["ps: no resident match", () => ({ ...goodRoutes(), "/api/ps": json({ models: [] }) })],
  [
    "ps: two resident matches",
    () => ({ ...goodRoutes(), "/api/ps": json({ models: [psModel(), psModel()] }) }),
  ],
  [
    "ps: only a differently named model resident",
    () => ({
      ...goodRoutes(),
      "/api/ps": json({ models: [psModel({ name: "o:1", model: "o:1" })] }),
    }),
  ],
  ["ps: models is not an array", () => ({ ...goodRoutes(), "/api/ps": json({ models: {} }) })],
  ["ps: body is a JSON array", () => ({ ...goodRoutes(), "/api/ps": json([]) })],
  ["ps: non-200 (500)", () => ({ ...goodRoutes(), "/api/ps": json({ error: "x" }, 500) })],
  ["ps: non-200 (404)", () => ({ ...goodRoutes(), "/api/ps": json({}, 404) })],
  ["ps: malformed JSON", () => ({ ...goodRoutes(), "/api/ps": json("{not json") })],
  [
    "ps: context_length missing",
    () => ({
      ...goodRoutes(),
      "/api/ps": json({ models: [psModel({ context_length: undefined })] }),
    }),
  ],
  ["tags: no stored match", () => ({ ...goodRoutes(), "/api/tags": json({ models: [] }) })],
  [
    "tags: digest differs from ps",
    () => ({
      ...goodRoutes(),
      "/api/tags": json({ models: [tagModel({ digest: "d".repeat(64) })] }),
    }),
  ],
  [
    "ps: remote_host set (cloud-proxied model)",
    () => ({
      ...goodRoutes(),
      "/api/ps": json({ models: [psModel({ remote_host: "https://example.invalid" })] }),
    }),
  ],
  [
    "tags: size missing",
    () => ({ ...goodRoutes(), "/api/tags": json({ models: [tagModel({ size: undefined })] }) }),
  ],
  [
    "tags: size 0",
    () => ({ ...goodRoutes(), "/api/tags": json({ models: [tagModel({ size: 0 })] }) }),
  ],
  [
    "ps and tags: digest not 64-hex (same on both)",
    () => ({
      ...goodRoutes(),
      "/api/ps": json({ models: [psModel({ digest: "abc123" })] }),
      "/api/tags": json({ models: [tagModel({ digest: "abc123" })] }),
    }),
  ],
  [
    "ps: context_length not an integer",
    () => ({ ...goodRoutes(), "/api/ps": json({ models: [psModel({ context_length: 1.5 })] }) }),
  ],
  [
    "ps: remote_model set",
    () => ({
      ...goodRoutes(),
      "/api/ps": json({ models: [psModel({ remote_model: "cloud-model" })] }),
    }),
  ],
  [
    "show: remote_host set",
    () => ({
      ...goodRoutes(),
      "/api/show": json({ capabilities: ["completion"], remote_host: "https://example.invalid" }),
    }),
  ],
  ["tags: non-200", () => ({ ...goodRoutes(), "/api/tags": json({}, 503) })],
  ["show: non-200", () => ({ ...goodRoutes(), "/api/show": json({}, 500) })],
  [
    "show: no completion capability",
    () => ({ ...goodRoutes(), "/api/show": json({ capabilities: ["embedding"] }) }),
  ],
  ["show: malformed JSON", () => ({ ...goodRoutes(), "/api/show": json("<<<") })],
];
for (const [name, routes] of FAILURE_CASES)
  test(`B (today): ${name} -> null`, async () => {
    assert.equal(await observe(routes()), null);
  });

test("B (today): connection refused (daemon down) -> null", async () => {
  const port = await withDaemon({}, async (p) => p); // server is closed on return
  assert.equal(
    await observeLocalOllama(requestFor() as ObsRequest, bindingFor(port) as ObsBinding),
    null
  );
});

test("B (today): a hung /api/ps is cut by the 2 s absolute deadline -> null", async () => {
  const started = Date.now();
  const result = await observe({ ...goodRoutes(), "/api/ps": () => {} }); // never responds
  const elapsed = Date.now() - started;
  assert.equal(result, null);
  assert.ok(elapsed >= 1500 && elapsed < 6000, `deadline fired after ${elapsed} ms`);
});

test("B (today): a caller abort during a hung request -> null (not a rejection)", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const started = Date.now();
  const result = await observe({ ...goodRoutes(), "/api/ps": () => {} }, {}, controller.signal);
  assert.equal(result, null);
  assert.ok(Date.now() - started < 1500, "abort cut it before the 2 s deadline");
});

test("B (today): precondition mismatches return null without any request", async () => {
  await withDaemon(goodRoutes(), async (port, hits) => {
    const binding = bindingFor(port) as ObsBinding;
    assert.equal(
      await observeLocalOllama(requestFor({ provider: "openai" }) as ObsRequest, binding),
      null
    );
    assert.equal(
      await observeLocalOllama(requestFor({ connectionId: "other" }) as ObsRequest, binding),
      null
    );
    assert.equal(
      await observeLocalOllama(
        requestFor() as ObsRequest,
        { ...binding, directTransport: false } as unknown as ObsBinding
      ),
      null
    );
    assert.equal(
      await observeLocalOllama(requestFor() as ObsRequest, {
        ...binding,
        effectiveChatUrl: `http://localhost:${port}/v1/chat/completions`,
      }),
      null,
      "only the literal 127.0.0.1 / [::1] URL form is accepted"
    );
    assert.deepEqual(hits, []);
  });
});

test("B (today): every table row collapses to the same null, and the response builder replaces any code with zero_cost_admission_unavailable", async () => {
  const outcomes = new Set<unknown>();
  for (const [, routes] of FAILURE_CASES) outcomes.add(await observe(routes()));
  assert.deepEqual(
    [...outcomes],
    [null],
    `${FAILURE_CASES.length} table rows (some share a cause), one observable result`
  );
  // zeroCostErrorResponse alone (not the full admission path): any classification code is replaced.
  for (const code of ["model_not_resident", "resident_metadata_timeout", "anything_else"]) {
    const response = zeroCostErrorResponse(503, "fixture", { code });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, "zero_cost_admission_unavailable");
  }
});

test(
  "B (desired): each failure cause is distinguishable (a reason string, not a bare null)",
  {
    todo: "observeLocalOllama returns null for every failure; the 503 cannot say residency vs timeout vs capability",
  },
  async () => {
    const reasons = new Set<string>();
    for (const [name, routes] of FAILURE_CASES) {
      const result = (await observe(routes())) as { reason?: unknown } | null;
      assert.ok(
        result && typeof result.reason === "string",
        `${name}: expected a reason, got ${result}`
      );
      reasons.add(result.reason);
    }
    assert.ok(reasons.size >= 6, `expected several distinct reasons, got ${reasons.size}`);
  }
);

// ---------------------------------------------------------------------------------------------
// Seam C: createRoutingAttemptGuard with the local residency refusal
// ---------------------------------------------------------------------------------------------

// chat.ts archive catch block, extracted with the TypeScript AST and executed in vm. The real
// prepareResidentContinuation throws; the real catch-block code of chat.ts turns it into the
// Response. Two resident rows make waitForResidentCapacity throw model_residency_ambiguous
// immediately (absence would be re-observed for up to 3 s first).
const chatSourceUrl = new URL("../../src/sse/handlers/chat.ts", import.meta.url);
const chatSource = ts.createSourceFile(
  chatSourceUrl.pathname,
  fs.readFileSync(chatSourceUrl, "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS
);
const archiveCatches: ts.CatchClause[] = [];
(function visit(node: ts.Node) {
  if (
    ts.isTryStatement(node) &&
    node.catchClause &&
    node.tryBlock.getText(chatSource).includes("archive.prepareResidentContinuation")
  )
    archiveCatches.push(node.catchClause);
  ts.forEachChild(node, visit);
})(chatSource);

test("C: chat.ts has exactly one archive catch block; it uses continuationFailure and does not mark non-dispatch", () => {
  assert.equal(archiveCatches.length, 1);
  const text = archiveCatches[0].getText(chatSource);
  assert.match(text, /archive\?\.continuationFailure\?\.\(error\)/);
  assert.match(
    text,
    /return Response\.json\(\{ error: failure\.error \}, \{ status: failure\.status \}\)/
  );
  // Premise of the todo test below, machine-checked: nothing in this block marks the response.
  assert.equal(text.includes("markKnownNonDispatch"), false);
  assert.equal(text.includes("markDefiniteRejection"), false);
  assert.equal(text.includes("markRoutingTerminal"), false);
});

function runChatArchiveCatch(error: unknown): Response {
  const block = archiveCatches[0].block.getText(chatSource);
  const js = ts.transpileModule(`globalThis.handle = function (error, archive) ${block};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const context: Record<string, unknown> = { Response };
  vm.runInNewContext(js, context, { timeout: 1000 });
  return (context.handle as (e: unknown, a: unknown) => Response)(error, { continuationFailure });
}

async function realLocalResidencyRefusal(): Promise<Response> {
  const body = { messages: [{ role: "user", content: "fixture" }], max_tokens: 64 };
  try {
    await prepareResidentContinuation(body, null, new Headers(), async () =>
      Response.json({ models: [psRow(), psRow({ name: ALIAS })] })
    );
  } catch (error) {
    return runChatArchiveCatch(error);
  }
  throw new Error("prepareResidentContinuation unexpectedly succeeded");
}

const plainBody = { messages: [{ role: "user", content: "fixture" }] };
const toolBody = {
  messages: [{ role: "user", content: "fixture" }],
  tools: [{ type: "function", function: { name: "fixture_tool", parameters: { type: "object" } } }],
};
const okResponse = () => Response.json({ choices: [{ message: { content: "OK" } }] });
const localTarget = { provider: "ollama-local", connectionId: "fixture-local" };
const remoteTarget = { provider: "fixture-remote", connectionId: "fixture-remote-conn" };

async function drive(
  body: Record<string, unknown>,
  first: () => Response | Promise<Response>
): Promise<{ dispatched: string[]; second: Response; events: Array<Record<string, unknown>> }> {
  const events: Array<Record<string, unknown>> = [];
  const dispatched: string[] = [];
  const run = createRoutingAttemptGuard({
    body,
    limit: 4,
    emit: (event) => events.push(event),
  }).wrap(async (_body, model) => {
    dispatched.push(model);
    return dispatched.length === 1 ? await first() : okResponse();
  });
  await run(body, "ollama-local/" + LOCAL_MODEL, localTarget as never);
  const second = await run(body, "fixture-remote/m", remoteTarget as never);
  return { dispatched, second, events };
}

test("C: the real residency refusal is a 503 local_context_unavailable that says not_dispatched in its body", async () => {
  const response = await realLocalResidencyRefusal();
  assert.equal(response.status, 503);
  const { error } = await response.json();
  assert.equal(error.code, "local_context_unavailable");
  assert.equal(error.details.reason, "model_residency_ambiguous");
  assert.equal(error.details.execution_outcome, "not_dispatched");
});

test("C (today): a TOOL request whose local target fails residency STOPS and never reaches the second target", async () => {
  const { dispatched, second, events } = await drive(toolBody, realLocalResidencyRefusal);
  assert.deepEqual(dispatched, ["ollama-local/" + LOCAL_MODEL], "second target was not dispatched");
  assert.equal(second.status, 503);
  assert.equal(isRoutingTerminal(second), true);
  assert.equal(events.find((event) => event.event === "stop")?.reason, "tool_replay_unqualified");
});

test("C (today): a PLAIN request whose local target fails residency ADVANCES to the second target", async () => {
  // Precondition (see header): the advance depends on this connection not being "unqualified".
  assert.notEqual(
    getConnectionWireErrorEvidence(localTarget.connectionId, localTarget.provider),
    "unqualified"
  );
  const { dispatched, second } = await drive(plainBody, realLocalResidencyRefusal);
  assert.deepEqual(dispatched, ["ollama-local/" + LOCAL_MODEL, "fixture-remote/m"]);
  assert.equal(second.status, 200);
});

test("C (today): the stop is caused only by the missing non-dispatch mark; marked, the same tool request advances", async () => {
  const { dispatched, second } = await drive(toolBody, async () =>
    markKnownNonDispatch(await realLocalResidencyRefusal())
  );
  assert.deepEqual(dispatched, ["ollama-local/" + LOCAL_MODEL, "fixture-remote/m"]);
  assert.equal(second.status, 200);
});

test("C (today): a zero-cost admission 503 stops plain and tool requests alike (deliberate local_cost_admission stop)", async () => {
  for (const body of [plainBody, toolBody]) {
    const { dispatched, second, events } = await drive(body, () =>
      zeroCostErrorResponse(503, "fixture", { code: "zero_cost_admission_unavailable" })
    );
    assert.equal(dispatched.length, 1);
    assert.equal(second.status, 503);
    assert.equal(events.find((event) => event.event === "stop")?.reason, "local_cost_admission");
  }
});

test(
  "C (desired): a tool request advances when the local refusal says nothing was dispatched",
  {
    todo: "chat.ts returns the local_context_unavailable 503 unmarked, so tool requests stop (tool_replay_unqualified) although nothing was dispatched",
  },
  async () => {
    const { dispatched, second } = await drive(toolBody, realLocalResidencyRefusal);
    assert.deepEqual(dispatched, ["ollama-local/" + LOCAL_MODEL, "fixture-remote/m"]);
    assert.equal(second.status, 200);
  }
);
