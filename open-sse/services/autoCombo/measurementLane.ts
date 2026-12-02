/**
 * Model measurement lane (ROUTING_MODEL_MEASUREMENT, 2026-12-02). Pure, DB-free.
 *
 * Why: a model can only compete on its own speed and reliability record once it has one, and a
 * model nobody sends traffic to never gets one. The record is per `provider/model` (the provider
 * plays no part). This lane gives every model without a record for the request's class a fair
 * chance to earn one, UNDER THE CURRENT RANKING: it changes no weight, floor, cap or score. It is
 * independent of ROUTING_TIERED_WEIGHTS (which has its own exploration and is not used with it).
 *
 * How: a deterministic share of fresh conversations (hash of the conversation key, so one
 * conversation always draws the same way) is served first by ONE model drawn uniformly from the
 * eligible models that have no speed record and are closest to getting one (a record needs 10
 * outcomes inside 7 days, so the lane finishes one model before it starts the next). Everything after it keeps the ranking's own order, so
 * a failed try-out falls back to the normal winner. Nothing is recorded here: the usage row the
 * request already writes becomes the record.
 *
 * Safety (all must hold, otherwise the ranking is untouched):
 *  - fresh ask: not a tool-loop continuation, and the conversation has no prior model;
 *  - simple or medium ask, never complex;
 *  - no tools in the request unless ROUTING_MODEL_MEASUREMENT_TOOLS is on (a failed try-out on a
 *    tool request can end it; a plain request just falls back);
 *  - the candidate clears the same checks as the head of the ranking: same local tier, no recent
 *    failure demotion, a quality key, and quality at or above the floor (default 0.83);
 *  - not already known to be slow in another class (any-class expected time above neutral).
 */
import { parseRequestClass } from "./requestClass.ts";

export const FLAG_MODEL_MEASUREMENT = "ROUTING_MODEL_MEASUREMENT";
export const SETTING_MEASUREMENT_SHARE = "ROUTING_MODEL_MEASUREMENT_SHARE";
export const SETTING_MEASUREMENT_FLOOR = "ROUTING_MODEL_MEASUREMENT_FLOOR";
export const FLAG_MEASUREMENT_TOOLS = "ROUTING_MODEL_MEASUREMENT_TOOLS";

export const DEFAULT_MEASUREMENT_SHARE = 0.05;
/** Hard ceiling: a typo cannot make the lane the main behaviour. */
export const MAX_MEASUREMENT_SHARE = 0.2;
export const DEFAULT_MEASUREMENT_QUALITY_FLOOR = 0.83;

export interface MeasurementSettings {
  enabled: boolean;
  share: number;
  qualityFloor: number;
  allowTools: boolean;
}

const on = (raw: unknown) =>
  ["1", "true", "yes", "on"].includes(
    String(raw ?? "")
      .trim()
      .toLowerCase()
  );

function fraction(raw: unknown, fallback: number, max: number): number {
  const text = String(raw ?? "").trim();
  if (!text) return fallback;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.min(value, max);
}

/** Off unless explicitly enabled. */
export function measurementSettings(env: NodeJS.ProcessEnv = process.env): MeasurementSettings {
  return {
    enabled: on(env[FLAG_MODEL_MEASUREMENT]),
    share: fraction(
      env[SETTING_MEASUREMENT_SHARE],
      DEFAULT_MEASUREMENT_SHARE,
      MAX_MEASUREMENT_SHARE
    ),
    qualityFloor: fraction(env[SETTING_MEASUREMENT_FLOOR], DEFAULT_MEASUREMENT_QUALITY_FLOOR, 1),
    allowTools: on(env[FLAG_MEASUREMENT_TOOLS]),
  };
}

/**
 * Whether the request carries tools, from its request class (the label usage rows are recorded
 * under). A request with no class cannot be judged, so it counts as having tools (safe side).
 */
export function requestHasTools(requestClass: string | null | undefined): boolean {
  const parsed = requestClass ? parseRequestClass(requestClass) : null;
  return parsed ? parsed.tools : true;
}

/** What the decision record carries for the model a measurement draw put first. */
export interface MeasurementFactors {
  share: number;
  bucket: number;
  /** Models with no speed record that were eligible for the draw (the draw is uniform over them). */
  unmeasuredEligible: number;
  /** Outcomes the chosen model already has toward its record (the lane finishes the closest first). */
  samples: number;
  /** Models tied at that progress (the draw is uniform over them). */
  closest: number;
  /** provider/model that would have been first without the draw, or "none". */
  displaced: string;
}
