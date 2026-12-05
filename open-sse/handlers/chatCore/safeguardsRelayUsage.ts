/**
 * SAFEGUARDS_USAGE_LEDGER_V1: usage_history, per-key token and cost, and quota-share recording for
 * the native Claude server-safeguards relay.
 *
 * Why this exists: the relay branch in handleChatCore returns before the normal stream-complete
 * block, so a relayed safeguards turn was written to call_logs (since the usage tee) but never to
 * usage_history, never counted against per-key token or cost limits, and never accrued to
 * quota-share pools. This helper makes the relay call the SAME three recorders the normal stream
 * path calls, with the same context shape, so the two paths cannot drift apart.
 *
 * Behaviour: only a 200 response with usage recovered by the tee records anything. No usage means
 * nothing is recorded (nothing is invented). Every recorder is best-effort and swallows its own
 * errors; this function never throws to the relay's finalizer.
 *
 * Time to first token: the relay is a passthrough and does not see the first event, so the row
 * carries total latency as ttft. That is exactly what saveRequestUsage falls back to when no ttft
 * is given, and what stream rows already hold ("ttft_ms equals latency_ms for streams"), so the
 * speed evidence stays on one meaning.
 */

import { recordStreamingUsageStats } from "./streamingUsageStats.ts";
import { recordStreamingCost } from "./streamingCost.ts";
import { scheduleStreamingQuotaShareConsumption } from "./streamingQuotaShare.ts";
import type { EffectiveServiceTier } from "./serviceTier.ts";
import type { CashClass } from "@/lib/usage/cashCost";
import type { UsageContentTimingFields } from "./streamContentTiming.ts";

type CostResolver = (
  provider: string,
  model: string,
  usage: Record<string, number | undefined> | null | undefined,
  options: { serviceTier?: string }
) => Promise<number>;

export type SafeguardsRelayUsageContext = {
  status: number;
  provider: string | null | undefined;
  model: string | null | undefined;
  startTime: number;
  connectionId: string | null | undefined;
  apiKeyInfo: { id?: string | null; name?: string | null } | null | undefined;
  effectiveServiceTier: EffectiveServiceTier;
  isCombo: boolean;
  comboStrategy: string | null | undefined;
  endpoint?: string | null | undefined;
  /** USAGE_CONTENT_TIMING_V1 fields from the relay tee; absent = not observed. */
  contentTiming?: UsageContentTimingFields;
  /** USAGE_MAX_TOKENS_V1: the output cap the client requested; absent/null = none stated. */
  maxTokens?: number | null;
  cashClass?: CashClass;
  costProvider?: string | null;
  calculateCost: CostResolver;
  recordCost: (apiKeyId: string, cost: number, cashCost?: number, provider?: string) => void;
  log?: { warn?: (...args: unknown[]) => void } | null;
};

/** Recorders, injectable so tests can observe calls without a database. */
export type SafeguardsRelayRecorders = {
  recordUsageStats: typeof recordStreamingUsageStats;
  recordCost: typeof recordStreamingCost;
  scheduleQuotaShare: typeof scheduleStreamingQuotaShareConsumption;
};

const DEFAULT_RECORDERS: SafeguardsRelayRecorders = {
  recordUsageStats: recordStreamingUsageStats,
  recordCost: recordStreamingCost,
  scheduleQuotaShare: scheduleStreamingQuotaShareConsumption,
};

export function recordSafeguardsRelayUsage(
  usage: unknown,
  ctx: SafeguardsRelayUsageContext,
  recorders: SafeguardsRelayRecorders = DEFAULT_RECORDERS
): void {
  try {
    if (ctx.status !== 200) return;
    if (!usage || typeof usage !== "object") return;

    recorders.recordUsageStats(usage, {
      provider: ctx.provider,
      model: ctx.model,
      streamStatus: ctx.status,
      startTime: ctx.startTime,
      ttft: Date.now() - ctx.startTime,
      firstEventMs: null,
      streamErrorCode: null,
      connectionId: ctx.connectionId,
      apiKeyInfo: ctx.apiKeyInfo,
      effectiveServiceTier: ctx.effectiveServiceTier,
      isCombo: ctx.isCombo,
      comboStrategy: ctx.comboStrategy,
      endpoint: ctx.endpoint,
      contentTiming: ctx.contentTiming,
      maxTokens: ctx.maxTokens,
    });

    recorders.recordCost({
      apiKeyId: ctx.apiKeyInfo?.id,
      provider: ctx.provider,
      model: ctx.model,
      streamUsage: usage as Record<string, number | undefined>,
      serviceTier: ctx.effectiveServiceTier,
      cashClass: ctx.cashClass,
      costProvider: ctx.costProvider,
      calculateCost: ctx.calculateCost,
      recordCost: ctx.recordCost,
    });

    recorders.scheduleQuotaShare({
      apiKeyId: ctx.apiKeyInfo?.id,
      connectionId: ctx.connectionId,
      provider: ctx.provider,
      model: ctx.model,
      streamUsage: usage,
      streamStatus: ctx.status,
      serviceTier: ctx.effectiveServiceTier,
      calculateCost: ctx.calculateCost,
      log: ctx.log,
    });
  } catch {
    // Accounting must never break a relayed response.
  }
}
