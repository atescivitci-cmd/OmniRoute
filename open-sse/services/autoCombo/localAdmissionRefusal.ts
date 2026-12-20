// Why the last local (ollama-local) cost admission was refused, per connection. Information only:
// it never changes whether a request is admitted. The resolver records the reason the observer
// returned; the 503 builders read it once so the body can say residency vs timeout vs capability.
// Bounded (64 entries, oldest evicted) and touched only on refusal paths, never on a healthy request.
const MAX_ENTRIES = 64;
const refusals = new Map<string, string>();

export function recordLocalAdmissionRefusal(connectionId: string, reason: string): void {
  if (typeof connectionId !== "string" || !connectionId) return;
  refusals.delete(connectionId);
  refusals.set(connectionId, reason);
  while (refusals.size > MAX_ENTRIES) {
    const oldest = refusals.keys().next().value;
    if (oldest === undefined) break;
    refusals.delete(oldest);
  }
}

/** Returns the recorded reason once and forgets it. */
export function takeLocalAdmissionRefusal(connectionId: string | null | undefined): string | undefined {
  if (!connectionId) return undefined;
  const reason = refusals.get(connectionId);
  if (reason !== undefined) refusals.delete(connectionId);
  return reason;
}

/**
 * Forget any recorded reason for a connection. Called at the start of every local admission
 * evaluation so a reason from an earlier request (or an earlier evaluation of this one) can
 * never be attached to a later refusal that has a different, or no observer, cause.
 */
export function clearLocalAdmissionRefusal(connectionId: string | null | undefined): void {
  if (!connectionId || refusals.size === 0) return;
  refusals.delete(connectionId);
}
