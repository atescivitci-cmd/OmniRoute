import { normalizeThinkingForModel } from "@/shared/constants/modelSpecs.ts";
import { sanitizeReasoningEffortForProvider } from "../executors/base/reasoningEffort.ts";
import {
  normalizeClaudeAdaptiveThinking,
  normalizeClaudeDisabledThinkingEffort,
} from "./claudeAdaptiveThinking.ts";
import {
  normalizeClaudeHaikuConstraints,
  rejectsClaudeAdaptiveThinking,
} from "./claudeHaikuConstraints.ts";

type JsonRecord = Record<string, unknown>;

// Output limit of the generation without adaptive thinking (Haiku, Sonnet and Opus 4.5). Later
// models take 128K, so a client that built its request for one of them can ask for more.
const OLDER_CLAUDE_MAX_OUTPUT = 64000;

/**
 * Fit the reasoning controls of a Claude Messages body to the model it is really sent to.
 *
 * A combo can substitute the model after the client chose `thinking` and
 * `output_config.effort` for another one, and Claude models do not accept the same values.
 * One place for the per-model rules, so every path that substitutes a model applies all of
 * them. Returns the same reference when the target accepts the body as it is.
 */
export function fitClaudeReasoningToModel<T extends JsonRecord>(
  body: T,
  model: string,
  provider: string | null | undefined
): T {
  // #3554: `thinking:{type:"disabled"}` on a model whose thinking cannot be turned off.
  let next = normalizeThinkingForModel(body, model);
  // Manual thinking on a model that only knows adaptive thinking (Opus 4.7+, Fable 5, 5.5 family).
  next = normalizeClaudeAdaptiveThinking(next, model);
  // Disabled thinking above high effort; scoped to `anthropic` and `claude`, because GitHub
  // Copilot and Claude Web use separate upstream contracts.
  next = normalizeClaudeDisabledThinkingEffort(next, model, provider);
  // Adaptive thinking or effort on a model without them (Haiku 4.5, Sonnet 4.5, Opus 4.5).
  return normalizeClaudeHaikuConstraints(next, model);
}

/**
 * The same, for the native server-safeguards relay (Claude Code auto mode).
 *
 * That relay sends the captured client payload and skips every payload rewrite, the
 * executor's effort sanitizer included, but it still changes the model. Without this step a
 * request built for Opus 4.6 reached Haiku 4.5 with `output_config.effort` and came back as
 * "400 This model does not support the effort parameter" (live, 2026-12-28). Nothing but the
 * reasoning controls and a too large `max_tokens` is touched, and only when the target rejects
 * them.
 */
export function fitClaudeSafeguardsRequestToModel<T extends JsonRecord>(
  body: T,
  model: string,
  provider: string
): T {
  const fitted = fitClaudeReasoningToModel(fitMaxTokens(body, model), model, provider);
  return fitClaudeEffortLevel(fitted, model, provider);
}

/** Lower `max_tokens` to what the older models take, and a manual budget that no longer fits. */
function fitMaxTokens<T extends JsonRecord>(body: T, model: string): T {
  if (typeof body.max_tokens !== "number" || body.max_tokens <= OLDER_CLAUDE_MAX_OUTPUT)
    return body;
  if (!rejectsClaudeAdaptiveThinking(model)) return body;
  const next: JsonRecord = { ...body, max_tokens: OLDER_CLAUDE_MAX_OUTPUT };
  const thinking = body.thinking as JsonRecord | null | undefined;
  const budget = thinking?.budget_tokens;
  if (typeof budget === "number" && budget >= OLDER_CLAUDE_MAX_OUTPUT) {
    next.thinking = { ...thinking, budget_tokens: OLDER_CLAUDE_MAX_OUTPUT / 2 };
  }
  return next as T;
}

/**
 * Lower an `output_config.effort` level that the target does not have, with the same mapping as
 * everywhere else (xhigh on Opus 4.6 becomes high). Looks at that field alone, so other effort
 * carriers in the body cannot conflict with it.
 */
export function fitClaudeEffortLevel<T extends JsonRecord>(
  body: T,
  model: string,
  provider: string
): T {
  const output_config = body.output_config as JsonRecord | null | undefined;
  if (output_config?.effort !== "xhigh" && output_config?.effort !== "max") return body;
  const asked = { output_config };
  const fitted = sanitizeReasoningEffortForProvider(asked, provider, model) as JsonRecord;
  if (fitted === asked) return body;
  const next: JsonRecord = { ...body, output_config: fitted.output_config };
  if (next.output_config === undefined) delete next.output_config;
  return next as T;
}
