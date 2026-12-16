/**
 * chatCore streaming usage-stats persistence (Quality Gate v2 / Fase 9 — chatCore god-file
 * decomposition, #3501).
 *
 * Extracted from handleChatCore's onStreamComplete: records per-request usage analytics for a
 * completed streaming response — the fire-and-forget `saveRequestUsage` row and the per-api-key
 * billable-token counter (only on a 200 stream). Side-effect only (no handler state is mutated,
 * nothing is returned); best-effort, every write swallows its own errors. The per-request context
 * is threaded via `ctx` so the call site stays byte-identical; behaviour is unchanged. The
 * compression usage-receipt attach stays in the handler (it is a handler-bound closure).
 */

import { saveRequestUsage } from "@/lib/usageDb";
import { recordTokenUsage } from "../../services/tokenLimitCounter.ts";
import { computeBillableTokens } from "./upstreamTimeouts.ts";
import { type EffectiveServiceTier } from "./serviceTier.ts";
import {
  isUsageTtftFirstContentEnabled,
  type UsageContentTimingFields,
} from "./streamContentTiming.ts";
import {
  isStreamIncompleteMarkerEnabled,
  STREAM_INCOMPLETE_CODE,
} from "../../utils/streamIncompleteMarker.ts";

export type RecordStreamingUsageStatsContext = {
  provider: string | null | undefined;
  model: string | null | undefined;
  streamStatus: number;
  startTime: number;
  ttft: number;
  streamErrorCode: string | null | undefined;
  /** USAGE_STREAM_INCOMPLETE_V1: clean close after content, no terminal marker (label only). */
  streamIncomplete?: boolean;
  connectionId: string | null | undefined;
  apiKeyInfo: { id?: string | null; name?: string | null } | null | undefined;
  effectiveServiceTier: EffectiveServiceTier;
  isCombo: boolean;
  comboStrategy: string | null | undefined;
  endpoint?: string | null | undefined;
  /** True ms from request start to the first upstream event (stage A baseline); null if unknown. */
  firstEventMs?: number | null;
  /** Content timing (USAGE_CONTENT_TIMING_V1); absent = not observed. */
  contentTiming?: UsageContentTimingFields;
  /** USAGE_MAX_TOKENS_V1: the output cap the client requested; absent/null = none stated. */
  maxTokens?: number | null;
};

/**
 * USAGE_TTFT_FIRST_CONTENT: the time to first token fields of a streamed row.
 * Off (default): the caller's `ttft` as always, which the stream completion leaves unset on a
 * success, so the usage writer stores the total latency in ttft_ms.
 * On, in this order, never anything else:
 *   1. the first content-bearing event, when the content timer measured it;
 *   2. the first upstream event, only when the timer says content WAS seen but its time is missing;
 *   3. unknown (NULL).
 * A stream that ended without content, and a stream whose content is not known (no timer, timing
 * unknown) is unknown: the first event of such a stream is a protocol event (about 1 s on Claude),
 * which would flatter a stream that produced nothing. Zero is never invented and the total latency
 * is never substituted. This also covers the safeguards relay, which passes its total as `ttft`
 * and is ignored here when the flag is on.
 */
function resolveStreamingTtft(ctx: RecordStreamingUsageStatsContext): {
  timeToFirstTokenMs?: number;
  ttftUnknown?: true;
} {
  if (!isUsageTtftFirstContentEnabled()) return { timeToFirstTokenMs: ctx.ttft };
  const valid = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0;
  const timing = ctx.contentTiming;
  if (timing?.endedWithoutContent === true) return { ttftUnknown: true };
  if (valid(timing?.firstContentMs)) return { timeToFirstTokenMs: timing.firstContentMs };
  if (timing?.endedWithoutContent === false && valid(ctx.firstEventMs)) {
    return { timeToFirstTokenMs: ctx.firstEventMs };
  }
  return { ttftUnknown: true };
}

function persistStreamingUsageRow(usage: object, ctx: RecordStreamingUsageStatsContext): void {
  const { provider, model, streamStatus, startTime, streamErrorCode } = ctx;
  saveRequestUsage({
    provider: provider || "unknown",
    model: model || "unknown",
    tokens: usage,
    status: String(streamStatus),
    success: streamStatus === 200,
    latencyMs: Date.now() - startTime,
    ...resolveStreamingTtft(ctx),
    errorCode:
      streamStatus === 200
        ? ctx.streamIncomplete === true && isStreamIncompleteMarkerEnabled()
          ? STREAM_INCOMPLETE_CODE
          : null
        : streamErrorCode || String(streamStatus),
    timestamp: new Date().toISOString(),
    connectionId: ctx.connectionId || undefined,
    apiKeyId: ctx.apiKeyInfo?.id || undefined,
    apiKeyName: ctx.apiKeyInfo?.name || undefined,
    serviceTier: ctx.effectiveServiceTier,
    comboStrategy: ctx.isCombo ? ctx.comboStrategy || undefined : undefined,
    endpoint: ctx.endpoint || undefined,
    firstEventMs: ctx.firstEventMs ?? null,
    ...(ctx.contentTiming && ctx.contentTiming),
    ...(ctx.maxTokens != null && { maxTokens: ctx.maxTokens }),
  }).catch((err) => {
    console.error("Failed to save usage stats:", err.message);
  });
}

function recordStreamingBillableTokens(usage: object, ctx: RecordStreamingUsageStatsContext): void {
  if (!ctx.apiKeyInfo?.id || ctx.streamStatus !== 200) return;
  try {
    const billable = computeBillableTokens(usage);
    if (billable > 0)
      recordTokenUsage(
        ctx.apiKeyInfo.id,
        ctx.provider || "unknown",
        ctx.model || "unknown",
        billable
      );
  } catch {
    // never block the stream on counter recording
  }
}

export function recordStreamingUsageStats(
  usage: unknown,
  ctx: RecordStreamingUsageStatsContext
): void {
  if (!usage || typeof usage !== "object") return;
  persistStreamingUsageRow(usage, ctx);
  recordStreamingBillableTokens(usage, ctx);
}
