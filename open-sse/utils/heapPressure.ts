import v8 from "node:v8";
import vm from "node:vm";

/**
 * Compute the V8 heap-pressure shed threshold (MB).
 *
 * The chat pipeline rejects new requests with a 503 once `heapUsed` exceeds this
 * value, to avoid hard "JavaScript heap out of memory" crashes under concurrent
 * large-context load. The threshold is derived from the process's *actual* V8
 * heap ceiling (`heap_size_limit`, which reflects `--max-old-space-size` when set,
 * otherwise Node's RAM-derived default) so it auto-adapts across 1 GB / 2 GB /
 * large VPS instead of using a fixed number.
 *
 * A fixed default was the bug: 200 MB sat *below* the app's ~260 MB working set,
 * so the guard rejected every request once the heap warmed up (the v3.8.8
 * "resource pressure" outage). We shed at 85% of the ceiling — leaving headroom
 * for in-flight requests + GC — with a floor that always clears the runtime
 * baseline so a small/undersized heap never rejects all traffic.
 *
 * @param heapSizeLimitMb  `v8.getHeapStatistics().heap_size_limit` expressed in MB
 * @param override         `HEAP_PRESSURE_THRESHOLD_MB` env value — wins when it
 *                         parses to a positive number; invalid/unset → auto-calibrate
 */
export function computeHeapPressureThresholdMb(
  heapSizeLimitMb: number,
  override?: string | number | null
): number {
  const explicit = Number(override);
  if (Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit);
  // Shed at 85% of the heap ceiling, but never below a floor that clears the
  // runtime's own ~260 MB baseline (+ margin) so an undersized heap degrades to
  // "guard never fires" rather than "guard rejects everything".
  const SHED_RATIO = 0.85;
  const FLOOR_MB = 400;
  return Math.max(Math.round(heapSizeLimitMb * SHED_RATIO), FLOOR_MB);
}

/**
 * Heap-pressure threshold (MB) resolved once at module load from the live V8 heap
 * ceiling. Read by `open-sse/handlers/chatCore.ts`'s memory-pressure guard.
 */
export const HEAP_PRESSURE_THRESHOLD_MB = computeHeapPressureThresholdMb(
  v8.getHeapStatistics().heap_size_limit / (1024 * 1024),
  process.env.HEAP_PRESSURE_THRESHOLD_MB
);

const HEAP_PRESSURE_MESSAGE =
  "Service temporarily unavailable due to resource pressure. Retry shortly.";

export type HeapPressureGuardResult = {
  success: false;
  status: 503;
  error: string;
  response: Response;
};

/**
 * Memory-pressure shed guard for the chat pipeline (extracted from chatCore's handleChatCore).
 * Returns a ready-to-return 503 result when live heap usage exceeds the shed threshold, else null
 * to proceed. The heap figure is logged for INTERNAL telemetry only and is NEVER placed in the
 * client-facing response (Hard Rule #12). Behaviour is byte-identical to the previous inline guard.
 */
export function checkHeapPressureGuard(
  heapUsedMb: number,
  thresholdMb: number = HEAP_PRESSURE_THRESHOLD_MB
): HeapPressureGuardResult | null {
  if (heapUsedMb <= thresholdMb) return null;
  console.warn(
    `[chatCore] heap pressure guard tripped: ${Math.round(heapUsedMb)}MB > ${thresholdMb}MB; returning 503`
  );
  return {
    success: false,
    status: 503,
    error: HEAP_PRESSURE_MESSAGE,
    response: new Response(
      JSON.stringify({
        error: { message: HEAP_PRESSURE_MESSAGE, type: "server_error", code: "heap_pressure" },
      }),
      { status: 503, headers: { "Content-Type": "application/json", "Retry-After": "5" } }
    ),
  };
}

// ── Recovery (gateway-heap, 2026-12-12) ────────────────────────────────────
// The guard above sheds on raw `heapUsed`, which counts garbage that has not been collected yet
// and has no way back: once the heap sits above the threshold every request is refused, and
// refused requests allocate nothing that could trigger the major GC that would clear it. Live
// 2026-12-10 06:51 to 2026-12-12 11:29 UTC: 96 trips, zero successful requests for ~51 hours.
//
// Both mechanisms are OFF by default (no behaviour change unless the env is set):
//   HEAP_GUARD_RECLAIM=1            before shedding, force one full GC (rate limited) and
//                                   re-measure; shed only if the heap is still over the threshold.
//   HEAP_GUARD_RECLAIM_MIN_INTERVAL_MS  minimum gap between forced GCs (default 30000).
//   HEAP_GUARD_EXIT_AFTER_MS=N      when the heap stays over the threshold after reclaim for N ms
//                                   of consecutive evaluations, log and exit(75) so the supervisor
//                                   (launchd KeepAlive) restarts a clean process. 0/unset = never.

const truthy = (raw: string | undefined): boolean => {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "on" || v === "yes";
};

export function isHeapGuardReclaimEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return truthy(env.HEAP_GUARD_RECLAIM);
}

function positiveNumber(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** Run a full GC. Uses `global.gc` when exposed, else enables it at runtime. Returns false if unavailable. */
export function forceFullGc(): boolean {
  try {
    let collect = (globalThis as { gc?: () => void }).gc;
    if (typeof collect !== "function") {
      v8.setFlagsFromString("--expose-gc");
      collect = vm.runInNewContext("gc") as () => void;
    }
    if (typeof collect !== "function") return false;
    collect();
    return true;
  } catch {
    return false;
  }
}

export type HeapGuardRuntime = {
  now: () => number;
  collect: () => boolean;
  readHeapUsedMb: () => number;
  exit: (code: number) => void;
  log: (message: string) => void;
};

const defaultRuntime: HeapGuardRuntime = {
  now: () => Date.now(),
  collect: forceFullGc,
  readHeapUsedMb: () => process.memoryUsage().heapUsed / (1024 * 1024),
  exit: (code) => process.exit(code),
  log: (message) => console.warn(message),
};

export type HeapGuardState = { lastReclaimAt: number; overSince: number | null };

export function createHeapGuardState(): HeapGuardState {
  return { lastReclaimAt: 0, overSince: null };
}

const processState = createHeapGuardState();

/**
 * `checkHeapPressureGuard` plus the opt-in recovery above. With both env switches unset this is
 * exactly `checkHeapPressureGuard(heapUsedMb, thresholdMb)`.
 */
export function checkHeapPressureGuardWithRecovery(
  heapUsedMb: number,
  thresholdMb: number = HEAP_PRESSURE_THRESHOLD_MB,
  options: {
    env?: Record<string, string | undefined>;
    runtime?: Partial<HeapGuardRuntime>;
    state?: HeapGuardState;
  } = {}
): HeapPressureGuardResult | null {
  const env = options.env ?? process.env;
  const rt = { ...defaultRuntime, ...options.runtime };
  const state = options.state ?? processState;

  let usedMb = heapUsedMb;
  if (usedMb > thresholdMb && isHeapGuardReclaimEnabled(env)) {
    const minGap = positiveNumber(env.HEAP_GUARD_RECLAIM_MIN_INTERVAL_MS, 30_000);
    const now = rt.now();
    if (state.lastReclaimAt === 0 || now - state.lastReclaimAt >= minGap) {
      state.lastReclaimAt = now;
      if (rt.collect()) {
        const after = rt.readHeapUsedMb();
        rt.log(
          `[chatCore] heap pressure reclaim: ${Math.round(usedMb)}MB -> ${Math.round(after)}MB (threshold ${thresholdMb}MB)`
        );
        usedMb = after;
      }
    }
  }

  const result = checkHeapPressureGuard(usedMb, thresholdMb);

  const exitAfterMs = positiveNumber(env.HEAP_GUARD_EXIT_AFTER_MS, 0);
  if (!result) {
    state.overSince = null;
  } else if (exitAfterMs > 0) {
    const now = rt.now();
    if (state.overSince === null) state.overSince = now;
    else if (now - state.overSince >= exitAfterMs) {
      rt.log(
        `[chatCore] heap pressure sustained for ${Math.round((now - state.overSince) / 1000)}s after reclaim; exiting for a supervised restart`
      );
      rt.exit(75);
    }
  }
  return result;
}
