/**
 * ROUTING_STREAM_DISCONNECT_STALL_MARK (default OFF): a client that disconnects from a stream the
 * model never produced any content on, after a stall-length wait, leaves a stall row for the model.
 *
 * Why. The stream failure path writes a 499 `client_disconnected` usage row for every close before
 * completion, whoever closed it. Evidence readers (failureEvidence.modelOutcome) treat a 499 as
 * "the client left, not the model", which is right for a user pressing Escape and wrong for a
 * model that sent its first protocol event and then nothing: the client outlasted the model, and
 * the model was never marked. The same gap for the phase BEFORE the first event is closed by
 * classifyFirstEventClientAbort (upstreamStall.ts); this covers the phase after it, up to the
 * first content-bearing event (streamContentTiming.ts, USAGE_CONTENT_TIMING_V1).
 *
 * What it writes. The row the gateway's own stall watch already writes for the same condition:
 * status 504, code `upstream_stalled` (a code in failureEvidence.STALL_FAILURE_CODES). When the
 * abort was caused by the gateway's own routing deadline (routingDeadlineReason.ts, matched by
 * identity) the row carries that deadline's code instead, and no wait threshold applies: the
 * gateway cut a model that had produced nothing. No reader changes: the existing stall readers
 * consume these codes.
 *
 * What it never marks (the row stays the unchanged 499):
 *   - any stream that produced content, of any kind (a model that is thinking or writing is alive);
 *   - a stream whose content timing is unknown: no timer (USAGE_CONTENT_TIMING_V1 off, or no
 *     stream relayed), or a timer that cannot vouch for a negative (its observer failed, no SSE
 *     `data:` line was ever seen so the format may not be SSE, or a line was skipped for size).
 *     Unknown is never read as "no content";
 *   - a request whose class (autoCombo/requestClass.ts) was not captured when the stream started.
 *     The mark row carries that class. Without one, failureEvidence.sameClass would match the row
 *     to EVERY request class and one row would demote the model everywhere for 15 minutes;
 *   - a disconnect earlier than the stall-length wait (a user cancelling).
 *
 * The wait is one value for every provider and model, and it is the SAME bar the first-event phase
 * uses: ROUTING_STALL_DEADLINE_MS (classifyFirstEventClientAbort measures against it). Live that
 * is 120 s. A lower bar would sit inside the normal first-content time of several live models
 * (measured 2026-12-16: 17 % of healthy nvidia streams and 11 % of gemini streams take 20 s or
 * more to their first content; some models always do), so a user cancelling a slow think would be
 * marked as a model stall. With the deadline as the bar the gateway's own deadline normally fires
 * first and writes its own row; what is left for this flag is a client that gives up between the
 * deadline and the moment the gateway acts on it. Override: ROUTING_STREAM_DISCONNECT_STALL_MIN_MS.
 * Every source is clamped to [CLIENT_ABANDON_MAX_MS (10 s: shorter closes are already neutral
 * client abandons), 10 min]. With neither set the bar is 120 s, not "off".
 */
import { CLIENT_ABANDON_MAX_MS } from "../../../src/lib/usage/usageHistory/helpers.ts";
import type { RoutingDeadlineKind } from "../../services/combo/routingDeadlineReason.ts";
import { resolveRoutingStallDeadlineMs, UPSTREAM_STALLED_CODE } from "./upstreamStall.ts";

export const ROUTING_STREAM_DISCONNECT_STALL_MARK_ENV = "ROUTING_STREAM_DISCONNECT_STALL_MARK";
export const ROUTING_STREAM_DISCONNECT_STALL_MIN_MS_ENV = "ROUTING_STREAM_DISCONNECT_STALL_MIN_MS";
/** The bar when neither the explicit setting nor ROUTING_STALL_DEADLINE_MS is usable (live: 120 s). */
export const FALLBACK_STREAM_DISCONNECT_STALL_MIN_MS = 120_000;
export const DEFAULT_STREAM_DISCONNECT_STALL_MIN_MS = FALLBACK_STREAM_DISCONNECT_STALL_MIN_MS;
export const MAX_STREAM_DISCONNECT_STALL_MIN_MS = 600_000;

export function isStreamDisconnectStallMarkEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = (env[ROUTING_STREAM_DISCONNECT_STALL_MARK_ENV] ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

const clampWait = (ms: number) =>
  Math.min(Math.max(Math.floor(ms), CLIENT_ABANDON_MAX_MS), MAX_STREAM_DISCONNECT_STALL_MIN_MS);

/**
 * The stall-length wait in ms: the explicit setting, else the stall deadline, else 120 s. Each
 * source that is unset or invalid falls to the next; the result is clamped to [10 s, 10 min].
 */
export function resolveStreamDisconnectStallMinMs(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = (env[ROUTING_STREAM_DISCONNECT_STALL_MIN_MS_ENV] ?? "").trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return clampWait(parsed);
  }
  const deadline = resolveRoutingStallDeadlineMs(env);
  if (deadline > 0) return clampWait(deadline);
  return FALLBACK_STREAM_DISCONNECT_STALL_MIN_MS;
}

export type StreamDisconnectStallRow = { status: number; code: string; requestClass: string };

/**
 * The row to write instead of the 499, or null to leave the 499 as it is.
 *   `timing`: the content timer's reading, or null when no timing was observed. `reliable` is the
 *     timer's own statement that a "no content" reading can be trusted (see isReliable).
 *   `requestClass`: the class captured when the stream started; absent means do not mark.
 */
export function classifyStreamDisconnectStall(args: {
  enabled: boolean;
  statusCode: number;
  errorCode?: string | null;
  timing: { sawContent: boolean; reliable: boolean } | null;
  requestClass?: string | null;
  waitedMs: number;
  minWaitMs: number;
  deadlineKind: RoutingDeadlineKind | null;
}): StreamDisconnectStallRow | null {
  if (!args.enabled) return null;
  if (args.statusCode !== 499 || args.errorCode !== "client_disconnected") return null;
  if (!args.timing || !args.timing.reliable || args.timing.sawContent) return null;
  const requestClass = typeof args.requestClass === "string" ? args.requestClass.trim() : "";
  if (!requestClass) return null;
  if (args.deadlineKind) return { status: 504, code: args.deadlineKind, requestClass };
  if (!Number.isFinite(args.waitedMs) || args.waitedMs < args.minWaitMs) return null;
  return { status: 504, code: UPSTREAM_STALLED_CODE, requestClass };
}
