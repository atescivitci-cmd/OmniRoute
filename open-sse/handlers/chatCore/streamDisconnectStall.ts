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
 *   - a stream whose content timing is unknown (timer absent: USAGE_CONTENT_TIMING_V1 off, or no
 *     stream relayed). Unknown is never read as "no content";
 *   - a disconnect earlier than the stall-length wait (a user cancelling).
 * The wait is one value for every provider and model: ROUTING_STREAM_DISCONNECT_STALL_MIN_MS,
 * default 20 s, never below CLIENT_ABANDON_MAX_MS (10 s: shorter closes are already neutral
 * client abandons), at most 10 min.
 */
import { CLIENT_ABANDON_MAX_MS } from "../../../src/lib/usage/usageHistory/helpers.ts";
import type { RoutingDeadlineKind } from "../../services/combo/routingDeadlineReason.ts";
import { UPSTREAM_STALLED_CODE } from "./upstreamStall.ts";

export const ROUTING_STREAM_DISCONNECT_STALL_MARK_ENV = "ROUTING_STREAM_DISCONNECT_STALL_MARK";
export const ROUTING_STREAM_DISCONNECT_STALL_MIN_MS_ENV = "ROUTING_STREAM_DISCONNECT_STALL_MIN_MS";
export const DEFAULT_STREAM_DISCONNECT_STALL_MIN_MS = 20_000;
export const MAX_STREAM_DISCONNECT_STALL_MIN_MS = 600_000;

export function isStreamDisconnectStallMarkEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = (env[ROUTING_STREAM_DISCONNECT_STALL_MARK_ENV] ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/** The stall-length wait in ms: the default when unset or invalid, clamped to [10 s, 10 min]. */
export function resolveStreamDisconnectStallMinMs(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = (env[ROUTING_STREAM_DISCONNECT_STALL_MIN_MS_ENV] ?? "").trim();
  if (!raw) return DEFAULT_STREAM_DISCONNECT_STALL_MIN_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_STREAM_DISCONNECT_STALL_MIN_MS;
  return Math.min(
    Math.max(Math.floor(parsed), CLIENT_ABANDON_MAX_MS),
    MAX_STREAM_DISCONNECT_STALL_MIN_MS
  );
}

export type StreamDisconnectStallRow = { status: number; code: string };

/**
 * The row to write instead of the 499, or null to leave the 499 as it is.
 *   `timing`: the content timer's snapshot, or null when no timing was observed.
 */
export function classifyStreamDisconnectStall(args: {
  enabled: boolean;
  statusCode: number;
  errorCode?: string | null;
  timing: { sawContent: boolean } | null;
  waitedMs: number;
  minWaitMs: number;
  deadlineKind: RoutingDeadlineKind | null;
}): StreamDisconnectStallRow | null {
  if (!args.enabled) return null;
  if (args.statusCode !== 499 || args.errorCode !== "client_disconnected") return null;
  if (!args.timing || args.timing.sawContent) return null;
  if (args.deadlineKind) return { status: 504, code: args.deadlineKind };
  if (!Number.isFinite(args.waitedMs) || args.waitedMs < args.minWaitMs) return null;
  return { status: 504, code: UPSTREAM_STALLED_CODE };
}
