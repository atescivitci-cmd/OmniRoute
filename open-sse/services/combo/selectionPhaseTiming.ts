/**
 * ROUTING_SELECTION_PHASE_TIMING (default off): one structured log line for any phase of the auto
 * selection that takes longer than one second.
 *
 * Why: a Busola request spent 9015 ms in the candidate build ("candidates" timing mark) against
 * 64 to 88 ms warm. The existing `selectionTimings` only records two totals, so the slow step
 * could not be named. This adds a named mark per await point, logged only when slow.
 *
 * Observation only: it changes no routing decision and reads nothing back. Flag mechanism matches
 * the other ROUTING_* flags: read from process.env at CALL time (not import time), so tests can
 * toggle it. With the flag off, `phaseNow()` returns 0 and `phaseMark()` returns on its first
 * line: the cost is one environment read per call and no allocation.
 *
 * Log content is limited to a fixed label, the elapsed milliseconds and, for per-connection
 * marks, the provider id and the connectionId. No tokens, no emails, no request content.
 */
import { logger } from "../../utils/logger.ts";

export const ROUTING_SELECTION_PHASE_TIMING_ENV = "ROUTING_SELECTION_PHASE_TIMING";

/** A phase is logged only when it took strictly longer than this. */
export const PHASE_TIMING_THRESHOLD_MS = 1000;

const MAX_FIELD_LENGTH = 128;

export function isSelectionPhaseTimingEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = (env[ROUTING_SELECTION_PHASE_TIMING_ENV] ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export type PhaseMarkExtra = { provider?: string | null; connectionId?: string | null };

let clock: () => number = () => performance.now();
let sink: ((line: string) => void) | null = null;
const defaultLog = logger("COMBO");

/** Test-only: replace the clock and/or the log sink; call with no arguments to restore. */
export function __setPhaseTimingForTests(opts?: {
  now?: () => number;
  sink?: ((line: string) => void) | null;
}): void {
  clock = opts?.now ?? (() => performance.now());
  sink = opts?.sink ?? null;
}

/**
 * Start timestamp for a phase. Returns 0 while the flag is off, and `phaseMark` ignores a start
 * of 0, so a flag that is switched on in the middle of a phase cannot log a bogus duration.
 */
export function phaseNow(): number {
  if (!isSelectionPhaseTimingEnabled()) return 0;
  return clock() || Number.MIN_VALUE;
}

function safeField(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  return value.slice(0, MAX_FIELD_LENGTH);
}

/** Log `label` with its elapsed milliseconds when the flag is on and the phase took over 1000 ms. */
export function phaseMark(label: string, t0: number, extra?: PhaseMarkExtra): void {
  if (!t0 || !isSelectionPhaseTimingEnabled()) return;
  const ms = Math.round(clock() - t0);
  if (!(ms > PHASE_TIMING_THRESHOLD_MS)) return;
  try {
    const line = JSON.stringify({
      event: "selection_phase_slow",
      label,
      ms,
      provider: safeField(extra?.provider),
      connectionId: safeField(extra?.connectionId),
    });
    if (sink) sink(line);
    else defaultLog.info(line);
  } catch {
    // Observation only: a logging failure must never reach the request path.
  }
}
