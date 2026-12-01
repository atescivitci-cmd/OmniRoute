/**
 * PAYLOAD_FIELD_REJECTION_V1 (2026-11-29). A 400 whose upstream text says the payload contains
 * a FIELD NAME the target's API schema does not have ("Invalid JSON payload received. Unknown
 * name \"encrypted\" at 'tools[0].function_declarations[5]...': Cannot find field.") is about
 * the payload the gateway translated for THAT target, not about the client's request: the
 * upstream refused it while parsing JSON into its request schema, before any generation and
 * before any tool could run. Another target gets its own translation, so routing may move on.
 *
 * Live: a Codex request with an image routed to gemini/gemini-3-flash-preview stopped the
 * whole combo with this 400 (the translator let a client schema annotation through).
 *
 * Deliberately narrow: only the explicit unknown-field parse refusal. Every other 400
 * (invalid request body, invalid values, schema or context-length errors) keeps failing
 * closed. No provider or model names.
 */
const PAYLOAD_FIELD_REJECTION_PATTERN =
  /\binvalid json payload received\.\s*unknown name\s+"[^"\n]{1,200}"[^\n]{0,600}?\bcannot find field\b/i;

/**
 * The same holds for a 400 that refuses a parameter COMBINATION in the payload at validation
 * (live: Groq "json mode cannot be combined with tool/function calling", 2026-11-30 22:18Z and
 * 2026-12-01 16:31Z, both stopping a Codex tool request): refused before generation or any tool
 * run. Exact text only; no provider or model names.
 */
const PARAMETER_COMBINATION_REJECTION_PATTERN =
  /\bjson mode cannot be combined with tool\/function calling\b/i;

const MAX_SCANNED_CHARS = 2000;

export function isPayloadFieldRejectionText(text: unknown): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  const scanned = text.length > MAX_SCANNED_CHARS ? text.slice(0, MAX_SCANNED_CHARS) : text;
  return (
    PAYLOAD_FIELD_REJECTION_PATTERN.test(scanned) ||
    PARAMETER_COMBINATION_REJECTION_PATTERN.test(scanned)
  );
}
