/**
 * db/apiKeyUsageSource.ts — per-API-key usage source (probe marking).
 *
 * A key marked here stamps every usage_history / call_logs row written for its requests with the
 * given source (see usageSourceContext), so an external probe helper's traffic stays attributable
 * by key but is kept out of the selector's ranking evidence like the canary's own rows.
 *
 * Storage: `key_value` table, namespace `apiKeyUsageSource`, key = API key id, value = the
 * source. No schema change and no migration: an absent row means "ordinary traffic" (null), so
 * every existing key behaves exactly as before. A stored value that is not a known source is
 * ignored, never applied.
 */

import { getDbInstance } from "./core";
import { parseApiKeyUsageSource, type ApiKeyUsageSource } from "@/shared/constants/usageSource";

export const API_KEY_USAGE_SOURCE_NAMESPACE = "apiKeyUsageSource";

export function getApiKeyUsageSource(apiKeyId: string): ApiKeyUsageSource | null {
  if (!apiKeyId) return null;
  const row = getDbInstance()
    .prepare("SELECT value FROM key_value WHERE namespace = ? AND key = ?")
    .get(API_KEY_USAGE_SOURCE_NAMESPACE, apiKeyId) as { value: string } | undefined;
  return parseApiKeyUsageSource(row?.value);
}

/** Every marked key in one read, for list views. */
export function getAllApiKeyUsageSources(): Map<string, ApiKeyUsageSource> {
  const rows = getDbInstance()
    .prepare("SELECT key, value FROM key_value WHERE namespace = ?")
    .all(API_KEY_USAGE_SOURCE_NAMESPACE) as Array<{ key: string; value: string }>;
  const out = new Map<string, ApiKeyUsageSource>();
  for (const row of rows) {
    const source = parseApiKeyUsageSource(row.value);
    if (source) out.set(row.key, source);
  }
  return out;
}

/** Set the source for a key, or clear it with null. The caller checks that the key exists. */
export function setApiKeyUsageSource(apiKeyId: string, source: ApiKeyUsageSource | null): void {
  const db = getDbInstance();
  if (source === null) {
    deleteApiKeyUsageSource(apiKeyId);
    return;
  }
  db.prepare("INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)").run(
    API_KEY_USAGE_SOURCE_NAMESPACE,
    apiKeyId,
    source
  );
}

export function deleteApiKeyUsageSource(apiKeyId: string): void {
  getDbInstance()
    .prepare("DELETE FROM key_value WHERE namespace = ? AND key = ?")
    .run(API_KEY_USAGE_SOURCE_NAMESPACE, apiKeyId);
}
