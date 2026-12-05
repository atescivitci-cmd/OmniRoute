/**
 * ROUTING_CLAUDE_MANUAL_LOW_EFFORT_NO_THINKING (default off).
 *
 * For Claude models that still use manual extended thinking (not adaptive-only: opus-4-6,
 * sonnet-4-x, ...), `reasoning_effort: "low"` is translated to
 * `thinking: { type: "enabled", budget_tokens: 1024 }`. That switches extended thinking ON and
 * the model spends hidden tokens before the first visible text (measured on opus-4-6: first
 * text median 6.8-12 s vs ~1.0 s with thinking omitted on the same prompt). With the flag on,
 * a manual-budget Claude model asked for `low` gets no thinking carrier at all, exactly what
 * `minimal` and `none` already produce. Adaptive-only models and every other effort level are
 * unaffected.
 *
 * Leaf module: reads process.env at call time and imports nothing.
 */
export const ROUTING_CLAUDE_MANUAL_LOW_EFFORT_NO_THINKING_ENV =
  "ROUTING_CLAUDE_MANUAL_LOW_EFFORT_NO_THINKING";

export function isClaudeManualLowEffortNoThinkingEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = (env[ROUTING_CLAUDE_MANUAL_LOW_EFFORT_NO_THINKING_ENV] ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

/**
 * ROUTING_CLAUDE_MANUAL_LOW_EFFORT_REQUEST_OPTIN (default off): request-scoped variant of the
 * flag above. When on, a caller may ask for the same "no thinking carrier for `low` on a
 * manual-budget Claude model" behaviour on ONE request, without changing it for any other client.
 *
 *   - flag off  -> the header is ignored and nothing here has any effect.
 *   - flag on   -> the request header `X-OmniRoute-Claude-Low-Effort: no-thinking` (exact value,
 *                  case-insensitive, trimmed) sets a transient internal credentials marker that
 *                  only the openai->claude translator reads.
 *
 * The header is read AFTER the model is chosen (at the translate step in chatCore). It is not a
 * routing, admission or selection input and it never reads request body fields or process.env
 * inside the translator. Leaf module: imports nothing.
 */
export const ROUTING_CLAUDE_MANUAL_LOW_EFFORT_REQUEST_OPTIN_ENV =
  "ROUTING_CLAUDE_MANUAL_LOW_EFFORT_REQUEST_OPTIN";
export const CLAUDE_LOW_EFFORT_REQUEST_HEADER = "x-omniroute-claude-low-effort";
export const CLAUDE_LOW_EFFORT_REQUEST_HEADER_VALUE = "no-thinking";
/** Transient credentials key set by the translate step; never read from client input. */
export const CLAUDE_LOW_EFFORT_CREDENTIALS_KEY = "_claudeLowEffortNoThinking";

export function isClaudeManualLowEffortRequestOptinEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = (env[ROUTING_CLAUDE_MANUAL_LOW_EFFORT_REQUEST_OPTIN_ENV] ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

/** True only when the feature flag is on AND the header carries exactly the opt-in value. */
export function requestOptsIntoClaudeLowEffortNoThinking(
  headerValue: string | null | undefined,
  env: Record<string, string | undefined> = process.env
): boolean {
  if (!isClaudeManualLowEffortRequestOptinEnabled(env)) return false;
  return (
    typeof headerValue === "string" &&
    headerValue.trim().toLowerCase() === CLAUDE_LOW_EFFORT_REQUEST_HEADER_VALUE
  );
}

/** Translator-side check: the transient marker is set only by requestOptsInto...() upstream. */
export function credentialsOptIntoClaudeLowEffortNoThinking(credentials: unknown): boolean {
  return (
    !!credentials &&
    typeof credentials === "object" &&
    (credentials as Record<string, unknown>)[CLAUDE_LOW_EFFORT_CREDENTIALS_KEY] === true
  );
}
