/**
 * COST_HISTORY_RETENTION_BOOT_V1 (2026-11-29, owner row 9: keep only 3 days of per-request spend).
 *
 * The cost-history cleanup (rollup then prune, COST_HISTORY_ROLLUP_V1) was only reachable through
 * startCleanupScheduler(), which is called from src/server-init.ts, a module production never runs.
 * Installed live, the retention therefore never pruned anything. This module runs ONLY the
 * cost-history retention, from the real boot path (src/instrumentation-node.ts), at startup and then
 * periodically. It deliberately does not start the whole runAutoCleanup() scheduler, which would also
 * begin pruning several other tables that production has never pruned.
 */
import { cleanupDomainCostHistory } from "./cleanup";

type CleanupResult = { deleted: number; errors: number };

const DEFAULT_INITIAL_DELAY_MS = 30_000;
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

let startTimer: ReturnType<typeof setTimeout> | null = null;
let intervalTimer: ReturnType<typeof setInterval> | null = null;
let running = false;

/** One retention pass: roll spend older than the retention window into the rollup, then prune. */
export async function runCostHistoryRetentionOnce(): Promise<CleanupResult> {
  return cleanupDomainCostHistory();
}

async function guardedRun(run: () => Promise<unknown>): Promise<void> {
  if (running) return;
  running = true;
  try {
    await run();
  } catch (err) {
    console.error("[CostRetention] cost-history retention run failed:", err);
  } finally {
    running = false;
  }
}

/** Start the retention schedule once. Further calls are no-ops until stopCostHistoryRetention(). */
export function startCostHistoryRetention(
  options: {
    initialDelayMs?: number;
    intervalMs?: number;
    run?: () => Promise<unknown>;
  } = {}
): void {
  if (startTimer || intervalTimer) return;
  const run = options.run ?? runCostHistoryRetentionOnce;
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  startTimer = setTimeout(() => {
    startTimer = null;
    void guardedRun(run);
  }, initialDelayMs);
  intervalTimer = setInterval(() => void guardedRun(run), intervalMs);
  startTimer.unref?.();
  intervalTimer.unref?.();
}

export function stopCostHistoryRetention(): void {
  if (startTimer) clearTimeout(startTimer);
  if (intervalTimer) clearInterval(intervalTimer);
  startTimer = null;
  intervalTimer = null;
}
