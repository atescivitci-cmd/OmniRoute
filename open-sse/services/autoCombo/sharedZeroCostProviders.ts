/**
 * One shared zero-additional-cost provider list for every auto combo.
 *
 * Before this module each combo kept its own copy of `config.zeroAdditionalCostProviders`
 * (six copies, four of them identical), so adding a provider meant editing every combo and a
 * missed copy silently kept the provider out of fit-first-free selection
 * (reason `not_verified_zero_additional_cost`).
 *
 * The shared list is the global setting `zeroAdditionalCostProviders` (settings namespace).
 *
 * Semantics (backwards compatible by construction):
 *  - shared list unset or empty -> each combo keeps using its own list, exactly as before.
 *  - shared list set            -> a combo without its own list checks the shared list; a combo
 *    WITH its own list checks the intersection, so a per-combo list can only narrow it (the
 *    Pressed sandbox stays limited to its approved pool) and never widen it.
 * So deploying the code changes nothing until the shared list is written, and removing the
 * shared list restores the old per-combo behaviour.
 *
 * Several readers are synchronous (`resolveFitFirstFreeConfig`), so the list is cached in
 * memory and refreshed from the settings store: every request that reaches
 * `resolveAutoStrategy` awaits a refresh bounded by a short TTL, and a background timer keeps
 * it fresh for the other paths. A failed read keeps the last good value (it never empties the
 * list), so a settings hiccup cannot make every provider look "not verified".
 */

// The settings store is imported lazily so pure policy modules that only need
// `effectiveZeroCostProviders` do not pull the database layer into their import graph.

export const SHARED_ZERO_COST_SETTING_KEY = "zeroAdditionalCostProviders";

/**
 * Opt-in token a combo may put in its own `allowedProviders` or `zeroAdditionalCostProviders`
 * to mean "the shared list". It expands to the shared list when one is configured and to
 * nothing when it is not (fail closed), so a combo that never names it is untouched, and a
 * combo that names it gets a provider added by one edit to the shared list.
 */
export const SHARED_LIST_TOKEN = "@shared";

const REFRESH_TTL_MS = 2_000;
const BACKGROUND_REFRESH_MS = 10_000;

let sharedList: string[] | null = null;
let lastRefreshAt = 0;
let inFlight: Promise<void> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

export function normalizeProviderList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const cleaned = [
    ...new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().toLowerCase())
        .filter((item) => item.length > 0)
    ),
  ];
  return cleaned.length > 0 ? cleaned : null;
}

/** The shared list, or null when none is configured (combos then use their own lists). */
export function getSharedZeroCostProviders(): string[] | null {
  return sharedList;
}

/**
 * The list a combo must check.
 *  - No shared list configured: the combo's own list, unchanged (lower-cased, de-duplicated).
 *  - Shared list configured, combo has no list of its own: the shared list.
 *  - Shared list configured and the combo has its own list: only providers on BOTH lists.
 *    A combo's own list can therefore narrow the shared list (e.g. the Pressed sandbox stays
 *    limited to its approved subscription pool) but can never widen it.
 */
export function expandSharedListToken(list: readonly string[]): string[] {
  const isToken = (item: unknown) =>
    typeof item === "string" && item.trim().toLowerCase() === SHARED_LIST_TOKEN;
  // No token: hand the entries back untouched so a combo that does not opt in behaves exactly as
  // before (no trimming, no lower-casing, non-string entries preserved for the caller's own checks).
  if (!list.some(isToken)) return [...list];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const value = item.trim().toLowerCase();
    if (!value) continue;
    if (value === SHARED_LIST_TOKEN) out.push(...(sharedList ?? []));
    else out.push(value);
  }
  return [...new Set(out)];
}

/**
 * A request-time copy of `combo` whose `allowedProviders` and `invariant.allowedProviders`
 * have the "@shared" token expanded, so every downstream reader (provider scope checks, model-free
 * discovery, pin checks) sees a concrete list. Returns the same object when no token is present.
 * The stored combo is never modified.
 */
export function expandComboSharedProviders<T>(combo: T): T {
  if (!combo || typeof combo !== "object") return combo;
  const source = combo as Record<string, unknown>;
  const hasToken = (value: unknown) =>
    Array.isArray(value) &&
    value.some(
      (item) => typeof item === "string" && item.trim().toLowerCase() === SHARED_LIST_TOKEN
    );
  const invariant = source.invariant as Record<string, unknown> | undefined;
  const topLevel = hasToken(source.allowedProviders);
  const nested =
    !!invariant && typeof invariant === "object" && hasToken(invariant.allowedProviders);
  if (!topLevel && !nested) return combo;
  const copy: Record<string, unknown> = { ...source };
  // An expansion that comes out empty (no shared list configured) must NOT become [] : readers treat an
  // empty scope as "unrestricted". Keep the unexpanded token so the scope matches no provider (fail closed).
  const closed = (expanded: string[]) => (expanded.length > 0 ? expanded : [SHARED_LIST_TOKEN]);
  if (topLevel)
    copy.allowedProviders = closed(expandSharedListToken(source.allowedProviders as string[]));
  if (nested && invariant) {
    copy.invariant = {
      ...invariant,
      allowedProviders: closed(expandSharedListToken(invariant.allowedProviders as string[])),
    };
  }
  return copy as T;
}

export function effectiveZeroCostProviders(perComboList: readonly string[]): string[] {
  const own = [
    ...new Set(
      expandSharedListToken(perComboList)
        .map((p) => p.trim().toLowerCase())
        .filter(Boolean)
    ),
  ];
  if (!sharedList) return own;
  if (own.length === 0) return [...sharedList];
  const shared = new Set(sharedList);
  return own.filter((provider) => shared.has(provider));
}

async function readFromSettings(): Promise<void> {
  try {
    const { getSettings } = await import("@/lib/db/settings");
    const settings = (await getSettings()) as Record<string, unknown>;
    // Only a successful read may change the cache. An absent or empty value is a real
    // "not configured" answer and clears it; a thrown read leaves the last good value alone.
    sharedList = normalizeProviderList(settings[SHARED_ZERO_COST_SETTING_KEY]);
    lastRefreshAt = Date.now();
  } catch {
    // keep last good value
  }
}

function startBackgroundRefresh(): void {
  if (timer) return;
  timer = setInterval(() => {
    void refreshSharedZeroCostProviders(true);
  }, BACKGROUND_REFRESH_MS);
  // Never keep the process alive just for this timer.
  (timer as { unref?: () => void }).unref?.();
}

/** Refresh the cached list from settings. Cheap when called within the TTL. */
export async function refreshSharedZeroCostProviders(force = false): Promise<void> {
  startBackgroundRefresh();
  if (!force && Date.now() - lastRefreshAt < REFRESH_TTL_MS) return;
  if (!inFlight) {
    inFlight = readFromSettings().finally(() => {
      inFlight = null;
    });
  }
  await inFlight;
}

/** Test hook: set or clear the cached shared list without touching the settings store. */
export function __setSharedZeroCostProvidersForTest(value: string[] | null): void {
  sharedList = value === null ? null : normalizeProviderList(value);
  lastRefreshAt = Date.now() + 60_000;
}
