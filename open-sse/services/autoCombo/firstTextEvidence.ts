/**
 * Measured time to the first TEXT delta per (model, request class), for the quality-band tie-break
 * (ROUTING_QUALITY_BAND_FIRST_TEXT, default OFF).
 *
 * Why a separate reader: `expectedMs` in tieredSelection.ts is the median FULL duration
 * (latency_ms) divided by the success rate and never reads first_text_delta_ms, so ordering by it
 * is a full-duration order and must not be described as a first-text optimisation. This reader
 * returns the one number a streamed conversational answer actually waits for.
 *
 * Evidence rules (all of them, nothing else counts):
 *  - the row is a successful, real outcome (modelOutcome, same rule as every other evidence);
 *  - the row carries the request class asked for, exactly (a row without a class is not used);
 *  - first_text_delta_ms is a finite number >= 0 (unknown is never zero);
 *  - the row is inside the window; routing canary rows are skipped when asked.
 * The caller applies the sample floor (FIRST_TEXT_MIN_SAMPLES): below it the model has no
 * first-text evidence and the band falls back to its hash order for the whole band.
 */
import { USAGE_SOURCE_ROUTING_CANARY } from "../../../src/shared/constants/usageSource.ts";
import { modelOutcome, type FailureEvidenceRow } from "./failureEvidence.ts";
import { failureScopeSettings } from "../failureScope.ts";
import { SPEED_MIN_SAMPLES } from "./tieredSelection.ts";

/** Same floor the speed evidence already uses (SPEED_MIN_SAMPLES), kept as its own name. */
export const FIRST_TEXT_MIN_SAMPLES = SPEED_MIN_SAMPLES;
export const FIRST_TEXT_WINDOW_MS = 7 * 24 * 3_600_000;

export interface FirstTextEvidence {
  /** Median first-text time of the successful, timed rows of this class. */
  medianMs: number;
  /** Rows behind it. The caller requires FIRST_TEXT_MIN_SAMPLES. */
  samples: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function computeClassFirstText(
  rows: readonly FailureEvidenceRow[],
  options: {
    requestClass: string | null;
    now?: number;
    windowMs?: number;
    excludeRoutingCanary?: boolean;
  }
): Map<string, FirstTextEvidence> {
  const result = new Map<string, FirstTextEvidence>();
  // Without a class every kind of request would mix again, so there is no evidence.
  if (!options.requestClass) return result;
  const now = options.now ?? Date.now();
  const windowMs = options.windowMs ?? FIRST_TEXT_WINDOW_MS;
  const scope = failureScopeSettings();
  const cells = new Map<string, number[]>();
  for (const row of rows) {
    if (!row.provider || !row.model) continue;
    if (row.requestClass !== options.requestClass) continue;
    if (options.excludeRoutingCanary && row.source === USAGE_SOURCE_ROUTING_CANARY) continue;
    const at = Date.parse(row.timestamp);
    if (!Number.isFinite(at) || at > now || now - at > windowMs) continue;
    if (modelOutcome(row, scope) !== true) continue;
    const firstText = row.firstTextDeltaMs;
    if (typeof firstText !== "number" || !Number.isFinite(firstText) || firstText < 0) continue;
    const key = `${row.provider}/${row.model}`;
    const cell = cells.get(key);
    if (cell) cell.push(firstText);
    else cells.set(key, [firstText]);
  }
  for (const [key, values] of cells) {
    result.set(key, { medianMs: Math.round(median(values)), samples: values.length });
  }
  return result;
}

/**
 * The rows a build WITHOUT ROUTING_QUALITY_BAND_FIRST_TEXT would have read for the other evidence
 * readers: the newest `maxRows` rows of the last `windowMs`, measured from `nowMs`. `rows` must be
 * newest first (the usage read orders by timestamp DESC) and must have been read with the same
 * `nowMs` (getModelEvidenceRows `nowMs`), so the window start is the same instant. The cutoff is
 * compared as the SAME ISO string, with the SAME `>=`, that the SQL read uses
 * (`timestamp >= @sinceIso`): no parsing, no clock read here, so a row exactly on the boundary or
 * with an unusual timestamp string is kept or dropped exactly as the legacy query would.
 * Used when the first-text flag widens the one shared read to 7 days while the speed flags are
 * off, so failure and class evidence see the same rows as before.
 */
export function legacyEvidenceRows<T extends { timestamp: string }>(
  rows: readonly T[],
  options: { nowMs: number; windowMs: number; maxRows: number }
): T[] {
  const sinceIso = new Date(options.nowMs - options.windowMs).toISOString();
  const out: T[] = [];
  for (const row of rows) {
    if (row.timestamp < sinceIso) continue;
    out.push(row);
    if (out.length >= options.maxRows) break;
  }
  return out;
}
