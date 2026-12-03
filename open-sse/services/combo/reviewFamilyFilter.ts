/**
 * Item 12: different-family review rule.
 *
 * When a caller marks a request as a review of another model's work by setting the
 * `x-cammy-review-of` header (value is a family slug), the gateway filters out
 * candidates in the same family BEFORE scoring, so the reviewer is guaranteed to
 * come from a different family than the author under review.
 *
 * Design: ~/cammy/_artifacts/routing-consolidated-20261129/ITEM12-DIFFERENT-FAMILY-RULE.md
 *
 * Family is derived from the MODEL string (not the provider), because the same
 * provider can host multiple families (e.g. NVIDIA hosts several open-weight
 * families; `github/claude-opus-5` is anthropic). The eligibility pass happens
 * before scoring/weights so ranking is unchanged for the surviving candidates.
 *
 * If filtering would empty the pool, the request falls back to the unfiltered
 * pool and the response is labelled `x-cammy-review-diversity: unmet`.
 */

import type { ResolvedComboTarget } from "./types.ts";
import { parseModel } from "../model.ts";

export type ReviewFamily =
  | "anthropic"
  | "openai"
  | "google"
  | "meta"
  | "mistral"
  | "deepseek"
  | "qwen"
  | "nvidia"
  | "xai"
  | "stepfun"
  | "moonshot"
  | "other";

export const REVIEW_HEADER = "x-cammy-review-of";
export const UNMET_HEADER = "x-cammy-review-diversity";

const KNOWN_FAMILIES: ReadonlySet<ReviewFamily> = new Set<ReviewFamily>([
  "anthropic",
  "openai",
  "google",
  "meta",
  "mistral",
  "deepseek",
  "qwen",
  "nvidia",
  "xai",
  "stepfun",
  "moonshot",
  "other",
]);

/** Normalize an `x-cammy-review-of` header value to a known family slug or `null`. */
export function parseReviewOfFamily(
  headers: Record<string, unknown> | null | undefined
): ReviewFamily | null {
  if (!headers || typeof headers !== "object") return null;
  // HTTP headers may arrive case-mixed; chat.ts builds them via
  // `Object.fromEntries(request.headers.entries())`, which lower-cases keys on
  // Node/Fetch. Be defensive anyway.
  let raw: unknown = (headers as Record<string, unknown>)[REVIEW_HEADER];
  if (raw === undefined) {
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
      if (typeof k === "string" && k.toLowerCase() === REVIEW_HEADER) {
        raw = v;
        break;
      }
    }
  }
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  if (KNOWN_FAMILIES.has(value as ReviewFamily)) return value as ReviewFamily;
  // Unknown values collapse to `other` per design: do NOT silently ignore.
  return "other";
}

/**
 * Map a model string to a review family. Reads the model name itself; the
 * provider prefix is only used to disambiguate hosted-but-identical names
 * (e.g. `nvidia/mistralai-mixtral-8x22b` is `mistral`, not `nvidia`).
 */
export function modelFamily(modelStr: string | null | undefined): ReviewFamily {
  if (!modelStr || typeof modelStr !== "string") return "other";
  const parsed = parseModel(modelStr);
  const name = (parsed.model || modelStr).toLowerCase();
  const stripped = name.includes("/") ? name.slice(name.lastIndexOf("/") + 1) : name;

  // Anthropic family.
  if (/\b(claude|anthropic)\b/.test(stripped) || stripped.startsWith("claude-")) {
    return "anthropic";
  }
  // OpenAI family (also covers Codex-suffixed aliases and o-series).
  if (
    stripped.startsWith("gpt-") ||
    stripped.startsWith("gpt4") ||
    stripped.startsWith("gpt5") ||
    stripped.startsWith("o1") ||
    stripped.startsWith("o3") ||
    stripped.startsWith("o4") ||
    /\b(codex|openai)\b/.test(stripped)
  ) {
    return "openai";
  }
  // Google family.
  if (
    stripped.startsWith("gemini") ||
    stripped.startsWith("gemma") ||
    /\bgoogle\b/.test(stripped)
  ) {
    return "google";
  }
  // Meta family.
  if (stripped.startsWith("llama") || /\bmeta-llama\b/.test(stripped)) {
    return "meta";
  }
  // DeepSeek family.
  if (stripped.startsWith("deepseek")) return "deepseek";
  // Qwen family.
  if (stripped.startsWith("qwen")) return "qwen";
  // Mistral family (includes Mixtral, Codestral, Ministral).
  if (
    stripped.startsWith("mistral") ||
    stripped.startsWith("mixtral") ||
    stripped.startsWith("codestral") ||
    stripped.startsWith("ministral") ||
    /\bmistralai\b/.test(stripped)
  ) {
    return "mistral";
  }
  // Moonshot family (Kimi).
  if (stripped.startsWith("kimi") || /\bmoonshot(ai)?\b/.test(stripped)) {
    return "moonshot";
  }
  // StepFun family.
  if (stripped.startsWith("step-") || /\bstepfun(-ai)?\b/.test(stripped)) {
    return "stepfun";
  }
  // NVIDIA house models (Nemotron). Note: an NVIDIA-hosted mistral model was
  // classified as `mistral` above by the model-name check, which is what we want.
  if (stripped.startsWith("nemotron") || /\bnvidia\b/.test(stripped)) return "nvidia";
  // xAI family.
  if (stripped.startsWith("grok") || /\bxai\b/.test(stripped)) return "xai";
  return "other";
}

export type ReviewFilterResult = {
  targets: ResolvedComboTarget[];
  /** `true` when filtering would have emptied the pool and we fell back. */
  unmet: boolean;
  /** Families removed by the filter (for logging). */
  filteredFamily: ReviewFamily | null;
};

/**
 * Drop candidates whose model family matches `reviewOf`. If every candidate
 * would be dropped, keep the original pool and return `unmet: true` so the
 * caller can add the diagnostic response header.
 */
export function applyReviewFamilyFilter(
  targets: ResolvedComboTarget[],
  reviewOf: ReviewFamily | null,
  log?: { info?: (...args: unknown[]) => void }
): ReviewFilterResult {
  if (!reviewOf) {
    return { targets, unmet: false, filteredFamily: null };
  }
  if (targets.length === 0) {
    return { targets, unmet: true, filteredFamily: reviewOf };
  }
  const keep: ResolvedComboTarget[] = [];
  for (const t of targets) {
    if (modelFamily(t.modelStr) !== reviewOf) keep.push(t);
  }
  if (keep.length === 0) {
    log?.info?.(
      "REVIEW_FAMILY",
      `unmet: no candidate outside family="${reviewOf}" among ${targets.length} target(s); falling back`
    );
    return { targets, unmet: true, filteredFamily: reviewOf };
  }
  if (keep.length < targets.length) {
    log?.info?.(
      "REVIEW_FAMILY",
      `filtered family="${reviewOf}": kept ${keep.length}/${targets.length}`
    );
  }
  return { targets: keep, unmet: false, filteredFamily: reviewOf };
}

/**
 * Mutable sink threaded through `relayOptions` so the outer call layer
 * (`chat.ts`) can read whether the review-family filter fired and stamp the
 * diagnostic response header without touching the response body.
 */
export interface ReviewFamilySink {
  /** The family extracted from `x-cammy-review-of` for this request, or null. */
  requested?: ReviewFamily | null;
  /** True when filtering emptied the pool and the request fell back unfiltered. */
  unmet?: boolean;
  /** Family actually filtered (equals `requested` when the filter ran). */
  filtered?: ReviewFamily | null;
}

export const REVIEW_FAMILY_SINK_KEY = "reviewFamilySink";

/**
 * Stamp the review-diversity header on a response when a review request's
 * desired family could not be honored (`unmet: true`). The successful path
 * stamps `satisfied`. No-op when the request was not a review.
 */
export function withReviewDiversityHeader(
  response: Response,
  sink: ReviewFamilySink | undefined
): Response {
  if (!response || !sink || !sink.requested) return response;
  // Verify against the actually-served model when available, not just the
  // pre-filter intent. The response's x-omniroute-model header tells us which
  // model actually served the request.
  let value: string;
  if (sink.unmet) {
    value = "unmet";
  } else {
    const servedModel = response.headers?.get?.("x-omniroute-model") ?? null;
    const servedFamily = modelFamily(servedModel);
    value = servedFamily !== sink.requested ? "satisfied" : "unmet";
  }
  try {
    response.headers.set(UNMET_HEADER, value);
    return response;
  } catch {
    const cloned = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    cloned.headers.set(UNMET_HEADER, value);
    return cloned;
  }
}
