import { markKnownNonDispatch } from "./routingAttemptSafety.ts";

/**
 * ROUTING_LOCAL_REFUSAL_NONDISPATCH (default OFF). When on, a local refusal whose own body says
 * execution_outcome "not_dispatched" (the local archive/residency admission in chat.ts) is marked
 * as a known non-dispatch, so a tool request may advance to the next combo target instead of
 * stopping as tool_replay_unqualified. Nothing reached a provider, so there is nothing to replay.
 * Read at call time like the other routing flags.
 */
export const LOCAL_REFUSAL_NONDISPATCH_ENV = "ROUTING_LOCAL_REFUSAL_NONDISPATCH";

export function isLocalRefusalNonDispatchEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = (env[LOCAL_REFUSAL_NONDISPATCH_ENV] ?? "").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(raw);
}

export function markLocalRefusalIfNotDispatched<T extends Response>(
  response: T,
  failure: { error?: { details?: { execution_outcome?: unknown } } } | null | undefined
): T {
  if (!isLocalRefusalNonDispatchEnabled()) return response;
  if (failure?.error?.details?.execution_outcome !== "not_dispatched") return response;
  return markKnownNonDispatch(response);
}
