import v8 from "node:v8";

/**
 * Periodic heap-growth log line (gateway-heap, 2026-12-12). There was no in-process record of
 * heap growth: the 2026-12-10 lockout was only visible once the guard started shedding, and the
 * evidence for it had to be rebuilt from usage rows and scattered health reads.
 *
 * OFF by default. HEAP_MONITOR_INTERVAL_MS=300000 (5 min) logs one line per interval:
 *   [HEAP] used=1432MB total=1710MB rss=512MB external=61MB buffers=22MB old=1380MB large=190MB limit=4192MB
 * The timer is unref'd (never keeps the process alive), the read is a few microseconds, and it
 * never throws. `used` vs `old`/`large` tells garbage (sawtooth) from a leak (ratchet), and
 * `large` is where multi-hundred-KB request body strings live.
 */
export function formatHeapLine(
  mem: NodeJS.MemoryUsage,
  spaces: Array<{ space_name: string; space_used_size: number }>,
  limitBytes: number
): string {
  const mb = (n: number) => Math.round(n / (1024 * 1024));
  const space = (name: string) => spaces.find((s) => s.space_name === name)?.space_used_size ?? 0;
  return (
    `[HEAP] used=${mb(mem.heapUsed)}MB total=${mb(mem.heapTotal)}MB rss=${mb(mem.rss)}MB ` +
    `external=${mb(mem.external)}MB buffers=${mb(mem.arrayBuffers)}MB ` +
    `old=${mb(space("old_space"))}MB large=${mb(space("large_object_space"))}MB ` +
    `limit=${mb(limitBytes)}MB`
  );
}

export function resolveHeapMonitorIntervalMs(
  env: Record<string, string | undefined> = process.env
): number {
  const n = Number(env.HEAP_MONITOR_INTERVAL_MS);
  // Floor of 10 s so a typo cannot turn the monitor into a busy loop.
  return Number.isFinite(n) && n >= 10_000 ? Math.floor(n) : 0;
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startHeapMonitor(
  options: {
    env?: Record<string, string | undefined>;
    log?: (line: string) => void;
    read?: () => string;
  } = {}
): boolean {
  const intervalMs = resolveHeapMonitorIntervalMs(options.env ?? process.env);
  if (intervalMs === 0 || timer) return false;
  const log = options.log ?? ((line: string) => console.log(line));
  const read =
    options.read ??
    (() =>
      formatHeapLine(
        process.memoryUsage(),
        v8.getHeapSpaceStatistics(),
        v8.getHeapStatistics().heap_size_limit
      ));
  const tick = () => {
    try {
      log(read());
    } catch {
      /* a monitor must never take the process down */
    }
  };
  timer = setInterval(tick, intervalMs);
  timer.unref?.();
  tick();
  return true;
}

export function stopHeapMonitor(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
