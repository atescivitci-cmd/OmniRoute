/**
 * ROUTING_MODEL_404_FAILOVER (2026-12-01, default off).
 *
 * Live gap: a combo with a Claude target ended the whole request when Anthropic answered
 * 404 `not_found_error` "model: <id>" (busola 2026-11-30 22:43Z, cammy-route 2026-12-01
 * 00:00Z, both claude-sonnet-4-5-20250929, which answered 200 again later). The routing
 * guard is fail-closed: a 404 advances only when it is a marked definite rejection, and a
 * tool request otherwise stops with tool_replay_unqualified. Busola and Cammy always send
 * tools, so one transient model 404 surfaced to the client instead of trying the next model.
 *
 * Anthropic validates the model before any generation, so this exact refusal proves nothing
 * ran (no text, no tool). chatCore turns it into a marked `model_not_found` rejection, the
 * same trusted handoff Codex already uses for "model not supported on this account".
 *
 * Evidence must be exact native wire evidence, like the NVIDIA and Codex rules:
 *   - provider claude or anthropic, dispatched by that provider's own native executor;
 *   - the request went to api.anthropic.com and was not redirected (no proxy, no relay);
 *   - HTTP 404 with error.type `not_found_error`;
 *   - the message is exactly `model: <the model that was sent>`.
 * Anything else (another 404 text, a proxy, a different model in the message) stays fail-closed.
 *
 * Flag off: chatCore never sets the mark, so the outcome is exactly the previous one.
 */
export const ROUTING_MODEL_404_FAILOVER_ENV = "ROUTING_MODEL_404_FAILOVER";
export const ANTHROPIC_MODEL_NOT_FOUND_CODE = "model_not_found";

const ANTHROPIC_PROVIDERS = new Set(["claude", "anthropic"]);
const ANTHROPIC_HOST = "api.anthropic.com";

export function isModel404FailoverEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = (env[ROUTING_MODEL_404_FAILOVER_ENV] ?? "").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(raw);
}

export type AnthropicModelNotFoundEvidence = {
  provider: unknown;
  /** The dispatch used the provider's own native executor (not a custom/compatible one). */
  nativeExecutor: boolean;
  status: unknown;
  /** URL the request was sent to. */
  endpoint: unknown;
  /** Final response URL; empty when the runtime does not report one. */
  responseUrl?: unknown;
  redirected?: unknown;
  /** Upstream error.type. */
  errorType: unknown;
  /** Upstream error.message. */
  message: unknown;
  /** Model id that was sent upstream. */
  model: unknown;
};

function isAnthropicHost(url: unknown, allowEmpty: boolean): boolean {
  if (url === undefined || url === null || url === "") return allowEmpty;
  if (typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === ANTHROPIC_HOST;
  } catch {
    return false;
  }
}

export function isAnthropicModelNotFound(evidence: AnthropicModelNotFoundEvidence): boolean {
  const { provider, nativeExecutor, status, endpoint, responseUrl, redirected } = evidence;
  if (typeof provider !== "string" || !ANTHROPIC_PROVIDERS.has(provider)) return false;
  if (nativeExecutor !== true || redirected === true) return false;
  if (status !== 404) return false;
  if (!isAnthropicHost(endpoint, false) || !isAnthropicHost(responseUrl, true)) return false;
  if (evidence.errorType !== "not_found_error") return false;
  const { model, message } = evidence;
  if (typeof model !== "string" || model.length === 0 || model.length > 200) return false;
  return typeof message === "string" && message.trim() === `model: ${model}`;
}
