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
    await combosDb.createCombo({
      name: "heap-auto",
      strategy: "auto",
      config: {
        maxRetries: 0,
        retryDelayMs: 0,
        ...(DEADLINE_AWARE ? { deadlineAwareRouting: true, comboTimeoutMs: 120000 } : {}),
      },
      models: [
        "claude/claude-sonnet-4-6",
        "claude/claude-opus-4-5",
        "claude/claude-haiku-4-5-20251001",
      ],
    });
  }
  console.log = realLog;
  console.info = realInfo;
  console.warn = realWarn;

  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;
  globalThis.fetch = (async () => {
    upstreamCalls += 1;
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

await main();
