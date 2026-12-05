/**
 * Requested output cap per request (USAGE_MAX_TOKENS_V1, default ON, kill switch =0).
 *
 * Why it exists. Normalising latency by output length and explaining an output that stopped with
 * stop_reason max_tokens both need the cap the client asked for, and usage_history never stored it.
 * This module reads that one integer from the request body the client sent and nothing else.
 *
 * Shapes, first present finite positive integer wins, in this order:
 *   max_tokens (Chat Completions, Claude), max_completion_tokens (Chat Completions, newer),
 *   max_output_tokens (Responses), generationConfig.maxOutputTokens (Gemini, also the camelCase
 *   generation_config.max_output_tokens spelling the Gemini REST API accepts).
 * A field that is present but unusable (0, negative, NaN, a string, a float) is skipped and the next
 * shape is tried; no usable field gives null (NULL in the column, "no cap stated").
 *
 * Observation only: nothing routes on it and the request body is never modified.
 */

export function isMaxTokensPersistEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.USAGE_MAX_TOKENS_V1 ?? "")
    .trim()
    .toLowerCase();
  if (raw === "") return true;
  return !(raw === "0" || raw === "false" || raw === "no" || raw === "off");
}

function asPositiveInteger(value: unknown): number | null {
  if (typeof value !== "number") return null;
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The cap the client stated in `body`, or null. Pure; ignores the kill switch. */
export function extractRequestedMaxTokens(body: unknown): number | null {
  const record = asRecord(body);
  if (!record) return null;
  for (const field of ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const) {
    const value = asPositiveInteger(record[field]);
    if (value !== null) return value;
  }
  for (const key of ["generationConfig", "generation_config"] as const) {
    const config = asRecord(record[key]);
    if (!config) continue;
    for (const field of ["maxOutputTokens", "max_output_tokens"] as const) {
      const value = asPositiveInteger(config[field]);
      if (value !== null) return value;
    }
  }
  return null;
}

/** What chatCore records: the extracted cap, or null while USAGE_MAX_TOKENS_V1 is switched off. */
export function resolveRequestedMaxTokens(
  body: unknown,
  env: NodeJS.ProcessEnv = process.env
): number | null {
  try {
    if (!isMaxTokensPersistEnabled(env)) return null;
    return extractRequestedMaxTokens(body);
  } catch {
    return null;
  }
}
