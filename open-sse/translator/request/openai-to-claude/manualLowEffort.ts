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
