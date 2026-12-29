/**
 * LEARNED_REQUEST_SIZE_LIMIT_V1 (2026-12-28). Some accounts refuse a single request above a size
 * far below the model's context window (live: a plan with 8,000 tokens a minute answers a larger
 * request with a 413, "Request too large ... Limit 8000, Requested 39948"). The ranking knew
 * nothing of that limit, so it kept putting the model first for requests it can never take, and
 * every one of them paid a refused attempt before the next model.
 *
 * What a target refuses for size is remembered here from its own 413, per account and model, and
 * the next request that is clearly too big for it tries the other targets first. No provider,
 * model or limit is written down: any target that refuses for size is treated the same, and one
 * that never does is never affected.
 *
 * It only moves a target when it is sure:
 *  - the request is at least as big as one the target already refused, in every measure we have;
 *  - or the upstream named its limit and the input alone is above it by SAFETY_MARGIN. The pair
 *    "limit, requested" can only RAISE that limit into this gateway's estimate, never lower it:
 *    how many tokens a character costs differs per language, and requested may include output.
 * Anything else is tried as before; a wrong try costs one quick refusal, a wrong move would take
 * a model out unfairly. A lesson lasts LESSON_TTL_MS, so a raised plan is found by itself, and a
 * request that is served although it looked too big ends the lesson at once.
 *
 * Nothing is removed. This is the last step of the order, after ranking, stickiness and
 * affinity, so every target that would have been tried still is. In memory only.
 * Off with ROUTING_LEARNED_SIZE_LIMIT=0.
 */
import { jsonLength } from "../../utils/jsonSize.ts";
import { estimateTokens } from "../contextManager.ts";

export const LESSON_TTL_MS = 60 * 60 * 1000;
export const SAFETY_MARGIN = 1.25;
const MAX_LESSONS = 500;

export interface RequestSize {
  /** Everything the model has to read, in estimated tokens: system text, turns and tools. */
  input: number;
  /** The output the client asked for; Infinity when it named none. */
  output: number;
  /** The same input as characters on the wire. Inline media is small in tokens, large here. */
  chars: number;
}

export interface SizeLimitTarget {
  /** The model as routing names it, provider prefix included. */
  modelStr?: string | null;
  connectionId?: string | null;
}

interface Lesson {
  at: number;
  refused: RequestSize;
  /** The named limit in this gateway's own estimate; null when the upstream gave no numbers. */
  inputLimit: number | null;
}

const lessons = new Map<string, Lesson>();

export function resetLearnedRequestSizeLimits(): void {
  lessons.clear();
}

export function isLearnedRequestSizeLimitEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.ROUTING_LEARNED_SIZE_LIMIT ?? "")
    .trim()
    .toLowerCase();
  return !["0", "false", "no", "off"].includes(raw);
}

const INPUT_FIELDS = ["system", "instructions", "messages", "input", "tools", "functions"];
const OUTPUT_FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens"];

/**
 * `client` is the request as it came in, when `body` is the one prepared for a target: preparing
 * can raise max_tokens, and the next request is measured before that.
 */
export function measureRequestSize(body: unknown, client: unknown = body): RequestSize {
  if (!body || typeof body !== "object") return { input: 0, output: 0, chars: 0 };
  const record = body as Record<string, unknown>;
  const payload: Record<string, unknown> = {};
  for (const field of INPUT_FIELDS) {
    const value = record[field];
    if (value !== undefined && value !== null) payload[field] = value;
  }
  if (Object.keys(payload).length === 0) return { input: 0, output: 0, chars: 0 };
  const asked = (client && typeof client === "object" ? client : record) as Record<string, unknown>;
  const caps = OUTPUT_FIELDS.map((field) => Number(asked[field])).filter((n) => n > 0);
  const output = caps.length > 0 ? Math.max(...caps) : Infinity;
  return { input: estimateTokens(payload), output, chars: jsonLength(payload) };
}

/** The limit and the counted size, when the refusal says it is about THIS request's size. */
export function parseSizeRefusal(text: unknown): { limit: number; requested: number } | null {
  if (typeof text !== "string") return null;
  const match = /\blimit:?\s+([\d,]+)\b[^\n]{0,40}?\brequested:?\s+([\d,]+)/i.exec(
    text.slice(0, 2000)
  );
  if (!match) return null;
  const limit = Number(match[1].replaceAll(",", ""));
  const requested = Number(match[2].replaceAll(",", ""));
  return limit > 0 && requested > limit ? { limit, requested } : null;
}

const keyFor = (target: SizeLimitTarget): string | null =>
  target.modelStr ? JSON.stringify([target.modelStr, target.connectionId ?? null]) : null;

function lessonFor(target: SizeLimitTarget, now: number): Lesson | null {
  const key = keyFor(target);
  const lesson = key ? lessons.get(key) : undefined;
  return lesson && now - lesson.at < LESSON_TTL_MS ? lesson : null;
}

/** Requests that name no output compare only with each other: how much they get is not known. */
const atLeastAsMuchOutput = (output: number, other: number): boolean =>
  output === other || (output !== Infinity && output >= other);

const atLeastAsBig = (size: RequestSize, other: RequestSize): boolean =>
  size.input >= other.input &&
  size.chars >= other.chars &&
  atLeastAsMuchOutput(size.output, other.output);

const isTooBigFor = (size: RequestSize, lesson: Lesson): boolean =>
  atLeastAsBig(size, lesson.refused) ||
  (lesson.inputLimit !== null && size.input > lesson.inputLimit * SAFETY_MARGIN);

/** Remember an upstream 413. */
export function recordSizeRefusal(
  target: SizeLimitTarget,
  body: unknown,
  text: unknown,
  { client = body, now = Date.now() }: { client?: unknown; now?: number } = {}
): void {
  const key = keyFor(target);
  if (!key || !isLearnedRequestSizeLimitEnabled()) return;
  const size = measureRequestSize(body, client);
  if (size.input <= 0) return;
  const named = parseSizeRefusal(text);
  const before = lessonFor(target, now);
  lessons.delete(key);
  lessons.set(key, {
    at: now,
    // A refusal that is bigger all round teaches nothing the smaller one did not.
    refused: before && atLeastAsBig(size, before.refused) ? before.refused : size,
    inputLimit: named
      ? Math.max(named.limit, size.input * (named.limit / named.requested))
      : (before?.inputLimit ?? null),
  });
  if (lessons.size > MAX_LESSONS) lessons.delete(lessons.keys().next().value as string);
}

/** A request that was served although it looked too big: the limit is not what we learned. */
export function forgetSizeRefusalIfServed(target: SizeLimitTarget, body: unknown): void {
  const lesson = lessonFor(target, Date.now());
  if (lesson && isTooBigFor(measureRequestSize(body), lesson)) lessons.delete(keyFor(target)!);
}

/**
 * Has any account of this model refused a request this big? For a pinned model, whose account is
 * not chosen yet: a yes only hands the turn to the ranking, which judges each account by itself.
 */
export function isModelKnownTooSmall(modelStr: string, body: unknown, now = Date.now()): boolean {
  if (!isLearnedRequestSizeLimitEnabled()) return false;
  const known = [...lessons].filter(
    ([key, lesson]) => JSON.parse(key)[0] === modelStr && now - lesson.at < LESSON_TTL_MS
  );
  if (known.length === 0) return false;
  const size = measureRequestSize(body);
  return known.some(([, lesson]) => isTooBigFor(size, lesson));
}

/**
 * Put the targets this request is known to be too big for behind the others. `sameGroup` keeps
 * an earlier rule's groups apart: a target only moves among neighbours of its own group.
 */
export function demoteKnownTooSmall<T extends SizeLimitTarget>(
  targets: T[],
  body: unknown,
  groupOf: (target: T) => unknown = () => null,
  now = Date.now()
): { targets: T[]; tooSmall: T[] } {
  const unchanged = { targets, tooSmall: [] };
  // Measuring walks the whole body, so only when some target has a lesson at all.
  if (!isLearnedRequestSizeLimitEnabled() || !targets.some((t) => lessonFor(t, now)))
    return unchanged;
  const size = measureRequestSize(body);
  const small = new Set(
    targets.filter((target) => {
      const lesson = lessonFor(target, now);
      return lesson !== null && isTooBigFor(size, lesson);
    })
  );
  if (small.size === 0) return unchanged;
  const ordered: T[] = [];
  for (let start = 0; start < targets.length;) {
    let end = start + 1;
    while (end < targets.length && groupOf(targets[end]) === groupOf(targets[start])) end++;
    const run = targets.slice(start, end);
    ordered.push(...run.filter((t) => !small.has(t)), ...run.filter((t) => small.has(t)));
    start = end;
  }
  return { targets: ordered, tooSmall: [...small] };
}
