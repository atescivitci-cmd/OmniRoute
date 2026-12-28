/**
 * Failure evidence for ranking (pure, DB-free): which models to DEMOTE for this request because
 * they recently stalled or answered empty, or because they fail most requests of this class.
 *
 * Live 2026-11-29 (keys cammy-orchestrator and busola, request class c0n, last 24 h):
 *   - nvidia/moonshotai/kimi-k3.1-pro: 9 requests, 0 successes, all 504 routing_deadline or
 *     upstream_stalled after 32 to 65 s with no output. Its other rows (tool classes, the terminal
 *     keys) succeeded, so its 24 h rate over every class was 64% and nothing flagged it.
 *   - gemini/gemini-3.5-flash: 20 requests, 9 written as success, 3 of those with 0 output tokens
 *     (15 to 17 reasoning tokens, empty answer), plus 504 stalls of 38 to 59 s.
 * Under quality-first ranking the only history that could act was the broken-now exclusion (3
 * real failures in 30 minutes). The stalls were spread 2 to 180 minutes apart, so it never fired,
 * and each stall cost the request its whole route deadline. Both models stayed first.
 *
 * Two signals, both computed per request class (requestClass.ts) so a model that fails long chat
 * is not demoted for tool work it does well:
 *   1. Short-term avoidance: a stall (the gateway's own deadline ended the attempt with no model
 *      output) or an empty answer in the last RECENT_FAILURE_AVOID_WINDOW_MS. Lifts by itself.
 *   2. Class unreliability: at least CLASS_UNRELIABLE_MIN_SAMPLES real outcomes of this class in
 *      the evidence window and a smoothed success rate below CLASS_UNRELIABLE_MAX_RATE. One failure
 *      never demotes; the verdict rolls with the window, so it lifts as failures age out.
 *
 *   3. Class stall rate (ROUTING_CLASS_STALLER_DEMOTION, default OFF, 2026-12-05): at least
 *      CLASS_STALLER_MIN_SAMPLES non-abandoned outcomes of this class in the evidence window and
 *      (stalls + empty answers) / outcomes >= CLASS_STALLER_MAX_RATE. A model that stalls 10 to 15 %
 *      of the time satisfies neither signal above (its smoothed success stays near 0.8 and the next
 *      stall usually comes more than 15 minutes after the last), yet each stall costs the request
 *      its first-attempt cut. Tier 1 (soft), rolls off by itself as stalls leave the window. Reads
 *      measured rows only: no per-key, per-model or per-route variant.
 *
 *   4. Class slow-text rate (ROUTING_CLASS_SLOW_TEXT_DEMOTION, default OFF, 2026-12-07): a stream
 *      that is written as a success can still stall before its first text. Live 2026-12-05 the
 *      claude-opus-4-6 foreground rows showed first content at 1.1 s and first text at 10.2 s, a
 *      gap that is not a failure code and not a slow total, so signals 1 to 3 never saw it. At
 *      least CLASS_SLOW_TEXT_MIN_SAMPLES successful rows of this class with a measured
 *      first-text time in the evidence window and a share of them at or above CLASS_SLOW_TEXT_MS
 *      of at least CLASS_SLOW_TEXT_MAX_RATE demotes the model to tier 1 for that class. The
 *      timing is written by only some stream paths, so a row without it is UNKNOWN: it is never
 *      counted as fast or as slow and does not count toward the floor. One bar for every model.
 *
 *   5. Not answering (only while ROUTING_BENCH_PROFILE ranks, 2026-12-28): the model's latest
 *      requests, of every class or of this request's class, all ended with no answer. Live
 *      2026-12-27/28 three hosted models gave 0 tokens after 119 to 310 s for two hours while their
 *      provider's connection test passed every 5 minutes. Signal 1 lifts after 15 minutes and does
 *      not know the gateway's plain fetch timeout (504, "TimeoutError"); the broken-now rule wants 3
 *      failures in 30 minutes, more than a model hanging for minutes per request collects. Here the
 *      pause doubles with every further round of silence, the requests after a pause are the test,
 *      and one real answer clears it. A client that leaves before the first byte leaves no row, so
 *      such a hang is not seen.
 *
 * A demoted model is NEVER excluded: it is ordered after every candidate that is not demoted (in
 * the same local-fallback tier), so it still serves when nothing else is eligible.
 */
import { isSelfHostedChatProvider } from "../../../src/shared/constants/providers.ts";
import { USAGE_SOURCE_ROUTING_CANARY } from "../../../src/shared/constants/usageSource.ts";
import { isClientAbandon } from "../../../src/lib/usage/usageHistory/helpers.ts";
import { NOT_A_MODEL_FAILURE_CODES } from "./qualityFirst.ts";
import {
  failureScopeSettings,
  isCapacityOutcome,
  type FailureScopeSettings,
} from "../failureScope.ts";

/** How long a stall or an empty answer keeps a model demoted for the same request class. */
export const RECENT_FAILURE_AVOID_WINDOW_MS = 15 * 60_000;
/** Real outcomes of the request's class needed before the class verdict can demote a model. */
export const CLASS_UNRELIABLE_MIN_SAMPLES = 5;
/** Smoothed success rate ((ok + 1) / (n + 2)) below which the class verdict demotes. */
export const CLASS_UNRELIABLE_MAX_RATE = 0.5;
/** Window of the class verdict. */
export const CLASS_EVIDENCE_WINDOW_MS = 24 * 3_600_000;
/** Non-abandoned outcomes of the request's class needed before the class stall rate can demote. */
export const CLASS_STALLER_MIN_SAMPLES = 8;
/** (stalls + empty answers) / outcomes at or above which the class stall rate demotes (5 %). */
export const CLASS_STALLER_MAX_RATE = 0.05;

/** Successful rows of the request's class with a measured first-text time needed to demote. */
export const CLASS_SLOW_TEXT_MIN_SAMPLES = 8;
/** First text later than this (ms) after the request started counts as slow text. */
export const CLASS_SLOW_TEXT_MS = 8_000;
/** Share of timed rows at or above CLASS_SLOW_TEXT_MS at which the class slow-text rule demotes. */
export const CLASS_SLOW_TEXT_MAX_RATE = 0.2;

/**
 * Error codes meaning the GATEWAY's own deadline ended the attempt before the model produced any
 * output: the model did not answer in time. Written by chatCore (routing/target deadline before
 * headers, the stall watch, the probe deadline, stream readiness running out).
 */
export const STALL_FAILURE_CODES = new Set([
  "routing_deadline",
  "target_timeout",
  "upstream_stalled",
  "probe_deadline",
  "STREAM_READINESS_TIMEOUT",
]);

/**
 * Error codes of an answer that arrived but carried nothing usable. `empty_answer` is the code the
 * evidence readers give a 200 row with zero output tokens (usageHistory `emptyAnswerAsFailure`);
 * the other two are written by the stream pipeline itself.
 */
export const EMPTY_ANSWER_FAILURE_CODES = new Set([
  "empty_answer",
  "empty_response",
  "empty_content",
]);

/** Rounds of silence since the last real answer before a model counts as not answering. */
export const NOT_ANSWERING_MIN_ROUNDS = 2;
/** First pause; doubled per further round of silence up to the longest one. */
export const NOT_ANSWERING_FIRST_PAUSE_MS = 15 * 60_000;
export const NOT_ANSWERING_MAX_PAUSE_MS = 2 * 3_600_000;
/**
 * A request cut off sooner says little: it may have got the rest of a budget another model used up.
 * (By default the gateway waits at least 80 s for a first sign of an answer.)
 */
export const NOT_ANSWERING_MIN_WAIT_MS = 60_000;
/**
 * Another model's answers this close to both the start and the end of the silence prove that the
 * line was up. (One end is not enough: a request sent while the line was down keeps hanging after
 * it is back.)
 */
export const NOT_ANSWERING_PEER_MS = 60_000;
/** Without that proof, another provider going silent this close to it means the line was down. */
export const NOT_ANSWERING_OUTAGE_MS = 5 * 60_000;

export interface FailureEvidenceRow {
  provider: string;
  model: string;
  success: boolean;
  errorCode: string | null;
  status?: string | number | null;
  latencyMs?: number | null;
  /**
   * Milliseconds from the request start to the first TEXT delta (usage_history.first_text_delta_ms).
   * null / undefined: not measured for this row (unknown, never zero).
   */
  firstTextDeltaMs?: number | null;
  source?: string | null;
  requestClass?: string | null;
  timestamp: string;
}

export type FailureAvoidanceReason =
  | "recent_stall"
  | "recent_empty_answer"
  | "not_answering"
  | "class_unreliable"
  | "class_staller"
  | "class_slow_text";

export interface FailureAvoidance {
  /**
   * 2 = recent stall or empty answer, or not answering (strongest), 1 = unreliable for this request
   * class or a class stall rate at or above the threshold.
   */
  tier: 1 | 2;
  reason: FailureAvoidanceReason;
  /** The request class the evidence was read for (null: rows of every class). */
  requestClass: string | null;
  /** recent_*: the failure code and how long ago it was written. */
  code?: string;
  ageSeconds?: number;
  windowMinutes?: number;
  /** not_answering: requests without an answer since the last real one. windowMinutes: the pause. */
  unanswered?: number;
  /** class_unreliable: real outcomes and successes of this class in the window. */
  samples?: number;
  successes?: number;
  smoothedRate?: number;
  /** class_staller: stalls plus empty answers among `samples`, and their share of them. */
  stalls?: number;
  stallRate?: number;
  /** class_slow_text: timed successful rows, how many had first text at or after the bar, share. */
  timedSamples?: number;
  slowText?: number;
  slowTextRate?: number;
  slowTextMs?: number;
}

const keyOf = (provider: string, model: string) => `${provider}/${model}`;

/** A row of the request's class. An unclassified row, or a request without class, matches. */
function sameClass(row: FailureEvidenceRow, requestClass: string | null): boolean {
  if (!requestClass) return true;
  const cls = typeof row.requestClass === "string" ? row.requestClass : null;
  return cls === null || cls === requestClass;
}

/**
 * Outcome of one row as model evidence: true/false, or null when it says nothing about the model.
 * With ROUTING_CAPACITY_NOT_MODEL_FAILURE on (`scope`, read from the environment when not given) a
 * 429, 503, 529 or RATE_LIMIT_QUEUE_* row says nothing either. A 413 stays a failure here on
 * purpose: the evidence is per request class and the class carries the input-size bucket.
 */
export function modelOutcome(
  row: FailureEvidenceRow,
  scope: FailureScopeSettings = failureScopeSettings()
): boolean | null {
  if (row.success) return true;
  // The client left (499 or a quick close) or the gateway itself failed: not the model.
  if (row.errorCode && NOT_A_MODEL_FAILURE_CODES.has(row.errorCode)) return null;
  if (String(row.status ?? "") === "499") return null;
  if (isClientAbandon(row.errorCode, row.latencyMs)) return null;
  if (scope.capacityNotModelFailure && isCapacityOutcome(row)) return null;
  return false;
}

function recentKind(row: FailureEvidenceRow): "recent_stall" | "recent_empty_answer" | null {
  if (row.success || !row.errorCode) return null;
  if (STALL_FAILURE_CODES.has(row.errorCode)) return "recent_stall";
  if (EMPTY_ANSWER_FAILURE_CODES.has(row.errorCode)) return "recent_empty_answer";
  return null;
}

/**
 * Demotions for every provider/model the rows mention, for one request class. Rows outside the
 * evidence window or in the future are ignored; routing-canary rows too when asked.
 */
export function computeFailureAvoidance(
  rows: Iterable<FailureEvidenceRow>,
  options: {
    requestClass?: string | null;
    now?: number;
    recentWindowMs?: number;
    classWindowMs?: number;
    excludeRoutingCanary?: boolean;
    /**
     * ROUTING_CLASS_STALLER_DEMOTION. Default false: nothing is counted or demoted for it and the
     * result is identical to a build without the rule.
     */
    classStallerDemotion?: boolean;
    /**
     * ROUTING_CLASS_SLOW_TEXT_DEMOTION. Default false: first-text timing is not read and the
     * result is identical to a build without the rule.
     */
    classSlowTextDemotion?: boolean;
  } = {}
): Map<string, FailureAvoidance> {
  const now = options.now ?? Date.now();
  const requestClass = options.requestClass ?? null;
  const recentWindowMs = options.recentWindowMs ?? RECENT_FAILURE_AVOID_WINDOW_MS;
  const classWindowMs = options.classWindowMs ?? CLASS_EVIDENCE_WINDOW_MS;
  const classStaller = options.classStallerDemotion === true;
  const classSlowText = options.classSlowTextDemotion === true;
  const scope = failureScopeSettings();
  const recent = new Map<string, { kind: FailureAvoidanceReason; code: string; at: number }>();
  const counts = new Map<
    string,
    { n: number; ok: number; stalls: number; timed: number; slow: number }
  >();
  for (const row of rows) {
    if (!row.provider || !row.model) continue;
    if (options.excludeRoutingCanary && row.source === USAGE_SOURCE_ROUTING_CANARY) continue;
    const at = Date.parse(row.timestamp);
    if (!Number.isFinite(at) || at > now) continue;
    if (!sameClass(row, requestClass)) continue;
    const key = keyOf(row.provider, row.model);
    const kind = recentKind(row);
    if (kind && now - at <= recentWindowMs) {
      const prior = recent.get(key);
      if (!prior || at > prior.at) recent.set(key, { kind, code: row.errorCode!, at });
    }
    // The class verdict needs a class: without one it would mix every kind of request again.
    if (!requestClass || now - at > classWindowMs) continue;
    const outcome = modelOutcome(row, scope);
    if (outcome === null) continue;
    const cell = counts.get(key) ?? { n: 0, ok: 0, stalls: 0, timed: 0, slow: 0 };
    cell.n += 1;
    if (outcome) {
      cell.ok += 1;
      // Only a successful row with a measured, finite, non-negative first-text time is evidence.
      const firstText = row.firstTextDeltaMs;
      if (
        classSlowText &&
        typeof firstText === "number" &&
        Number.isFinite(firstText) &&
        firstText >= 0
      ) {
        cell.timed += 1;
        if (firstText >= CLASS_SLOW_TEXT_MS) cell.slow += 1;
      }
    }
    // A stall or an empty answer is a real, non-abandoned failure (outcome === false here), so a
    // client that left, or a gateway-side failure, never counts toward the stall rate.
    else if (classStaller && recentKind(row) !== null) cell.stalls += 1;
    counts.set(key, cell);
  }
  const result = new Map<string, FailureAvoidance>();
  for (const [key, cell] of counts) {
    const smoothedRate = (cell.ok + 1) / (cell.n + 2);
    if (cell.n >= CLASS_UNRELIABLE_MIN_SAMPLES && smoothedRate < CLASS_UNRELIABLE_MAX_RATE) {
      result.set(key, {
        tier: 1,
        reason: "class_unreliable",
        requestClass,
        samples: cell.n,
        successes: cell.ok,
        smoothedRate: Math.round(smoothedRate * 1000) / 1000,
        windowMinutes: classWindowMs / 60_000,
      });
    } else if (
      classStaller &&
      cell.n >= CLASS_STALLER_MIN_SAMPLES &&
      cell.stalls / cell.n >= CLASS_STALLER_MAX_RATE
    ) {
      // class_unreliable above wins when both hold: it is the same tier with the older reason.
      result.set(key, {
        tier: 1,
        reason: "class_staller",
        requestClass,
        samples: cell.n,
        stalls: cell.stalls,
        stallRate: Math.round((cell.stalls / cell.n) * 1000) / 1000,
        windowMinutes: classWindowMs / 60_000,
      });
    } else if (
      classSlowText &&
      cell.timed >= CLASS_SLOW_TEXT_MIN_SAMPLES &&
      cell.slow / cell.timed >= CLASS_SLOW_TEXT_MAX_RATE
    ) {
      // class_unreliable and class_staller above win when they hold: same tier, older reasons.
      result.set(key, {
        tier: 1,
        reason: "class_slow_text",
        requestClass,
        timedSamples: cell.timed,
        slowText: cell.slow,
        slowTextRate: Math.round((cell.slow / cell.timed) * 1000) / 1000,
        slowTextMs: CLASS_SLOW_TEXT_MS,
        windowMinutes: classWindowMs / 60_000,
      });
    }
  }
  // A recent stall or empty answer is the stronger signal and replaces a class verdict.
  for (const [key, event] of recent) {
    result.set(key, {
      tier: 2,
      reason: event.kind,
      requestClass,
      code: event.code,
      ageSeconds: Math.max(0, Math.round((now - event.at) / 1000)),
      windowMinutes: recentWindowMs / 60_000,
    });
  }
  return result;
}

/** Statuses of a host that took the request and then said nothing (524: the same, from a CDN). */
const SILENT_STATUSES = new Set(["504", "524"]);

/** Ended without an answer: an empty one, or a real wait in which the model went silent. */
function isUnanswered(row: FailureEvidenceRow, scope: FailureScopeSettings): boolean {
  if (modelOutcome(row, scope) !== false || isCapacityOutcome(row)) return false;
  const kind = recentKind(row);
  if (kind === "recent_empty_answer") return true;
  if (!kind && !SILENT_STATUSES.has(String(row.status ?? ""))) return false;
  return (row.latencyMs ?? 0) >= NOT_ANSWERING_MIN_WAIT_MS;
}

interface AnswerEvent {
  at: number;
  /** Requests: when it was sent. Null: this entry marks the moment a silent request was sent. */
  start: number | null;
  key: string;
  provider: string;
  answered: boolean;
  /** Routing-canary answer that is no evidence about the model, only about the line. */
  lineOnly: boolean;
  sameClass: boolean;
  /** Says something about the internet line: not a server of our own, not an empty answer. */
  viaLine: boolean;
  code: string;
}

/**
 * For every event, how far away (ms) the nearest event of `wanted` is whose `id` differs, looking
 * back and ahead. One pass each way: the last two distinct ids are enough.
 */
function nearestOther(
  events: AnswerEvent[],
  wanted: (event: AnswerEvent) => boolean,
  id: (event: AnswerEvent) => string
): { before: number[]; after: number[] } {
  const walk = (order: number[]): number[] => {
    const nearest = new Array<number>(events.length).fill(Number.POSITIVE_INFINITY);
    let last: { id: string; at: number } | null = null;
    let other: { id: string; at: number } | null = null;
    for (const index of order) {
      const event = events[index];
      const own = id(event);
      const hit = last && last.id !== own ? last : other;
      if (hit) nearest[index] = Math.abs(event.at - hit.at);
      if (!wanted(event)) continue;
      if (last && last.id !== own) other = last;
      last = { id: own, at: event.at };
    }
    return nearest;
  };
  const forward = events.map((_, index) => index);
  return { before: walk(forward), after: walk([...forward].reverse()) };
}

/**
 * Models that stopped answering, from real requests (signal 5): judged over every class together,
 * so any request finds out, and over the request's own class, so a model that still answers small
 * asks does not hide that it hangs on large ones. Any other failure (a refusal, a rate limit, a
 * client that left) neither counts nor clears. Same rule for every model.
 */
export function computeNotAnswering(
  rows: Iterable<FailureEvidenceRow>,
  options: { requestClass?: string | null; now?: number; excludeRoutingCanary?: boolean } = {}
): Map<string, FailureAvoidance> {
  const now = options.now ?? Date.now();
  const requestClass = options.requestClass ?? null;
  const scope = failureScopeSettings();
  const events: AnswerEvent[] = [];
  const sentOf = new Map<AnswerEvent, AnswerEvent>();
  for (const row of rows) {
    if (!row.provider || !row.model) continue;
    const lineOnly =
      options.excludeRoutingCanary === true && row.source === USAGE_SOURCE_ROUTING_CANARY;
    if (!row.success && (lineOnly || !isUnanswered(row, scope))) continue;
    const at = Date.parse(row.timestamp);
    if (!Number.isFinite(at) || at > now) continue;
    const start = at - Math.max(0, row.latencyMs ?? 0);
    const event: AnswerEvent = {
      at,
      start,
      key: keyOf(row.provider, row.model),
      provider: row.provider,
      answered: row.success,
      lineOnly,
      sameClass: sameClass(row, requestClass),
      viaLine:
        !isSelfHostedChatProvider(row.provider) &&
        (row.success || recentKind(row) !== "recent_empty_answer"),
      code: row.errorCode ?? `upstream_${row.status}`,
    };
    events.push(event);
    if (!row.success) {
      const sent = { ...event, at: start, start: null };
      events.push(sent);
      sentOf.set(event, sent);
    }
  }
  const result = new Map<string, FailureAvoidance>();
  if (events.every((event) => event.answered)) return result;
  events.sort((a, b) => a.at - b.at);
  const answers = nearestOther(
    events,
    (event) => event.answered && event.viaLine,
    (event) => event.key
  );
  const silences = nearestOther(
    events,
    (event) => !event.answered && event.viaLine && event.start !== null,
    (event) => event.provider
  );
  // A silence says something about the model unless the line itself was down: then other providers
  // go silent around the same time and nobody answers while it starts or ends.
  const indexOf = new Map(events.map((event, index) => [event, index]));
  const answersNear = (index: number): boolean =>
    Math.min(answers.before[index], answers.after[index]) <= NOT_ANSWERING_PEER_MS;
  const lineWasDown = (index: number): boolean => {
    const event = events[index];
    if (!event.viaLine) return false;
    if (answersNear(index) && answersNear(indexOf.get(sentOf.get(event)!)!)) return false;
    return (
      silences.before[index] <= event.at - event.start! + NOT_ANSWERING_OUTAGE_MS ||
      silences.after[index] <= NOT_ANSWERING_OUTAGE_MS
    );
  };
  for (const ownClass of requestClass ? [false, true] : [false]) {
    const silent = new Map<
      string,
      { requests: number; rounds: number; roundEnd: number; last: number; code: string }
    >();
    events.forEach((event, index) => {
      if (event.start === null || event.lineOnly || (ownClass && !event.sameClass)) return;
      if (event.answered) silent.delete(event.key);
      else if (!lineWasDown(index)) {
        const prior = silent.get(event.key);
        // Requests that hung side by side are one round: the next one starts after its first ended.
        const newRound = !prior || event.start >= prior.roundEnd;
        silent.set(event.key, {
          requests: (prior?.requests ?? 0) + 1,
          rounds: (prior?.rounds ?? 0) + (newRound ? 1 : 0),
          roundEnd: newRound ? event.at : prior.roundEnd,
          last: event.at,
          code: event.code,
        });
      }
    });
    for (const [key, { requests, rounds, last, code }] of silent) {
      if (rounds < NOT_ANSWERING_MIN_ROUNDS) continue;
      const pause = Math.min(
        NOT_ANSWERING_FIRST_PAUSE_MS * 2 ** (rounds - NOT_ANSWERING_MIN_ROUNDS),
        NOT_ANSWERING_MAX_PAUSE_MS
      );
      if (now - last > pause || (result.get(key)?.windowMinutes ?? 0) >= pause / 60_000) continue;
      result.set(key, {
        tier: 2,
        reason: "not_answering",
        requestClass: ownClass ? requestClass : null,
        code,
        ageSeconds: Math.round((now - last) / 1000),
        windowMinutes: pause / 60_000,
        unanswered: requests,
      });
    }
  }
  return result;
}

/** The demotion tier of a candidate (0: not demoted). */
export function failureAvoidanceTier(candidate: {
  failureAvoidance?: FailureAvoidance | null;
}): number {
  return candidate.failureAvoidance?.tier ?? 0;
}

/**
 * Stable partition: within each local-fallback tier, demoted candidates go after the ones that are
 * not (stronger demotion last), keeping every other relative order. Used after the ranker and after
 * any later reordering (Pressed responsiveness, deadline-aware routing) so none can lift a demoted
 * model back above a healthy one.
 */
export function demoteAvoidedCandidates<
  T extends { candidate: { provider: string; failureAvoidance?: FailureAvoidance | null } },
>(ranked: T[], localTier: (provider: string) => number): T[] {
  if (!ranked.some((entry) => failureAvoidanceTier(entry.candidate) > 0)) return ranked;
  const indexed = ranked.map((entry, index) => ({ entry, index }));
  indexed.sort(
    (a, b) =>
      localTier(a.entry.candidate.provider) - localTier(b.entry.candidate.provider) ||
      failureAvoidanceTier(a.entry.candidate) - failureAvoidanceTier(b.entry.candidate) ||
      a.index - b.index
  );
  ranked.splice(0, ranked.length, ...indexed.map((item) => item.entry));
  return ranked;
}

/**
 * For the decision record: per provider, its best (1-based) position in the full ranking and how
 * many of its candidates were ranked. The record's `alternatives` keep only the next five, which
 * live made a provider ranked 33rd of 54 (groq, 2026-11-29) look as if it had been dropped before
 * ranking.
 */
export function summarizeProviderRanks(
  ranked: Array<{ candidate: { provider: string } }>
): Record<string, { bestRank: number; candidates: number }> {
  const summary: Record<string, { bestRank: number; candidates: number }> = {};
  ranked.forEach((entry, index) => {
    const provider = entry.candidate.provider;
    const current = summary[provider];
    if (current) current.candidates += 1;
    else summary[provider] = { bestRank: index + 1, candidates: 1 };
  });
  return summary;
}

/** For the decision record: every demoted candidate, its rank and why. */
export function demotedCandidates(
  ranked: Array<{
    candidate: { provider: string; model: string; failureAvoidance?: FailureAvoidance | null };
  }>
): Array<{ provider: string; model: string; rank: number } & FailureAvoidance> {
  const out: Array<{ provider: string; model: string; rank: number } & FailureAvoidance> = [];
  ranked.forEach((entry, index) => {
    const avoidance = entry.candidate.failureAvoidance;
    if (!avoidance) return;
    out.push({
      provider: entry.candidate.provider,
      model: entry.candidate.model,
      rank: index + 1,
      ...avoidance,
    });
  });
  return out;
}
