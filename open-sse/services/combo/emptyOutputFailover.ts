/**
 * Failover after an upstream EMPTY reply on a client-tool request (ROUTING_EMPTY_OUTPUT_FAILOVER,
 * default off). R4 P5, 2026-11-29.
 *
 * Live 2026-11-27 20:03-20:09Z: one Claude Code session sent the same ~170k-token tool turn 26
 * times; each time the pinned model returned a reply with no usable output, chatCore answered 502
 * `upstream_empty_response`, and the routing guard stopped with `tool_replay_unqualified`
 * because a 5xx on a tool request cannot prove that no tool ran. For THIS outcome it can:
 *
 *   1. chatCore read the complete upstream reply, translated it, and found no usable output at all
 *      (detectMalformedNonStream reason `empty_choices`: no text, no tool call, no structural item).
 *      Proven by identity: only that chatCore branch sets the process-local mark
 *      (markEmptyOutputCandidate); a wire status or error code never does.
 *   2. Nothing reached the client: the mark sits on the error result chatCore returns instead of the
 *      reply, and the guard has not committed any response for this request.
 *   3. The request has no provider-executed (server-side) tools, the same rule the stall failover
 *      applies (stallFailover.hasProviderExecutedTools). Client-side tools run on the client, and
 *      an empty reply carries no tool call, so none can have run.
 *   4. A history bound to the failed provider (signed thinking / encrypted reasoning) moves on only
 *      when the combo sanitizes the body first (the existing sanitized-switch path).
 *
 * Bounds: at most MAX_EMPTY_OUTPUT_FAILOVERS_PER_REQUEST per request (the budget is shared by every
 * forked guard), and the failed model is rejected on every connection by the guard that allowed
 * the failover (a forked stage guard keeps its own rejection set, as for the stall failover). A pinned
 * attempt that fails over hands the turn to the strategy, so the session pin moves to the model
 * that answers. Cost: the empty attempt is billed when the provider reported usage (chatCore
 * records it), and the failover attempt is billed as usual.
 *
 * Flag off (the default): chatCore neither sets the mark nor logs the item-type diagnostic, and the
 * guard does not consult the mark, so the outcome is exactly the previous one.
 */
export const ROUTING_EMPTY_OUTPUT_FAILOVER_ENV = "ROUTING_EMPTY_OUTPUT_FAILOVER";
export const MAX_EMPTY_OUTPUT_FAILOVERS_PER_REQUEST = 1;

export function isEmptyOutputFailoverEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = (env[ROUTING_EMPTY_OUTPUT_FAILOVER_ENV] ?? "").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(raw);
}

export type EmptyOutputFailoverCheck = {
  enabled: boolean;
  /** Condition 1: chatCore marked this result as a complete reply without usable output. */
  emptyMarked: boolean;
  /** The request carries client tools (only those requests are stopped by the old rule). */
  hasTools: boolean;
  /** The transport was stopped (cancelled / uncertain / blocked): not a clean reply. */
  transportStopped: boolean;
  /** Condition 2. */
  responseCommitted: boolean;
  /** Condition 3. */
  providerExecutedTools: boolean;
  hardBound: boolean;
  providerBound: boolean;
  sanitizedSwitch: boolean;
  failoversUsed: number;
  callerAborted: boolean;
};

/** null when the empty-output failover is allowed, otherwise the first reason it is not. */
export function emptyOutputFailoverRefusal(check: EmptyOutputFailoverCheck): string | null {
  if (!check.enabled) return "empty_output_failover_disabled";
  if (!check.emptyMarked) return "not_empty_output";
  if (!check.hasTools) return "not_tool_request";
  if (check.transportStopped) return "transport_stopped";
  if (check.responseCommitted) return "response_committed";
  if (check.callerAborted) return "caller_aborted";
  if (check.hardBound || check.providerExecutedTools) return "provider_executed_tools";
  if (check.providerBound && !check.sanitizedSwitch) return "provider_bound_unsanitized";
  if (check.failoversUsed >= MAX_EMPTY_OUTPUT_FAILOVERS_PER_REQUEST)
    return "empty_output_failover_budget";
  return null;
}

/**
 * Content-free diagnostic for an empty reply: the TYPE names of the items/blocks/choices the reply
 * carried, never their text. Settles whether the model returned reasoning only or a translator
 * dropped an item type.
 */
export function describeOutputItemTypes(body: unknown): string[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  const record = body as Record<string, unknown>;
  const label = (item: unknown): string => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return typeof item;
    const type = (item as Record<string, unknown>).type;
    return typeof type === "string" ? type.slice(0, 64) : "untyped";
  };
  if (Array.isArray(record.output)) return record.output.slice(0, 32).map(label);
  if (Array.isArray(record.content)) return record.content.slice(0, 32).map(label);
  if (Array.isArray(record.choices)) {
    return record.choices.slice(0, 8).map((choice) => {
      const message =
        choice && typeof choice === "object"
          ? (choice as Record<string, unknown>).message
          : undefined;
      if (!message || typeof message !== "object") return "choice:no_message";
      const keys = Object.entries(message as Record<string, unknown>)
        .filter(([, value]) => value !== null && value !== undefined && value !== "")
        .map(([key]) => key)
        .sort();
      return `choice:${keys.join("+").slice(0, 128)}`;
    });
  }
  return [];
}
