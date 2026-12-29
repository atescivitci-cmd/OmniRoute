import { composeAbortSignals } from "../../utils/composeAbortSignal.ts";
import type { HandleSingleModel, SingleModelTarget } from "./types.ts";
import { createHash } from "node:crypto";
import { getNativeDeadlineAt } from "../../utils/nativeDeadlineContext.ts";
import { buildDeadlineRequestClass } from "../../utils/nativeDispatchEvidence.ts";
import { LOCAL_COST_ERROR_CODES } from "../autoCombo/zeroCostAdmission.ts";
import { isCredentialRejectionText } from "./credentialRejection.ts";
import { isCreditExhaustionError } from "./creditExhaustion.ts";
import { isModelSupportRejectionText } from "./clientVersionCompatibility.ts";
import { isPayloadFieldRejectionText } from "./payloadFieldRejection.ts";
import { forgetSizeRefusalIfServed, recordSizeRefusal } from "./learnedRequestSizeLimit.ts";
import { CONTENT_SHAPE_QUALITY_CODES, type QualityRejection } from "./qualityCodes.ts";
import {
  createRoutingTransportAttempt,
  runWithRoutingTransportAttempt,
  assertRoutingTransportOutcome,
  getRoutingTransportOutcome,
  RoutingTransportSafetyError,
  type RoutingTransportAttempt,
} from "../routingTransportContext.ts";
import {
  hasProviderExecutedTools,
  isStallDeadlineClientToolsEnabled,
  isStallFailoverEnabled,
  stallFailoverRefusal,
  withoutPlainClientFunctionTools,
} from "./stallFailover.ts";
import { isOverloadFailoverEnabled, overloadFailoverRefusal } from "./overloadFailover.ts";
import { wireErrorsUnqualified } from "./wireErrorEvidence.ts";
import { emptyOutputFailoverRefusal, isEmptyOutputFailoverEnabled } from "./emptyOutputFailover.ts";
import { attemptCountsAsPaid, resolvePaidDispatchCeiling } from "./paidDispatchCeiling.ts";

// These capabilities are process-local. Wire headers/body fields cannot grant
// replay permission or claim that an attempted provider operation did not run.
const nonDispatch = new WeakSet<Response>();
const terminal = new WeakSet<Response>();
const definiteRejection = new WeakSet<Response>();
// A target refused BEFORE dispatch because the API key is over its USD limit. No provider saw
// the request, so a sanitized body may move on to another target (see sanitizedSwitch below).
const keyLimitRefusal = new WeakSet<Response>();
// Set ONLY by chatCore on the response of an attempt its own stall deadline cut before any model
// output arrived (see combo/stallFailover.ts). It makes the attempt a candidate for the narrow
// stall-failover exception; it grants nothing on its own.
const stallReplayCandidates = new WeakSet<Response>();
const responseReplacements = new WeakMap<Response, Response>();
const stopReasons = new WeakMap<Response, string>();
export function markDefiniteRejection<T extends Response>(response: T): T {
  definiteRejection.add(response);
  return response;
}
export function isDefiniteRoutingRejection(response: Response): boolean {
  return definiteRejection.has(response);
}
export function markKeyLimitRefusal<T extends Response>(response: T): T {
  keyLimitRefusal.add(response);
  return response;
}
export function isKeyLimitRefusal(response: Response): boolean {
  return keyLimitRefusal.has(response);
}
export function markStallReplayCandidate<T extends Response>(response: T): T {
  stallReplayCandidates.add(response);
  return response;
}
export function isStallReplayCandidate(response: Response): boolean {
  return stallReplayCandidates.has(response);
}
// Set ONLY by chatCore on the error response of an upstream that refused the request with a
// classified overload BEFORE any output (combo/overloadFailover.ts). A candidate, not a grant.
const overloadRefusals = new WeakSet<Response>();
export function markOverloadRefusal<T extends Response>(response: T): T {
  overloadRefusals.add(response);
  return response;
}
export function isOverloadRefusal(response: Response): boolean {
  return overloadRefusals.has(response);
}
// Set ONLY by chatCore on the error result it returns instead of a complete upstream reply that
// carried no usable output (combo/emptyOutputFailover.ts). A candidate, not a grant.
const emptyOutputCandidates = new WeakSet<Response>();
export function markEmptyOutputCandidate<T extends Response>(response: T): T {
  emptyOutputCandidates.add(response);
  return response;
}
export function isEmptyOutputCandidate(response: Response): boolean {
  return emptyOutputCandidates.has(response);
}
export function markKnownNonDispatch<T extends Response>(response: T): T {
  nonDispatch.add(response);
  return response;
}
/**
 * True only for a response a local refusal marked before any provider dispatch
 * (markKnownNonDispatch). Wire status or body text never sets it.
 */
export function isKnownNonDispatch(response: Response): boolean {
  return nonDispatch.has(response);
}
export function markRoutingTerminal<T extends Response>(response: T): T {
  terminal.add(response);
  return response;
}
export function isRoutingTerminal(response: Response): boolean {
  return terminal.has(response);
}

/** Preserve trusted local capabilities when a lifecycle wrapper replaces a Response. */
export function inheritRoutingResponseState<T extends Response>(source: Response, target: T): T {
  copyRoutingResponseState(source, target);
  if (source !== target) responseReplacements.set(source, target);
  return target;
}
function copyRoutingResponseState<T extends Response>(source: Response, target: T): T {
  if (nonDispatch.has(source)) nonDispatch.add(target);
  if (definiteRejection.has(source)) definiteRejection.add(target);
  if (terminal.has(source)) terminal.add(target);
  if (keyLimitRefusal.has(source)) keyLimitRefusal.add(target);
  if (stallReplayCandidates.has(source)) stallReplayCandidates.add(target);
  if (overloadRefusals.has(source)) overloadRefusals.add(target);
  if (emptyOutputCandidates.has(source)) emptyOutputCandidates.add(target);
  const reason = stopReasons.get(source);
  if (reason) stopReasons.set(target, reason);
  return target;
}

export async function cancelRoutingResponse(response: Response, reason?: unknown): Promise<void> {
  const seen = new Set<Response>();
  while (responseReplacements.has(response) && !seen.has(response)) {
    seen.add(response);
    response = responseReplacements.get(response)!;
  }
  try {
    await response.body?.cancel(reason);
  } catch {
    /* cleanup cannot dispatch or replace outcome */
  }
}

export function routingFailure(code: string, status = 502): Response {
  const response = markRoutingTerminal(
    Response.json(
      {
        error: {
          code,
          type: "routing_error",
          message: "Routing stopped safely; inspect the correlated failure chain.",
        },
      },
      { status }
    )
  );
  stopReasons.set(response, code);
  return response;
}

// hardBound: the request depends on provider-held state (stored responses, containers,
// provider-run tools) that no body rewrite can carry to another provider. providerBound with
// hardBound false means only signature-class artifacts (signed thinking, encrypted reasoning)
// are present, which sanitizeForProviderSwitch strips.
//
// NONDISPATCH_SWITCH_V1 (2026-11-29) splits two facts hardBound mixes together:
// - stateBound: state that actually lives at a provider (previous_response_id, conversation,
//   container, or provider-run tool items such as web_search_call in the history). No target
//   other than that provider can continue it, dispatched or not.
// - a provider-run tool merely DECLARED in body.tools / body.tool_choice (Codex CLI declares
//   {type:"web_search"} on every request). Nothing exists at any provider until a target runs
//   it, so it keeps hardBound (post-dispatch replay stays forbidden: the tool may have run) but
//   not stateBound.
// signatureBound: signed thinking / encrypted reasoning is present (sanitizer-strippable).
export type ReplayInput = {
  providerBound: boolean;
  hasTools: boolean;
  hardBound: boolean;
  stateBound: boolean;
  signatureBound: boolean;
};
const HOSTED_TOOL_TYPE = /^(web_search|computer|code_interpreter|file_search|mcp)(?:_|$)/;
export function inspectReplayInput(body: Record<string, unknown>): ReplayInput {
  let stateBound = Boolean(body.previous_response_id || body.conversation || body.container);
  let hardBound = stateBound;
  let providerBound = stateBound;
  let signatureBound = false;
  let hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  const seen = new WeakSet<object>();
  const visit = (value: unknown, declaration: boolean): void => {
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, declaration));
      return;
    }
    const row = value as Record<string, unknown>;
    // Never parse tool-output prose as routing authority.
    if (row.signature || row.encrypted_content || row.type === "redacted_thinking") {
      providerBound = true;
      signatureBound = true;
    }
    if (
      row.role === "tool" ||
      row.role === "function" ||
      row.tool_calls ||
      row.function_call ||
      ["tool_use", "tool_result", "function_call", "function_call_output"].includes(
        String(row.type)
      )
    )
      hasTools = true;
    if (typeof row.type === "string" && HOSTED_TOOL_TYPE.test(row.type)) {
      providerBound = true;
      hardBound = true;
      if (!declaration) stateBound = true;
    }
    for (const [key, child] of Object.entries(row)) {
      if (["content", "input", "output", "result"].includes(key) && typeof child === "string")
        continue;
      visit(child, declaration || (row === body && (key === "tools" || key === "tool_choice")));
    }
  };
  visit(body, false);
  return { providerBound, hasTools, hardBound, stateBound, signatureBound };
}

// QUALITY_FAILOVER_V1 replay-safety. Deliberately STRICTER than inspectReplayInput (whose
// hasTools feeds the other guard decisions and is left untouched): the quality failover re-sends
// the request to another target, so ANY sign that a tool, function, MCP server, search, shell,
// computer-use, image-generation or code-execution capability is in play, in the request
// parameters or in the history, denies it. Wire-format coverage: OpenAI chat (tools, functions,
// tool_choice, tool_calls, role tool), Responses (tools of every type, *_call and *_call_output
// items), Anthropic (tools incl. server tools, mcp_servers, tool_use / server_tool_use /
// mcp_tool_use / *_tool_result blocks) and Gemini (tools, tool_config / toolConfig,
// functionCall / functionResponse parts).
export const REPLAY_UNSAFE_TOP_LEVEL_KEYS = [
  "tool_choice",
  "function_call",
  "mcp_servers",
  "tool_resources",
  "tool_config",
  "toolConfig",
  "web_search_options",
  "parallel_tool_calls",
];
const REPLAY_UNSAFE_ROW_KEYS = [
  "tool_calls",
  "function_call",
  "functionCall",
  "functionResponse",
  "function_response",
  "tool_call_id",
  "executableCode",
  "codeExecutionResult",
];
const REPLAY_UNSAFE_TYPE =
  /^(?:tool_use|tool_result|server_tool_use|mcp_tool_use|[a-z0-9_]+_tool_result|[a-z0-9_]+_call|[a-z0-9_]+_call_output)$/;
export function isQualityFailoverReplayUnsafe(body: Record<string, unknown>): boolean {
  for (const key of REPLAY_UNSAFE_TOP_LEVEL_KEYS) if (body[key] != null) return true;
  for (const key of ["tools", "functions"])
    if (Array.isArray(body[key]) && (body[key] as unknown[]).length > 0) return true;
  const seen = new WeakSet<object>();
  const visit = (value: unknown): boolean => {
    if (!value || typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) return value.some(visit);
    const row = value as Record<string, unknown>;
    if (row.role === "tool" || row.role === "function") return true;
    if (typeof row.type === "string" && REPLAY_UNSAFE_TYPE.test(row.type)) return true;
    for (const key of REPLAY_UNSAFE_ROW_KEYS) if (row[key] != null) return true;
    for (const [key, child] of Object.entries(row)) {
      if (["content", "input", "output", "result"].includes(key) && typeof child === "string")
        continue;
      if (visit(child)) return true;
    }
    return false;
  };
  return visit(body);
}

export type RoutingAttemptToken = { enter(): void; entered(): boolean; refused(): boolean };
export class RoutingAttemptRefused extends Error {
  constructor() {
    super("nested_transport_retry_blocked");
    this.name = "RoutingAttemptRefused";
  }
}
function makeToken(signal?: AbortSignal | null): RoutingAttemptToken {
  let dispatched = false;
  let refused = false;
  return {
    enter() {
      signal?.throwIfAborted();
      if (dispatched) {
        refused = true;
        throw new RoutingAttemptRefused();
      }
      dispatched = true;
    },
    entered: () => dispatched,
    refused: () => refused,
  };
}

async function boundedErrorCode(
  response: Response,
  status: number
): Promise<{
  code: string | null;
  uncertain: boolean;
  reason: string | null;
  credentialRejection: boolean;
  creditExhaustion: boolean;
  modelSupportRejection: boolean;
  payloadFieldRejection: boolean;
  /** A 413's own words, for the size it names (combo/learnedRequestSizeLimit.ts). */
  sizeRefusalText?: string;
} | null> {
  if (!response.headers.get("content-type")?.includes("application/json")) return null;
  const reader = response.clone().body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  // An error body is not a licence to stall the entire retry owner.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        for (;;) {
          const item = await reader.read();
          if (item.done) break;
          size += item.value.byteLength;
          if (size > 8192) return null;
          chunks.push(item.value);
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        const value = JSON.parse(new TextDecoder().decode(bytes));
        const detail = value?.error?.details;
        return {
          code: typeof value?.error?.code === "string" ? value.error.code : null,
          uncertain:
            detail?.execution_outcome === "uncertain" || detail?.execution_outcome === "unknown",
          reason: typeof detail?.reason === "string" ? detail.reason : null,
          credentialRejection: isCredentialRejectionText(value?.error?.message),
          creditExhaustion: isCreditExhaustionError(status, value),
          modelSupportRejection:
            status === 400 && isModelSupportRejectionText(value?.error?.message),
          payloadFieldRejection:
            status === 400 && isPayloadFieldRejectionText(value?.error?.message),
          ...(status === 413 &&
            typeof value?.error?.message === "string" && { sizeRefusalText: value.error.message }),
        };
      })(),
      new Promise<{
        code: null;
        uncertain: boolean;
        reason: string;
        credentialRejection: boolean;
        creditExhaustion: boolean;
        modelSupportRejection: boolean;
        payloadFieldRejection: boolean;
      }>((resolve) => {
        timer = setTimeout(
          () =>
            resolve({
              code: null,
              uncertain: true,
              reason: "error_body_deadline",
              credentialRejection: false,
              creditExhaustion: false,
              modelSupportRejection: false,
              payloadFieldRejection: false,
            }),
          100
        );
      }),
    ]);
  } catch {
    return {
      code: null,
      uncertain: true,
      reason: "error_body_unreadable",
      credentialRejection: false,
      creditExhaustion: false,
      modelSupportRejection: false,
      payloadFieldRejection: false,
    };
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
}

const DEFINITE_REJECTIONS = new Set([
  "context_length_exceeded",
  "model_not_found",
  "model_not_supported",
  "account_model_ineligible",
  "nvidia_model_catalog_negative",
  "capability_mismatch",
  "provider_circuit_open",
]);
const safeId = (value: unknown): string | null =>
  typeof value === "string" && /^[a-zA-Z0-9_.:/+@-]{1,200}$/.test(value) ? value : null;
const owners = new WeakMap<HandleSingleModel, ReturnType<typeof createRoutingAttemptGuard>>();
const originals = new WeakMap<HandleSingleModel, HandleSingleModel>();
const stageScopes = new WeakMap<HandleSingleModel, RoutingStageScope>();
function rawDispatch(dispatch: HandleSingleModel): HandleSingleModel {
  const seen = new Set<HandleSingleModel>();
  while (originals.has(dispatch) && !seen.has(dispatch)) {
    seen.add(dispatch);
    dispatch = originals.get(dispatch)!;
  }
  return dispatch;
}
export const routingGuardFor = (dispatch: HandleSingleModel) => owners.get(dispatch);
export function inheritRoutingGuard(wrapper: HandleSingleModel, original: HandleSingleModel) {
  const owner = owners.get(original);
  if (owner) owners.set(wrapper, owner);
  originals.set(wrapper, rawDispatch(original));
  const scope = stageScopes.get(original);
  if (scope) stageScopes.set(wrapper, scope);
  return wrapper;
}

type AttemptBudget = {
  startedAt: number;
  attempts: number;
  /** Stall failovers spent by this request (combo/stallFailover.ts), shared with every fork. */
  stallFailovers?: number;
  /** Overload failovers spent by this request (combo/overloadFailover.ts), shared likewise. */
  overloadFailovers?: number;
  /** Empty-output failovers spent by this request (combo/emptyOutputFailover.ts), likewise. */
  emptyOutputFailovers?: number;
  limit: number;
  /** ROUTING_PAID_DISPATCH_CEILING (combo/paidDispatchCeiling.ts): undefined = off. Shared likewise. */
  paidLimit?: number;
  paidAttempts?: number;
  /** Classification cache for the paid ceiling, one per request (created only when it is on). */
  paidCache?: Map<string, boolean>;
  deadlineMs?: number;
  signal?: AbortSignal | null;
};
type GuardHooks = {
  beforeAttempt?: () => Response | null;
  onAttempt?: () => void;
  onStop?: (response: Response, reason: string) => void;
};

/** One request-local owner shared by target, set, cooldown and final-local paths. */
export function createRoutingAttemptGuard(options: {
  body: Record<string, unknown>;
  signal?: AbortSignal | null;
  limit: number;
  deadlineMs?: number;
  requestId?: string | null;
  emit?: (event: Record<string, unknown>) => void;
  /** Internal only: nested stages share physical-attempt accounting, not response state. */
  sharedBudget?: AttemptBudget;
  hooks?: GuardHooks;
  /**
   * The caller sanitizes the body (sanitizeForProviderSwitch) before every dispatch that
   * follows a key-limit refusal. Only then may a signature-bound history advance, and only
   * past a refusal made before dispatch. Hard provider binding and every other failure keep
   * the existing stop.
   */
  sanitizedSwitch?: boolean;
}) {
  const budget = options.sharedBudget ?? {
    startedAt: Date.now(),
    attempts: 0,
    limit: options.limit,
    // Read once per request, never per attempt; undefined (flag off) keeps wrap unchanged.
    ...(() => {
      const paidLimit = resolvePaidDispatchCeiling();
      return paidLimit ? { paidLimit, paidCache: new Map<string, boolean>() } : {};
    })(),
    deadlineMs: options.deadlineMs,
    signal: options.signal,
  };
  const input = inspectReplayInput(options.body);
  let sanitizedSwitch = options.sanitizedSwitch === true;
  const rejected = new Set<string>();
  let attempts = 0;
  let stopped: Response | null = null;
  let inFlight = false;
  // OVERLOAD_FAILOVER: a refusal of the current attempt, emitted only when the attempt stops.
  let pendingOverloadRefusal: { reason: string; status: number } | null = null;
  let compositeOpen = false;
  let eventCount = 0;
  const retryNotBefore = new Map<string, number>();
  let priorFailure: Response | null = null;
  // QUALITY_FAILOVER_V1: the [model, connection] whose 200 this guard last committed, the single
  // quality failover this request may spend, and the rejection that spent it.
  let committedModel: string | null = null;
  let qualityFailoverUsed = false;
  // A reasoning-only / empty reply is a property of the MODEL, not of one connection, so a
  // quality failover rejects the model on every connection for the rest of the request.
  const rejectedModels = new Set<string>();
  let withheldQuality: QualityRejection | null = null;
  // Stall failover (combo/stallFailover.ts): replays spent on this request. Fixed at creation so a
  // mid-request env change cannot widen the exception.
  const stallFailoverEnabled = isStallFailoverEnabled();
  // Fixed at creation like the stall flag; see stallFailover.ts.
  const clientToolDeadlineEnabled = isStallDeadlineClientToolsEnabled();
  // Overload failover (combo/overloadFailover.ts), fixed at creation like the stall flag.
  const overloadFailoverEnabled = isOverloadFailoverEnabled();
  // Empty-output failover (combo/emptyOutputFailover.ts), fixed at creation like the stall flag.
  const emptyOutputFailoverEnabled = isEmptyOutputFailoverEnabled();
  const providerExecutedTools =
    (stallFailoverEnabled || overloadFailoverEnabled || emptyOutputFailoverEnabled) &&
    hasProviderExecutedTools(options.body);
  const emptyOutputFailoverAllowed = (
    result: Response,
    transport: RoutingTransportAttempt,
    targetSignal: AbortSignal | null | undefined
  ): boolean => {
    if (!emptyOutputFailoverEnabled || !emptyOutputCandidates.has(result)) return false;
    const outcome = getRoutingTransportOutcome(transport);
    const refusal = emptyOutputFailoverRefusal({
      enabled: emptyOutputFailoverEnabled,
      emptyMarked: true,
      hasTools: input.hasTools,
      transportStopped: outcome.uncertain || outcome.cancelled || outcome.blocked,
      responseCommitted: stopped !== null,
      providerExecutedTools,
      hardBound: input.hardBound,
      providerBound: input.providerBound,
      sanitizedSwitch,
      failoversUsed: budget.emptyOutputFailovers ?? 0,
      callerAborted:
        options.signal?.aborted === true ||
        budget.signal?.aborted === true ||
        targetSignal?.aborted === true,
    });
    if (refusal) {
      emit({ event: "empty_output_failover_refused", reason: refusal });
      return false;
    }
    return true;
  };
  const overloadFailoverAllowed = (
    result: Response,
    transport: RoutingTransportAttempt,
    wireUnqualified: boolean,
    targetSignal: AbortSignal | null | undefined
  ): boolean => {
    if (!overloadFailoverEnabled || !overloadRefusals.has(result)) return false;
    const outcome = getRoutingTransportOutcome(transport);
    const refusal = overloadFailoverRefusal({
      enabled: overloadFailoverEnabled,
      overloadMarked: true,
      transportStopped: outcome.uncertain || outcome.cancelled || outcome.blocked,
      responseCommitted: stopped !== null,
      providerExecutedTools,
      hardBound: input.hardBound,
      providerBound: input.providerBound,
      sanitizedSwitch,
      // Same rule the guard applies to a wire error below: when the target's connection data
      // says its wire codes are not evidence of non-generation (wireErrorEvidence
      // "unqualified", R6 F8), only a local marker qualifies. The caller computes it.
      wireErrorsUnqualified: wireUnqualified,
      failoversUsed: budget.overloadFailovers ?? 0,
      callerAborted:
        options.signal?.aborted === true ||
        budget.signal?.aborted === true ||
        targetSignal?.aborted === true,
    });
    if (refusal) {
      // Reported only if this attempt then STOPS the request (see stop()): when the old rules
      // still let the combo move on (e.g. a request without tools), nothing was refused.
      pendingOverloadRefusal = { reason: refusal, status: result.status };
      return false;
    }
    return true;
  };

  /**
   * The narrow exception: may this failed attempt advance to the next target? `transportStopped`
   * is the transport error the attempt ended with, when it ended with one.
   */
  const stallFailoverAllowed = (
    result: Response,
    transport: RoutingTransportAttempt,
    transportStopped: unknown,
    targetSignal: AbortSignal | null | undefined
  ): boolean => {
    if (!stallFailoverEnabled || !stallReplayCandidates.has(result)) return false;
    const outcome = getRoutingTransportOutcome(transport);
    const transportClean = transportStopped
      ? transportStopped instanceof RoutingTransportSafetyError &&
        outcome.stallAborted === true &&
        !outcome.cancelled &&
        !outcome.blocked
      : !outcome.cancelled &&
        !outcome.blocked &&
        (!outcome.uncertain || outcome.stallAborted === true);
    const refusal = stallFailoverRefusal({
      enabled: stallFailoverEnabled,
      stallMarked: true,
      transportClean,
      responseCommitted: stopped !== null,
      providerExecutedTools,
      hardBound: input.hardBound,
      providerBound: input.providerBound,
      sanitizedSwitch,
      failoversUsed: budget.stallFailovers ?? 0,
      callerAborted:
        options.signal?.aborted === true ||
        budget.signal?.aborted === true ||
        targetSignal?.aborted === true,
    });
    if (refusal) {
      emit({ event: "stall_failover_refused", reason: refusal });
      return false;
    }
    return true;
  };
  const emit = (event: Record<string, unknown>) => {
    if (eventCount++ >= 256) return;
    const clean: Record<string, unknown> = { requestId: safeId(options.requestId) };
    for (const key of [
      "event",
      "reason",
      "provider",
      "model",
      "connectionId",
      "code",
      "execution",
      "stageId",
    ]) {
      if (key in event) clean[key] = safeId(event[key]);
    }
    for (const key of ["attempt", "attempts", "status", "durationMs"]) {
      if (typeof event[key] === "number" && Number.isFinite(event[key]))
        clean[key] = Math.max(0, event[key] as number);
    }
    try {
      options.emit?.(clean);
    } catch {
      /* diagnostics cannot change routing */
    }
  };
  const stop = (response: Response, reason: string) => {
    if (stopped) return stopped;
    if (pendingOverloadRefusal) {
      emit({ event: "overload_failover_refused", ...pendingOverloadRefusal });
      pendingOverloadRefusal = null;
    }
    stopped = markRoutingTerminal(response);
    if (!stopReasons.has(stopped)) stopReasons.set(stopped, reason);
    emit({ event: "stop", reason, attempts });
    options.hooks?.onStop?.(stopped, reason);
    return stopped;
  };
  const guard = {
    terminal: () => stopped,
    attempts: () => budget.attempts,
    deadline: () => budget.deadlineMs,
    signal: () => options.signal ?? budget.signal,
    finish: (response: Response, reason = "composite_complete") => stop(response, reason),
    beginComposite() {
      if (stopped || inFlight || compositeOpen)
        return stopped ?? stop(routingFailure("composite_reentry_blocked"), "concurrent_replay");
      compositeOpen = true;
      return null;
    },
    releaseCompositeWithoutWork() {
      if (!stopped) compositeOpen = false;
    },
    fork(
      body: Record<string, unknown>,
      limit: number,
      hooks: GuardHooks = {},
      signal?: AbortSignal
    ) {
      return createRoutingAttemptGuard({
        ...options,
        body,
        limit,
        sharedBudget: budget,
        // composeAbortSignals, not AbortSignal.any (gateway-heap, 2026-12-12). No dispose: a forked
        // guard has no end-of-life hook, and its signal governs response bodies that outlive it.
        signal: signal
          ? composeAbortSignals([options.signal, budget.signal, signal]).signal
          : options.signal,
        hooks: {
          beforeAttempt: () => options.hooks?.beforeAttempt?.() ?? hooks.beforeAttempt?.() ?? null,
          onAttempt: () => {
            options.hooks?.onAttempt?.();
            hooks.onAttempt?.();
          },
          onStop: (response, reason) => {
            options.hooks?.onStop?.(response, reason);
            hooks.onStop?.(response, reason);
          },
        },
      });
    },
    /**
     * QUALITY_FAILOVER_V1. The combo calls this when validateResponseQuality rejected the HTTP 200
     * this guard just committed. The response has not reached the client (the combo owns it and
     * the client asked for a non-streaming reply), so for a replay-safe request ONE follow-up
     * dispatch is allowed:
     *   - {failover: true}: the committed response is withheld and cancelled, its
     *     model is rejected on every connection for the rest of the request, and dispatch is reopened
     *     for the next target. Budget, deadline and abort checks in wrap() still apply to it.
     *   - {failover: false, denial, response}: failover is not admitted; `response` is the
     *     terminal 502 response_contract_failed (the exact behaviour before this change) and
     *     `denial` names why, for the caller's log line.
     * Eligible only when ALL hold: top-level guard (no parent stage), the rejected response is the
     * one this guard committed, no quality failover was spent yet, the request carries no tools /
     * tool history / legacy function params and no provider-bound state, no streaming was
     * requested, and the verdict is a content-shape code (empty visible content, reasoning-only
     * exhaustion). Every other verdict keeps the 502.
     */
    rejectCommittedForQuality(
      response: Response,
      quality: QualityRejection & { stream?: boolean; provider?: string; model?: string }
    ): { failover: true } | { failover: false; denial: string; response: Response } {
      const code =
        quality.code && CONTENT_SHAPE_QUALITY_CODES.has(quality.code) ? quality.code : null;
      const body = options.body as Record<string, unknown>;
      const streamed = Boolean(quality.stream) || Boolean(body.stream);
      const committed =
        stopped !== null && stopped.ok && stopReasons.get(stopped) === "response_committed";
      const denial = !committed
        ? "not_committed_here"
        : options.sharedBudget || options.hooks
          ? "nested_guard"
          : qualityFailoverUsed
            ? "already_used"
            : isQualityFailoverReplayUnsafe(body)
              ? "tools"
              : input.providerBound
                ? "provider_bound"
                : streamed
                  ? "stream"
                  : !code
                    ? "reason_not_content_shape"
                    : null;
      const event = {
        provider: quality.provider,
        model: quality.model,
        reason: code ?? "quality_other",
        attempts,
      };
      emit({ event: "quality_rejected", ...event });
      if (denial) {
        emit({ event: "quality_failover_denied", ...event, code: denial });
        // Cancel what we hold; the caller already released its own clone.
        void cancelRoutingResponse(response);
        return { failover: false, denial, response: routingFailure("response_contract_failed") };
      }
      const withheld = stopped!;
      rejectedModels.add(committedModel!);
      qualityFailoverUsed = true;
      withheldQuality = { code: code!, reason: quality.reason, diagnostics: quality.diagnostics };
      priorFailure = null;
      stopped = null;
      void cancelRoutingResponse(withheld);
      if (response !== withheld) void cancelRoutingResponse(response);
      emit({ event: "quality_failover", ...event });
      return { failover: true };
    },
    /**
     * After a spent quality failover, the request ended without another accepted response.
     * Returns the terminal 502 response_contract_failed (the pre-existing outcome of the
     * rejection) and stops the guard on it; null when no failover was spent or the guard is
     * already stopped (a later target committed or hit a terminal outcome of its own).
     *
     * Outcome of the follow-up dispatch after a spent failover (decided, do not change silently):
     *   2xx accepted by the validator ........ 200 to the client (guard stopped on it)
     *   2xx rejected again (any verdict) ..... 502 response_contract_failed, no third dispatch
     *   429 / 5xx / 408 / no further target . 502 response_contract_failed (this method)
     *   400 / 401 / 403 / 404 / 422 / 499 .... terminal (request_rejected / no_safe_fallback),
     *                                          passed through exactly as for a first-target refusal
     *   thrown error ......................... execution_uncertain 502
     *   client abort ......................... 499 request_cancelled
     *   attempt budget / deadline ............ 503 routing_attempt_limit / 504 routing_deadline
     */
    qualityFailoverExhausted(): Response | null {
      if (!withheldQuality || stopped) return null;
      // The later target's failure body is never returned; release it.
      if (priorFailure) void cancelRoutingResponse(priorFailure);
      priorFailure = null;
      emit({ event: "quality_failover_exhausted", reason: withheldQuality.code, attempts });
      return stop(routingFailure("response_contract_failed"), "quality_failover_exhausted");
    },
    /** The combo has an explicit per-terminal session and will sanitize the body before any
     * dispatch that follows a key-limit refusal. Called by the combo, never by wire input. */
    enableSanitizedSwitch() {
      sanitizedSwitch = true;
    },
    restrictTimeout(ms: number) {
      if (Number.isFinite(ms) && ms > 0)
        budget.deadlineMs = Math.min(budget.deadlineMs ?? Infinity, budget.startedAt + ms);
    },
    event: emit,
    auxiliary(dispatch: HandleSingleModel): HandleSingleModel {
      return async (body, model, target) => {
        options.signal?.throwIfAborted();
        if (!stopped?.ok || budget.attempts >= budget.limit)
          return routingFailure("auxiliary_attempt_not_admitted");
        const child = guard.fork(body, 1);
        return child.wrap(dispatch)(body, model, target);
      };
    },
    wrap(dispatch: HandleSingleModel): HandleSingleModel {
      if (owners.get(dispatch) === guard) return dispatch;
      const wrapped: HandleSingleModel = async (body, model, target) => {
        // Flag on only: classify this attempt before any synchronous state check below, so the
        // check-and-set sequence after it stays atomic. Flag off: no await, nothing runs.
        const paidAttempt = budget.paidLimit
          ? await attemptCountsAsPaid(
              target as { provider?: string; connectionId?: string } | undefined,
              budget.paidCache!
            )
          : false;
        options.signal?.throwIfAborted();
        budget.signal?.throwIfAborted();
        target?.modelAbortSignal?.throwIfAborted();
        if (stopped) return stopped.ok ? routingFailure("response_already_committed") : stopped;
        if (compositeOpen)
          return stop(routingFailure("composite_replay_blocked"), "concurrent_replay");
        const refusal = options.hooks?.beforeAttempt?.();
        if (refusal) return stop(refusal, "parent_stage_stopped");
        if (budget.deadlineMs && Date.now() >= budget.deadlineMs)
          return stop(routingFailure("routing_deadline", 504), "deadline");
        if (attempts >= options.limit || budget.attempts >= budget.limit)
          return stop(routingFailure("routing_attempt_limit", 503), "attempt_limit");
        if (inFlight) return stop(routingFailure("concurrent_replay_blocked"), "concurrent_replay");
        // ROUTING_PAID_DISPATCH_CEILING reached: refuse THIS paid attempt only. Nothing was sent
        // and no attempt is consumed; the guard stays open so a free target can still run.
        if (paidAttempt && (budget.paidAttempts ?? 0) >= (budget.paidLimit ?? Infinity)) {
          emit({ event: "skip", reason: "paid_dispatch_ceiling", model: safeId(model) });
          return markKnownNonDispatch(
            Response.json(
              {
                error: {
                  code: "paid_dispatch_ceiling",
                  type: "rate_limit_error",
                  message:
                    "The per-request ceiling on paid dispatches is reached; a free target may still be selected.",
                },
              },
              { status: 429 }
            )
          );
        }
        const typed = target as { provider?: string; connectionId?: string } | undefined;
        const key = JSON.stringify([model, typed?.connectionId ?? null]);
        if ((retryNotBefore.get(key) ?? 0) > Date.now()) {
          // Do not start a new timer/second retry loop. Existing orchestration
          // may wait; otherwise skip only this paced target and keep alternatives.
          const response = markKnownNonDispatch(
            Response.json(
              {
                error: {
                  code: "target_retry_after_pending",
                  type: "rate_limit_error",
                  message: "This target remains paced; another eligible target may be selected.",
                },
              },
              { status: 429 }
            )
          );
          response.headers.set(
            "Retry-After",
            String(Math.ceil(((retryNotBefore.get(key) ?? 0) - Date.now()) / 1000))
          );
          emit({ event: "skip", reason: "target_retry_after_pending", model: safeId(model) });
          return response;
        }

        if (rejected.has(key) || rejectedModels.has(model))
          return markKnownNonDispatch(
            Response.json(
              {
                error: {
                  code: "account_model_ineligible",
                  type: "invalid_request_error",
                  message: "This target was already rejected during this request.",
                },
              },
              { status: 400 }
            )
          );
        if (priorFailure) void cancelRoutingResponse(priorFailure);
        priorFailure = null;
        const token = makeToken(target?.modelAbortSignal ?? options.signal);
        attempts++;
        budget.attempts++;
        if (paidAttempt) budget.paidAttempts = (budget.paidAttempts ?? 0) + 1;
        options.hooks?.onAttempt?.();
        inFlight = true;
        const start = Date.now();
        emit({
          event: "attempt",
          attempt: attempts,
          provider: safeId(typed?.provider),
          model: safeId(model),
          connectionId: safeId(typed?.connectionId),
        });
        let received: Response | null = null;
        // Reserve time for ONE normally selected alternative only on centrally
        // deadline-qualified, text-only structured inference. No wire opt-in.
        const nativeDeadlineAt = getNativeDeadlineAt();
        // ROUTING_STALL_DEADLINE_CLIENT_TOOLS: a request whose only tools are plain client
        // function tools is classified on its body without them; every other tool shape, tool
        // history and the flag-off case keep the original refusal.
        const reservationBody = input.hasTools
          ? clientToolDeadlineEnabled
            ? withoutPlainClientFunctionTools(body)
            : null
          : body;
        const fallbackDeadlineAt =
          stallFailoverEnabled &&
          (budget.stallFailovers ?? 0) === 0 &&
          !input.hardBound &&
          !input.providerBound &&
          !providerExecutedTools &&
          reservationBody &&
          buildDeadlineRequestClass(reservationBody) &&
          nativeDeadlineAt &&
          budget.deadlineMs
            ? Math.min(nativeDeadlineAt, budget.deadlineMs)
            : undefined;
        // DEADLINE_AWARE_FIRST_EVENT_V1 (2026-11-29): the same reservation for a STREAMING
        // attempt on a deadline-aware route (nativeDeadlineAt is set only there, by the combo's
        // target runner), but only when the stall failover would be permitted for this request:
        // the static half of stallFailoverRefusal. A cut that could not fail over would only end
        // the request earlier. chatCore applies it only when the upstream call streams, to the
        // headers phase and, capped below readiness, the first-event phase. Whether the stalled
        // attempt may advance is still decided by stallFailoverAllowed after it returns
        // (trusted stall mark, clean transport, nothing committed, caller present).
        const streamFallbackDeadlineAt =
          stallFailoverEnabled &&
          (budget.stallFailovers ?? 0) === 0 &&
          nativeDeadlineAt &&
          budget.deadlineMs &&
          stallFailoverRefusal({
            enabled: true,
            stallMarked: true,
            transportClean: true,
            responseCommitted: false,
            providerExecutedTools,
            hardBound: input.hardBound,
            providerBound: input.providerBound,
            sanitizedSwitch,
            failoversUsed: budget.stallFailovers ?? 0,
            callerAborted: false,
          }) === null
            ? Math.min(nativeDeadlineAt, budget.deadlineMs)
            : undefined;
        const transport = createRoutingTransportAttempt({
          signal: target?.modelAbortSignal ?? options.signal,
          fallbackDeadlineAt,
          streamFallbackDeadlineAt,
        });
        const transportForCatch = transport;
        try {
          const result = await runWithRoutingTransportAttempt(transport, async () => {
            received = await dispatch(body, model, {
              ...target,
              routingAttemptToken: token,
              failoverBeforeRetry: true,
            } as SingleModelTarget);
            return received;
          });
          const priorStop = guard.terminal();
          if (priorStop) {
            if (result !== priorStop) void cancelRoutingResponse(result);
            return priorStop.ok ? routingFailure("response_already_committed") : priorStop;
          }
          options.signal?.throwIfAborted();
          budget.signal?.throwIfAborted();
          target?.modelAbortSignal?.throwIfAborted();
          if (token.refused())
            return stop(
              routingFailure("nested_transport_retry_blocked"),
              "nested_transport_retry_blocked"
            );
          const error = result.ok ? null : await boundedErrorCode(result, result.status);
          assertRoutingTransportOutcome(transport);
          const code = error?.code ?? null;
          emit({
            event: "outcome",
            attempt: attempts,
            provider: safeId(typed?.provider),
            model: safeId(model),
            status: result.status,
            code: safeId(code),
            reason: safeId(error?.reason),
            durationMs: Date.now() - start,
            execution: nonDispatch.has(result)
              ? "not_dispatched"
              : error?.uncertain
                ? "uncertain"
                : "response_observed",
          });
          // LEARNED_REQUEST_SIZE_LIMIT_V1: before every stop below, so a request that may not move
          // on (a signed history) still teaches the next one.
          const sizeTarget = { modelStr: model, connectionId: typed?.connectionId };
          if (result.ok) forgetSizeRefusalIfServed(sizeTarget, body);
          else if (result.status === 413 && !nonDispatch.has(result))
            recordSizeRefusal(sizeTarget, body, error?.sizeRefusalText, { client: options.body });
          if (isRoutingTerminal(result)) return stop(result, "terminal_outcome");
          if (result.ok) {
            committedModel = model;
            return stop(result, "response_committed");
          }
          if (error?.uncertain) {
            if (["error_body_deadline", "error_body_unreadable"].includes(error.reason ?? "")) {
              void cancelRoutingResponse(result);
              return stop(routingFailure(error.reason!), "execution_uncertain");
            }
            return stop(result, "execution_uncertain");
          }
          // Cost/scope admission is a request policy refusal, never evidence that
          // a different target may execute. Keep this separate from eligibility.
          if (LOCAL_COST_ERROR_CODES.has(code ?? "")) return stop(result, "local_cost_admission");
          // STALL_FAILOVER: our own stall abort before any model output (combo/stallFailover.ts).
          // Placed before the provider-bound, wire-evidence and tool stops it is the exception to.
          if (stallFailoverAllowed(result, transport, null, target?.modelAbortSignal)) {
            budget.stallFailovers = (budget.stallFailovers ?? 0) + 1;
            rejectedModels.add(model);
            emit({ event: "stall_failover", model: safeId(model), status: result.status });
            priorFailure = result;
            return result;
          }
          // OVERLOAD_FAILOVER: a classified overload refusal before any output is admission
          // control, like a 429 (combo/overloadFailover.ts). Placed before the provider-bound and
          // tool stops it is the exception to; the NVIDIA rule is applied inside, as for a 429.
          if (
            overloadFailoverEnabled &&
            overloadRefusals.has(result) &&
            overloadFailoverAllowed(
              result,
              transport,
              !nonDispatch.has(result) &&
                !definiteRejection.has(result) &&
                (await wireErrorsUnqualified(typed?.connectionId, typed?.provider, model)),
              target?.modelAbortSignal
            )
          ) {
            budget.overloadFailovers = (budget.overloadFailovers ?? 0) + 1;
            // The overloaded model is not re-picked on any connection for this request.
            rejectedModels.add(model);
            const hint = result.headers.get("retry-after");
            if (hint) {
              const seconds = Number(hint);
              const at =
                Number.isFinite(seconds) && seconds >= 0
                  ? Date.now() + seconds * 1000
                  : Date.parse(hint);
              if (Number.isFinite(at) && at > Date.now()) retryNotBefore.set(key, at);
            }
            emit({ event: "overload_failover", model: safeId(model), status: result.status });
            priorFailure = result;
            return result;
          }
          // EMPTY_OUTPUT_FAILOVER (combo/emptyOutputFailover.ts): a complete upstream reply with no
          // usable output, held by chatCore before anything reached the client. Placed before the
          // provider-bound and tool stops it is the exception to.
          if (emptyOutputFailoverAllowed(result, transport, target?.modelAbortSignal)) {
            budget.emptyOutputFailovers = (budget.emptyOutputFailovers ?? 0) + 1;
            rejectedModels.add(model);
            emit({ event: "empty_output_failover", model: safeId(model), status: result.status });
            priorFailure = result;
            return result;
          }
          // DECLARED_TOOL_ADMISSION_V1 (2026-11-29): this stop is for real provider-held state or a
          // signed history. A provider-run tool that is only DECLARED (Codex declares web_search on
          // every request) falls through to the ordinary tool-request rules below: a 429 or a
          // credit refusal (admission, nothing ran) may advance; 5xx, uncertain and other
          // post-dispatch failures still stop with tool_replay_unqualified. Live: fresh Codex turns
          // stopped here on a Gemini quota 429 after the NONDISPATCH fix moved them off target 1.
          if (input.stateBound || input.signatureBound) {
            // NONDISPATCH_SWITCH_V1: a refusal made locally BEFORE any dispatch (request
            // compatibility, key limit, ...) sent nothing upstream, so moving on is the same as
            // the ranking having picked the next target first. Still stopped: provider-held
            // state (stateBound), and a signed history unless the combo strips it before the
            // next dispatch (sanitizedSwitch). Was: key-limit refusals only (KEY_LIMIT_SWITCH_V1).
            const nonDispatchAdvance =
              nonDispatch.has(result) &&
              !input.stateBound &&
              (!input.signatureBound || sanitizedSwitch);
            if (!nonDispatchAdvance) return stop(result, "provider_continuation_unqualified");
            rejected.add(key);
            priorFailure = result;
            return result;
          }
          // A wire error code is not positive evidence of non-generation for a target whose
          // connection data says so (wireErrorEvidence "unqualified", R6 F8: data, never the
          // provider name). The native handler marks a qualified rejection locally.
          if (
            ([401, 403, 404, 408, 429].includes(result.status) || result.status >= 500) &&
            !nonDispatch.has(result) &&
            !definiteRejection.has(result) &&
            (await wireErrorsUnqualified(typed?.connectionId, typed?.provider, model))
          )
            return stop(result, "no_safe_fallback");
          if (
            nonDispatch.has(result) ||
            definiteRejection.has(result) ||
            (!input.hasTools &&
              result.status >= 400 &&
              result.status < 500 &&
              DEFINITE_REJECTIONS.has(code ?? ""))
          ) {
            rejected.add(key);
            priorFailure = result;
            return result;
          }
          // A 400 whose upstream text says the target's own authorization header is
          // malformed, or that its client version cannot support the model, is
          // about this target, not the request: it was refused at the
          // auth layer before any processing, so another target is safe for plain and tool
          // requests alike. Provider-bound state never reaches here (stopped above), and
          // every other 400 and 401/403/422/499 keep the stop below.
          // PAYLOAD_FIELD_REJECTION_V1 (combo/payloadFieldRejection.ts): the same holds for a
          // 400 that refuses a FIELD NAME in the payload translated for this target (e.g. Gemini
          // "Invalid JSON payload received. Unknown name ... Cannot find field."): refused while
          // parsing, before generation or any tool run; another target gets its own translation.
          if (
            result.status === 400 &&
            (error?.credentialRejection ||
              error?.modelSupportRejection ||
              error?.payloadFieldRejection)
          ) {
            rejected.add(key);
            priorFailure = result;
            return result;
          }
          // CREDIT_EXHAUSTION_ADVANCE_V1: an upstream that says the account is out of credit
          // (400 with credit text, or chatCore's canonical 402 payment_required envelope or
          // credit text on a 402) refused at admission before any generation or tool run,
          // exactly like the 429 case below, so another target is safe for plain and tool
          // requests. Provider-bound state never reaches here (stopped above); 401/403/422/499,
          // other 400s, other 402 codes and 5xx are untouched.
          if ((result.status === 400 || result.status === 402) && error?.creditExhaustion) {
            rejected.add(key);
            priorFailure = result;
            return result;
          }
          // PAYLOAD_TOO_LARGE_ADVANCE_V1: a 413 is the upstream refusing the request entity before
          // any generation (live: Groq "Request too large ... tokens per minute (TPM): Limit 8000",
          // five Codex tool requests stopped 2026-12-01 11:49Z), so nothing ran and another target
          // is safe for plain and tool requests. The model is not re-picked for this request: the
          // same body would be refused again. Provider-bound state never reaches here.
          if (result.status === 413) {
            rejectedModels.add(model);
            rejected.add(key);
            emit({ event: "payload_too_large_advance", model: safeId(model), status: 413 });
            priorFailure = result;
            return result;
          }
          if ([400, 401, 403, 422, 499].includes(result.status))
            return stop(result, "request_rejected");
          // A rejection status is affirmative nonexecution for ordinary text;
          // network errors and 5xx do not prove a tool operation did not execute.
          // TOOL_RATE_LIMIT_FAILOVER_V1: a 429 is the provider declining admission
          // before any generation, so no tool operation can have run and another
          // target may be tried. Every other status here (408, 5xx) can follow
          // partial execution and still stops a tool request.
          if (input.hasTools && result.status !== 429)
            return stop(result, "tool_replay_unqualified");
          if ([408, 429, 500, 502, 503, 504].includes(result.status)) {
            const hint = result.headers.get("retry-after");
            if (hint) {
              const seconds = Number(hint);
              const at =
                Number.isFinite(seconds) && seconds >= 0
                  ? Date.now() + seconds * 1000
                  : Date.parse(hint);
              if (Number.isFinite(at) && at > Date.now()) retryNotBefore.set(key, at);
            }
            priorFailure = result;
            return result;
          }
          return stop(result, "no_safe_fallback");
        } catch (error) {
          // STALL_FAILOVER: the transport stopped on our own stall abort and nothing else, and
          // chatCore returned its marked stall response. Every other thrown outcome is unchanged.
          if (
            received &&
            !(
              options.signal?.aborted ||
              budget.signal?.aborted ||
              target?.modelAbortSignal?.aborted ||
              (error as Error)?.name === "AbortError"
            ) &&
            stallFailoverAllowed(received, transportForCatch, error, target?.modelAbortSignal)
          ) {
            budget.stallFailovers = (budget.stallFailovers ?? 0) + 1;
            rejectedModels.add(model);
            // Same outcome record as the normal path, so both attempts show in the chain. The
            // fetch was aborted by our own stall deadline: execution outcome is uncertain.
            emit({
              event: "outcome",
              attempt: attempts,
              provider: safeId(typed?.provider),
              model: safeId(model),
              status: (received as Response).status,
              code: "upstream_stalled",
              reason: null,
              durationMs: Date.now() - start,
              execution: "uncertain",
            });
            emit({
              event: "stall_failover",
              model: safeId(model),
              status: (received as Response).status,
            });
            priorFailure = received;
            return received;
          }
          if (received) void cancelRoutingResponse(received);
          if (
            options.signal?.aborted ||
            budget.signal?.aborted ||
            target?.modelAbortSignal?.aborted ||
            (error as Error)?.name === "AbortError"
          ) {
            stop(routingFailure("request_cancelled", 499), "cancelled");
            throw error;
          }
          return stop(routingFailure("execution_uncertain"), "execution_uncertain");
        } finally {
          inFlight = false;
          pendingOverloadRefusal = null;
        }
      };
      owners.set(wrapped, guard);
      originals.set(wrapped, rawDispatch(dispatch));
      return wrapped;
    },
  };
  return guard;
}

const STAGE_CALL = Symbol("trusted-routing-stage-call");
type StageLease = {
  id: string;
  binding: string;
  guard: ReturnType<typeof createRoutingAttemptGuard>;
  run: HandleSingleModel;
  branchUsed: boolean;
  optional: boolean;
  started: boolean;
  uncertain: boolean;
  controller: AbortController;
};
type StagePermit = Readonly<{
  scope: RoutingStageScope;
  lease: StageLease;
  body: Record<string, unknown>;
  model: string;
}>;
const stagePermits = new WeakSet<object>();
const fatalStageReasons = new Set([
  "cancelled",
  "request_cancelled",
  "execution_uncertain",
  "terminal_outcome",
  "parent_stage_stopped",
  "deadline",
  "routing_deadline",
  "attempt_limit",
  "routing_attempt_limit",
  "target_timeout_execution_uncertain",
  "error_body_deadline",
  "error_body_unreadable",
  "tool_replay_unqualified",
  "provider_continuation_unqualified",
  "concurrent_replay",
  "nested_transport_retry_blocked",
  "stage_reentry_blocked",
  "stage_body_execution_uncertain",
  "stage_execution_uncertain",
  "stage_identity_missing",
  "stage_input_changed",
  "stage_identity_invalid",
  "stage_scope_finished",
]);

/** A configured composite is one parent branch, with separately named leaf attempts. */
export class RoutingStageScope {
  readonly dispatch: HandleSingleModel;
  private readonly raw: HandleSingleModel;
  private readonly leases = new Map<string, StageLease>();
  private failure: Response | null = null;
  private started = false;
  private finished = false;
  private readonly controller = new AbortController();
  constructor(
    readonly owner: ReturnType<typeof createRoutingAttemptGuard>,
    dispatch: HandleSingleModel
  ) {
    this.raw = rawDispatch(dispatch);
    this.failure = owner.beginComposite();
    this.dispatch = async (body, model, target) => {
      const permit = this.permit(target, body, model);
      if (!permit) return this.fail("stage_identity_missing");
      // No dispose (here and in call()/branch()): the composite governs the attempt's response body,
      // which outlives these calls; it dies with its source signals.
      return permit.lease.run(body, model, {
        ...target,
        modelAbortSignal: composeAbortSignals([
          this.owner.signal(),
          target?.modelAbortSignal,
          this.controller.signal,
          permit.lease.controller.signal,
        ]).signal,
      } as SingleModelTarget);
    };
    owners.set(this.dispatch, owner);
    originals.set(this.dispatch, this.raw);
    stageScopes.set(this.dispatch, this);
  }
  stopped(): Response | null {
    if (!this.failure) return null;
    try {
      return copyRoutingResponseState(this.failure, this.failure.clone());
    } catch {
      return routingFailure("stage_execution_uncertain");
    }
  }
  fail(code: string, status = 502): Response {
    if (!this.failure) {
      this.failure = routingFailure(code, status);
      this.controller.abort(new DOMException("Stage scope stopped", "AbortError"));
    }
    return this.stopped()!;
  }
  private permit(
    target: SingleModelTarget | undefined,
    body: Record<string, unknown>,
    model: string
  ): StagePermit | null {
    const value = (target as unknown as Record<symbol, unknown> | undefined)?.[STAGE_CALL] as
      StagePermit | undefined;
    return value &&
      stagePermits.has(value) &&
      value.scope === this &&
      value.body === body &&
      value.model === model
      ? value
      : null;
  }
  private lease(
    id: string,
    body: Record<string, unknown>,
    model: string,
    maxAttempts: number,
    optional: boolean
  ): StageLease | null {
    if (this.finished || this.failure) return null;
    if (!/^[A-Za-z0-9_.:/-]{1,160}$/.test(id)) {
      this.fail("stage_identity_invalid");
      return null;
    }
    let binding: string;
    try {
      binding = createHash("sha256")
        .update(JSON.stringify([model, body]))
        .digest("hex");
    } catch {
      this.fail("stage_input_invalid", 400);
      return null;
    }
    const replay = inspectReplayInput(body);
    optional = optional && !replay.hasTools && !replay.providerBound;
    const existing = this.leases.get(id);
    if (existing) {
      if (existing.binding !== binding || existing.optional !== optional) {
        this.fail("stage_input_changed", 400);
        return null;
      }
      return existing;
    }
    let lease: StageLease;
    const guard = this.owner.fork(body, Math.max(1, Math.min(100, Math.floor(maxAttempts) || 1)), {
      beforeAttempt: () =>
        this.failure ?? (this.owner.terminal()?.ok === false ? this.owner.terminal() : null),
      onAttempt: () => {
        this.started = true;
        lease.started = true;
      },
      onStop: (response, reason) => {
        if (
          !response.ok &&
          (fatalStageReasons.has(reason) || fatalStageReasons.has(stopReasons.get(response) ?? ""))
        ) {
          if (lease.optional && !this.owner.signal()?.aborted) {
            this.noteUncertain(lease, reason);
            return;
          }
          if (!this.failure) {
            this.failure = markRoutingTerminal(response);
            this.controller.abort(new DOMException("Stage scope stopped", "AbortError"));
          }
        }
      },
    });
    lease = {
      id,
      binding,
      guard,
      run: guard.wrap(this.raw),
      branchUsed: false,
      optional,
      started: false,
      uncertain: false,
      controller: new AbortController(),
    };
    this.leases.set(id, lease);
    return lease;
  }
  private noteUncertain(lease: StageLease, reason: string) {
    if (lease.started) lease.uncertain = true;
    this.owner.event({
      event: "stage_outcome",
      stageId: lease.id,
      reason,
      execution: lease.started ? "uncertain" : "not_dispatched",
    });
    lease.controller.abort(new DOMException("Optional stage stopped", "AbortError"));
  }
  stopStage(id: string, reason = "stage_quorum_cutoff"): void {
    const lease = this.leases.get(id);
    if (!lease) return;
    const response = routingFailure(reason, 504);
    if (!lease.optional) {
      this.fail("stage_execution_uncertain");
      return;
    }
    this.noteUncertain(lease, reason);
    lease.guard.finish(response, "execution_uncertain");
  }
  private observe(response: Response, lease: StageLease): Response {
    if (!response.body) return response;
    const reader = response.body.getReader();
    const scope = this;
    return inheritRoutingResponseState(
      response,
      new Response(
        new ReadableStream({
          async pull(controller) {
            try {
              const item = await reader.read();
              if (item.done) controller.close();
              else controller.enqueue(item.value);
            } catch (error) {
              if (lease.optional && !scope.owner.signal()?.aborted)
                scope.noteUncertain(lease, "stage_body_execution_uncertain");
              else scope.fail("stage_body_execution_uncertain");
              controller.error(error);
            }
          },
          cancel(reason) {
            return reader.cancel(reason).catch(() => {});
          },
        }),
        { status: response.status, statusText: response.statusText, headers: response.headers }
      )
    );
  }
  async call(
    handle: HandleSingleModel,
    id: string,
    body: Record<string, unknown>,
    model: string,
    target?: SingleModelTarget,
    maxAttempts = 1,
    optional = false
  ): Promise<Response> {
    const lease = this.lease(id, body, model, maxAttempts, optional);
    if (!lease) return this.stopped() ?? this.fail("stage_scope_finished");
    const permit: StagePermit = Object.freeze({ scope: this, lease, body, model });
    stagePermits.add(permit);
    try {
      this.owner.signal()?.throwIfAborted();
      const stageTarget: SingleModelTarget & { [STAGE_CALL]: StagePermit } = {
        ...target,
        modelAbortSignal: composeAbortSignals([
          this.owner.signal(),
          target?.modelAbortSignal,
          this.controller.signal,
          lease.controller.signal,
        ]).signal,
        [STAGE_CALL]: permit,
      };
      const response = await handle(body, model, stageTarget);
      this.owner.signal()?.throwIfAborted();
      if (this.owner.terminal() && !this.owner.terminal()!.ok)
        this.failure ??= this.owner.terminal();
      if (
        fatalStageReasons.has(stopReasons.get(response) ?? "") &&
        !this.failure &&
        !lease.optional
      ) {
        this.failure = markRoutingTerminal(response);
        this.controller.abort(new DOMException("Stage scope stopped", "AbortError"));
      }
      if (this.failure) {
        if (response !== this.failure) void cancelRoutingResponse(response);
        return this.stopped()!;
      }
      if (fatalStageReasons.has(stopReasons.get(response) ?? "") && lease.optional)
        this.noteUncertain(lease, stopReasons.get(response)!);
      return this.observe(response, lease);
    } catch (error) {
      const cancelled = this.owner.signal()?.aborted || (error as Error)?.name === "AbortError";
      if (lease.optional && !this.owner.signal()?.aborted)
        this.noteUncertain(lease, "stage_execution_uncertain");
      else
        this.fail(
          cancelled ? "request_cancelled" : "stage_execution_uncertain",
          cancelled ? 499 : 502
        );
      throw error;
    }
  }
  async branch(
    body: Record<string, unknown>,
    model: string,
    target: SingleModelTarget | undefined,
    run: (dispatch: HandleSingleModel) => Promise<Response>
  ): Promise<Response> {
    const permit = this.permit(target, body, model);
    if (!permit) return this.fail("stage_identity_missing");
    if (permit.lease.branchUsed) return this.fail("stage_reentry_blocked");
    permit.lease.branchUsed = true;
    const lease = permit.lease;
    const signal = composeAbortSignals([
      this.owner.signal(),
      target?.modelAbortSignal,
      this.controller.signal,
      lease.controller.signal,
    ]).signal;
    const child = lease.guard.fork(
      body,
      100,
      {
        beforeAttempt: () => (lease.guard.terminal()?.ok === false ? lease.guard.terminal() : null),
      },
      signal
    );
    return run(child.wrap(this.raw));
  }
  finish(response: Response): Response {
    this.finished = true;
    const result = this.stopped() ?? response;
    if (result !== response) void cancelRoutingResponse(response);
    // Internal stage output is not client output, but it prohibits replaying the
    // whole composite through a sibling parent target after any stage work.
    let output = result;
    const uncertain = [...this.leases.values()].filter((lease) => lease.uncertain).length;
    const headers = new Headers(result.headers);
    if (uncertain) {
      // Diagnostic only; this header cannot grant replay or admission authority.
      headers.set("X-OmniRoute-Stage-Execution", "partial_uncertain");
      headers.set("X-OmniRoute-Uncertain-Stages", String(uncertain));
    }
    if (result.body && result.ok) {
      const reader = result.body.getReader();
      const scope = this;
      output = inheritRoutingResponseState(
        result,
        new Response(
          new ReadableStream({
            async pull(controller) {
              try {
                const item = await reader.read();
                if (scope.failure) throw new Error("Composite execution stopped");
                if (item.done) controller.close();
                else controller.enqueue(item.value);
              } catch (error) {
                scope.fail("stage_body_execution_uncertain");
                controller.error(error);
              }
            },
            cancel(reason) {
              scope.fail("request_cancelled", 499);
              return reader.cancel(reason).catch(() => {});
            },
          }),
          { status: result.status, statusText: result.statusText, headers }
        )
      );
    } else if (uncertain) {
      output = inheritRoutingResponseState(
        result,
        new Response(result.body, { status: result.status, statusText: result.statusText, headers })
      );
    }
    if (this.started || response.ok) return this.owner.finish(output, "composite_complete");
    this.owner.releaseCompositeWithoutWork();
    return output;
  }
}

export function createRoutingStageScope(
  owner: ReturnType<typeof createRoutingAttemptGuard>,
  dispatch: HandleSingleModel
) {
  return new RoutingStageScope(owner, dispatch);
}
export function runRoutingStage(
  handle: HandleSingleModel,
  id: string,
  body: Record<string, unknown>,
  model: string,
  target?: SingleModelTarget,
  maxAttempts = 1,
  optionalIndependent = false
): Promise<Response> {
  return (
    stageScopes
      .get(handle)
      ?.call(handle, id, body, model, target, maxAttempts, optionalIndependent) ??
    handle(body, model, target)
  );
}
export function runRoutingStageBranch(
  handle: HandleSingleModel,
  body: Record<string, unknown>,
  model: string,
  target: SingleModelTarget | undefined,
  run: (dispatch: HandleSingleModel) => Promise<Response>
): Promise<Response> {
  const scope = stageScopes.get(handle);
  return scope ? scope.branch(body, model, target, run) : run(handle);
}
export function routingStageFailure(handle: HandleSingleModel): Response | null {
  return stageScopes.get(handle)?.stopped() ?? null;
}
export function failRoutingStage(
  handle: HandleSingleModel,
  code: string,
  status = 502
): Response | null {
  return stageScopes.get(handle)?.fail(code, status) ?? null;
}
export function stopRoutingStage(handle: HandleSingleModel, id: string, reason?: string): void {
  stageScopes.get(handle)?.stopStage(id, reason);
}
