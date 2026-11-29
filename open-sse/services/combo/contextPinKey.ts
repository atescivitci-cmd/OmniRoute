/**
 * Context-cache pin key, scoped by request family (R4 P3, 2026-11-29).
 *
 * The context-cache pin (session_model_history, read in comboSetup and written on every
 * combo success) used to be keyed by the session id alone. A client's side request (a
 * one-message call without tool definitions, e.g. a title or summary request) shares the
 * session id of the main tool thread, so its success overwrote the tool thread's pin. The
 * next tool turn was then pinned to the side request's model, which could not serve it
 * (live 2026-11-28: thirteen 422 responses in two incidents).
 *
 * The pin is now keyed by session id plus family: requests that declare tools and requests
 * that do not keep separate pins. The rule is the same for every combo, provider and model;
 * it reads only the request shape. Universal handoff and same-terminal continuity keep using
 * the plain session id; they track the session as a whole, not the pin.
 */

export type ContextPinFamily = "tools" | "chat";

const FAMILY_SEPARATOR = "#pin-family:";

function nonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

/** "tools" when the request declares tools or legacy functions, otherwise "chat". */
export function contextPinFamily(body: unknown): ContextPinFamily {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "chat";
  const record = body as Record<string, unknown>;
  return nonEmptyArray(record.tools) || nonEmptyArray(record.functions) ? "tools" : "chat";
}

/** The session_model_history key for this request's pin, or null without a session. */
export function contextPinSessionKey(
  sessionId: string | null | undefined,
  body: unknown
): string | null {
  if (typeof sessionId !== "string" || sessionId.length === 0) return null;
  return `${sessionId}${FAMILY_SEPARATOR}${contextPinFamily(body)}`;
}

/** The plain session id inside a family pin key, or null when the key has no family suffix. */
export function plainSessionIdOf(pinKey: string | null | undefined): string | null {
  if (typeof pinKey !== "string") return null;
  const at = pinKey.indexOf(FAMILY_SEPARATOR);
  return at > 0 ? pinKey.slice(0, at) : null;
}

/**
 * PIN_LEGACY_FALLBACK_V1: read the family pin; when the family key has no row yet, fall back
 * to the plain session record (where every pin lived before R4 P3). This keeps sessions that
 * were live at install time on their pinned model instead of re-ranking their next turn, which
 * matters for requests bound to provider-held state. The first success writes the family row.
 */
export function readContextPin(
  pinKey: string | null | undefined,
  comboName: string,
  read: (sessionId: string, comboName: string) => string | null
): string | null {
  if (typeof pinKey !== "string" || pinKey.length === 0) return null;
  const own = read(pinKey, comboName);
  if (own) return own;
  const plain = plainSessionIdOf(pinKey);
  return plain ? read(plain, comboName) : null;
}
