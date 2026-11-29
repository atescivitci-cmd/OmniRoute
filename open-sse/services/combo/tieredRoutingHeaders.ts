/**
 * Response headers of a tiered (ROUTING_TIERED_WEIGHTS) auto-combo decision.
 *
 *   X-OmniRoute-Task-Tier    simple | medium | complex   (the tier the request was ranked as)
 *   X-OmniRoute-Expected-Ms  p50 of measured successful latency of the model that answered
 *                            (successful responses only)
 *
 * Headers only: the body is never touched. The expected time is looked up for the model that
 * actually answered (the response's X-OmniRoute-Model / X-OmniRoute-Provider, written by chatCore),
 * else the first planned target. For a model with no measured speed of its own the value is an
 * estimate (its provider's class median, else the pool median) and X-OmniRoute-Expected-Basis says
 * which; with nothing to estimate from it is omitted (unknown is never sent as a number). Diagnostic only: nothing reads these headers back for routing.
 */
import { getProviderAlias } from "../../../src/shared/constants/providers.ts";
import type { TaskTier } from "../autoCombo/tieredSelection.ts";
import { inheritRoutingResponseState } from "./routingAttemptSafety.ts";

export const TASK_TIER_HEADER = "X-OmniRoute-Task-Tier";
export const EXPECTED_MS_HEADER = "X-OmniRoute-Expected-Ms";
/**
 * measured (this model, this class) | provider (its provider's class median) | pool (the pool
 * median) | model_any_class (this model's record over every class).
 */
export const EXPECTED_BASIS_HEADER = "X-OmniRoute-Expected-Basis";

export interface TieredRoutingHint {
  tier: TaskTier;
  candidates: Array<{
    provider: string;
    model: string;
    expectedMs: number | null;
    basis?: "measured" | "provider" | "pool" | "model_any_class" | null;
  }>;
  /** provider/model of the first target after the whole target pipeline. */
  planned?: { provider: string; model: string } | null;
}

/** Mutable holder threaded through relayOptions so the outer combo call can stamp its response. */
export interface TieredRoutingSink {
  hint?: TieredRoutingHint;
}

export const TIERED_ROUTING_SINK_KEY = "tieredRoutingSink";

export function expectedMsFor(
  hint: TieredRoutingHint,
  served: { provider?: string | null; model?: string | null }
): number | null {
  return expectedEntryFor(hint, served)?.expectedMs ?? null;
}

function expectedEntryFor(
  hint: TieredRoutingHint,
  served: { provider?: string | null; model?: string | null }
): TieredRoutingHint["candidates"][number] | null {
  const model = served.model?.trim();
  if (model) {
    const byModel = hint.candidates.filter(
      (entry) => entry.model === model || `${entry.provider}/${entry.model}` === model
    );
    const provider = served.provider?.trim().toLowerCase();
    const match =
      byModel.length === 1
        ? byModel[0]
        : byModel.find(
            (entry) =>
              !!provider &&
              (entry.provider.toLowerCase() === provider ||
                String(getProviderAlias(entry.provider)).toLowerCase() === provider)
          );
    if (match) return match;
    if (byModel.length > 0) return null;
  }
  const planned = hint.planned;
  if (!planned) return null;
  return (
    hint.candidates.find(
      (entry) => entry.provider === planned.provider && entry.model === planned.model
    ) ?? null
  );
}

export function tieredRoutingHeaders(
  hint: TieredRoutingHint,
  served: { provider?: string | null; model?: string | null }
): Record<string, string> {
  const headers: Record<string, string> = { [TASK_TIER_HEADER]: hint.tier };
  const entry = expectedEntryFor(hint, served);
  const expected = entry?.expectedMs;
  if (typeof expected === "number" && Number.isFinite(expected) && expected > 0) {
    headers[EXPECTED_MS_HEADER] = String(Math.round(expected));
    headers[EXPECTED_BASIS_HEADER] = entry?.basis ?? "measured";
  }
  return headers;
}

/** Stamp the tiered headers on a combo response; the body and routing state are kept. */
export function withTieredRoutingHeaders(
  response: Response,
  hint: TieredRoutingHint | undefined
): Response {
  if (!response || !hint) return response;
  const headers = tieredRoutingHeaders(hint, {
    model: response.headers.get("X-OmniRoute-Model"),
    provider: response.headers.get("X-OmniRoute-Provider"),
  });
  // An error response answers nothing, so it carries the tier but no expected answer time.
  if (!response.ok) {
    delete headers[EXPECTED_MS_HEADER];
    delete headers[EXPECTED_BASIS_HEADER];
  }
  try {
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
    return response;
  } catch {
    // Immutable headers (a fetch Response): copy, keeping the body stream and routing state.
    const cloned = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    for (const [name, value] of Object.entries(headers)) cloned.headers.set(name, value);
    return inheritRoutingResponseState(response, cloned);
  }
}
