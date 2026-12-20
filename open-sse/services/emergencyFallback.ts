/**
 * Emergency Fallback — Budget Exhaustion Redirect
 *
 * When a request fails due to budget exhaustion (HTTP 402 or budget keywords
 * in the error body), optionally redirect to a free-tier model
 * (default provider/model: nvidia + openai/gpt-oss-120b at $0.00/M tokens).
 *
 * Inspired by ClawRouter: "gpt-oss-120b costs nothing and serves as
 * automatic fallback when wallet is empty."
 *
 * Operators can disable the redirect entirely with
 * `OMNIROUTE_EMERGENCY_FALLBACK=false` (or `0`). Default remains enabled.
 */

import { isFeatureFlagEnabled } from "@/shared/utils/featureFlags";

const EMERGENCY_FALLBACK_FLAG_KEY = "OMNIROUTE_EMERGENCY_FALLBACK";
const EMERGENCY_FALLBACK_FLAG_CACHE_MS = 500;

type FeatureFlagResolver = (key: string) => boolean;

let emergencyFallbackFlagCache: { value: boolean; expiresAt: number } | null = null;
let emergencyFallbackFeatureFlagResolver: FeatureFlagResolver = isFeatureFlagEnabled;

export interface EmergencyFallbackConfig {
  enabled: boolean;
  provider: string;
  model: string;
  triggerOn402: boolean;
  triggerOnBudgetKeywords: boolean;
  budgetKeywords: string[];
  /** Skip fallback for tool requests (gpt-oss-120b may not support structured tool calling) */
  skipForToolRequests: boolean;
  maxOutputTokens: number;
}

export const EMERGENCY_FALLBACK_CONFIG: EmergencyFallbackConfig = {
  enabled: true,
  provider: "nvidia",
  model: "openai/gpt-oss-120b",
  triggerOn402: true,
  triggerOnBudgetKeywords: true,
  budgetKeywords: [
    "insufficient funds",
    "insufficient_funds",
    "budget exceeded",
    "budget_exceeded",
    "quota exceeded",
    "quota_exceeded",
    "billing",
    "payment required",
    "out of credits",
    "no credits",
    "credit limit",
    "spending limit",
    "saldo insuficiente",
    "limite de gastos",
    "cota excedida",
  ],
  skipForToolRequests: true,
  maxOutputTokens: 4096,
};

/**
 * ROUTING_EMERGENCY_FALLBACK_STRICT (default OFF): narrows WHEN a keyword match may redirect.
 * Off: today's behavior, unchanged (keywords match on any status; HTTP 402 always redirects).
 * On (retry-path audit 2026-12-18, gap 4b-d):
 *   - keywords are checked only on 400, 402, 403 and 429. A 200 or 5xx body that happens to say
 *     "billing" or "quota exceeded" is not a budget refusal.
 *   - on 429 only STRONG phrases match. "quota exceeded"/"quota_exceeded" (Gemini-style RPM/TPM
 *     window messages) and the bare word "billing" (rate-limit text that links billing docs) are
 *     weak: they say nothing about the wallet being empty, and a transient 429 would redirect to
 *     the fixed emergency model. "exceeded your current quota" (OpenAI's insufficient-quota prose,
 *     which today matches only through "billing") is added as strong so that case still redirects.
 * HTTP 402 and the tool-request skip are untouched. The flag is read per call from the env: this
 * function only runs on an already-failed request, so there is no hot-path cost.
 */
export const ROUTING_EMERGENCY_FALLBACK_STRICT_ENV = "ROUTING_EMERGENCY_FALLBACK_STRICT";
const STRICT_KEYWORD_STATUSES = new Set([400, 402, 403, 429]);
const WEAK_ON_429 = new Set(["quota exceeded", "quota_exceeded", "billing"]);
const STRICT_EXTRA_429_KEYWORDS = ["exceeded your current quota"];

function isStrictEmergencyFallbackEnabled(): boolean {
  const raw = String(process.env[ROUTING_EMERGENCY_FALLBACK_STRICT_ENV] ?? "")
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export interface FallbackDecision {
  shouldFallback: true;
  reason: string;
  provider: string;
  model: string;
  maxOutputTokens: number;
}

export interface NoFallbackDecision {
  shouldFallback: false;
  reason: string;
}

export type FallbackResult = FallbackDecision | NoFallbackDecision;

function isEmergencyFallbackRawEnvEnabled(): boolean {
  const raw = process.env.OMNIROUTE_EMERGENCY_FALLBACK;
  return raw !== "false" && raw !== "0";
}

export function resetEmergencyFallbackEnvCache(): void {
  emergencyFallbackFlagCache = null;
}

export function setEmergencyFallbackFeatureFlagResolverForTest(
  resolver: FeatureFlagResolver | null
): void {
  emergencyFallbackFeatureFlagResolver = resolver ?? isFeatureFlagEnabled;
  resetEmergencyFallbackEnvCache();
}

export function isEmergencyFallbackEnvEnabled(): boolean {
  const now = Date.now();
  if (emergencyFallbackFlagCache && emergencyFallbackFlagCache.expiresAt > now) {
    return emergencyFallbackFlagCache.value;
  }

  let value: boolean;
  try {
    value = emergencyFallbackFeatureFlagResolver(EMERGENCY_FALLBACK_FLAG_KEY);
  } catch (error) {
    console.warn(
      "[emergencyFallback] Feature flag resolution failed; falling back to raw env:",
      error instanceof Error ? error.message : error
    );
    value = isEmergencyFallbackRawEnvEnabled();
  }

  emergencyFallbackFlagCache = {
    value,
    expiresAt: now + EMERGENCY_FALLBACK_FLAG_CACHE_MS,
  };
  return value;
}

export function shouldUseFallback(
  status: number,
  errorBody: string,
  requestHasTools: boolean,
  config: EmergencyFallbackConfig = EMERGENCY_FALLBACK_CONFIG
): FallbackResult {
  if (!config.enabled) return { shouldFallback: false, reason: "emergency fallback disabled" };
  if (!isEmergencyFallbackEnvEnabled()) {
    return {
      shouldFallback: false,
      reason: "emergency fallback disabled via OMNIROUTE_EMERGENCY_FALLBACK",
    };
  }
  if (config.skipForToolRequests && requestHasTools) {
    return { shouldFallback: false, reason: "skipped: request has tools" };
  }
  if (config.triggerOn402 && status === 402) {
    return {
      shouldFallback: true,
      reason: `HTTP 402 → emergency fallback to ${config.provider}/${config.model}`,
      provider: config.provider,
      model: config.model,
      maxOutputTokens: config.maxOutputTokens,
    };
  }
  if (config.triggerOnBudgetKeywords && errorBody) {
    const strict = isStrictEmergencyFallbackEnabled();
    if (strict && !STRICT_KEYWORD_STATUSES.has(status)) {
      return { shouldFallback: false, reason: "no budget error detected" };
    }
    const lowerBody = errorBody.toLowerCase();
    const keywords =
      strict && status === 429
        ? [
            ...config.budgetKeywords.filter((kw) => !WEAK_ON_429.has(kw.toLowerCase())),
            ...STRICT_EXTRA_429_KEYWORDS,
          ]
        : config.budgetKeywords;
    const matched = keywords.find((kw) => lowerBody.includes(kw.toLowerCase()));
    if (matched) {
      return {
        shouldFallback: true,
        reason: `Budget error detected ('${matched}') → emergency fallback to ${config.provider}/${config.model}`,
        provider: config.provider,
        model: config.model,
        maxOutputTokens: config.maxOutputTokens,
      };
    }
  }
  return { shouldFallback: false, reason: "no budget error detected" };
}

export function isFallbackDecision(result: FallbackResult): result is FallbackDecision {
  return result.shouldFallback === true;
}
