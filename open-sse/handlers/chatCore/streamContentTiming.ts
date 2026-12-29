/**
 * Content timing for streamed upstream responses (USAGE_CONTENT_TIMING_V1, default ON, kill switch =0).
 *
 * Why it exists. usage_history.ttft_ms equals latency_ms on every stream row (it is TOTAL time and
 * must never be cited as time to first token). usage_history.first_event_ms is the first non-ping
 * upstream event, which for Claude is `message_start`: it says the upstream answered, not that any
 * model output exists. Neither can tell "9 s of thinking, then text" from "instant text", and neither
 * can count a stream that ended with no content at all.
 *
 * Three measurements, all in ms from request start, all observation only (nothing routes on them):
 *   - firstContentMs: the first content-bearing event of ANY kind: a Claude content_block_start, a
 *     thinking or tool-input delta, a non-empty text delta, an OpenAI delta with content, reasoning
 *     or tool calls, a Responses output item or delta, a Gemini part with text or a function call.
 *   - firstTextDeltaMs: the first NON-EMPTY visible text delta only. A model that thinks for 9 s and
 *     then writes text has a small firstContentMs and a large firstTextDeltaMs; this field is the
 *     one that answers "when could a reader see words".
 *   - endedWithoutContent: the stream closed and no content-bearing event was ever seen.
 * Neither field is "TTFT" and none may be reported under that name without a qualifier.
 *
 * Mechanism. A passthrough tap on the upstream response body (bytes are forwarded unchanged and in
 * order). It decodes text, splits it into SSE lines, and inspects `data:` JSON only until both
 * timestamps are known. Everything is best-effort: any error disables the tap for that response and
 * never touches the stream. Lines over MAX_LINE_CHARS are skipped, the carry-over buffer is bounded.
 */

export type StreamContentTiming = {
  firstContentMs: number | null;
  firstTextDeltaMs: number | null;
  /** True once any content-bearing event was seen. */
  sawContent: boolean;
  /** True only after the upstream stream CLOSED CLEANLY (never after a cancel, abort or error). */
  closed: boolean;
};

export type StreamContentTimer = {
  observe(text: string): void;
  /** Upstream closed cleanly: process any unterminated final line and mark the stream closed. */
  close(): void;
  snapshot(): StreamContentTiming;
  /**
   * True only when the observation can be trusted to say "no content": the observer never failed,
   * at least one SSE `data:` line was seen (so the stream is SSE at all), and no line was skipped
   * for size. A false answer means "unknown", never "no content". A consumer that needs the
   * negative claim (ROUTING_STREAM_DISCONNECT_STALL_MARK) must treat a missing method as false.
   */
  isReliable?(): boolean;
};

/** The three usage_history columns written from a timer (null = not observed). */
export type UsageContentTimingFields = {
  firstContentMs: number | null;
  firstTextDeltaMs: number | null;
  endedWithoutContent: boolean | null;
};

/**
 * Map a finished (or failed) stream's timer to the row fields. A null timer means no stream was
 * observed, so nothing is claimed: all three stay null (not "no content"). endedWithoutContent is
 * only 1 or 0 after a CLEAN upstream close; a cancel, abort or error leaves it null (unknown), so a
 * client Escape before the first block never counts as an empty completion.
 */
export function toUsageContentTimingFields(
  timer: StreamContentTimer | null | undefined
): UsageContentTimingFields | undefined {
  if (!timer) return undefined;
  const snap = timer.snapshot();
  return {
    firstContentMs: snap.firstContentMs,
    firstTextDeltaMs: snap.firstTextDeltaMs,
    endedWithoutContent: snap.closed ? !snap.sawContent : null,
  };
}

const MAX_LINE_CHARS = 256 * 1024;
const MAX_CARRY_CHARS = 512 * 1024;

export function isContentTimingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.USAGE_CONTENT_TIMING_V1 ?? "")
    .trim()
    .toLowerCase();
  if (raw === "") return true;
  return !(raw === "0" || raw === "false" || raw === "no" || raw === "off");
}

/**
 * USAGE_TTFT_FIRST_CONTENT (default OFF; 1, true, yes, on). A streamed success row's
 * usage_history.ttft_ms is the time to the first content-bearing event when it is known, else
 * the first upstream event, else NULL (see streamingUsageStats.ts). Off: ttft_ms is what it has
 * always been, the total latency, because the stream completion passes no time to first token and
 * the usage writer stores the total in its place. Read at call time.
 */
export function isUsageTtftFirstContentEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.USAGE_TTFT_FIRST_CONTENT ?? "")
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

type Kind = "none" | "content" | "text";

function nonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

const CLAUDE_ENVELOPE_TYPES = new Set([
  "message_start",
  "message_delta",
  "message_stop",
  "content_block_stop",
  "ping",
  "error",
]);

function classifyClaude(event: Record<string, unknown>): Kind | null {
  const type = event.type;
  if (type === "content_block_start") return "content";
  if (type === "content_block_delta") {
    const delta = event.delta as Record<string, unknown> | undefined;
    const dt = delta?.type;
    if (dt === "text_delta") return nonEmptyString(delta?.text) ? "text" : "none";
    if (dt === "thinking_delta") return nonEmptyString(delta?.thinking) ? "content" : "none";
    if (dt === "input_json_delta") return "content";
    return "none";
  }
  if (CLAUDE_ENVELOPE_TYPES.has(String(type))) return "none";
  // Any other type (for example an OpenAI chunk that also carries "chat.completion.chunk") is left
  // for the other classifiers instead of being swallowed as "no content".
  return null;
}

function classifyResponses(event: Record<string, unknown>): Kind | null {
  const type = event.type;
  if (typeof type !== "string" || !type.startsWith("response.")) return null;
  if (type === "response.output_text.delta") return nonEmptyString(event.delta) ? "text" : "none";
  if (
    type === "response.reasoning_summary_text.delta" ||
    type === "response.reasoning_text.delta" ||
    type === "response.function_call_arguments.delta" ||
    type === "response.refusal.delta"
  ) {
    return nonEmptyString(event.delta) ? "content" : "none";
  }
  if (type === "response.output_text.done") return nonEmptyString(event.text) ? "text" : "none";
  if (type === "response.output_item.added" || type === "response.content_part.added") {
    return "content";
  }
  // Any other streamed delta carrying data (custom tool input, MCP arguments, audio, ...).
  if (type.endsWith(".delta") && nonEmptyString(event.delta)) return "content";
  return "none";
}

function classifyOpenAIChat(event: Record<string, unknown>): Kind | null {
  const choices = event.choices;
  if (!Array.isArray(choices)) return null;
  let kind: Kind = "none";
  for (const choice of choices) {
    // Legacy completions stream the text in choices[].text.
    if (nonEmptyString((choice as Record<string, unknown> | null)?.text)) return "text";
    const delta = (choice as Record<string, unknown> | null)?.delta as
      Record<string, unknown> | undefined;
    if (!delta || typeof delta !== "object") continue;
    if (nonEmptyString(delta.content)) return "text";
    if (
      Array.isArray(delta.content) &&
      delta.content.some((part) => nonEmptyString((part as Record<string, unknown>)?.text))
    ) {
      return "text";
    }
    if (
      nonEmptyString(delta.reasoning_content) ||
      nonEmptyString(delta.reasoning) ||
      nonEmptyString(delta.thinking) ||
      (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0) ||
      (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) ||
      delta.function_call
    ) {
      kind = "content";
    }
  }
  return kind;
}

function classifyGemini(event: Record<string, unknown>): Kind | null {
  const root = (event.response as Record<string, unknown> | undefined) ?? event;
  const candidates = root.candidates;
  if (!Array.isArray(candidates)) return null;
  let kind: Kind = "none";
  for (const candidate of candidates) {
    const parts = (
      (candidate as Record<string, unknown> | null)?.content as Record<string, unknown> | undefined
    )?.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      const p = part as Record<string, unknown> | null;
      if (!p) continue;
      if (nonEmptyString(p.text)) {
        if (p.thought === true) kind = kind === "text" ? kind : "content";
        else return "text";
      } else if (p.functionCall || p.inlineData || p.executableCode || p.codeExecutionResult) {
        kind = kind === "text" ? kind : "content";
      }
    }
  }
  return kind;
}

/** Classify one decoded SSE `data:` JSON object. Exported for tests. */
export function classifyStreamEvent(event: unknown): Kind {
  if (!event || typeof event !== "object" || Array.isArray(event)) return "none";
  const record = event as Record<string, unknown>;
  return (
    // Responses types ("response.*") must be tried before Claude, whose catch-all returns "none"
    // for any string type and would otherwise swallow them.
    classifyResponses(record) ??
    classifyClaude(record) ??
    classifyOpenAIChat(record) ??
    classifyGemini(record) ??
    "none"
  );
}

export function createStreamContentTimer(
  startedAt: number,
  now: () => number = Date.now
): StreamContentTimer {
  let firstContentMs: number | null = null;
  let firstTextDeltaMs: number | null = null;
  let carry = "";
  let disabled = false;
  let closed = false;
  // The negative claim ("no content") is only as good as what the tap could read: see isReliable.
  let sawDataLine = false;
  let lossy = false;

  const mark = (kind: Kind): void => {
    if (kind === "none") return;
    const elapsed = Math.max(0, now() - startedAt);
    if (firstContentMs === null) firstContentMs = elapsed;
    if (kind === "text" && firstTextDeltaMs === null) firstTextDeltaMs = elapsed;
  };

  const handleLine = (rawLine: string): void => {
    if (firstContentMs !== null && firstTextDeltaMs !== null) return;
    if (rawLine.length > MAX_LINE_CHARS) {
      lossy = true;
      return;
    }
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    sawDataLine = true;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]" || payload[0] !== "{") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    mark(classifyStreamEvent(parsed));
  };

  return {
    observe(text: string): void {
      if (disabled || !text) return;
      try {
        if (firstContentMs !== null && firstTextDeltaMs !== null) return;
        carry += text;
        const lastNewline = carry.lastIndexOf("\n");
        if (lastNewline < 0) {
          if (carry.length > MAX_CARRY_CHARS) {
            carry = "";
            lossy = true;
          }
          return;
        }
        const complete = carry.slice(0, lastNewline);
        carry = carry.slice(lastNewline + 1);
        if (carry.length > MAX_CARRY_CHARS) {
          carry = "";
          lossy = true;
        }
        for (const line of complete.split("\n")) handleLine(line);
      } catch {
        disabled = true;
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      if (disabled) return;
      try {
        // A final line with no trailing newline is still an event.
        const tail = carry;
        carry = "";
        if (tail) handleLine(tail);
      } catch {
        disabled = true;
      }
    },
    isReliable(): boolean {
      return !disabled && !lossy && sawDataLine;
    },
    snapshot(): StreamContentTiming {
      return {
        firstContentMs,
        firstTextDeltaMs,
        sawContent: firstContentMs !== null,
        // A disabled (errored) observer never claims a clean close.
        closed: closed && !disabled,
      };
    },
  };
}

/**
 * Wrap a Response so its body is observed by `timer` without changing a single byte or the order.
 * Returns the original response unchanged when there is no body or anything about wrapping fails.
 */
export function tapResponseForContentTiming(
  response: Response,
  timer: StreamContentTimer
): Response {
  try {
    if (!response.body) return response;
    const decoder = new TextDecoder();
    // The readable side is allowed to queue a few chunks so transform() runs when bytes ARRIVE,
    // not only when the client later pulls: otherwise a slow client or the awaits between the
    // tap and the first read would be counted as model time. Bytes stay unchanged and in order.
    const tap = new TransformStream<Uint8Array, Uint8Array>(
      {
        transform(chunk, controller) {
          try {
            timer.observe(decoder.decode(chunk, { stream: true }));
          } catch {
            // observation must never affect the stream
          }
          controller.enqueue(chunk);
        },
        flush() {
          // Runs only on a clean upstream close (never on cancel or error).
          try {
            timer.observe(decoder.decode());
            timer.close();
          } catch {
            // observation must never affect the stream
          }
        },
      },
      { highWaterMark: 1 },
      { highWaterMark: 8 }
    );
    // Build the Response first: if its constructor throws, the source body is still unlocked and
    // the original response can be returned intact.
    const wrapped = new Response(tap.readable, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    response.body.pipeTo(tap.writable).catch(() => {
      // errors and cancellation propagate through the pipe to the readable side
    });
    return wrapped;
  } catch {
    return response;
  }
}
