/**
 * Stream-incomplete observation marker (USAGE_STREAM_INCOMPLETE_V1, default OFF).
 *
 * Why it exists. The SSE transform records a clean upstream close as a 200 success whether or not
 * the provider ever sent its terminal event (stream.ts flush paths call onComplete({status: 200})
 * on any clean end). A stream that was cut after the model had already produced content therefore
 * lands in usage_history as a fast, successful sample. This module only OBSERVES that case: when
 * the stream closes cleanly after real model content and no terminal marker was seen, the usage
 * row keeps status 200 and success 1 and gets error_code = "stream_incomplete". Nothing else
 * changes: the bytes sent to the client are identical with the flag on or off.
 *
 * What counts, per payload shape (checked on the parsed provider payload, so it holds for both the
 * passthrough and the translate paths):
 *   real model content: the same classifier the content timer uses (visible text, reasoning,
 *     tool-call input), minus envelope-only events: a Claude content_block_start of a text or
 *     thinking block with no text yet, a Responses output_item.added for a message or reasoning
 *     item, and a Responses content_part.added. message_start and a role-only delta are not content.
 *   terminal marker (any one ends the question; a stream that ended explicitly is not a cut):
 *     Claude message_stop or an in-band error event; OpenAI a non-null choices[].finish_reason;
 *     Responses response.completed / response.done / response.incomplete / response.failed;
 *     Gemini a candidate finishReason (also under .response); a top-level error object; the
 *     [DONE] sentinel or an Ollama-style done:true (both reach the tracker as {done: true}).
 *
 * False positives are expected and are the point of measuring: a provider that closes after its
 * last content without any of the markers above (a lazy OpenAI-compatible server that omits both
 * finish_reason and [DONE]) is labelled too. The label is a count to study, not a verdict.
 */

import { classifyStreamEvent } from "../handlers/chatCore/streamContentTiming.ts";
import { STREAM_INCOMPLETE_CODE } from "@/lib/usage/usageHistory/helpers";

export { STREAM_INCOMPLETE_CODE };

/** USAGE_STREAM_INCOMPLETE_V1: default OFF; on = 1, true, yes, on. */
export function isStreamIncompleteMarkerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.USAGE_STREAM_INCOMPLETE_V1 ?? "")
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

const RESPONSES_TERMINAL_TYPES = new Set([
  "response.completed",
  "response.done",
  "response.incomplete",
  "response.failed",
]);

/** True when this parsed provider payload ends the stream explicitly (see the file header). */
export function isTerminalStreamPayload(payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  if (payload.done === true) return true;
  const type = typeof payload.type === "string" ? payload.type : "";
  if (type === "message_stop" || type === "error") return true;
  if (RESPONSES_TERMINAL_TYPES.has(type)) return true;
  if (payload.error && (isRecord(payload.error) || typeof payload.error === "string")) return true;

  const choices = payload.choices;
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      const reason = isRecord(choice) ? choice.finish_reason : null;
      if (reason !== null && reason !== undefined && reason !== "") return true;
    }
  }

  const root = isRecord(payload.response) ? payload.response : payload;
  const candidates = root.candidates;
  if (Array.isArray(candidates)) {
    for (const candidate of candidates) {
      if (isRecord(candidate) && nonEmptyString(candidate.finishReason)) return true;
    }
  }
  return false;
}

/** True when this parsed provider payload carries real model output (not just an envelope). */
export function isRealContentPayload(payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  if (classifyStreamEvent(payload) === "none") return false;
  const type = typeof payload.type === "string" ? payload.type : "";
  if (type === "content_block_start") {
    const block = isRecord(payload.content_block) ? payload.content_block : {};
    if (block.type === "text") return nonEmptyString(block.text);
    if (block.type === "thinking") return nonEmptyString(block.thinking);
    if (block.type === "redacted_thinking") return false;
    return true; // tool_use, server_tool_use and other block kinds name real output
  }
  if (type === "response.content_part.added") return false;
  if (type === "response.output_item.added") {
    const item = isRecord(payload.item) ? payload.item : {};
    return typeof item.type === "string" && item.type !== "message" && item.type !== "reasoning";
  }
  return true;
}

export type StreamCompletionTracker = {
  observe(payload: unknown): void;
  /** Real content was forwarded and no terminal marker ever arrived. */
  isIncomplete(): boolean;
  snapshot(): { sawContent: boolean; sawTerminal: boolean };
};

/** Never throws: a failure while observing disables the tracker (it then reports not incomplete). */
export function createStreamCompletionTracker(): StreamCompletionTracker {
  let sawContent = false;
  let sawTerminal = false;
  let disabled = false;
  return {
    observe(payload: unknown): void {
      if (disabled) return;
      try {
        if (!sawTerminal && isTerminalStreamPayload(payload)) sawTerminal = true;
        if (!sawContent && isRealContentPayload(payload)) sawContent = true;
      } catch {
        disabled = true;
      }
    },
    isIncomplete(): boolean {
      return !disabled && sawContent && !sawTerminal;
    },
    snapshot() {
      return { sawContent, sawTerminal };
    },
  };
}
