/**
 * SAFEGUARDS_NONSTREAM_USAGE_V1: usage recovery for a NON-STREAMING native Claude safeguards
 * response.
 *
 * Why this exists: the safeguards relay branch in handleChatCore serves streaming and non-streaming
 * requests alike and returns before the normal response block. Its tee
 * (relayClaudeServerSafeguardsResponse) only recovered usage from SSE `data:` lines, so a JSON
 * body (stream:false) finished with no usage. finalizeRelay then handed nothing to
 * recordSafeguardsRelayUsage, and the turn left no usage_history row, no per-key token or cost
 * count and no quota-share consumption. The recorders were already wired; only the usage was
 * missing.
 *
 * This collector watches a COPY of the body text (the original bytes are forwarded untouched by the
 * tee) and, once the body has ended, parses it as one JSON document and extracts usage with the
 * same Claude extractor the normal non-streaming path uses (extractUsageFromResponse), so cache
 * tokens are summed into prompt_tokens exactly as for every other Claude response.
 *
 * Bounded: a body larger than the cap is not buffered and yields no usage (same outcome as before
 * this change). Never throws.
 */

import { extractUsageFromResponse } from "../usageExtractor.ts";

/** Largest JSON body the collector will hold while the relay forwards it. */
export const SAFEGUARDS_JSON_BODY_CAP_CHARS = 8 * 1024 * 1024;

export type SafeguardsJsonUsageCollector = {
  observe(text: string): void;
  /** Usage parsed from the complete body, or null (not JSON, no usage, all zero, over cap). */
  usage(): Record<string, number> | null;
};

const INACTIVE: SafeguardsJsonUsageCollector = {
  observe() {},
  usage() {
    return null;
  },
};

export function createSafeguardsJsonUsageCollector(
  contentType: string | null | undefined,
  capChars: number = SAFEGUARDS_JSON_BODY_CAP_CHARS
): SafeguardsJsonUsageCollector {
  // An SSE relay is covered by the line scanner; never buffer it here.
  if (typeof contentType === "string" && /text\/event-stream/i.test(contentType)) return INACTIVE;

  let chunks: string[] | null = [];
  let size = 0;
  return {
    observe(text: string) {
      if (!chunks || !text) return;
      size += text.length;
      if (size > capChars) {
        chunks = null;
        return;
      }
      chunks.push(text);
    },
    usage() {
      if (!chunks || chunks.length === 0) return null;
      try {
        const body = JSON.parse(chunks.join(""));
        if (!body || typeof body !== "object" || Array.isArray(body)) return null;
        const extracted = extractUsageFromResponse(body, "claude");
        if (!extracted) return null;
        const prompt = Number(extracted.prompt_tokens) || 0;
        const completion = Number(extracted.completion_tokens) || 0;
        const cacheRead = Number(extracted.cache_read_input_tokens) || 0;
        const cacheCreation = Number(extracted.cache_creation_input_tokens) || 0;
        if (prompt <= 0 && completion <= 0 && cacheRead <= 0 && cacheCreation <= 0) return null;
        // Same shape and zero handling as the SSE merge in the tee: never carry a 0 as a value.
        const usage: Record<string, number> = {};
        if (prompt > 0) usage.prompt_tokens = prompt;
        if (completion > 0) usage.completion_tokens = completion;
        if (cacheRead > 0) usage.cache_read_input_tokens = cacheRead;
        if (cacheCreation > 0) usage.cache_creation_input_tokens = cacheCreation;
        return usage;
      } catch {
        return null;
      }
    },
  };
}
