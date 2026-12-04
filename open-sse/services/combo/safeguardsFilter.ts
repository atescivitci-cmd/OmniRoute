/**
 * B1: requests that carry server-side `safeguards` prefer targets that can carry them.
 *
 * A Claude Code turn in auto mode sends a `safeguards` body field. Only a `claude`
 * provider target speaking the Claude format can honour it
 * (`supportsClaudeServerSafeguards`). When selection picks any other target the gateway
 * logs CLAUDE_SERVER_SAFEGUARDS_UNAVAILABLE, the client turns the server check off for
 * the session and shows a billing notice.
 *
 * This is an ELIGIBILITY filter, not a weight and not a bias: among the targets that
 * qualify, the normal ranking still decides. No model is named; the rule is the
 * provider/format capability. Requests without `safeguards` are untouched.
 *
 * Soft by design: if no routable candidate qualifies, nothing is filtered and the
 * outcome is reported as unmet (today's behaviour: client-classifier fallback). When the
 * filter does apply, the dropped candidates are returned so the caller can append them as
 * the last fallback tail, so a request does not fail outright when every Claude attempt
 * fails at runtime.
 *
 * Spec: ~/cammy/_artifacts/auth-automode-20261130/B1-BUILD-SPEC.md (Ates 2026-11-30,
 * "Yes, build B1").
 */

import {
  hasServerSafeguards,
  supportsClaudeServerSafeguards,
} from "../../handlers/chatCore/claudeServerSafeguards.ts";
import { getTargetFormat } from "../provider.ts";

export interface ServerSafeguardsOutcome {
  /** The request carries a `safeguards` field. */
  required: boolean;
  /** At least one routable candidate can carry it (always false when not required). */
  met: boolean;
}

export interface ServerSafeguardsFilterResult<T> {
  kept: T[];
  dropped: T[];
  outcome: ServerSafeguardsOutcome;
}

/** True when a target on `provider` can carry server safeguards. */
export function providerCarriesServerSafeguards(
  provider: string | null | undefined,
  formatFor: (provider: string) => string = (p) => getTargetFormat(p)
): boolean {
  if (!provider || typeof provider !== "string") return false;
  let format: string;
  try {
    format = formatFor(provider);
  } catch {
    return false;
  }
  return supportsClaudeServerSafeguards(provider, format);
}

export interface ServerSafeguardsFilterOptions<T> {
  formatFor?: (provider: string) => string;
  /**
   * A qualifying candidate must also be healthy (spec rule 2: not quota-blocked and circuit
   * not OPEN). Quota is already applied by the caller; this covers the circuit state.
   */
  healthy?: (candidate: T) => boolean;
}

export function applyServerSafeguardsFilter<T extends { provider: string }>(
  candidates: readonly T[],
  body: unknown,
  options: ServerSafeguardsFilterOptions<T> = {}
): ServerSafeguardsFilterResult<T> {
  if (!hasServerSafeguards(body)) {
    return {
      kept: [...candidates],
      dropped: [],
      outcome: { required: false, met: false },
    };
  }
  const kept = candidates.filter(
    (c) =>
      providerCarriesServerSafeguards(c.provider, options.formatFor) &&
      (options.healthy ? options.healthy(c) : true)
  );
  if (kept.length === 0) {
    // Unmet: do not filter. The session falls back to the client classifier as before.
    return {
      kept: [...candidates],
      dropped: [],
      outcome: { required: true, met: false },
    };
  }
  const keptSet = new Set<T>(kept);
  return {
    kept,
    dropped: candidates.filter((c) => !keptSet.has(c)),
    outcome: { required: true, met: true },
  };
}
