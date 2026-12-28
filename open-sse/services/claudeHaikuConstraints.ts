type JsonRecord = Record<string, unknown>;

// Default budget when collapsing `thinking.type:"adaptive"` to a manual shape. Mirrors the
// upstream 9router decision (`claude.js`, commit 401d93bd5): a conservative ~10K budget keeps
// reasoning enabled without hitting Haiku's output-token cap.
const FALLBACK_THINKING_BUDGET = 10000;
// Messages API rule for manual thinking: 1024 <= budget_tokens < max_tokens.
const MIN_THINKING_BUDGET = 1024;

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

// `claude-haiku-4-5-20251001`, `anthropic/claude-opus-4.5`, `us.anthropic.claude-sonnet-4-5-…`.
// The lookaheads keep a snapshot date (`claude-sonnet-4-20250514`) from reading as a version.
const FAMILY_FIRST = /claude[-_.](haiku|sonnet|opus)[-_.](\d{1,2})(?!\d)(?:[-_.](\d{1,2})(?!\d))?/;
// `claude-3-5-haiku-20241022`, `claude-3.7-sonnet`, `claude-4.5-haiku`.
const VERSION_FIRST = /claude[-_.](\d{1,2})(?!\d)(?:[-_.](\d{1,2})(?!\d))?[-_.](haiku|sonnet|opus)/;

/** Family and version (4.5 → 405) of a Claude model id; null when the id does not say. */
function parseClaudeModel(model: unknown): { family: string; version: number } | null {
  if (typeof model !== "string") return null;
  const id = model.toLowerCase();
  const familyFirst = FAMILY_FIRST.exec(id);
  if (familyFirst) {
    const [, family, major, minor] = familyFirst;
    return { family, version: Number(major) * 100 + Number(minor ?? 0) };
  }
  const versionFirst = VERSION_FIRST.exec(id);
  if (versionFirst) {
    const [, major, minor, family] = versionFirst;
    return { family, version: Number(major) * 100 + Number(minor ?? 0) };
  }
  // A Haiku id without a version keeps the older limits, as before.
  return id.includes("haiku") ? { family: "haiku", version: 0 } : null;
}

function isBefore(model: unknown, first: Record<string, number>): boolean {
  const parsed = parseClaudeModel(model);
  return parsed !== null && parsed.version < first[parsed.family];
}

/** True when the model answers `thinking.type:"adaptive"` with a 400. */
export function rejectsClaudeAdaptiveThinking(model: unknown): boolean {
  return isBefore(model, { haiku: 505, sonnet: 406, opus: 406 });
}

/** True when the model answers any `output_config.effort` with a 400. */
export function rejectsClaudeEffort(model: unknown): boolean {
  return isBefore(model, { haiku: 505, sonnet: 406, opus: 405 });
}

/** Models with effort but without the `xhigh` and `max` levels: Opus 4.5 only. */
function stopsAtHighEffort(model: unknown): boolean {
  return !rejectsClaudeEffort(model) && isBefore(model, { haiku: 0, sonnet: 0, opus: 406 });
}

/** Only Sonnet 5.5 has `thinking.type:"between_tools"`; every other Claude model rejects it. */
function rejectsBetweenTools(model: unknown): boolean {
  if (typeof model !== "string" || !model.toLowerCase().includes("claude")) return false;
  const parsed = parseClaudeModel(model);
  return !(parsed?.family === "sonnet" && parsed.version === 505);
}

/** Models that do not think unless the request asks for it. Later ones think by default. */
function isThinkingOffByDefault(model: unknown): boolean {
  return isBefore(model, { haiku: 505, sonnet: 500, opus: 500 });
}

/** Manual thinking cannot be combined with a tool_choice that forces a tool. */
function forcesToolUse(toolChoice: unknown): boolean {
  const type = asRecord(toolChoice)?.type ?? toolChoice;
  return type === "any" || type === "tool";
}

/** `context_management` without the clear_thinking edit, which is a 400 while thinking is off. */
function withoutClearThinking(value: unknown): unknown {
  const management = asRecord(value);
  if (!management || !Array.isArray(management.edits)) return value;
  const edits = management.edits.filter(
    (edit) => !String(asRecord(edit)?.type ?? "").startsWith("clear_thinking")
  );
  if (edits.length === management.edits.length) return value;
  return edits.length > 0 ? { ...management, edits } : undefined;
}

function dropThinking(next: JsonRecord): void {
  delete next.thinking;
  const management = withoutClearThinking(next.context_management);
  if (management === undefined) delete next.context_management;
  else next.context_management = management;
}

/**
 * Manual thinking in place of adaptive. Null when it cannot be had: a forced tool, or no room
 * for both the smallest budget and an answer under this max_tokens.
 */
function manualThinking(thinking: JsonRecord, body: JsonRecord): JsonRecord | null {
  if (forcesToolUse(body.tool_choice)) return null;
  const maxTokens = typeof body.max_tokens === "number" ? body.max_tokens : Infinity;
  const budget = Math.min(FALLBACK_THINKING_BUDGET, Math.floor(maxTokens / 2));
  if (budget < MIN_THINKING_BUDGET) return null;
  const manual: JsonRecord = { ...thinking, type: "enabled", budget_tokens: budget };
  // "updates" and "titles" belong to newer models; summarized and omitted exist everywhere.
  if (manual.display !== "summarized" && manual.display !== "omitted") delete manual.display;
  return manual;
}

/**
 * Strip Claude-API params that older Claude models reject.
 *
 * These reasoning controls do not exist on every model:
 *   1. `thinking.type:"adaptive"` — Haiku 4.5, Sonnet 4.5 and Opus 4.5 only accept manual
 *      `"enabled"` (with a `budget_tokens`) or `"disabled"`.
 *   2. `output_config.effort` — Haiku 4.5 and Sonnet 4.5 have no effort control, and Opus 4.5
 *      stops at `high`.
 *   3. `thinking.type:"between_tools"` — Sonnet 5.5 only.
 *   4. a `clear_thinking` edit without `thinking` — valid where thinking is on by default, a 400
 *      where it is off.
 * Sending any of these to such a model is a hard `400` from the Messages API.
 *
 * Multiple OmniRoute paths can still emit those shapes on such a target:
 *   - native Claude passthrough from newer Claude Code / Cowork clients;
 *   - the OpenAI→Claude translator when `reasoning_effort` is `max`/`xhigh`
 *     (see `request/openai-to-claude.ts`) — these models aren't `adaptiveThinkingOnly`,
 *     so they fall into the branch that emits `{type:"adaptive"}` + `effort`;
 *   - per-model thinking defaults from the request flow / combo routing.
 *
 * This normalizer is the final, provider-agnostic guard keyed on the resolved
 * upstream model. It runs after model substitution in `chatCore.ts`, so it
 * covers every routing mode (single-model, combo, fallback).
 *
 * Returns a NEW object only when it changes the body. No-op for models that
 * accept the controls, when the body carries no thinking/output_config, or when none of the
 * values above is present — so the
 * existing Sonnet/Opus paths and Haiku bodies without these fields are
 * unaffected.
 *
 * Mirrors upstream 9router commit 401d93bd5 (`open-sse/translator/formats/claude.js`).
 */
export function normalizeClaudeHaikuConstraints<T extends Record<string, unknown>>(
  body: T,
  model: string | null | undefined
): T {
  const record = asRecord(body);
  if (!record) return body;

  const thinking = asRecord(record.thinking);
  const outputConfig = asRecord(record.output_config);

  const needsManualThinking = thinking?.type === "adaptive" && rejectsClaudeAdaptiveThinking(model);
  const needsThinkingDrop = thinking?.type === "between_tools" && rejectsBetweenTools(model);
  const effort = outputConfig?.effort;
  const needsEffortStrip = effort != null && rejectsClaudeEffort(model);
  const needsEffortCap = (effort === "max" || effort === "xhigh") && stopsAtHighEffort(model);
  const needsEditDrop =
    record.thinking == null &&
    isThinkingOffByDefault(model) &&
    withoutClearThinking(record.context_management) !== record.context_management;
  if (
    !needsManualThinking &&
    !needsThinkingDrop &&
    !needsEffortStrip &&
    !needsEffortCap &&
    !needsEditDrop
  ) {
    return body;
  }

  const next: JsonRecord = { ...record };

  const manual = needsManualThinking && thinking ? manualThinking(thinking, record) : null;
  if (manual) next.thinking = manual;
  else if (needsManualThinking || needsThinkingDrop || needsEditDrop) dropThinking(next);

  if (needsEffortCap) {
    next.output_config = { ...outputConfig, effort: "high" };
  } else if (needsEffortStrip && outputConfig) {
    const nextOutputConfig: JsonRecord = { ...outputConfig };
    delete nextOutputConfig.effort;
    if (Object.keys(nextOutputConfig).length === 0) {
      delete next.output_config;
    } else {
      next.output_config = nextOutputConfig;
    }
  }

  return next as T;
}
