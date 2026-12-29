import { normalizeDiscoveredModels } from "@/lib/providerModels/modelDiscovery";
import { isDegradedLocalCatalog } from "./degradedLocalCatalog";

const SHRINK_CHECK_MIN_MODELS = 6;

/**
 * Daily model sync only (`?protect=1`): why a 200 answer from /models must not
 * replace the stored list, or null when it is a real, fresh list.
 *
 * `held` marks a list that lost suspiciously many models (or lost any while the
 * provider also reported a warning). The next day the scheduler sends
 * `acceptShrink=1`, which accepts whatever non-empty list the provider has then.
 */
export function findStaleModelsReason(
  modelsData: { models?: unknown; source?: unknown; warning?: unknown; intentional?: unknown },
  storedModels: Array<{ id: string }>,
  acceptShrink: boolean
): { reason: string; held: boolean } | null {
  const warning = typeof modelsData.warning === "string" ? modelsData.warning.trim() : "";
  const stale = (reason: string) => ({ reason: warning || reason, held: false });

  if (isDegradedLocalCatalog(modelsData)) return stale("Remote model discovery failed");
  if (modelsData.source === "cache") return stale("Provider answered from the stored list");

  const fetchedIds = new Set(normalizeDiscoveredModels(modelsData.models).map((m) => m.id));
  if (fetchedIds.size === 0) return stale("Provider returned no usable models");

  const missing = storedModels.filter((m) => !fetchedIds.has(m.id)).length;
  const bigShrink =
    storedModels.length >= SHRINK_CHECK_MIN_MODELS && missing * 2 > storedModels.length;
  if (!acceptShrink && (bigShrink || (warning && missing > 0))) {
    return {
      reason: `${missing} of ${storedModels.length} stored models are missing from the new list; keeping the stored list until the next daily sync confirms it`,
      held: true,
    };
  }
  return null;
}
