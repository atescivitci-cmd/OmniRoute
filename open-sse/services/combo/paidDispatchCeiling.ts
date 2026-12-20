/**
 * ROUTING_PAID_DISPATCH_CEILING (default OFF): a request-wide ceiling on provider dispatches that
 * may cost money, below the shared MAX_GLOBAL_ATTEMPTS (30) total.
 *
 * Why: the 30-attempt budget is one total that does not know which targets cost money, so a
 * request whose targets all fail can send up to 30 metered calls (retry-path audit 2026-12-18,
 * gap 4a). This adds a SECOND, lower ceiling that counts only attempts that are not provably free.
 *
 * Generic by construction (fairness rule): one number for every request, no provider or model
 * name is read. An attempt is "not paid" only when the exact connection carries the operator-set
 * cash class free, subscription or local (providerSpecificData.cashClass, the same data the
 * ROUTING_ZERO_COST_BY_CASH_CLASS gate and the cash-basis budgets read). A connection with no
 * class, an unknown connection, an attempt whose connection is not known at the guard, or a
 * failed lookup counts as paid: it can only over-count, never hide spend (same default as
 * src/lib/usage/cashCost.ts).
 *
 * When the ceiling is reached only further PAID attempts are refused (a non-dispatch refusal the
 * combo moves past, code paid_dispatch_ceiling); the guard stays open, so a provably free target
 * after the trip still runs. A refusal consumes no attempt.
 *
 * Hot path: the value is read ONCE when a request's guard is created and stored on the shared
 * budget. Flag off (unset, 0, or not a positive integer) means `paidLimit` is undefined and the
 * guard's wrap runs exactly the code it ran before: no await, no lookup, no Map, no extra branch
 * beyond one undefined check. Flag on adds one cash-class lookup per distinct connection (or
 * provider, when the connection is unknown) per request, cached on the shared request budget.
 */

export const ROUTING_PAID_DISPATCH_CEILING_ENV = "ROUTING_PAID_DISPATCH_CEILING";

/** Positive integer from the env, otherwise undefined (feature off). */
export function resolvePaidDispatchCeiling(
  env: Record<string, string | undefined> = process.env
): number | undefined {
  const raw = (env[ROUTING_PAID_DISPATCH_CEILING_ENV] ?? "").trim();
  if (!/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

const NOT_PAID_CLASSES = new Set(["free", "subscription", "local"]);

/**
 * True unless the attempt is provably free by operator data. Async only because the DB module is
 * imported lazily (same pattern as zeroCostAdmission.ts); called only when the ceiling is on.
 * `cache` is shared by every guard of one request.
 *  - Connection known: free only if that exact active connection is free-class.
 *  - Connection not known (priority combos pass none): free only if the provider has at least one
 *    ACTIVE connection and EVERY active connection is free-class, because whichever one the
 *    dispatch then picks is free. One metered or unlabelled active connection, or no active
 *    connection, counts as paid.
 *  - No provider, or any lookup error: paid.
 */
export async function attemptCountsAsPaid(
  target: { provider?: string; connectionId?: string | null } | undefined,
  cache: Map<string, boolean>
): Promise<boolean> {
  const connectionId = target?.connectionId || null;
  const provider = target?.provider;
  if (!provider) return true;
  const key = `${provider}\u0000${connectionId ?? "*"}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let paid = true;
  try {
    const db = await import("../../../src/lib/db/providers.ts");
    if (connectionId) {
      const cashClass = db.getActiveConnectionCashClass(connectionId, provider);
      paid = !(cashClass && NOT_PAID_CLASSES.has(cashClass));
    } else {
      const classes = db.getActiveProviderCashClasses(provider);
      paid = classes.length === 0 || classes.some((c) => !c || !NOT_PAID_CLASSES.has(c));
    }
  } catch {
    paid = true;
  }
  cache.set(key, paid);
  return paid;
}
