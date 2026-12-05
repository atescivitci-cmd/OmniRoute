import { FORMATS } from "../../translator/formats.ts";
import { extractUsage } from "../../utils/usageTracking.ts";
import { createSafeguardsJsonUsageCollector } from "./safeguardsJsonUsage.ts";

type UnknownRecord = Record<string, unknown>;

export function hasServerSafeguards(
  body: unknown
): body is UnknownRecord & { safeguards: unknown } {
  return (
    body !== null &&
    typeof body === "object" &&
    !Array.isArray(body) &&
    Object.prototype.hasOwnProperty.call(body, "safeguards")
  );
}

export function hasSafeguardResults(payload: unknown): boolean {
  return (
    payload !== null &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    Object.prototype.hasOwnProperty.call(payload as UnknownRecord, "safeguard_results")
  );
}

export function supportsClaudeServerSafeguards(provider: string, targetFormat: string): boolean {
  return provider === "claude" && targetFormat === FORMATS.CLAUDE;
}

/**
 * Native Messages carries system text at the top level, not as a chat role.
 * Lift fully representable text-only system records, including after ordinary
 * content-bearing user/assistant turns (Claude Code appends deferred tool catalogs).
 * Empty/directive/unknown records remain ordering barriers; do not hoist across
 * their potentially position-dependent semantics.
 * Unknown content or message-level semantics leave the entire body unchanged;
 * this narrow protocol adaptation is not a general validator or content filter.
 */
export function normalizeClaudeSafeguardsInitialSystem(body: UnknownRecord): UnknownRecord {
  const normalized = structuredClone(body);
  if (!Array.isArray(normalized.messages)) return normalized;

  const messages = normalized.messages;
  const lifted: UnknownRecord[] = [];
  const retained: unknown[] = [];
  const isRecord = (value: unknown): value is UnknownRecord =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const textBlocks = (content: unknown): UnknownRecord[] | null => {
    if (typeof content === "string")
      return content.length > 0 ? [{ type: "text", text: content }] : [];
    if (!Array.isArray(content)) return null;
    return content.every(
      (block) =>
        isRecord(block) &&
        block.type === "text" &&
        typeof block.text === "string" &&
        block.text.length > 0
    )
      ? content
      : null;
  };

  // Do not move system text across opaque future directives or malformed blocks.
  // These checks recognize ordinary history; they never prune or rewrite it.
  const ordinaryContent = (content: unknown): boolean => {
    if (typeof content === "string") return content.length > 0;
    if (!Array.isArray(content) || content.length === 0) return false;
    return content.every((block) => {
      if (!isRecord(block)) return false;
      switch (block.type) {
        case "text":
          return typeof block.text === "string" && block.text.length > 0;
        case "image":
        case "document":
          return isRecord(block.source);
        case "thinking":
          return typeof block.thinking === "string" && typeof block.signature === "string";
        case "redacted_thinking":
          return typeof block.data === "string";
        case "tool_use":
          return (
            typeof block.id === "string" && typeof block.name === "string" && isRecord(block.input)
          );
        case "tool_result":
          return (
            typeof block.tool_use_id === "string" &&
            (block.content === undefined ||
              typeof block.content === "string" ||
              Array.isArray(block.content))
          );
        default:
          return false;
      }
    });
  };

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (!isRecord(message)) {
      retained.push(...messages.slice(index));
      break;
    }
    const content = message.content;
    const emptyContent =
      content === undefined || content === "" || (Array.isArray(content) && content.length === 0);
    if (message.role !== "system") {
      retained.push(message);
      const ordinaryTurn =
        (message.role === "user" || message.role === "assistant") &&
        ordinaryContent(content) &&
        Object.keys(message).every((key) => key === "role" || key === "content");
      if (!ordinaryTurn) {
        retained.push(...messages.slice(index + 1));
        break;
      }
      continue;
    }
    if (emptyContent) {
      retained.push(...messages.slice(index));
      break;
    }
    // Removing this message would lose semantics that cannot be represented by system text.
    if (Object.keys(message).some((key) => key !== "role" && key !== "content")) return normalized;
    const blocks = textBlocks(content);
    if (!blocks || blocks.length === 0) return normalized;
    lifted.push(...blocks);
  }
  if (lifted.length === 0) return normalized;

  const existing = normalized.system;
  const existingBlocks = existing === undefined ? [] : textBlocks(existing);
  if (!existingBlocks) return normalized;
  normalized.system = [...existingBlocks, ...lifted];
  normalized.messages = retained;
  return normalized;
}

/**
 * Relay a native Claude safeguards response without parsing, translating, or
 * rebuilding its payload. The wrapper observes only stream lifecycle so
 * request bookkeeping can finish without changing chunk bytes or ordering.
 */
export function relayClaudeServerSafeguardsResponse(
  response: Response,
  onFinalize: (meta?: { usage: unknown; responseBody: unknown }) => void,
  /** USAGE_CONTENT_TIMING_V1: observes the same text copy; never affects the forwarded bytes. */
  contentTimer?: { observe(text: string): void; close(): void } | null
): Response {
  // SAFEGUARDS_USAGE_TEE_V1 (local patch, not upstream): the native Claude
  // server-safeguards relay forwards upstream bytes byte-for-byte and never
  // parsed usage, so these requests logged tokens=0 and has_response_body=0 —
  // invisible to local cost/quota accounting. This tee parses a COPY of the SSE
  // bytes to recover Claude message_start/message_delta usage while enqueuing
  // the ORIGINAL bytes unchanged; safeguards byte semantics are untouched. The
  // merge mirrors stream.ts createStreamTransformer (never overwrite >0 with 0).
  let finalized = false;
  let usage: Record<string, number> | null = null;
  // SAFEGUARDS_NONSTREAM_USAGE_V1: a stream:false request gets a JSON body, which has no SSE
  // `data:` lines. The collector reads a copy of it and yields usage once the body is complete.
  const jsonUsage = createSafeguardsJsonUsageCollector(response.headers.get("content-type"));
  let usageFromJsonBody = false;
  const finalize = () => {
    if (finalized) return;
    finalized = true;
    if (!usage) {
      try {
        usage = jsonUsage.usage();
        usageFromJsonBody = usage !== null;
      } catch {
        /* usage recovery must never affect finalize */
      }
    }
    onFinalize(
      usage
        ? {
            usage,
            responseBody: {
              usage,
              _nativeClaudeServerSafeguards: true,
              _streamed: !usageFromJsonBody,
            },
          }
        : undefined
    );
  };
  if (!response.body) {
    finalize();
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    });
  }

  const decoder = new TextDecoder();
  let lineBuffer = "";
  const LINE_CAP = 1 << 20;
  const mergeUsage = (extracted: unknown) => {
    if (!extracted || typeof extracted !== "object") return;
    if (!usage) usage = {};
    const u = usage as Record<string, number>;
    const eu = extracted as Record<string, number>;
    if (eu.prompt_tokens > 0) u.prompt_tokens = eu.prompt_tokens;
    if (eu.completion_tokens > 0) u.completion_tokens = eu.completion_tokens;
    if (eu.total_tokens > 0) u.total_tokens = eu.total_tokens;
    if (eu.cache_read_input_tokens) u.cache_read_input_tokens = eu.cache_read_input_tokens;
    if (eu.cache_creation_input_tokens)
      u.cache_creation_input_tokens = eu.cache_creation_input_tokens;
  };
  const scanForUsage = (text: string) => {
    lineBuffer += text;
    if (lineBuffer.length > LINE_CAP) lineBuffer = lineBuffer.slice(-LINE_CAP);
    let nl: number;
    while ((nl = lineBuffer.indexOf("\n")) !== -1) {
      const line = lineBuffer.slice(0, nl).trim();
      lineBuffer = lineBuffer.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        mergeUsage(extractUsage(JSON.parse(payload)));
      } catch {
        // non-JSON keepalive or partial line: bytes already forwarded, ignore
      }
    }
  };

  const reader = response.body.getReader();
  const relayedBody = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          try {
            const tail = decoder.decode();
            contentTimer?.observe(tail);
            jsonUsage.observe(tail);
            scanForUsage(tail);
          } catch {
            /* ignore decode flush errors */
          }
          try {
            // Clean upstream close only; cancel and error paths never mark the timer closed.
            contentTimer?.close();
          } catch {
            /* content timing must never affect finalize */
          }
          finalize();
          controller.close();
          return;
        }
        try {
          const text = decoder.decode(value, { stream: true });
          try {
            contentTimer?.observe(text);
          } catch {
            /* content timing must never affect usage scanning or byte forwarding */
          }
          jsonUsage.observe(text);
          scanForUsage(text);
        } catch {
          /* usage tee must never affect byte forwarding */
        }
        controller.enqueue(value);
      } catch (error) {
        finalize();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        finalize();
      }
    },
  });

  return new Response(relayedBody, {
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
  });
}
