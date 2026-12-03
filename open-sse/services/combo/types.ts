import type { RoutingAttemptToken, createRoutingAttemptGuard } from "./routingAttemptSafety.ts";
/**
 * Shared combo (model combo) types extracted from combo.ts.
 *
 * Pure type aliases / interfaces and the RESET_WINDOW_NAMES runtime constant.
 * Moving these out of the 5k-LOC combo.ts god-file (Quality Gate v2 / Fase 9)
 * — logic unchanged, re-exported from combo.ts for backward compatibility.
 */

import type { ProviderCandidate } from "../autoCombo/scoring.ts";
import type { CandidateProvenance } from "../autoCombo/candidateProvenance.ts";

export const RESET_WINDOW_NAMES = ["weekly", "session", "monthly"] as const;

export type ComboRetryAfter = string | number | Date;

export type ComboErrorBody = {
  error?:
    | {
        code?: string | null;
        message?: string | null;
        // buildModelCooldownBody (open-sse/utils/error.ts) nests its retry hint
        // here instead of at the top level — see the retryAfter fallback in
        // combo.ts's dispatchWithCooldownRetry error extraction.
        retry_after?: string | null;
        reset_seconds?: number | null;
      }
    | string;
  message?: string | null;
  retryAfter?: ComboRetryAfter | null;
} | null;

export type ComboLike = {
  id?: string;
  name: string;
  strategy?: string | null;
  models: unknown[];
  config?: Record<string, unknown> | null;
  autoConfig?: Record<string, unknown> | null;
  context_cache_protection?: boolean | number;
  system_message?: string | null;
  [key: string]: unknown;
};

export type ComboInput = ComboLike | Record<string, unknown>;

export type ComboCollectionLike = ComboInput[] | { combos?: ComboInput[] } | null | undefined;

export type ComboLogger = {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
};

export type SingleModelTarget =
  | (ResolvedComboTarget & {
      allowRateLimitedConnection?: boolean;
      effectiveComboStrategy?: string | null;
      modelAbortSignal?: AbortSignal | null;
      /** True when this target was selected via context-cache session pinning. */
      modelPinned?: boolean;
      routingAttemptToken?: RoutingAttemptToken;
    })
  | { modelAbortSignal: AbortSignal };

export type HandleSingleModel = (
  body: Record<string, unknown>,
  modelStr: string,
  target?: SingleModelTarget
) => Promise<Response>;

export type IsModelAvailable = (
  modelStr: string,
  target?: ResolvedComboTarget & { allowRateLimitedConnection?: boolean }
) => Promise<boolean> | boolean;

export type ComboRelayOptions = {
  sessionId?: string | null;
  config?: Record<string, unknown> | null;
  bypassProviderQuotaPolicy?: boolean;
  /** Per-request X-OmniRoute-Mode value (auto-combo preset / mode-pack name) — #6024/#6025. */
  mode?: string | null;
  /** Per-request X-OmniRoute-Budget value (hard cost ceiling in USD) — #6023. */
  budgetCap?: number | null;
  /** Per-request X-OmniRoute-Budget-Fallback value ("cheapest" | "strict") — #3470. */
  budgetFallback?: "cheapest" | "strict" | null;
  /** Item 12: x-cammy-review-of header value (normalized family). Review-diversity filter. */
  reviewOfFamily?: string | null;
  [key: string]: unknown;
};

export type NestedComboMode = "flatten" | "execute";

export type ComboNestingContext = {
  depth: number;
  maxDepth: number;
  visitedComboNames: string[];
  rootComboName: string;
  attemptBudget: { count: number; limit: number };
};

export type HandleComboChatOptions = {
  /** Server request correlation; never derived from tool IDs or prompt content. */
  correlationId?: string | null;
  routingAttemptGuard?: ReturnType<typeof createRoutingAttemptGuard>;
  auxiliaryHandleSingleModel?: HandleSingleModel;
  isReplayTerminal?: (response: Response) => boolean;
  body: Record<string, unknown>;
  combo: ComboLike;
  handleSingleModel: HandleSingleModel;
  isModelAvailable?: IsModelAvailable;
  log: ComboLogger;
  settings?: Record<string, unknown> | null;
  allCombos?: ComboCollectionLike;
  relayOptions?: ComboRelayOptions | null;
  signal?: AbortSignal | null;
  apiKeyAllowedConnections?: string[] | null;
  nesting?: ComboNestingContext | null;
};

export type HandleRoundRobinOptions = Omit<
  HandleComboChatOptions,
  "relayOptions" | "apiKeyAllowedConnections"
>;

export type HistoricalLatencyStatsEntry = {
  totalRequests?: number;
  latencySampleSource?: "successful" | "all_attempts";
  successfulLatencySampleCount?: number;
  p95LatencyMs?: number;
  latencyStdDev?: number;
  successRate?: number;
  /** Mean time-to-first-token (ms) from getModelLatencyStats() (#6875). */
  avgTtftMs?: number;
  /** Mean end-to-end request latency (ms) from getModelLatencyStats() (#6875). */
  avgE2ELatencyMs?: number;
  /** Mean output tokens/sec from getModelLatencyStats() (#6875). */
  avgTokensPerSecond?: number;
};

/**
 * What ROUTING_DURABLE_EVIDENCE did for one candidate assembly (autoCombo/durableEvidence.ts).
 * "active": the evidence was the 7-day decayed, family-gated evidence; "unavailable:<why>": the
 * read failed and the 24 h evidence was used; "light_tier_24h": a light request (c0*), which keeps
 * the 24 h evidence by design. Absent while the setting is off or the request has no
 * class. Copied into the ranking factors so the routing decision shows which evidence ranked it.
 */
export type DurableEvidenceNote = {
  status: string;
  windowHours?: number;
  halfLifeHours?: number;
  classFamily?: "tools" | "chat";
  /** Classified rows from a smaller size bucket than this are not evidence for the request. */
  minSizeBucket?: number;
  rowsUsed?: number;
  rowsExcluded?: number;
};

export type AutoProviderCandidate = ProviderCandidate & {
  provenance?: CandidateProvenance;
  latencySampleSource?: "successful_usage_24h" | "successful_usage_durable" | "unqualified";
  durableEvidence?: DurableEvidenceNote;
  /** ROUTING_QUALITY_FIRST only: why this candidate is broken right now (excluded), or null. */
  brokenNow?: import("../autoCombo/qualityFirst.ts").BrokenNow | null;
  /** Recent stall / empty answer, or unreliable for this request class: ranked after healthy ones. */
  failureAvoidance?: import("../autoCombo/failureEvidence.ts").FailureAvoidance | null;
  /** ROUTING_TIERED_WEIGHTS only: measured speed for the request's class, or null (too few rows). */
  speedEvidence?: import("../autoCombo/tieredSelection.ts").SpeedEvidence | null;
  /** ROUTING_TIERED_WEIGHTS only: any-class expected time, the exploration prior. */
  speedPriorMs?: number | null;
  /** ROUTING_MODEL_MEASUREMENT only: outcomes toward a speed record in this request class (0 = none yet). */
  measurementSamples?: number | null;
  /** ROUTING_TIERED_WEIGHTS only: this model's own any-class speed (caps an unmeasured estimate). */
  anyClassSpeedEvidence?: import("../autoCombo/tieredSelection.ts").SpeedEvidence | null;
  successfulLatencySampleCount?: number;
  stepId: string;
  executionKey: string;
  modelStr: string;
  /**
   * When true, this candidate's auto-combo score is multiplied by
   * QUOTA_SOFT_DEPRIORITIZE_FACTOR (B17 soft-policy penalty).
   * Set externally when enforceQuotaShare returns deprioritize=true
   * for the key routed through this target's connectionId.
   */
  quotaSoftPenalty?: boolean;
  /** True when provider-account quota preflight cutoff says this candidate must not be routed. */
  quotaCutoffBlocked?: boolean;
  /** Diagnostic reason for quotaCutoffBlocked. */
  quotaCutoffReason?: string;
  /**
   * #4540: True when this candidate's connection is in a terminal/transient
   * unavailable status (credits_exhausted / rate_limited / banned / expired /
   * future-dated unavailable) but the quota-preflight HARD cutoff is OFF (default).
   * In that case the candidate is NOT hard-blocked — instead its auto-combo score
   * is multiplied by STATUS_SOFT_DEPRIORITIZE_FACTOR so an exhausted provider ranks
   * strictly below an otherwise-identical healthy one, without emitting a misleading
   * "below quota cutoff" 429. Set by buildAutoCandidates from the connection testStatus.
   */
  statusPenalty?: boolean;
  /** Diagnostic reason for statusPenalty (the connection testStatus that triggered it). */
  statusPenaltyReason?: string;
};

export type ResolvedComboTarget = {
  kind: "model";
  stepId: string;
  executionKey: string;
  modelStr: string;
  provider: string;
  providerId: string | null;
  connectionId: string | null;
  allowedConnectionIds?: string[] | null;
  weight: number;
  label: string | null;
  failoverBeforeRetry?: unknown;
  trafficType?: "production" | "shadow";
  /**
   * Fingerprint-based account pin resolved from a combo builder composite
   * connectionId (`${rowId}|fp|${fingerprint}`, see
   * `expandTargetsByFingerprints` in `./fingerprintExpansion.ts`, #6696).
   * Set only for fingerprint-provider targets (mimocode/mcode/opencode) that
   * were pinned to one specific account.
   */
  pinnedFingerprint?: string;
};

export type ShadowRoutingConfig = {
  enabled: boolean;
  targets: unknown[];
  sampleRate: number;
  maxTargets: number;
  timeoutMs: number;
};

export type ResolvedComboRefTarget = {
  kind: "combo-ref";
  stepId: string;
  executionKey: string;
  comboName: string;
  weight: number;
  label: string | null;
};

export type ResolvedComboUnit = ResolvedComboTarget | ResolvedComboRefTarget;

export type ComboRuntimeStep = ResolvedComboUnit;
