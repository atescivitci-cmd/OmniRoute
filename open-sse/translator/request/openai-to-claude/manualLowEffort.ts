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

/**
 * Codex counterpart of the same request-scoped opt-in (same flag, same header). The Codex
 * executor reads the header from its client headers AFTER the model is chosen and sets a
 * transient credentials marker; transformRequest then sends reasoning effort `none` instead of
 * `low` for the GPT-5.6 family on that one request. It is not an admission, selection or ranking
 * input: it changes nothing about which model or account is used, and effort levels other than
 * `low` are never touched.
 */
export const CODEX_LOW_TO_NONE_CREDENTIALS_KEY = "_codexLowToNone";

/** True only when the feature flag is on AND the client headers carry the exact opt-in value. */
export function clientHeadersOptIntoLowEffortNoThinking(
  clientHeaders: Record<string, string> | null | undefined,
  env: Record<string, string | undefined> = process.env
): boolean {
  if (!clientHeaders || typeof clientHeaders !== "object") return false;
  let value: string | undefined;
  for (const [k, v] of Object.entries(clientHeaders)) {
    if (k.toLowerCase() === CLAUDE_LOW_EFFORT_REQUEST_HEADER && typeof v === "string") {
      value = v;
      break;
    }
  }
  return requestOptsIntoClaudeLowEffortNoThinking(value, env);
}

/**
 * Per-request state object carried in the Codex credentials marker. `applied` is set by
 * transformRequest only when it actually rewrote `low` to `none`, so the 400 retry in execute
 * can tell a request it changed from one it left alone. A shallow copy of the credentials
 * keeps the same object reference, which is how execute sees the flag.
 */
export type CodexLowToNoneState = { applied: boolean };

export function createCodexLowToNoneState(): CodexLowToNoneState {
  return { applied: false };
}

function codexLowToNoneState(credentials: unknown): CodexLowToNoneState | null {
  if (!credentials || typeof credentials !== "object") return null;
  const marker = (credentials as Record<string, unknown>)[CODEX_LOW_TO_NONE_CREDENTIALS_KEY];
  if (!marker || typeof marker !== "object") return null;
  return typeof (marker as Record<string, unknown>).applied === "boolean"
    ? (marker as CodexLowToNoneState)
    : null;
}

/** Codex-side check of the transient marker set by CodexExecutor.execute. */
export function credentialsOptIntoCodexLowToNone(credentials: unknown): boolean {
  return codexLowToNoneState(credentials) !== null;
}

/** Called by transformRequest only when it really sent `none` in place of `low`. */
export function markCodexLowToNoneApplied(credentials: unknown): void {
  const state = codexLowToNoneState(credentials);
  if (state) state.applied = true;
}

/** Models where `none` is requested. GPT-5.6 only for now; everything else is left alone. */
export function codexModelSupportsLowToNone(cleanModel: string): boolean {
  return typeof cleanModel === "string" && /^gpt-5\.6(-|$)/.test(cleanModel);
}

/**
 * NVIDIA counterpart of the same request-scoped opt-in, for hosted Nemotron 3 Ultra only.
 *
 * Needs BOTH switches: the request opt-in above (flag + header) and this one (default off), so
 * installing the build changes nothing until it is enabled. When it applies, `reasoning_effort:
 * "low"` is replaced by `chat_template_kwargs.enable_thinking: false` on the outgoing body of
 * that one attempt. NVIDIA documents the switch for this model; that the hosted endpoint obeys
 * `false` is not proven here.
 */
export const ROUTING_NVIDIA_ULTRA_LOW_EFFORT_NO_THINKING_ENV =
  "ROUTING_NVIDIA_ULTRA_LOW_EFFORT_NO_THINKING";
export const NVIDIA_ULTRA_NO_THINKING_MODEL = "nvidia/nemotron-3-ultra-550b-a55b";

// The budget names the sanitizer in executors/base/reasoningEffort.ts treats as explicit, plus
// thinking_budget, which a caller may also use to set a budget.
const NVIDIA_BUDGET_KEYS = [
  "thinking_token_budget",
  "thinking_budget",
  "reasoning_budget",
  "budget_tokens",
];
const NVIDIA_EXPLICIT_THINKING_KEYS = [
  "reasoning",
  "output_config",
  "thinking",
  "enable_thinking",
  ...NVIDIA_BUDGET_KEYS,
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Tools declared or already used in the conversation: such requests are never rewritten. */
function involvesTools(body: Record<string, unknown>): boolean {
  const declared = (value: unknown) => value != null && (!Array.isArray(value) || value.length > 0);
  return (
    declared(body.tools) ||
    declared(body.functions) ||
    (Array.isArray(body.messages) &&
      body.messages.some(
        (m) => isPlainObject(m) && (m.role === "tool" || !!m.tool_calls || !!m.function_call)
      ))
  );
}

/** A thinking control the caller set itself always wins over this opt-in. */
function setsThinkingControl(body: Record<string, unknown>): boolean {
  if (NVIDIA_EXPLICIT_THINKING_KEYS.some((key) => body[key] !== undefined)) return true;
  const kwargs = body.chat_template_kwargs;
  if (kwargs === undefined) return false;
  return (
    !isPlainObject(kwargs) ||
    ["enable_thinking", "thinking", ...NVIDIA_BUDGET_KEYS].some((key) => kwargs[key] !== undefined)
  );
}

/**
 * Returns `wireBody` itself unless every condition holds; otherwise a new object. Neither
 * argument is mutated, so a later fallback target still receives the caller's `low`.
 */
export function applyNvidiaUltraLowEffortNoThinking<T>(
  wireBody: T,
  request: {
    provider: string;
    model: string;
    requestBody: unknown;
    clientHeaders: Record<string, string> | null | undefined;
  },
  env: Record<string, string | undefined> = process.env
): T {
  if (request.provider !== "nvidia" || request.model !== NVIDIA_ULTRA_NO_THINKING_MODEL) {
    return wireBody;
  }
  const flag = (env[ROUTING_NVIDIA_ULTRA_LOW_EFFORT_NO_THINKING_ENV] ?? "").trim().toLowerCase();
  if (!["1", "true", "on", "yes"].includes(flag)) return wireBody;
  if (!clientHeadersOptIntoLowEffortNoThinking(request.clientHeaders, env)) return wireBody;
  if (!isPlainObject(wireBody) || wireBody.reasoning_effort !== "low") return wireBody;
  const bodies = [wireBody, request.requestBody].filter(isPlainObject);
  if (bodies.some((b) => involvesTools(b) || setsThinkingControl(b))) return wireBody;
  const next: Record<string, unknown> = {
    ...wireBody,
    chat_template_kwargs: {
      ...(wireBody.chat_template_kwargs as Record<string, unknown> | undefined),
      enable_thinking: false,
    },
  };
  delete next.reasoning_effort;
  return next as T;
}
