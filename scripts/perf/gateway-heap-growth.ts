/**
 * Gateway heap-growth harness (fix id: gateway-heap).
 *
 * Question it answers: does the REAL chat pipeline (`handleChat`, the same entry the HTTP route
 * calls) retain memory per admitted request? Live evidence (2026-12-12): a gateway process that
 * served ~680 large Claude requests (avg ~138k input tokens) reached ~3.5 GB of live V8 heap and
 * the heap-pressure guard then rejected everything for ~51 h. This drives N large requests through
 * the pipeline against a mocked upstream (no network, no credentials, temp DATA_DIR), forces GC
 * between samples and prints retained heap per request, so a retention shows up as a slope.
 *
 * It is a measurement tool, not a test: it never asserts, only reports (and exits non-zero when
 * `--max-retained-mib-per-request` is exceeded, for use as a regression gate).
 *
 * Usage (Node only, needs --expose-gc so the numbers are retained heap, not uncollected garbage):
 *   node --expose-gc --import tsx/esm --import ./open-sse/utils/setupPolyfill.ts \
 *     scripts/perf/gateway-heap-growth.ts --requests 120 --messages 150 --stream
 *
 * Flags: --requests N (default 100)  --messages M (default 150, ~0.5 MiB body)
 *        --sample-every K (default 20)  --stream | --no-stream (default stream)
 *        --concurrency C (default 1)  --json  --max-retained-mib-per-request X
 *        --combo  route through an auto combo (the combo.ts / routingAttemptSafety.ts paths)
 *        --deadline-aware  with --combo: deadlineAwareRouting + comboTimeoutMs, as the live combos
 *        --client-abort  pass the Request an AbortSignal and abort it (default reason) after the
 *                        response is consumed, the client-disconnect shape (request.signal paths)
 *        --live-flags  set the production ROUTING_* switches (incl. ROUTING_STALL_DEADLINE_MS)
 *        --strategy auto|pipeline|fusion|chaos  with --combo: the combo strategy. pipeline, fusion
 *                    and chaos run under a RoutingStageScope (routingAttemptSafety.ts stage sites)
 *        --fallback  with --combo: every combo target 503s so the global-fallback leaf runs
 *                    (src/sse/handlers/chat.ts dispatchFallbackLeaf)
 *        --executor felo|ddg|trae|all  drive that executor's execute() directly (mocked fetch,
 *                    request signal aborted after each call): the executor AbortSignal.any sites
 *        --sites  drive remoteImageFetch, localContext.readResidentCapacity and the antigravity
 *                 bootstrap directly (their callers are not on the chat request path)
 *        --trace-sites  force the native kill switch and print which composeAbortSignals call
 *                 sites ran (file:line, calls). Reachability, not a measurement.
 *        --native-site SUBSTR  BEFORE measurement for one site: ABORT_SIGNAL_ANY_NATIVE=1, native
 *                 AbortSignal.any only for the call site whose "file:line" contains SUBSTR (or
 *                 "all"), every other site composed with listeners. Compare with a default run.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";

const TMP_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-heapgrowth-"));
process.env.DATA_DIR = TMP_DATA_DIR;
process.env.REQUIRE_API_KEY = "false";
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "heap-growth-harness-secret";
process.env.APP_LOG_TO_FILE = "false";
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

function numArg(flag: string, fallback: number): number {
  const i = process.argv.indexOf(flag);
  if (i === -1) return fallback;
  const n = Number(process.argv[i + 1]);
  return Number.isFinite(n) ? n : fallback;
}
const HAS = (flag: string) => process.argv.includes(flag);

const REQUESTS = numArg("--requests", 100);
const MESSAGES = numArg("--messages", 150);
const SAMPLE_EVERY = Math.max(1, numArg("--sample-every", 20));
const CONCURRENCY = Math.max(1, numArg("--concurrency", 1));
const STREAM = !HAS("--no-stream");
const AS_JSON = HAS("--json");
// --settle-ms N: before the FINAL sample, wait N ms so pending timers (the pipeline holds some for
// 120 s) fire and release what they captured. Separates time-bounded retention from a real leak.
const SETTLE_MS = numArg("--settle-ms", 50);
const MAX_PER_REQUEST = numArg("--max-retained-mib-per-request", 0);

const COMBO = HAS("--combo");
const FALLBACK = HAS("--fallback");
const STRATEGY = strArg("--strategy") ?? "auto";
const EXECUTOR = strArg("--executor");
const SITES = HAS("--sites");
const FALLBACK_MODEL = "claude/claude-sonnet-4-5";
const DEADLINE_AWARE = HAS("--deadline-aware");
const CLIENT_ABORT = HAS("--client-abort");
// --env NAME=VALUE (repeatable) sets one switch, for bisecting which flag causes retention.
process.argv.forEach((a, i) => {
  if (a === "--env" && process.argv[i + 1]?.includes("=")) {
    const [k, ...v] = process.argv[i + 1].split("=");
    process.env[k] = v.join("=");
  }
});
if (HAS("--live-flags")) {
  // The ROUTING_* / USAGE_* switches the production plist sets (values are all "1" there).
  for (const k of [
    "ROUTING_413_REQUEST_SCOPED", "ROUTING_CANARY_NOT_EVIDENCE", "ROUTING_CAPACITY_NOT_MODEL_FAILURE",
    "ROUTING_CLASS_SLOW_TEXT_DEMOTION", "ROUTING_CLASS_STALLER_DEMOTION", "ROUTING_DEADLINE_STREAM_UPGRADE",
    "ROUTING_DURABLE_EVIDENCE", "ROUTING_EMPTY_OUTPUT_FAILOVER", "ROUTING_LIGHT_BY_ASK",
    "ROUTING_MODEL_404_FAILOVER", "ROUTING_MODEL_MEASUREMENT", "ROUTING_NO_TRIAL_ON_DEADLINE",
    "ROUTING_OVERLOAD_FAILOVER", "ROUTING_PIN_FAILURE_DROP", "ROUTING_QUALITY_CODE_INTENT_STRICT",
    "ROUTING_QUALITY_FIRST", "ROUTING_REQUEST_CLASS_WRITE", "ROUTING_STALL_DEADLINE_CLIENT_TOOLS",
    "ROUTING_STALL_FAILOVER", "ROUTING_STREAM_CUT_AS_FAILURE", "ROUTING_TIERED_EVIDENCE_FLOOR",
    "ROUTING_TIERED_WEIGHTS", "ROUTING_TIER_ASK_PROSE", "ROUTING_TIER_OUTPUT_CONTRACT_GUARD",
    "ROUTING_TOOLS_FROM_CATALOG", "ROUTING_ZERO_COST_BY_CASH_CLASS", "USAGE_STREAM_INCOMPLETE_V1",
  ]) process.env[k] = "1";
  process.env.ROUTING_STALL_DEADLINE_MS = "120000";
}

if (HAS("--patch-abort-any")) {
  // Diagnostic: replace the runtime AbortSignal.any with a plain listener-based composite, to
  // test whether the native composite-signal bookkeeping is what retains request bodies.
  (AbortSignal as unknown as { any: (s: AbortSignal[]) => AbortSignal }).any = (signals) => {
    const c = new AbortController();
    for (const sig of signals) {
      if (sig.aborted) {
        c.abort(sig.reason);
        break;
      }
      sig.addEventListener("abort", () => c.abort(sig.reason), { once: true });
    }
    return c.signal;
  };
}

function strArg(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i === -1 ? null : (process.argv[i + 1] ?? null);
}
const NATIVE_SITE = strArg("--native-site");
const TRACE_SITES = HAS("--trace-sites") || NATIVE_SITE !== null;
const siteCalls = new Map<string, number>();
if (TRACE_SITES) {
  // composeAbortSignals falls through to AbortSignal.any only under the kill switch, so with it on
  // the patched any() below sees every call and can attribute it to the converted call site.
  process.env.ABORT_SIGNAL_ANY_NATIVE = "1";
  const nativeAny = AbortSignal.any.bind(AbortSignal);
  const cwd = process.cwd() + "/";
  (AbortSignal as unknown as { any: (s: AbortSignal[]) => AbortSignal }).any = (signals) => {
    const frames = (new Error().stack ?? "").split("\n").slice(2);
    const caller =
      frames.find((f) => !/composeAbortSignal|localComposeAbortSignal|gateway-heap-growth/.test(f)) ??
      "unknown";
    const site = (caller.match(/\(?(?:file:\/\/)?([^():]+:\d+):\d+\)?\s*$/)?.[1] ?? caller.trim())
      .replace(cwd, "");
    siteCalls.set(site, (siteCalls.get(site) ?? 0) + 1);
    if (NATIVE_SITE !== null && (NATIVE_SITE === "all" || site.includes(NATIVE_SITE)))
      return nativeAny(signals);
    const c = new AbortController();
    const first = signals.find((x) => x.aborted);
    if (first) {
      c.abort(first.reason);
      return c.signal;
    }
    for (const sig of signals)
      sig.addEventListener("abort", () => c.abort(sig.reason), { once: true });
    return c.signal;
  };
}

const MIB = 1024 * 1024;
const gc = globalThis.gc as undefined | (() => void);

function settle(): void {
  for (let i = 0; i < 4; i++) gc?.();
}

function sample() {
  settle();
  const m = process.memoryUsage();
  const spaces = Object.fromEntries(
    v8.getHeapSpaceStatistics().map((s) => [s.space_name, +(s.space_used_size / MIB).toFixed(1)])
  );
  return {
    heapUsedMiB: +(m.heapUsed / MIB).toFixed(1),
    externalMiB: +(m.external / MIB).toFixed(1),
    arrayBuffersMiB: +(m.arrayBuffers / MIB).toFixed(1),
    spaces,
  };
}

function claudeSse(text: string): Response {
  const lines = [
    "event: message_start",
    `data: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_h",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 130000, output_tokens: 0 },
      },
    })}`,
    "",
    "event: content_block_start",
    `data: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    })}`,
    "",
    "event: content_block_delta",
    `data: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    })}`,
    "",
    "event: message_delta",
    `data: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 40 },
    })}`,
    "",
    "event: message_stop",
    `data: ${JSON.stringify({ type: "message_stop" })}`,
    "",
  ].join("\n");
  return new Response(lines, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function claudeJson(text: string): Response {
  return new Response(
    JSON.stringify({
      id: "msg_h",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-6",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      usage: { input_tokens: 130000, output_tokens: 40 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

async function main(): Promise<void> {
  if (typeof gc !== "function") {
    console.error("[gateway-heap-growth] refusing to run without --expose-gc");
    process.exitCode = 2;
    return;
  }

  if (EXECUTOR || SITES) {
    await runDirectModes();
    return;
  }

  const realLog = console.log;
  const realInfo = console.info;
  const realWarn = console.warn;
  console.log = console.info = console.warn = () => {};
  const core = await import("../../src/lib/db/core.ts");
  const providersDb = await import("../../src/lib/db/providers.ts");
  const { handleChat } = await import("../../src/sse/handlers/chat.ts");
  const { initTranslators } = await import("../../open-sse/translator/index.ts");
  const { buildAgentPayload } = await import("./agentPayloadCorpus.ts");
  await initTranslators();
  await providersDb.createProviderConnection({
    provider: "claude",
    authType: "apikey",
    name: "heap-harness",
    apiKey: "sk-claude-heap-harness",
    isActive: true,
    testStatus: "active",
  });
  if (COMBO) {
    const combosDb = await import("../../src/lib/db/combos.ts");
    const stageConfig: Record<string, unknown> =
      STRATEGY === "chaos"
        ? { chaos: { enabled: true, judgeModel: "claude/claude-sonnet-4-6" } }
        : STRATEGY === "fusion"
          ? { judgeModel: "claude/claude-sonnet-4-6" }
          : {};
    await combosDb.createCombo({
      name: "heap-auto",
      // chaos is a flag on a normal combo (config.chaos.enabled); fusion/pipeline are strategies.
      strategy: STRATEGY === "chaos" ? "priority" : STRATEGY,
      config: {
        maxRetries: 0,
        retryDelayMs: 0,
        ...stageConfig,
        ...(DEADLINE_AWARE ? { deadlineAwareRouting: true, comboTimeoutMs: 120000 } : {}),
      },
      models: [
        "claude/claude-sonnet-4-6",
        "claude/claude-opus-4-5",
        "claude/claude-haiku-4-5-20251001",
      ],
    });
  }
  if (FALLBACK) {
    const settingsDb = await import("../../src/lib/db/settings.ts");
    await settingsDb.updateSettings({ globalFallbackModel: FALLBACK_MODEL });
  }
  console.log = realLog;
  console.info = realInfo;
  console.warn = realWarn;

  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    upstreamCalls += 1;
    if (FALLBACK) {
      // Every combo target fails with a retriable 503; only the global-fallback model answers.
      let model = "";
      try {
        model = JSON.parse(String(init?.body ?? "{}")).model ?? "";
      } catch {}
      if (!String(model).includes("sonnet-4-5"))
        return new Response('{"error":{"message":"overloaded"}}', {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
    }
    return STREAM ? claudeSse("ok") : claudeJson("ok");
  }) as typeof fetch;

  const base = buildAgentPayload(MESSAGES, 12, 300) as Record<string, unknown>;
  const wireBytes = Buffer.byteLength(JSON.stringify(base), "utf8");

  const oneRequest = async (i: number) => {
    // A distinct body per request defeats any content-keyed dedup/cache (like a real agent turn).
    const body = {
      ...base,
      model: COMBO ? "heap-auto" : "claude/claude-sonnet-4-6",
      stream: STREAM,
      messages: [
        ...(base.messages as unknown[]),
        { role: "user", content: `turn ${i} ${Math.random().toString(36).slice(2)}` },
      ],
    };
    const clientAbort = CLIENT_ABORT ? new AbortController() : null;
    const res = await handleChat(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        ...(clientAbort ? { signal: clientAbort.signal } : {}),
      })
    );
    await res.text();
    // Client disconnect after the answer, with the default reason (no argument).
    clientAbort?.abort();
    return res.status;
  };

  const samples: Array<{ requests: number; heapUsedMiB: number; spaces: Record<string, number> }> =
    [];
  const first = sample();
  samples.push({ requests: 0, heapUsedMiB: first.heapUsedMiB, spaces: first.spaces });
  const statuses: Record<string, number> = {};

  let done = 0;
  while (done < REQUESTS) {
    const batch = Math.min(CONCURRENCY, REQUESTS - done);
    const results = await Promise.all(
      Array.from({ length: batch }, (_, k) => oneRequest(done + k + 1))
    );
    for (const s of results) statuses[String(s)] = (statuses[String(s)] ?? 0) + 1;
    done += batch;
    if (done % SAMPLE_EVERY < batch || done === REQUESTS) {
      // Let fire-and-forget finalizers (setImmediate, microtasks, short timers) run before sampling.
      await new Promise((r) => setTimeout(r, done === REQUESTS ? SETTLE_MS : 50));
      const s = sample();
      samples.push({ requests: done, heapUsedMiB: s.heapUsedMiB, spaces: s.spaces });
      // --snapshot-dir DIR writes a V8 heap snapshot at each sample point, for retainer analysis
      // (diff two of them: what grew between request N and request M is what is leaking).
      const snapDir = process.argv[process.argv.indexOf("--snapshot-dir") + 1];
      if (HAS("--snapshot-dir") && snapDir) {
        v8.writeHeapSnapshot(path.join(snapDir, `heap-${String(done).padStart(4, "0")}.heapsnapshot`));
      }
    }
  }

  const a = samples[1] ?? samples[0];
  const b = samples[samples.length - 1];
  const slope =
    b.requests > a.requests ? (b.heapUsedMiB - a.heapUsedMiB) / (b.requests - a.requests) : 0;

  globalThis.fetch = originalFetch;
  const report = {
    wireBytes,
    stream: STREAM,
    concurrency: CONCURRENCY,
    upstreamCalls,
    statuses,
    samples,
    retainedMiBPerRequest: +slope.toFixed(3),
    ...(TRACE_SITES ? { siteCalls: Object.fromEntries(siteCalls) } : {}),
  };

  if (AS_JSON) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `[gateway-heap-growth] body ${(wireBytes / MIB).toFixed(2)} MiB x ${REQUESTS} requests, ` +
        `stream=${STREAM}, concurrency=${CONCURRENCY}, upstream calls=${upstreamCalls}, statuses=${JSON.stringify(statuses)}`
    );
    for (const s of samples) {
      console.log(
        `  after ${String(s.requests).padStart(4)} requests: heapUsed ${s.heapUsedMiB} MiB` +
          `  old_space ${s.spaces.old_space ?? "?"}  large_object_space ${s.spaces.large_object_space ?? "?"}`
      );
    }
    console.log(`  retained per request (slope after warmup): ${slope.toFixed(3)} MiB`);
    if (TRACE_SITES) console.log(`  sites reached: ${JSON.stringify(Object.fromEntries(siteCalls))}`);
  }

  try {
    core.closeDbInstance();
  } catch {}
  try {
    fs.rmSync(TMP_DATA_DIR, { recursive: true, force: true });
  } catch {}

  if (MAX_PER_REQUEST > 0 && slope > MAX_PER_REQUEST) {
    console.error(`[gateway-heap-growth] FAIL: ${slope.toFixed(3)} > ${MAX_PER_REQUEST} MiB/request`);
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}

/** A distinct ~0.5 MiB string per call, so retention shows as a slope, like a real agent turn. */
function bigText(i: number): string {
  return `turn ${i} ${Math.random().toString(36).slice(2)} ` + "x".repeat(MESSAGES * 3000);
}

/**
 * Direct-call drivers for the AbortSignal.any sites the chat pipeline cannot reach with the claude
 * mock: provider executors that talk plain fetch (felo, duckduckgo, trae) and three helpers whose
 * callers are not on the chat request path (remote image fetch, local resident capacity probe,
 * antigravity project bootstrap). Each call gets a request AbortController, aborted with the
 * default reason after the result is consumed (the client-disconnect shape). Upstream is mocked
 * with ~0.5 MiB responses so retained responses/bodies would show up as a slope.
 * Not reachable by any harness path (no mock-able transport): bedrock (AWS SDK send), cursor (HTTP/2
 * session), localTokenBudget.guardedLocalFetch (needs the installed local runtime), the chat.ts
 * local archive continuation (needs the local Ollama model), routingTransportContext (only
 * reached with a routing transport attempt that the executors above do not open here).
 */
type Driver = (i: number, signal: AbortSignal) => Promise<void>;

async function buildDrivers(): Promise<Record<string, Driver>> {
  const drivers: Record<string, Driver> = {};
  const want = (name: string) => EXECUTOR === "all" || EXECUTOR === name;
  const enc = new TextEncoder();
  if (EXECUTOR && want("felo")) {
    const { FeloWebExecutor, FELO_THREADS_URL } = await import("../../open-sse/executors/felo-web.ts");
    drivers["executor:felo-web"] = async (i, signal) => {
      const prompt = bigText(i);
      globalThis.fetch = (async (url: unknown) => {
        if (String(url) === FELO_THREADS_URL)
          return new Response(JSON.stringify({ stream_key: "k" }), { status: 200 });
        const answer = { content: JSON.stringify({ data: { type: "answer", data: { text: "ok" } } }) };
        return new Response(`data:${JSON.stringify(answer)}\n\ndata:[DONE]\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as typeof fetch;
      const res = await new FeloWebExecutor().execute({
        model: "felo",
        body: { messages: [{ role: "user", content: prompt }] },
        stream: false,
        signal,
      } as never);
      await (res as Response).text();
    };
  }
  if (EXECUTOR && want("ddg")) {
    const { DuckDuckGoWebExecutor, STATUS_URL } = await import(
      "../../open-sse/executors/duckduckgo-web.ts"
    );
    drivers["executor:duckduckgo-web"] = async (i, signal) => {
      const prompt = bigText(i);
      globalThis.fetch = (async (url: unknown) => {
        if (String(url) === STATUS_URL)
          return new Response("", { status: 200, headers: { "x-vqd-4": "v4" } });
        return new Response(
          `data: ${JSON.stringify({ message: "ok", model: "m", action: "success" })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } }
        );
      }) as typeof fetch;
      const out = await new DuckDuckGoWebExecutor().execute({
        model: "gpt-4o-mini",
        body: { model: "gpt-4o-mini", messages: [{ role: "user", content: prompt }], stream: false },
        stream: false,
        credentials: {},
        signal,
      } as never);
      const res = (out as { response?: Response }).response ?? (out as Response);
      await res.text();
    };
  }
  if (EXECUTOR && want("trae")) {
    const { TraeExecutor } = await import("../../open-sse/executors/trae.ts");
    drivers["executor:trae"] = async (i, signal) => {
      const prompt = bigText(i);
      globalThis.fetch = (async (url: unknown) => {
        const u = String(url);
        if (u.includes("/events"))
          return new Response(
            enc.encode(
              `event: plan_item\ndata: ${JSON.stringify({ id: "p", thought: "ok" })}\n\nevent: done\ndata: {}\n\n`
            ),
            { status: 200, headers: { "content-type": "text/event-stream" } }
          );
        return new Response(
          JSON.stringify({ code: 0, data: { chat_session_id: "s", message_id: "m" } }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch;
      const { response } = (await new TraeExecutor().execute({
        model: "auto",
        body: { messages: [{ role: "user", content: prompt }] },
        stream: STREAM,
        credentials: { accessToken: "t", providerSpecificData: {} },
        signal,
      } as never)) as { response: Response };
      await response.text();
    };
  }
  if (SITES) {
    const { fetchRemoteImage } = await import("../../src/shared/network/remoteImageFetch.ts");
    drivers["site:remoteImageFetch"] = async (i, signal) => {
      const png = new Uint8Array(MESSAGES * 3000).fill(i % 251);
      await fetchRemoteImage("https://cdn.example.com/a.png", {
        signal,
        guard: "public-only",
        lookup: async () => [{ address: "203.0.113.5", family: 4 }],
        fetchImpl: (async () =>
          new Response(png, { status: 200, headers: { "content-type": "image/png" } })) as typeof fetch,
      });
    };
    const ctx = await import("../../open-sse/services/localContext.mjs");
    drivers["site:localContext.readResidentCapacity"] = async (_i, signal) => {
      const pad = bigText(_i);
      await ctx.readResidentCapacity(
        undefined,
        (async () =>
          Response.json({
            models: [
              {
                name: ctx.LOCAL_MODEL,
                digest: ctx.LOCAL_MODEL_DIGEST,
                context_length: 16384,
                pad,
              },
            ],
          })) as typeof fetch,
        signal
      );
    };
    const ag = await import("../../open-sse/services/antigravityProjectBootstrap.ts");
    drivers["site:antigravityProjectBootstrap"] = async (i, signal) => {
      ag.clearAntigravityProjectCache();
      const pad = bigText(i);
      await ag.ensureAntigravityProjectAssigned(
        `tok-${i}`,
        (async () =>
          new Response(JSON.stringify({ cloudaicompanionProject: `p${i}`, pad }), {
            status: 200,
          })) as typeof fetch,
        "ide",
        signal
      );
    };
  }
  return drivers;
}

async function runDirectModes(): Promise<void> {
  const realLog = console.log;
  const realWarn = console.warn;
  console.warn = () => {};
  const originalFetch = globalThis.fetch;
  const drivers = await buildDrivers();
  const results: Record<string, unknown> = {};
  for (const [name, driver] of Object.entries(drivers)) {
    const samples: Array<{ requests: number; heapUsedMiB: number }> = [];
    samples.push({ requests: 0, heapUsedMiB: sample().heapUsedMiB });
    let failures = 0;
    for (let i = 1; i <= REQUESTS; i++) {
      const req = new AbortController();
      try {
        await driver(i, req.signal);
      } catch (error) {
        failures++;
        if (failures === 1) realLog(`  [${name}] first failure: ${(error as Error)?.message}`);
      }
      req.abort(); // client disconnect after the answer, default reason
      if (i % SAMPLE_EVERY === 0 || i === REQUESTS) {
        await new Promise((r) => setTimeout(r, i === REQUESTS ? SETTLE_MS : 20));
        samples.push({ requests: i, heapUsedMiB: sample().heapUsedMiB });
      }
    }
    const a = samples[1] ?? samples[0];
    const b = samples[samples.length - 1];
    const slope = b.requests > a.requests ? (b.heapUsedMiB - a.heapUsedMiB) / (b.requests - a.requests) : 0;
    results[name] = { failures, samples, retainedMiBPerRequest: +slope.toFixed(3) };
  }
  globalThis.fetch = originalFetch;
  console.warn = realWarn;
  const report = {
    mode: "direct",
    requests: REQUESTS,
    approxPayloadMiB: +((MESSAGES * 3000) / MIB).toFixed(2),
    results,
    ...(TRACE_SITES ? { siteCalls: Object.fromEntries(siteCalls) } : {}),
  };
  if (AS_JSON) realLog(JSON.stringify(report, null, 2));
  else {
    realLog(
      `[gateway-heap-growth] direct mode, ${REQUESTS} calls each, payload ~${report.approxPayloadMiB} MiB`
    );
    for (const [name, r] of Object.entries(results as Record<string, any>))
      realLog(
        `  ${name.padEnd(42)} retained ${String(r.retainedMiBPerRequest).padStart(7)} MiB/request  failures=${r.failures}`
      );
    if (TRACE_SITES) realLog(`  sites reached: ${JSON.stringify(Object.fromEntries(siteCalls))}`);
  }
  const worst = Math.max(0, ...Object.values(results as Record<string, any>).map((r) => r.retainedMiBPerRequest));
  try {
    fs.rmSync(TMP_DATA_DIR, { recursive: true, force: true });
  } catch {}
  if (MAX_PER_REQUEST > 0 && worst > MAX_PER_REQUEST) {
    console.error(`[gateway-heap-growth] FAIL: ${worst} > ${MAX_PER_REQUEST} MiB/request`);
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}

await main();
