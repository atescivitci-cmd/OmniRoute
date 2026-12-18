import { createAnswerQualityReceipt } from "../../src/lib/db/answerQuality.ts";
import { qualityContract } from "../services/autoCombo/validatedAnswerQuality.ts";
import { captureConfiguredAccountPolicy } from "../services/autoCombo/hostedTrialUsage.ts";
import { estimateFullInputTokens, retainsFullContext } from "../services/fullContextAdmission.ts";
import {
  describeRequestCompatibilityRefusal,
  probeRequestCompatibility,
  requireRequestCompatibility,
  RequestCompatibilityError,
} from "../services/requestCompatibility.ts";
import { resolveRequestCompatibilityTarget } from "../services/requestCompatibilityTarget.ts";
import { requestCompatibilityErrorResult } from "../services/requestCompatibilityResponse.ts";
import {
  describeOutputItemTypes,
  isEmptyOutputFailoverEnabled,
} from "../services/combo/emptyOutputFailover.ts";
import {
  ANTHROPIC_MODEL_NOT_FOUND_CODE,
  isAnthropicModelNotFound,
  isModel404FailoverEnabled,
} from "../services/combo/anthropicModelNotFound.ts";
import {
  keyLimitTargetRefusal,
  type KeyUsageLimitMarker,
} from "../services/keyLimitFallThrough.ts";
import { getExecutor as getAccountNativeExecutor } from "../executors/index.ts";
import {
  markKnownNonDispatch,
  markDefiniteRejection,
  markStallReplayCandidate,
  markOverloadRefusal,
  markEmptyOutputCandidate,
} from "../services/combo/routingAttemptSafety.ts";
import {
  classifyOverloadRefusal,
  isOverloadFailoverEnabled,
} from "../services/combo/overloadFailover.ts";
import {
  getRoutingFallbackDeadlineAt,
  getRoutingStreamFallbackDeadlineAt,
} from "../services/routingTransportContext.ts";
import { isStallFailoverEnabled } from "../services/combo/stallFailover.ts";
import {
  accountModelRevision,
  getAccountModelNegative,
  recordAccountModelNegative,
  type AccountModelProof,
} from "../../src/lib/db/accountModelEligibility";
import {
  ACCOUNT_MODEL_INELIGIBLE_CODE,
  LOCAL_ACCOUNT_NEGATIVE_RESPONSES,
  isCodexSelectionUnsupported,
} from "../../src/lib/db/accountModelEligibilityPolicy";
import {
  getNvidiaModelNegative,
  nvidiaAvailabilityRevision,
  recordNvidiaModelNegative,
} from "../../src/lib/db/nvidiaModelAvailability";
import {
  captureNativeRouteMissProof,
  getNativeRouteMiss,
  recordNativeRouteMiss,
  NATIVE_ROUTE_MISS_CODE,
  LOCAL_NATIVE_ROUTE_MISS_RESPONSES,
  type NativeRouteMissProof,
} from "../../src/lib/db/nativeRouteMissQuarantine";
import {
  isNvidiaAccountFunctionMissing,
  NVIDIA_MODEL_NEGATIVE_CODE,
  LOCAL_NVIDIA_NEGATIVE_RESPONSES,
} from "../../src/lib/db/nvidiaModelAvailabilityPolicy";
import {
  executeWithZeroCostAdmission,
  ZeroCostAdmissionError,
  zeroCostErrorResult,
} from "../services/autoCombo/zeroCostAdmission.ts";
import { injectMemoryAndSkills } from "./chatCore/memorySkillsInjection.ts";
import { resolveChatCoreRequestSetup } from "./chatCore/requestSetup.ts";
import { buildFailureUsageRecord } from "./chatCore/failureUsage.ts";
import { extractSystemRoleMessages } from "./chatCore/claudeSystemRole.ts";
export { extractSystemRoleMessages } from "./chatCore/claudeSystemRole.ts";
import { checkIdempotencyCache } from "./chatCore/idempotency.ts";
import { checkSemanticCache } from "./chatCore/semanticCache.ts";
import {
  shouldDefaultAllowClassifier,
  buildDefaultAllowClaudeMessage,
} from "./chatCore/claudeClassifierCompat.ts";
import {
  hasServerSafeguards,
  relayClaudeServerSafeguardsResponse,
  supportsClaudeServerSafeguards,
} from "./chatCore/claudeServerSafeguards.ts";
import { applyClientUsageBuffer } from "./chatCore/clientUsageBuffer.ts";
import { buildPostCallGuardrailContext } from "./chatCore/postCallGuardrailContext.ts";
import { storeSemanticCacheResponse } from "./chatCore/semanticCacheStore.ts";
import { buildNonStreamingResponseHeaders } from "./chatCore/nonStreamingResponseHeaders.ts";
import { buildNonStreamingJsonResponse } from "./chatCore/nonStreamingJsonResponse.ts";
import { enforceOutputTokenBudget } from "./chatCore/outputTokenBudget.ts";
import { maybeConvertJsonBodyToSse } from "./chatCore/jsonBodyToSse.ts";
import { assembleStreamingResponseHeaders } from "./chatCore/streamingResponseHeaders.ts";
import { storeStreamingSemanticCacheResponse } from "./chatCore/streamingSemanticCacheStore.ts";
import { assembleStreamingPipeline } from "./chatCore/streamingPipeline.ts";
import {
  createStreamContentTimer,
  isContentTimingEnabled,
  tapResponseForContentTiming,
  toUsageContentTimingFields,
  type StreamContentTimer,
} from "./chatCore/streamContentTiming.ts";
import {
  classifyStreamDisconnectStall,
  isStreamDisconnectStallMarkEnabled,
  resolveStreamDisconnectStallMinMs,
} from "./chatCore/streamDisconnectStall.ts";
import { resolveRequestedMaxTokens } from "./chatCore/requestedMaxTokens.ts";
import { sanitizeChatRequestBody } from "./chatCore/sanitization.ts";
import {
  getHeaderValueCaseInsensitive,
  isNoMemoryRequested,
  resolveCompressionHeader,
  isStripReasoningRequested,
} from "./chatCore/headers.ts";
import { markCodexScopeRateLimited } from "./chatCore/codexFailover.ts";
import { isCodexOriginatedHeaders } from "../config/codexIdentity.ts";
import { trackDevice, extractIpFromHeaders } from "../services/deviceTracker.ts";
import { getCombosCached } from "./chatCore/comboContextCache.ts";
export { clearCombosCache, clearUpstreamProxyConfigCache } from "./chatCore/comboContextCache.ts";
import {
  resolveAccountSemaphoreKey,
  resolveAccountSemaphoreMaxConcurrency,
  buildClaudePromptCacheLogMeta,
} from "./chatCore/executorHelpers.ts";
import {
  shouldUseNativeCodexPassthrough,
  redactPassthroughThinkingSignatures,
  isClaudeCodeSemanticPassthroughRequest,
} from "./chatCore/passthroughHelpers.ts";
import { recoverAnthropicThinkingSignature } from "./chatCore/thinkingSignatureRecovery.ts";
import {
  buildStreamingResponseHeaders,
  materializeDeduplicatedExecutionResult,
  stripNextMiddlewareControlHeaders,
  stripStaleForwardingHeaders,
} from "./chatCore/responseHeaders.ts";
import {
  forwardDashboardEventToLiveWs,
  maybeSyncClaudeExtraUsageState,
} from "./chatCore/telemetryHelpers.ts";
// Re-export the previously inline-defined helpers so existing importers of these
// symbols from chatCore.ts (tests, sibling modules) keep resolving after the split.
export {
  shouldUseNativeCodexPassthrough,
  redactPassthroughThinkingSignatures,
  isClaudeCodeSemanticPassthroughRequest,
  buildStreamingResponseHeaders,
  stripStaleForwardingHeaders,
};
import {
  extractMemoryTextFromResponse,
  extractMemoryTextFromRequestBody,
  resolveMemoryOwnerId,
} from "./chatCore/memoryExtraction.ts";
import { CORS_HEADERS } from "../utils/cors.ts";
import { checkHeapPressureGuardWithRecovery } from "../utils/heapPressure.ts";
import { normalizeHeaders } from "../utils/headers.ts";
import { resolveChatCoreRequestFormat } from "./chatCore/requestFormat.ts";
import { resolveChatCoreTargetFormat } from "./chatCore/targetFormat.ts";
import { defaultClaudeToolType } from "./chatCore/claudeToolDefaults.ts";
import { injectSystemPrompt, injectCustomSystemPrompt } from "../services/systemPrompt.ts";
import { translateRequest, needsTranslation } from "../translator/index.ts";
import {
  CLAUDE_LOW_EFFORT_REQUEST_HEADER,
  requestOptsIntoClaudeLowEffortNoThinking,
} from "../translator/request/openai-to-claude/manualLowEffort.ts";
import {
  nvidiaFunctionRejectionResult,
  nvidiaStarCoderRouteMiss,
  isNativeNvidiaEntitlementRejection,
} from "../services/modelEligibilityResponse.ts";
import { FORMATS } from "../translator/formats.ts";
import { extractRequestToolMaps } from "../translator/helpers/namespaceIdentity.ts";
import { collectCustomToolNamesForSourceFormat } from "../translator/request/openai-responses/additionalTools.ts";
import { sanitizeKiroTools } from "../utils/kiroSanitizer.ts";
import {
  sanitizeClaudeMessageToolIds,
  splitMisplacedToolResults,
} from "../translator/helpers/claudeHelper.ts";
import {
  createSSETransformStreamWithLogger,
  createPassthroughStreamWithLogger,
  COLORS,
  withBodyTimeout,
} from "../utils/stream.ts";
import {
  ensureStreamReadiness,
  STREAM_READINESS_CLIENT_ABORT_CODE,
} from "../utils/streamReadiness.ts";
import { resolveSuppressThinkClose, THINKING_MARKER_HEADER } from "../utils/thinkCloseMarker.ts";
import { resolveStreamReadinessTimeout } from "../utils/streamReadinessPolicy.ts";
import { resolveAgentGoalPolicy } from "../utils/agentGoalPolicy.ts";
import { createStreamController } from "../utils/streamHandler.ts";
import * as streamFailure from "../utils/streamFailureFinalization.ts";
import { createSseHeartbeatTransform, shapeForClientFormat } from "../utils/sseHeartbeat.ts";
import { addBufferToUsage, filterUsageForFormat, estimateUsage } from "../utils/usageTracking.ts";
import {
  refreshWithRetry,
  isUnrecoverableRefreshError,
  runWithOnPersist,
  runWithCasGuard,
} from "../services/tokenRefresh.ts";
import { createRequestLogger } from "../utils/requestLogger.ts";
import { createPreparedRequestLogger, runWithCapture } from "../utils/providerRequestLogging.ts";
import type { NativeDispatchObservation } from "../utils/nativeDispatchEvidence.ts";
import { summarizeToolSources } from "../utils/toolSources.ts";
import { applyResponsesPreviousResponseIdPolicy } from "../utils/responsesStatePolicy.ts";
import { applyClaudeEffortVariant } from "./chatCore/claudeEffortVariant.ts";
import { DEFAULT_THINKING_CLAUDE_SIGNATURE } from "../config/defaultThinkingSignature.ts";
import {
  getStripTypesForProviderModel,
  stripIncompatibleMessageContent,
} from "../services/modelStrip.ts";
import { resolveModelAlias } from "../services/modelDeprecation.ts";
import { normalizeMimoThinking } from "../services/mimoThinking.ts";
import {
  isOpencodeGoProvider,
  stripBooleanReasoning,
} from "../services/opencodeReasoningSanitizer.ts";
import {
  normalizeClaudeAdaptiveThinking,
  normalizeClaudeDisabledThinkingEffort,
} from "../services/claudeAdaptiveThinking.ts";
import { normalizeClaudeHaikuConstraints } from "../services/claudeHaikuConstraints.ts";
import { applyDefaultReasoningEffort } from "../services/defaultReasoningEffort.ts";
import { echoModelInObject } from "../services/responseModelEcho.ts";
import {
  stripGpt5SamplingWhenReasoning,
  stripGpt5ReasoningWhenTools,
} from "../services/gpt5SamplingGuard.ts";
import { getUnsupportedParams, REGISTRY } from "../config/providerRegistry.ts";
import { stripUnsupportedParams } from "./chatCore/unsupportedParamsStrip.ts";
import { checkToolCallingRequiredButUnsupported } from "./chatCore/toolCallingRequiredCheck.ts";
import {
  supportsMaxTokens,
  getResolvedModelCapabilities,
  getExplicitModelOutputCap,
} from "@/lib/modelCapabilities.ts";
import { toPositiveInteger } from "../services/reasoningTokenBuffer.ts";
import { normalizeThinkingForModel } from "@/shared/constants/modelSpecs.ts";
import {
  buildErrorBody,
  createErrorResult,
  parseUpstreamError,
  formatProviderError,
  sanitizeErrorMessage,
} from "../utils/error.ts";
import {
  reportMalformed200,
  detectMalformedNonStream,
  describeMalformedNonStream,
} from "../utils/diagnostics.ts";
import {
  checkTokenLimits,
  recordTokenUsage,
} from "@omniroute/open-sse/services/tokenLimitCounter.ts";
import {
  COOLDOWN_MS,
  HTTP_STATUS,
  FETCH_BODY_TIMEOUT_MS,
  PROVIDER_MAX_TOKENS,
  STREAM_IDLE_TIMEOUT_MS,
  STREAM_READINESS_MAX_TIMEOUT_MS,
  STREAM_READINESS_TIMEOUT_MS,
  ANTIGRAVITY_PRE_RESPONSE_TIMEOUT_CODE,
  STREAM_RECOVERY,
  DEFAULT_MAX_TOKENS,
} from "../config/constants.ts";
import { createRecoverableStream, makeContinuationBody } from "../services/streamRecovery.ts";
import {
  resolveResilienceSettings,
  isStreamRecoveryExplicitlyConfigured,
} from "@/lib/resilience/settings";
import {
  classifyProviderError,
  PROVIDER_ERROR_TYPES,
  isEmptyContentResponse,
} from "../services/errorClassifier.ts";
import { updateProviderConnection, getProviderConnectionById } from "@/lib/db/providers";
import { wasRefreshTokenRotated } from "@omniroute/open-sse/services/refreshSerializer.ts";
import { connectionHasExtraKeys } from "../services/apiKeyRotator.ts";
import { recordKeyHealthStatus as recordKeyHealthStatusFor } from "./chatCore/keyHealth.ts";
import { getSkillsModelIdForFormat } from "./chatCore/skillsFormat.ts";
import { readNonStreamingResponseBody } from "./chatCore/nonStreamingResponseBody.ts";
import {
  isSemaphoreCapacityError,
  createStreamingErrorResult,
  getUpstreamErrorIdentifier,
} from "./chatCore/streamErrorResult.ts";
import { wrapReadableStreamWithFinalize } from "./chatCore/streamFinalize.ts";
import { buildCacheUsageLogMeta } from "./chatCore/cacheUsageMeta.ts";
import { buildExecutorClientHeaders } from "./chatCore/executorClientHeaders.ts";
import { resolveExecutionCredentials as resolveExecutionCredentialsFor } from "./chatCore/executionCredentials.ts";
import {
  resolveExecutorWithProxy as resolveExecutorWithProxyFor,
  isNativeExecutorForAttempt,
} from "./chatCore/executorProxy.ts";
import type { ClaudeMessage } from "./chatCore/claudeMessageTypes.ts";
import { normalizeClaudeUpstreamMessages as normalizeClaudeUpstreamMessagesFor } from "./chatCore/claudeUpstreamMessages.ts";
import {
  persistAttemptLogs as persistAttemptLogsFor,
  type PersistAttemptLogsArgs,
} from "./chatCore/attemptLogging.ts";
import { stageTrace } from "./chatCore/stageTrace.ts";
import { attachCompressionUsageReceiptAfterAnalytics as attachCompressionUsageReceiptAfterAnalyticsFor } from "./chatCore/compressionUsageReceipt.ts";
import { prepareUpstreamBody } from "./chatCore/upstreamBody.ts";
import { noThinkingIntent } from "../services/reasoningEffortCompatibility.ts";
import { getQuotaScopeLabelForProvider } from "../services/antigravityQuotaFamily.ts";

import {
  getCallLogPipelineCaptureStreamChunks,
  getCallLogPipelineMaxSizeBytes,
} from "@/lib/logEnv";
import { logAuditEvent } from "@/lib/compliance";
import { emit } from "@/lib/events/eventBus";
import { adaptBodyForCompression } from "../services/compression/bodyAdapter.ts";
import { ensureEngineBreakdown } from "../services/compression/engineBreakdown.ts";
import { handleBypassRequest } from "../utils/bypassHandler.ts";
import { saveRequestUsage, trackPendingRequest, appendRequestLog } from "@/lib/usageDb";
import { getRequestClass, runWithRequestClass } from "@/lib/usage/requestClassContext";
import { deriveRequestClass } from "../services/autoCombo/requestClass.ts";
import { fairSelectionSettings } from "../services/autoCombo/fairSelectionSettings.ts";
import { isLearnableContextRejection, recordContextRejection } from "@/lib/db/learnedContextCaps";
import { deriveRequestCompatibilityRequirements } from "../services/combo/comboStructure.ts";
import { finalizePendingScope, updatePendingScope } from "@/lib/usage/pendingRequestScope";
import { recordCost } from "@/domain/costRules";
import { resolveCashClass } from "@/lib/usage/cashCost";
import { calculateCost } from "@/lib/usage/costCalculator";
import {
  buildClaudePassthroughToolNameMap,
  restoreClaudePassthroughToolNames,
  mergeResponseToolNameMap,
  collectDeclaredClaudeToolNames,
  restoreDeclaredToolNameCase,
} from "./chatCore/passthroughToolNames.ts";
import { resolveCompressionSettings } from "./chatCore/compressionSettings.ts";
import { isCompressionExcluded } from "../services/compression/exclusions.ts";
import {
  isBuiltinStackedPipeline,
  isStackedCompressionCombo,
  type RuntimeCompressionCombo,
} from "./chatCore/compressionComboPredicates.ts";
import { emitOutputStyleTelemetry } from "./chatCore/outputStyleTelemetry.ts";
import {
  writeCompressionAnalytics,
  writeCompressionSkip,
} from "./chatCore/compressionAnalyticsWrite.ts";
import { runPluginOnRequestHook } from "./chatCore/pluginOnRequest.ts";
import { recordContextEditingTelemetryHook } from "./chatCore/contextEditingTelemetry.ts";
import { recordCompressionCacheStats } from "./chatCore/compressionCacheStats.ts";
import { writeCavemanOutputAnalytics } from "./chatCore/cavemanOutputAnalytics.ts";
import { scheduleQuotaShareConsumption } from "./chatCore/quotaShareConsumption.ts";
import { emitRequestGamificationEvent } from "./chatCore/gamificationEvent.ts";
import { runPluginOnResponseHook } from "./chatCore/pluginOnResponse.ts";
import { scheduleStreamingQuotaShareConsumption } from "./chatCore/streamingQuotaShare.ts";
import { recordSafeguardsRelayUsage } from "./chatCore/safeguardsRelayUsage.ts";
import { recordStreamingUsageStats } from "./chatCore/streamingUsageStats.ts";
import { recordConnectionCost, recordStreamingCost } from "./chatCore/streamingCost.ts";
import {
  appendNonStreamingSseTerminalSignal,
  type NonStreamingSseTerminalState,
} from "./chatCore/nonStreamingSse.ts";
import { parseNonStreamingResponseBody } from "./chatCore/nonStreamingResponseParse.ts";
import { unwrapClinepassEnvelope } from "../utils/clinepassEnvelope.ts";
import {
  persistNonStreamingUsageRow,
  recordNonStreamingUsageStats,
} from "./chatCore/nonStreamingUsageStats.ts";
import {
  createBodyTimeoutError,
  readStreamChunkWithTimeout,
  computeBillableTokens,
  normalizeExecutorResult,
  executeWithUpstreamStartTimeout,
} from "./chatCore/upstreamTimeouts.ts";
import {
  UPSTREAM_STALLED_CODE,
  createUpstreamStallWatch,
  createUpstreamStalledError,
  createUpstreamStalledResponse,
  isDeadlineStreamUpgradeEnabled,
  isUpstreamStalledError,
  classifyFirstEventClientAbort,
  resolveFirstEventWait,
  resolveRoutingStallDeadlineMs,
} from "./chatCore/upstreamStall.ts";
import { getModelNormalizeToolCallId, getModelPreserveOpenAIDeveloperRole } from "@/lib/localDb";
import { getProviderCredentials, extractSessionAffinityKey } from "@/sse/services/auth";
import { deleteSessionAccountAffinity } from "@/lib/db/sessionAccountAffinity";
import { getCacheControlSettings } from "@/lib/cacheControlSettings";
import { guardrailRegistry } from "@/lib/guardrails";
import {
  shouldPreserveCacheControl,
  resolveConnectionCacheOverride,
} from "../utils/cacheControlPolicy.ts";
import { getCachedSettings } from "@/lib/db/readCache";
import { applyCodexGlobalFastServiceTier } from "@/lib/providers/codexFastTier";
import { buildUpstreamHeadersForExecute as buildUpstreamHeadersForExecuteFor } from "./chatCore/upstreamExecuteHeaders.ts";
import {
  resolveEffectiveServiceTier as resolveEffectiveServiceTierFor,
  resolveReportedServiceTier as resolveReportedServiceTierFor,
  type EffectiveServiceTier,
} from "./chatCore/serviceTier.ts";
import { cacheReasoningFromAssistantMessage } from "../services/reasoningCache.ts";
import { sanitizeOpenAITool } from "../services/toolSchemaSanitizer.ts";
import { extractToolSchemaMap } from "../translator/response/openai-responses/toolSchemas.ts";
import { isCompactResponsesEndpoint } from "../executors/codex.ts";
import { buildCodexQuotaPersistence } from "./chatCore/codexQuota.ts";
import { invalidateCodexQuotaCache } from "../services/codexQuotaFetcher.ts";
import { translateNonStreamingResponse } from "./responseTranslator.ts";
import { unwrapClineNonStreamingEnvelope } from "./chatCore/clineResponseEnvelope.ts";
import { extractUsageFromResponse } from "./usageExtractor.ts";
import {
  sanitizeOpenAIResponse,
  sanitizeResponsesApiResponse,
  shouldParseTextualReasoningTags,
} from "./responseSanitizer.ts";
import {
  withRateLimit,
  updateFromHeaders,
  updateFromResponseBody,
  initializeRateLimits,
} from "../services/rateLimitManager.ts";
import {
  acquire as acquireAccountSemaphore,
  markBlocked as markAccountSemaphoreBlocked,
} from "../services/accountSemaphore.ts";
import { lockModel, lockModelIfPerModelQuota } from "../services/accountFallback.ts";
import {
  generateSignature,
  getCachedResponse,
  setCachedResponse,
  isCacheableForRead,
  isCacheableForWrite,
} from "@/lib/semanticCache";
import { saveIdempotency } from "@/lib/idempotencyLayer";
import {
  isModelUnavailableError,
  getNextFamilyFallback,
  isContextOverflowError,
  findLargerContextModel,
  getModelFamily,
} from "../services/modelFamilyFallback.ts";
import { computeRequestHash, deduplicate, shouldDeduplicate } from "../services/requestDedup.ts";
import {
  compressContext,
  estimateTokens,
  getTokenLimit,
  getComboTargetTokenLimit,
  resolveComboContextLimit,
} from "../services/contextManager.ts";
import { resolveBackgroundTaskRedirect } from "./chatCore/backgroundRedirect.ts";
import type {
  CompressionConfig,
  CompressionPipelineStep,
  CompressionResult,
} from "../services/compression/types.ts";
import { generateSessionId } from "../services/sessionManager.ts";
import { prepareWebSearchFallbackBody } from "../services/webSearchFallback.ts";
import { prepareWebFetchFallbackBody } from "../services/webFetchInterception.ts";
import { resolveInterceptSearch, resolveInterceptFetch } from "@/lib/db/interceptionRules";
import {
  resolveExplicitStreamAlias,
  resolveStreamFlag,
  stripMarkdownCodeFence,
} from "../utils/aiSdkCompat.ts";
import { generateRequestId } from "@/shared/utils/requestId";
import { isLocalStreamLifecycleError } from "@/shared/utils/circuitBreaker";
import { getUsageSource, runWithUsageSource } from "@/lib/usage/usageSourceContext";
import { routingDeadlineKind } from "../services/combo/routingDeadlineReason.ts";
import { extractFacts } from "@/lib/memory/extraction";
import { handleToolCallExecution } from "@/lib/skills/interception";
import { OMNIROUTE_RESPONSE_HEADERS } from "@/shared/constants/headers";
import { getClaudeCodeCompatibleRequestDefaults } from "@/lib/providers/requestDefaults";
import {
  buildClaudeCodeCompatibleRequest,
  isClaudeCodeCompatibleProvider,
  resolveClaudeCodeCompatibleSessionId,
} from "../services/claudeCodeCompatible.ts";
import { setGeminiThoughtSignatureMode } from "../services/geminiThoughtSignatureStore.ts";
import { fetchLiveProviderLimits } from "@/lib/usage/providerLimits";
import { isClaudeExtraUsageBlockEnabled } from "@/lib/providers/claudeExtraUsage";
import {
  classifyModelScope429,
  getModelScopeRetryDelayMs,
  isModelScopeProvider,
} from "../services/modelscopePolicy.ts";
import {
  incrementRequestCount,
  incrementTokenUsage,
  isTpmExhausted,
  isRpmExhausted,
} from "../services/geminiRateLimitTracker.ts";

// ── Global memory pressure guard ────────────────────────────────────────
// Prevents OOM by rejecting new requests when V8 heap exceeds threshold.
// Self-healing: no counters to leak, no cleanup needed. The threshold
// auto-calibrates to 85% of the actual V8 heap ceiling (see heapPressure.ts) so
// it tracks --max-old-space-size across 1GB/2GB/large VPS instead of a fixed
// 200MB that sat below the app's own ~260MB baseline and rejected every request.

import { isSmallEnoughForSemanticCache } from "../utils/estimateSize.ts";
import { composeAbortSignals } from "../utils/composeAbortSignal.ts";

/**
 * Core chat handler - shared between SSE and Worker
 * Returns { success, response, status, error } for caller to handle fallback
 * @param {object} options
 * @param {object} options.body - Request body
 * @param {object} options.modelInfo - { provider, model }
 * @param {object} options.credentials - Provider credentials
 * @param {object} options.log - Logger instance (optional)
 * @param {function} options.onCredentialsRefreshed - Callback when credentials are refreshed
 * @param {function} options.onRequestSuccess - Callback when request succeeds (to clear error status)
 * @param {function} options.onDisconnect - Callback when client disconnects
 * @param {string} options.connectionId - Connection ID for usage tracking
 * @param {object} options.apiKeyInfo - API key metadata for usage attribution
 * @param {string} options.userAgent - Client user agent for caching decisions
 * @param {string} options.comboName - Combo name if this is a combo request
 * @param {string} options.comboStrategy - Combo routing strategy (e.g., 'priority', 'cost-optimized')
 * @param {boolean} options.isCombo - Whether this request is from a combo
 * @param {string} options.connectionId - Connection ID for settings lookup
 */

// extractSystemRoleMessages extracted to chatCore/claudeSystemRole.ts (#3501); re-exported above so
// existing importers (e.g. tests/unit/system-role-extraction.test.ts) keep resolving it from here.

/**
 * Entry point of the chat pipeline. With ROUTING_REQUEST_CLASS_WRITE on it binds the request class
 * (see autoCombo/requestClass.ts) to the async context, so every usage row this request writes
 * carries it without threading an argument through each writer. With it off this is a plain call.
 */
export async function handleChatCore(args: Parameters<typeof handleChatCoreRequest>[0]) {
  let requestClass: string | null = null;
  try {
    if (fairSelectionSettings().requestClassWrite) requestClass = deriveRequestClass(args?.body);
  } catch {
    requestClass = null;
  }
  return requestClass
    ? runWithRequestClass(requestClass, () => handleChatCoreRequest(args))
    : handleChatCoreRequest(args);
}

async function handleChatCoreRequest({
  requireZeroCostAdmission = false,
  costAdmissionConnectionIds = null,
  body,
  modelInfo,
  credentials,
  log,
  onCredentialsRefreshed,
  onRequestSuccess,
  onStreamFailure,
  onDisconnect,
  clientRawRequest,
  connectionId,
  apiKeyInfo = null,
  userAgent,
  comboName,
  comboStrategy = null,
  isCombo = false,
  routingComboId = null,
  comboStepId = null,
  comboExecutionKey = null,
  cachedSettings = null,
  skipUpstreamRetry = false,
  routingAttemptToken = null,
  createPiiTransform = null,
  correlationId = null,
  modelPinned = false,
}) {
  // Capture explicit generic intent before translation or configured payload rewrites.
  // This trusted per-call option is never serialized onto the provider wire.
  const requiredNoThinking = noThinkingIntent(body).genericRequested;
  let { provider, model, extendedContext } = modelInfo;
  const immutableConfiguredAccountPolicy = captureConfiguredAccountPolicy();
  const immutableCostRequired = requireZeroCostAdmission === true;
  const immutableCostScope = Array.isArray(costAdmissionConnectionIds)
    ? Object.freeze([...costAdmissionConnectionIds])
    : null;

  // ── Memory pressure guard ────────────────────────────────────────────
  // Reject early if V8 heap is above the shed threshold (85% of the V8 ceiling, see heapPressure.ts).
  // Prevents cascading OOM when many large-context requests arrive concurrently. With
  // HEAP_GUARD_RECLAIM=1 it first tries one rate-limited full GC; unset it behaves as before.
  try {
    const heapUsedMB = process.memoryUsage().heapUsed / (1024 * 1024);
    const heapGuard = checkHeapPressureGuardWithRecovery(heapUsedMB);
    if (heapGuard) return heapGuard;
  } catch {
    /* memoryUsage() never throws */
  }

  // Per-request model-routing metadata (first extracted slice of the request-setup phase).
  const { apiFormat, customModelTargetFormat, requestedModel } = resolveChatCoreRequestSetup(
    modelInfo,
    body,
    model
  );
  const isModelScope = () => isModelScopeProvider(provider, credentials?.providerSpecificData);
  const startTime = Date.now();
  // USAGE_MAX_TOKENS_V1: the output cap the client asked for, read from the body as received (before
  // any system-prompt injection, plugin rewrite, translation or cap adjustment). Integer or null.
  const requestedMaxTokens = resolveRequestedMaxTokens(body);
  // Per-request trace id + checkpoint helper. Lets us see exactly which await
  // a hung request was sitting on in `[STAGE_TRACE]` log lines. Uses crypto RNG
  // (not Math.random) purely to satisfy CodeQL js/insecure-randomness — this id
  // is a log-correlation token, not a security secret.
  const traceId = globalThis.crypto.randomUUID().slice(0, 6);

  // Emit request.started event for real-time dashboard
  setImmediate(() => {
    emit("request.started", {
      id: traceId,
      model: model || "unknown",
      provider: provider || "unknown",
      timestamp: startTime,
      comboName: comboName || undefined,
    });
  });
  const traceEnabled = process.env.OMNIROUTE_TRACE === "true" || process.env.DEBUG === "true";
  // Stage trace extracted to chatCore/stageTrace.ts (#3501); bind the per-request inputs once so the
  // call sites stay byte-identical.
  const trace = (label: string, extra?: Record<string, unknown>) =>
    stageTrace(label, extra, { traceEnabled, startTime, traceId, log });
  const getCurrentConnectionId = () => {
    const credentialConnectionId =
      typeof credentials?.connectionId === "string" && credentials.connectionId.trim().length > 0
        ? credentials.connectionId.trim()
        : null;
    return credentialConnectionId || connectionId || null;
  };
  let tokensCompressed: number | null = null;
  body = injectSystemPrompt(body);
  // ── Per-endpoint custom system prompt (port of upstream #2063) ──
  // Reads from cachedSettings if available (passed in from combo/chat layer)
  // to avoid an extra DB read on the hot path. Falls through to getCachedSettings()
  // only when this function is called outside the normal chat dispatch.
  {
    const _s = cachedSettings ?? (await getCachedSettings());
    if (
      _s.customSystemPromptEnabled === true &&
      typeof _s.customSystemPrompt === "string" &&
      _s.customSystemPrompt
    ) {
      body = injectCustomSystemPrompt(body as Record<string, unknown>, _s.customSystemPrompt);
      log?.debug?.("CUSTOMSP", "custom system prompt injected");
    }
  }
  // ── Plugin onRequest hook ──
  // Dynamic import cached by Node.js after first call — minimal overhead
  const pluginGate = await runPluginOnRequestHook({
    requestId: traceId,
    body,
    model,
    provider,
    apiKeyInfo,
    log,
  });
  if (pluginGate.blocked) {
    return {
      success: false,
      status: 403,
      // Label the source: this 403 is our own policy decision, not the provider
      // rejecting us. Unlabelled, it is indistinguishable from a real upstream 403
      // and gets the connection banned. Matches the type already sent to the client
      // in pluginOnRequest.ts.
      errorType: "plugin_block",
      errorCode: "plugin_block",
      error: "Request blocked by plugin",
      response: pluginGate.response,
    };
  }
  if (pluginGate.body) {
    body = pluginGate.body;
  }
  // Per-API-key device/connection tracking (port of upstream 9router#931,
  // thanks @mugnimaestra). In-memory only, never blocks the request path.
  if (apiKeyInfo?.id) {
    trackDevice(
      apiKeyInfo.id,
      extractIpFromHeaders(clientRawRequest?.headers ?? null),
      userAgent ?? null
    );
  }
  const agentGoalPolicy = resolveAgentGoalPolicy(body, clientRawRequest?.headers ?? null);
  if (agentGoalPolicy.detected) {
    log?.debug?.(
      "AGENT_GOAL",
      `long-running goal mode enabled: readinessMax=${agentGoalPolicy.readinessMaxTimeoutMs}ms streamRecovery=${agentGoalPolicy.streamRecoveryEnabled}`
    );
  }

  let effectiveServiceTier: EffectiveServiceTier = "standard";
  // Codex service-tier resolvers extracted to chatCore/serviceTier.ts (#3501); bind the per-request
  // provider/credentials once and delegate so the existing call sites stay byte-identical.
  const resolveEffectiveServiceTier = (requestBody?: unknown): EffectiveServiceTier =>
    resolveEffectiveServiceTierFor(provider, credentials?.providerSpecificData, requestBody);
  const resolveReportedServiceTier = (
    payload?: unknown,
    maxDepth = 3
  ): EffectiveServiceTier | null => resolveReportedServiceTierFor(provider, payload, maxDepth);
  // Failure usage record building extracted to chatCore/failureUsage.ts (#3501); the handler keeps
  // the fire-and-forget save + computes latencyMs, so the call sites stay byte-identical.
  // USAGE_CONTENT_TIMING_V1: set once a stream response is being relayed; null = no stream observed.
  let contentTimer: StreamContentTimer | null = null;
  const persistFailureUsage = (
    statusCode: number,
    errorCode?: string | null,
    reportedTokens?: object | null
  ) => {
    saveRequestUsage(
      buildFailureUsageRecord({
        contentTiming: toUsageContentTimingFields(contentTimer),
        maxTokens: requestedMaxTokens,
        provider,
        model,
        connectionId: getCurrentConnectionId(),
        apiKeyInfo,
        effectiveServiceTier,
        isCombo,
        comboStrategy,
        statusCode,
        errorCode,
        latencyMs: Date.now() - startTime,
        endpoint: endpointPath,
        ...(reportedTokens && { tokens: reportedTokens }),
      })
    ).catch(() => {});
  };

  // A request that carries a provenance tag is OmniRoute's own probe (the routing evidence
  // canary), and the only thing that aborts one is the probe's own deadline. That timeout is the
  // reliability evidence the probe exists to collect, but an abort before any response writes no
  // usage row, so record it here, on the path that is known to reach the live database. A real
  // client disconnect carries no tag and stays unrecorded: it is not a provider failure. The
  // request's own signal must also be aborted, because the abort branches match by message and
  // would otherwise label a local stream glitch ("controller is already closed") a deadline.
  const requestUsageSource = getUsageSource();
  // The request class, captured now for the same reason: the stream abort callbacks that write the
  // disconnect rows run outside this request's async context, where it reads back as null.
  const requestClassAtStart = getRequestClass();
  // The same holds for a request OmniRoute's own routing deadline cuts BEFORE any response (combo
  // or target deadline): the provider did not answer in time, so the model's usage record must say
  // so, or the router never learns that it stalls and keeps choosing it. A stream that was already
  // delivering is left as it was: the combo deadline can also end a healthy long answer, and that
  // path already records its own failure row. The abort reason is matched by
  // identity (see routingDeadlineReason.ts), never by message, so an upstream error cannot pose as
  // a local deadline. A client that gives up carries no such reason and stays unrecorded.
  // Returns whether a row was written.
  const persistProbeDeadlineUsage = (): boolean => {
    if (requestUsageSource && clientRawRequest?.signal?.aborted) {
      persistFailureUsage(HTTP_STATUS.GATEWAY_TIMEOUT, "probe_deadline");
      return true;
    }
    const deadlineKind = routingDeadlineKind(clientRawRequest?.signal?.reason);
    if (deadlineKind) persistFailureUsage(HTTP_STATUS.GATEWAY_TIMEOUT, deadlineKind);
    return Boolean(deadlineKind);
  };

  // Key-health updater extracted to chatCore/keyHealth.ts (#3501); bind the per-request log once
  // and delegate so the existing call sites stay byte-identical.
  const recordKeyHealthStatus = (
    status: number,
    creds: Record<string, unknown> | null | undefined,
    transport?: string
  ): void => recordKeyHealthStatusFor(status, creds, log, transport);

  const persistCodexQuotaState = async (headers: Record<string, string> | null, status = 0) => {
    const currentConnectionId = getCurrentConnectionId();
    if (provider !== "codex" || !currentConnectionId || !headers) return;

    try {
      const existingProviderData =
        credentials?.providerSpecificData && typeof credentials.providerSpecificData === "object"
          ? (credentials.providerSpecificData as Record<string, unknown>)
          : {};
      // Pure payload build extracted to chatCore/codexQuota.ts (#3501). Returns null when the
      // response carries no quota headers (nothing to persist).
      const built = buildCodexQuotaPersistence({
        headers,
        existingProviderData,
        modelForScope: model || requestedModel || "",
        status,
      });
      if (!built) return;

      if (built.exhaustionLog) {
        log?.debug?.("CODEX", built.exhaustionLog);
      }

      // Invalidate the preflight cache for this connection so the next
      // isModelAvailable check fetches fresh quota data.
      if (status === 429) {
        invalidateCodexQuotaCache(currentConnectionId);
      }

      await updateProviderConnection(currentConnectionId, {
        providerSpecificData: built.nextProviderData,
      });

      credentials.providerSpecificData = built.nextProviderData;
    } catch (err) {
      const errMessage = err instanceof Error ? err.message : String(err);
      log?.debug?.("CODEX", `Failed to persist codex quota state: ${errMessage}`);
    }
  };

  // ── Phase 9.2: Idempotency check ──
  // Resolve the idempotency key once here and reuse it at the Phase 9.2 save site below,
  // rather than re-deriving it. (#3821-review LEDGER-6)
  const { hit: idempotencyHit, idempotencyKey } = await checkIdempotencyCache({
    clientRawRequest,
    provider,
    model,
    // NEXA fusion-idempotency fix: body.messages feeds the key digest so combo-internal
    // sub-requests (fusion panel + judge re-enter chatCore sharing the client's headers)
    // can never collide on the raw Idempotency-Key/x-request-id header key.
    body,
    effectiveServiceTier,
    startTime,
    log,
  });
  if (idempotencyHit) {
    return idempotencyHit;
  }

  // T07: Inject connectionId into credentials so executors can rotate API keys
  // using providerSpecificData.extraApiKeys (API Key Round-Robin feature)
  if (connectionId && credentials && !credentials.connectionId) {
    credentials.connectionId = connectionId;
  }

  // Endpoint/format resolution extracted to chatCore/requestFormat.ts (#3501); pure derivation
  // from the inbound request, destructured so every downstream use stays byte-identical.
  const {
    endpointPath,
    sourceFormat,
    isResponsesEndpoint,
    nativeCodexPassthrough,
    isDroidCLI,
    isOpencodeClient,
    copilotCompatibleReasoning,
    clientResponseFormat,
  } = resolveChatCoreRequestFormat({ clientRawRequest, body, provider, userAgent });
  const responseSourceBody = clientRawRequest?.localArchiveOriginalBody ?? body;
  const responsesInputItems = Array.isArray(responseSourceBody?.input)
    ? responseSourceBody.input
    : [];
  const customToolNames = collectCustomToolNamesForSourceFormat(
    sourceFormat,
    FORMATS.OPENAI_RESPONSES,
    responseSourceBody?.tools,
    responsesInputItems
  );
  const serverSafeguardsRequest = hasServerSafeguards(body);
  const serverSafeguardsInboundBody = serverSafeguardsRequest
    ? structuredClone(body as Record<string, unknown>)
    : null;

  // Check for bypass patterns (warmup, skip) - return fake response
  const bypassResponse = handleBypassRequest(body, model, userAgent);
  if (bypassResponse) {
    return bypassResponse;
  }

  // ── Claude Code auto-mode classifier compat (opt-in, default "off") ──
  // Claude Code's `--permission-mode auto` sends an internal classifier request that
  // requires the response to START with `<block>no</block>`/`<block>yes</block>`.
  // When a combo/fallback route sends that call to a cheap model returning 200 with
  // empty content, Claude Code fails closed on every gated action. Detect the
  // classifier request and short-circuit with a synthetic ALLOW response, WITHOUT
  // calling the upstream provider. See chatCore/claudeClassifierCompat.ts.
  {
    const classifierSettings = cachedSettings ?? (await getCachedSettings());
    if (
      !serverSafeguardsRequest &&
      shouldDefaultAllowClassifier(
        sourceFormat,
        body as Record<string, unknown>,
        classifierSettings.claudeClassifierCompat as string | undefined
      )
    ) {
      log?.warn?.(
        "CHAT",
        `classifier compat=${classifierSettings.claudeClassifierCompat} | short-circuit default-allow`
      );
      return buildDefaultAllowClaudeMessage(requestedModel);
    }
  }

  // Detect source format and get target format
  // Model-specific targetFormat takes priority over provider default

  // ── Background Task Redirection (T41) — decision extracted to chatCore/backgroundRedirect.ts (#3501)
  // backgroundReason is the detection signal (threaded into memory/skills injection below); redirect
  // is the actual model downgrade to apply, if any.
  const { backgroundReason, redirect: bgRedirect } = resolveBackgroundTaskRedirect({
    body,
    headers: clientRawRequest?.headers,
    model,
  });
  if (bgRedirect && !serverSafeguardsRequest) {
    const originalModel = model;
    log?.info?.(
      "BACKGROUND",
      `Background task redirect (${bgRedirect.reason}): ${originalModel} → ${bgRedirect.degradedModel}`
    );
    model = bgRedirect.degradedModel;
    if (body && typeof body === "object") {
      body.model = model;
    }

    logAuditEvent({
      action: "routing.background_task_redirect",
      actor: apiKeyInfo?.name || "system",
      target: connectionId || provider || "chat",
      details: {
        original_model: originalModel,
        redirected_to: bgRedirect.degradedModel,
        reason: bgRedirect.reason,
      },
    });
  }

  // Apply custom model aliases (Settings → Model Aliases → Pattern→Target) before routing (#315, #472)
  // Custom aliases take priority over built-in and must be resolved here so the
  // downstream getModelTargetFormat() lookup AND the actual provider request use
  // the correct, aliased model ID. Without this, aliases only affect format detection.
  const resolvedModel = resolveModelAlias(model);
  // Use resolvedModel for all downstream operations (routing, provider requests, logging)
  let effectiveModel = resolvedModel === model ? model : resolvedModel;
  if (resolvedModel !== model) {
    log?.info?.("ALIAS", `Model alias applied: ${model} → ${resolvedModel}`);
  }

  // Effort-variant model ids: the Claude / Claude-Code model picker (e.g. VS Code's
  // "Effort" slider) advertises claude-...-{low,medium,high,xhigh,max}. Anthropic has
  // no such model, so the suffixed id 404s upstream. Strip it back to the real base id
  // (forwarded as the upstream model via finalModelToUpstream below) and surface the
  // level as reasoning_effort so the OpenAI→Claude translator / Claude-Code bridge turn
  // it into Claude thinking/effort config. An explicit client-supplied effort always
  // wins; native Claude passthrough is left untouched (it carries its own `thinking`),
  // and non-thinking base models are cleaned up later by normalizeThinkingForModel().
  // Extracted to chatCore/claudeEffortVariant.ts (#3501); mutates body in place and returns the
  // stripped model + an optional log line, keeping behaviour byte-identical.
  {
    const effortVariant = applyClaudeEffortVariant({
      provider,
      effectiveModel,
      body,
      sourceFormat,
    });
    effectiveModel = effortVariant.effectiveModel;
    if (effortVariant.log) {
      log?.info?.("PARAMS", effortVariant.log);
    }
  }

  // Wire target-format resolution extracted to chatCore/targetFormat.ts (#3501); `alias` is reused
  // downstream when stripping the alias/ prefix off the upstream model id.
  const { alias, targetFormat } = resolveChatCoreTargetFormat({
    provider,
    resolvedModel,
    apiFormat,
    customModelTargetFormat,
    providerSpecificData: credentials?.providerSpecificData,
  });
  // KEY_LIMIT_FALLTHROUGH: a key over its USD limit skips targets that would add to its
  // recorded spend (pre-dispatch refusal, safe for the router to advance past); free and
  // local targets stay eligible.
  {
    const keyLimitRefusal = await keyLimitTargetRefusal(
      (apiKeyInfo as { usageLimitExceeded?: KeyUsageLimitMarker } | null)?.usageLimitExceeded,
      provider,
      effectiveModel,
      calculateCost
    );
    if (keyLimitRefusal) {
      log?.warn?.(
        "KEY_LIMIT",
        `target skipped for over-limit key: provider=${provider} model=${effectiveModel}`
      );
      return keyLimitRefusal;
    }
  }
  const compatibilityTarget = resolveRequestCompatibilityTarget(
    body,
    provider,
    effectiveModel,
    targetFormat
  );
  const compatibility = probeRequestCompatibility(body, compatibilityTarget);
  if (compatibility.ok === false) {
    // COMPAT_REFUSAL_DIAGNOSTICS: name the refusing feature for operators. Field names,
    // counts and the target profile only; never request content.
    log?.warn?.(
      "REQUEST_COMPATIBILITY",
      `pre-dispatch refusal ${JSON.stringify(
        describeRequestCompatibilityRefusal(body, compatibilityTarget, compatibility.code)
      )}`
    );
    return requestCompatibilityErrorResult(new RequestCompatibilityError(compatibility.code));
  }
  if (compatibility.adaptations.length > 0) {
    body = requireRequestCompatibility(body, compatibilityTarget).body;
  }
  const nativeClaudeServerSafeguards =
    serverSafeguardsRequest &&
    sourceFormat === FORMATS.CLAUDE &&
    supportsClaudeServerSafeguards(provider, targetFormat);
  const serverSafeguardsProtocolBody = nativeClaudeServerSafeguards
    ? serverSafeguardsInboundBody
    : null;
  if (serverSafeguardsRequest && !nativeClaudeServerSafeguards) {
    log?.warn?.(
      "CLAUDE_SERVER_SAFEGUARDS_UNAVAILABLE",
      `from_provider=claude to_provider=${provider} target_format=${targetFormat} ` +
        "consequence=client_classifier_fallback"
    );
  }

  const initialProviderRequest =
    body && typeof body === "object" && !Array.isArray(body)
      ? {
          ...(body as Record<string, unknown>),
          model:
            typeof (body as Record<string, unknown>).model === "string"
              ? (body as Record<string, unknown>).model
              : effectiveModel,
        }
      : body;

  // Track pending requests before slower optional enrichment (settings, logging,
  // compression) so internal usage/runtime counters stay accurate even when
  // upstream never returns response headers.
  // Use credentials.connectionId as a fallback so that requests without an
  // explicit session-level connectionId still register in the pendingRequests map.
  const pendingConnId = connectionId || credentials?.connectionId || null;
  const pendingRequestId =
    trackPendingRequest(model, provider, pendingConnId, true, {
      clientEndpoint: clientRawRequest?.endpoint || "/v1/chat/completions",
      clientRequest: clientRawRequest?.body ?? body,
      providerRequest: initialProviderRequest,
      stage: "registered",
      correlationId,
    }) || generateRequestId();

  // Initialize rate limit settings from persisted DB (once, lazy)
  await initializeRateLimits();

  // #3384: per-model interception rule (src/lib/db/interceptionRules.ts) overrides the
  // native-bypass defaults below when the operator explicitly configured it for this
  // provider/model pair; undefined falls through to the existing bypass logic.
  const interceptSearchOverride = resolveInterceptSearch(provider, effectiveModel);
  const { body: bodyWithWebSearchFallback, fallback: webSearchFallbackPlan } =
    prepareWebSearchFallbackBody(body as Record<string, unknown>, {
      provider,
      sourceFormat,
      targetFormat,
      nativeCodexPassthrough,
      interceptSearchOverride,
    });
  if (webSearchFallbackPlan.enabled) {
    body = bodyWithWebSearchFallback as typeof body;
    log?.info?.(
      "TOOLS",
      `Converted ${webSearchFallbackPlan.convertedToolCount} web_search tool(s) to OmniRoute fallback for ${provider}`
    );
  }
  // #7339: interceptFetch (Phase 3-4 of #3384) — same per-model rule + native-bypass
  // pattern as interceptSearch directly above.
  const interceptFetchOverride = resolveInterceptFetch(provider, effectiveModel);
  const { body: bodyWithWebFetchFallback, fallback: webFetchFallbackPlan } =
    prepareWebFetchFallbackBody(body as Record<string, unknown>, {
      provider,
      sourceFormat,
      targetFormat,
      nativeCodexPassthrough,
      interceptFetchOverride,
    });
  if (webFetchFallbackPlan.enabled) {
    body = bodyWithWebFetchFallback as typeof body;
    log?.info?.(
      "TOOLS",
      `Converted ${webFetchFallbackPlan.convertedToolCount} web_fetch tool(s) to OmniRoute fallback for ${provider}`
    );
  }
  const noLogEnabled = apiKeyInfo?.noLog === true;
  // Consolidate settings reads — fetch once, reuse throughout the request
  const settings = cachedSettings ?? (await getCachedSettings());
  // Opt-in tool-source diagnostics (#1825): summarize the request's tool definitions
  // (count + MCP/hosted/client source breakdown + first names) as a single debug line.
  if (settings.logToolSources === true) {
    const toolSummary = summarizeToolSources((body as { tools?: unknown }).tools);
    if (toolSummary) log?.debug?.("TOOLS", toolSummary);
  }
  // #1311 (opt-in): echo the client-requested alias/combo name in the response `model`
  // field instead of the upstream model, so strict clients (Claude Desktop) that validate
  // response.model === request.model stop rejecting alias/combo requests with a 401.
  // #3697: always echo it for Codex CLI clients on the Responses API — regardless of the
  // opt-in setting — since the Codex CLI status line/model button reads `response.model`
  // to display the active model + reasoning effort (e.g. `gpt-5.5-xhigh`). Detection is by
  // request headers (originator/User-Agent), not by the routed provider, so it still fires
  // when `codex/gpt-5.5-xhigh` is routed through a combo to a non-codex upstream.
  const isCodexResponsesEcho =
    (isResponsesEndpoint || sourceFormat === FORMATS.OPENAI_RESPONSES) &&
    isCodexOriginatedHeaders(clientRawRequest?.headers);
  const echoModel =
    (settings.echoRequestedModelName === true || isCodexResponsesEcho) &&
    typeof requestedModel === "string" &&
    requestedModel
      ? requestedModel
      : null;
  const detailedLoggingEnabled =
    !noLogEnabled &&
    (settings.call_log_pipeline_enabled === true ||
      settings.call_log_pipeline_enabled === "1" ||
      settings.call_log_pipeline_enabled === "true");
  const capturePipelineStreamChunks =
    detailedLoggingEnabled && getCallLogPipelineCaptureStreamChunks();
  const skillRequestId = generateRequestId();
  let compressionAnalyticsWritePromise: Promise<void> | null = null;
  // Compression usage-receipt attachment extracted to chatCore/compressionUsageReceipt.ts (#3501);
  // pass the in-flight analytics write + request id so behaviour stays byte-identical.
  const attachCompressionUsageReceiptAfterAnalytics = (
    usage: Record<string, unknown>,
    source: "provider" | "estimated" | "stream"
  ) =>
    attachCompressionUsageReceiptAfterAnalyticsFor(usage, source, {
      pendingWrite: compressionAnalyticsWritePromise,
      skillRequestId,
    });
  // #8249: raw header value, kept separate from `pipelineSessionId`'s skillRequestId fallback
  // below so call_logs.session_tag is only ever set when the caller explicitly supplied the
  // header — never synthesized from the internal per-request skillRequestId.
  const explicitSessionIdHeader =
    (clientRawRequest?.headers && typeof clientRawRequest.headers.get === "function"
      ? clientRawRequest.headers.get("x-omniroute-session-id")
      : getHeaderValueCaseInsensitive(
          clientRawRequest?.headers ?? null,
          "x-omniroute-session-id"
        )) || null;
  const pipelineSessionId = explicitSessionIdHeader || skillRequestId;
  // persistAttemptLogs extracted to chatCore/attemptLogging.ts (#3501); bind the per-request context
  // once so the 16 call sites keep passing only the per-attempt args (byte-identical).
  let nativeDispatchObservation: () => NativeDispatchObservation = () => ({
    version: 1,
    observed: false,
  });
  const persistAttemptLogs = (args: PersistAttemptLogsArgs) =>
    persistAttemptLogsFor(args, {
      traceId,
      provider,
      connectionId,
      model,
      skillRequestId,
      detailedLoggingEnabled,
      reqLogger,
      nativeDispatch: nativeDispatchObservation(),
      pendingRequestId,
      clientRawRequest,
      requestedModel,
      credentials,
      startTime,
      body,
      sourceFormat,
      targetFormat,
      comboName,
      comboStepId,
      comboExecutionKey,
      tokensCompressed,
      apiKeyInfo,
      noLogEnabled,
      correlationId,
      modelPinned,
      sessionTag: explicitSessionIdHeader,
    });

  // Primary path: merge client model id + alias target so config on either key applies; resolved
  // id wins on same header name. T5 family fallback uses only (nextModel, resolveModelAlias(next))
  // so A-model headers are not sent to B — see buildUpstreamHeadersForExecute.
  const connectionCustomUserAgent =
    credentials?.providerSpecificData &&
    typeof credentials.providerSpecificData === "object" &&
    typeof credentials.providerSpecificData.customUserAgent === "string"
      ? credentials.providerSpecificData.customUserAgent.trim()
      : "";

  // Upstream extra-header building extracted to chatCore/upstreamExecuteHeaders.ts (#3501); bind the
  // per-request inputs once and delegate so the existing call sites stay byte-identical.
  const buildUpstreamHeadersForExecute = (modelToCall: string): Record<string, string> =>
    buildUpstreamHeadersForExecuteFor({
      modelToCall,
      effectiveModel,
      provider,
      model,
      resolvedModel,
      sourceFormat,
      connectionCustomUserAgent,
      settings,
    });

  // Default to false unless client explicitly sets stream: true (OpenAI spec compliant)
  const acceptHeader =
    clientRawRequest?.headers && typeof clientRawRequest.headers.get === "function"
      ? clientRawRequest.headers.get("accept") || clientRawRequest.headers.get("Accept")
      : clientRawRequest?.headers?.["accept"] || clientRawRequest?.headers?.["Accept"];
  const streamUserAgent = [
    typeof userAgent === "string" ? userAgent : "",
    getHeaderValueCaseInsensitive(clientRawRequest?.headers ?? null, "user-agent") || "",
  ]
    .filter(Boolean)
    .join(" ");

  // Explicit per-request opt-in/out for the `</think>` close marker
  // (#5312 / #5245): `x-omniroute-thinking-marker: off` suppresses it for
  // reasoning_content-native clients (e.g. Cursor's OpenAI path) that the UA
  // allowlist does not cover; absent the header, the UA policy applies.
  const thinkingMarkerHeader = getHeaderValueCaseInsensitive(
    clientRawRequest?.headers ?? null,
    THINKING_MARKER_HEADER
  );

  const explicitStreamAlias = resolveExplicitStreamAlias(body);

  // Remove non-standard non-stream aliases before provider translation/execution.
  // They are accepted for compatibility at the OmniRoute API boundary only.
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    if (explicitStreamAlias !== undefined) {
      b.stream = explicitStreamAlias;
    }

    delete b.non_stream;
    delete b.disable_stream;
    delete b.disable_streaming;
    delete b.streaming;
  }

  // Codex /responses/compact is JSON-only: Codex CLI does not send stream=false,
  // so route shape must override the usual Accept/header fallback.
  // sourceFormat="claude" applies the Anthropic Messages spec default (stream=false
  // when body omits stream), preventing STREAM_EARLY_EOF on /v1/messages when
  // clients send Accept: */* without an explicit stream flag.
  // providerRequiresStreaming: providers with forceStream:true (cline/clinepass)
  // only implement upstream streaming — a non-streaming request returns
  // "generateText is not implemented" / an empty body. This flag forces the
  // UPSTREAM request to stream (see `upstreamStream` below), but it MUST NOT
  // force the client-facing `stream` flag: a stream:false client (e.g. the
  // model-test button, plain JSON API callers) still expects a JSON response.
  // The client-side `if (!stream)` branch drains the forced upstream SSE and
  // converts it back to JSON via readNonStreamingResponseBody. Passing this
  // flag into resolveStreamFlag would force `stream=true` and skip that
  // conversion, yielding STREAM_EARLY_EOF for JSON callers. (#2081, #6126)
  const providerRequiresStreaming = REGISTRY[provider]?.forceStream === true;
  const stream =
    nativeCodexPassthrough && isCompactResponsesEndpoint(endpointPath)
      ? false
      : resolveStreamFlag(body?.stream, acceptHeader, sourceFormat, {
          userAgent: streamUserAgent,
          streamDefaultMode: apiKeyInfo?.streamDefaultMode,
        });

  // `settings` is already consolidated once near the top of handleChatCore
  // (the "fetch once, reuse" const). A second `const settings` here was a
  // duplicate same-scope declaration that broke the esbuild/tsx transform
  // ("settings has already been declared") and the production build. Reuse it.
  credentials = applyCodexGlobalFastServiceTier(provider, credentials, settings, {
    model: requestedModel,
    body: body && typeof body === "object" ? (body as Record<string, unknown>) : null,
  });
  effectiveServiceTier = resolveEffectiveServiceTier(body);
  setGeminiThoughtSignatureMode(settings.antigravitySignatureCacheMode);
  const semanticCacheEnabled = settings.semanticCacheEnabled !== false;

  const reqLogger = await createRequestLogger(sourceFormat, targetFormat, model, {
    enabled: detailedLoggingEnabled,
    captureStreamChunks: capturePipelineStreamChunks,
    maxStreamChunkBytes: getCallLogPipelineMaxSizeBytes(),
    requestId: pendingRequestId,
    model,
    provider: provider || undefined,
    connectionId: connectionId || credentials?.connectionId || undefined,
  });
  const pendingScope = { id: pendingRequestId, model, provider, connectionId: pendingConnId };
  const providerRequestCapture = createPreparedRequestLogger(reqLogger, pendingScope, {
    originalBody: body,
  });
  nativeDispatchObservation = () => providerRequestCapture.nativeDispatch();
  // 0. Log client raw request (before format conversion)
  if (clientRawRequest) {
    reqLogger.logClientRawRequest(
      clientRawRequest.endpoint,
      clientRawRequest.body,
      clientRawRequest.headers
    );
  }
  const reasoningRouteDecision =
    body && typeof body === "object"
      ? (body as Record<string, unknown>)._omnirouteReasoningRouteTrace
      : null;
  if (reasoningRouteDecision) {
    reqLogger.logRouteDecision(reasoningRouteDecision);
    body = { ...(body as Record<string, unknown>) };
    delete (body as Record<string, unknown>)._omnirouteReasoningRouteTrace;
  }

  log?.debug?.("FORMAT", `${sourceFormat} → ${targetFormat} | stream=${stream}`);

  // ── Phase 9.1: Semantic cache check (temp=0, any streaming mode) ──
  const cacheHit = nativeClaudeServerSafeguards
    ? null
    : await checkSemanticCache({
        semanticCacheEnabled,
        body,
        clientRawRequest,
        model,
        provider,
        stream: !!stream,
        reqLogger,
        effectiveServiceTier,
        connectionId,
        startTime,
        log,
        persistAttemptLogs,
        apiKeyId: apiKeyInfo?.id ?? undefined,
      });
  if (cacheHit) {
    return cacheHit;
  }

  body = nativeClaudeServerSafeguards
    ? structuredClone(serverSafeguardsProtocolBody!)
    : sanitizeChatRequestBody(body, sourceFormat, targetFormat);
  // Per-request opt-out: clients that manage their own context send
  // `x-omniroute-no-memory: true` to skip memory+skills injection (a null owner
  // disables both branches in injectMemoryAndSkills). See PRD-2026-06-19-no-memory-header.
  const memoryOwnerId = nativeClaudeServerSafeguards
    ? null
    : isNoMemoryRequested(clientRawRequest?.headers ?? null)
      ? null
      : resolveMemoryOwnerId(apiKeyInfo as Record<string, unknown> | null);
  const injectionResult = nativeClaudeServerSafeguards
    ? { body, memorySettings: null }
    : await injectMemoryAndSkills({
        body,
        memoryOwnerId,
        provider,
        effectiveModel,
        sourceFormat,
        targetFormat,
        backgroundReason,
        log,
      });
  body = injectionResult.body;
  const memorySettings = injectionResult.memorySettings;
  // Keep the canonical pre-compaction request reversible in request-local memory.
  // This continuity workflow must retain history, system instructions and tools.
  // Retrieval returns a new clone so later transformations cannot alter the saved original.
  const retrieveFullContextOriginal =
    isCombo && retainsFullContext(comboName)
      ? (() => {
          const original = structuredClone(body);
          return () => structuredClone(original);
        })()
      : null;

  // Translate request (pass reqLogger for intermediate logging)
  // ── Proactive Context Compression (Phase 4) ──
  // Check if context exceeds 70% of limit and compress proactively before sending to provider.
  // This prevents "prompt too long" errors for large-but-not-full contexts.
  const compressionBody = body
    ? adaptBodyForCompression(body as Record<string, unknown>).body
    : null;
  const allMessages = compressionBody?.messages || body?.contents || body?.request?.contents || [];
  let cavemanOutputModeApplied = false;
  let cavemanOutputModeIntensity: string | null = null;
  let preCompressionBody: typeof body | null = null;
  let compressionResponseMeta: string | null = null;
  // Delegated Context Editing (Claude only): captured at the canonical compression
  // settings read below, then threaded to executor.execute() further down. Lives at
  // function scope because the read happens inside the per-message compression block.
  let contextEditingEnabled = false;
  // Hoisted to function scope (not just the compression-block scope below) so the
  // combo-resolved override survives to the final enforceOutputTokenBudget() call
  // further down — see #8378 (context limit resolved by the combo was silently
  // discarded because it only existed inside this `if` block).
  let contextLimit = getTokenLimit(provider, effectiveModel);
  if (
    !nativeClaudeServerSafeguards &&
    !retrieveFullContextOriginal &&
    body &&
    Array.isArray(allMessages) &&
    allMessages.length > 0
  ) {
    let estimatedTokens = estimateTokens(allMessages);
    const compressionSettingsResult = await resolveCompressionSettings(log);
    const compressionSettings: CompressionConfig | null = compressionSettingsResult.settings;
    // #8034 — operator-named model/endpoint exclusions bypass the whole pipeline, exactly
    // like compression being globally disabled, so the body is provably byte-identical.
    const compressionExcluded = isCompressionExcluded(
      { provider, model: effectiveModel },
      compressionSettings?.exclusions
    );
    let promptCompressionEnabled = compressionSettingsResult.enabled && !compressionExcluded;
    contextEditingEnabled = compressionSettingsResult.contextEditingEnabled;
    if (compressionExcluded) {
      void writeCompressionSkip(
        {
          stats: {
            originalTokens: estimatedTokens,
            compressedTokens: estimatedTokens,
            savingsPercent: 0,
            techniquesUsed: [],
            mode: "off",
            timestamp: Date.now(),
          },
          provider,
          effectiveModel,
          effectiveServiceTier,
          comboName,
          mode: "off",
          compressionComboId: null,
          skillRequestId,
          cavemanOutputModeApplied: false,
          cavemanOutputModeIntensity: null,
          log,
        },
        "excluded"
      );
    }

    // --- Modular Compression Pipeline (Phase 1 Lite + Phase 2 Standard/Caveman + Phase 3 Aggressive) ---
    // Runs BEFORE the existing reactive compressContext() to proactively reduce tokens.
    try {
      const {
        selectCompressionStrategy,
        selectCompressionPlan,
        enginesMapDerivesStackedPipeline,
        activeComboResolves,
        applyCompressionAsync,
        resolveCacheAwareConfig,
        formatCompressionMeta,
        buildNamedComboLookup,
        formatCompressionAnnotation,
      } = await import("../services/compression/strategySelector.ts");
      const { trackCompressionStats } = await import("../services/compression/stats.ts");
      let config: CompressionConfig = compressionSettings ?? {
        enabled: false,
        defaultMode: "off",
        autoTriggerTokens: 0,
        cacheMinutes: 5,
        preserveSystemPrompt: true,
        comboOverrides: {},
      };
      if (compressionExcluded) config = { ...config, enabled: false };
      if (!promptCompressionEnabled || !compressionSettings) {
        log?.debug?.("COMPRESSION", "Prompt compression disabled or unavailable");
      }
      let compressionComboKey = comboName ?? null;
      let compressionComboApplied = false;
      const applyCompressionComboConfig = (
        compressionCombo: RuntimeCompressionCombo | null,
        routingOverrideIds: string[] = []
      ): boolean => {
        if (!compressionCombo || compressionCombo.pipeline.length === 0) return false;
        const comboLanguagePacks = [
          ...new Set(
            compressionCombo.languagePacks
              .map((pack) => pack.trim())
              .filter((pack) => pack.length > 0)
          ),
        ];
        const comboOutputIntensity = (
          ["lite", "full", "ultra"].includes(compressionCombo.outputModeIntensity)
            ? compressionCombo.outputModeIntensity
            : (config.cavemanOutputMode?.intensity ?? "full")
        ) as "lite" | "full" | "ultra";
        const comboDefaultLanguage =
          comboLanguagePacks.find((pack) => pack === config.languageConfig?.defaultLanguage) ??
          comboLanguagePacks[0] ??
          config.languageConfig?.defaultLanguage ??
          "en";
        const comboOverrides = { ...(config.comboOverrides ?? {}) };
        for (const id of routingOverrideIds) {
          if (id) comboOverrides[id] = "stacked";
        }
        config = {
          ...config,
          compressionComboId: compressionCombo.id,
          stackedPipeline: compressionCombo.pipeline,
          languageConfig: {
            ...(config.languageConfig ?? {
              enabled: false,
              defaultLanguage: "en",
              autoDetect: true,
              enabledPacks: ["en"],
            }),
            enabled: true,
            defaultLanguage: comboDefaultLanguage,
            enabledPacks:
              comboLanguagePacks.length > 0
                ? comboLanguagePacks
                : (config.languageConfig?.enabledPacks ?? ["en"]),
          },
          cavemanOutputMode: {
            ...(config.cavemanOutputMode ?? {
              enabled: false,
              intensity: "full",
              autoClarity: true,
            }),
            enabled: compressionCombo.outputMode,
            intensity: comboOutputIntensity,
          },
          comboOverrides,
        };
        compressionComboApplied = true;
        return true;
      };
      if ((isCombo && comboName) || routingComboId) {
        try {
          const { getComboByName } = await import("../../src/lib/localDb");
          let comboConfig = await getComboByName(comboName);
          if (!comboConfig && comboName?.startsWith("combo/")) {
            comboConfig = await getComboByName(comboName.substring(6));
          }
          const comboRuntimeConfig =
            comboConfig?.config && typeof comboConfig.config === "object"
              ? (comboConfig.config as Record<string, unknown>)
              : {};
          const comboMode =
            typeof comboRuntimeConfig.compressionMode === "string"
              ? comboRuntimeConfig.compressionMode
              : typeof comboConfig?.compressionOverride === "string"
                ? comboConfig.compressionOverride
                : null;
          if (
            comboMode === "off" ||
            comboMode === "lite" ||
            comboMode === "standard" ||
            comboMode === "aggressive" ||
            comboMode === "ultra" ||
            comboMode === "rtk" ||
            comboMode === "stacked"
          ) {
            config = {
              ...config,
              comboOverrides: {
                ...(config.comboOverrides ?? {}),
                ...(comboName ? { [comboName]: comboMode } : {}),
                ...(comboConfig?.id ? { [String(comboConfig.id)]: comboMode } : {}),
              },
            };
            compressionComboKey = comboName;
          }
          const routingComboIds = [
            comboConfig?.id,
            comboName,
            routingComboId,
            comboName?.startsWith("combo/") ? comboName.substring(6) : null,
          ].filter((id): id is string => typeof id === "string" && id.length > 0);
          if (routingComboIds.length > 0) {
            const { getCompressionComboForRoutingCombo } =
              await import("../../src/lib/db/compressionCombos.ts");
            const assignedCompressionCombo =
              routingComboIds
                .map((id) => getCompressionComboForRoutingCombo(id))
                .find((combo) => combo !== null) ?? null;
            if (
              applyCompressionComboConfig(
                assignedCompressionCombo as RuntimeCompressionCombo | null,
                routingComboIds
              )
            ) {
              compressionComboKey = comboName;
            }
          }
        } catch (err) {
          log?.debug?.(
            "COMPRESSION",
            "Combo compression override lookup skipped: " +
              (err instanceof Error ? err.message : String(err))
          );
        }
      }
      let namedCombos: Record<string, CompressionPipelineStep[]> = {};
      try {
        const { listCompressionCombos } = await import("../../src/lib/db/compressionCombos.ts");
        namedCombos = buildNamedComboLookup(listCompressionCombos());
      } catch (err) {
        log?.debug?.(
          "COMPRESSION",
          "Named combos load skipped: " + (err instanceof Error ? err.message : String(err))
        );
      }
      // Phase 3: per-request override. Unknown values fall through in the resolver (never error).
      const compressionHeader = resolveCompressionHeader(clientRawRequest?.headers ?? null);
      if (compressionHeader) {
        log?.debug?.("COMPRESSION", `x-omniroute-compression header: ${compressionHeader}`);
      }
      const connectionCacheOverride = resolveConnectionCacheOverride(
        credentials?.providerSpecificData
      );
      const modeBeforeOutputTransform = selectCompressionStrategy(
        config,
        compressionComboKey,
        estimatedTokens,
        body as Record<string, unknown>,
        { provider, targetFormat, model: effectiveModel, connectionCacheOverride },
        namedCombos,
        compressionHeader
      );
      if (
        modeBeforeOutputTransform === "stacked" &&
        !compressionComboApplied &&
        !config.compressionComboId &&
        isBuiltinStackedPipeline(config.stackedPipeline) &&
        // Don't let the legacy default combo override a panel-configured engines map: when the
        // operator's explicit engines derive their own stacked pipeline, that pipeline (applied
        // below from compressionPlan.stackedPipeline) is authoritative. Legacy/backfilled
        // installs (enginesExplicit false) still fall through to the seeded default combo.
        !enginesMapDerivesStackedPipeline(config) &&
        // Never let the legacy seeded default combo shadow the operator's active profile.
        !activeComboResolves(config, namedCombos)
      ) {
        try {
          const { getDefaultCompressionCombo } =
            await import("../../src/lib/db/compressionCombos.ts");
          const defaultCompressionCombo = getDefaultCompressionCombo();
          if (
            isStackedCompressionCombo(defaultCompressionCombo as RuntimeCompressionCombo | null) &&
            applyCompressionComboConfig(defaultCompressionCombo as RuntimeCompressionCombo | null)
          ) {
            log?.debug?.(
              "COMPRESSION",
              `Default compression combo applied: ${defaultCompressionCombo?.id}`
            );
          }
        } catch (err) {
          log?.debug?.(
            "COMPRESSION",
            "Default compression combo lookup skipped: " +
              (err instanceof Error ? err.message : String(err))
          );
        }
      }
      // Phase 4A: unified output styles (supersedes cavemanOutputMode via the back-compat shim).
      let outputStyleResult:
        import("../services/compression/outputStyles/apply.ts").OutputStylesResult | null = null;
      if (config.enabled && compressionHeader?.trim().toLowerCase() !== "off") {
        try {
          const { resolveOutputStyleSelection } =
            await import("../services/compression/outputStyles/backCompat.ts");
          const selection = resolveOutputStyleSelection(config);
          if (selection.length > 0) {
            const { applyOutputStyles } =
              await import("../services/compression/outputStyles/apply.ts");
            const outputStyleLanguage =
              config.languageConfig?.enabled === true
                ? config.languageConfig.defaultLanguage
                : "en";
            outputStyleResult = applyOutputStyles(
              body as Parameters<typeof applyOutputStyles>[0],
              selection,
              outputStyleLanguage
            );
            if (outputStyleResult.applied) {
              body = outputStyleResult.body as typeof body;
              cavemanOutputModeApplied = true;
              cavemanOutputModeIntensity =
                outputStyleResult.appliedStyles?.map((s) => `${s.id}:${s.level}`).join(",") ?? null;
              estimatedTokens = estimateTokens(body?.messages ?? body?.input ?? []);
              log?.debug?.("COMPRESSION", "Output styles applied");
            } else if (
              outputStyleResult.skippedReason &&
              outputStyleResult.skippedReason !== "no_styles"
            ) {
              log?.debug?.(
                "COMPRESSION",
                `Output styles skipped: ${outputStyleResult.skippedReason}`
              );
            }
          }
        } catch (err) {
          log?.debug?.(
            "COMPRESSION",
            "Output styles skipped: " + (err instanceof Error ? err.message : String(err))
          );
        }
      }
      const compressionInputBody = body as Record<string, unknown>;
      // Adaptive context-budget (Sub-project C): model context window + request max_tokens drive
      // the budget target. getTokenLimit is already imported; provider/effectiveModel resolved above.
      const adaptiveModelContextLimit =
        provider && effectiveModel ? getTokenLimit(provider, effectiveModel) : null;
      const requestMaxTokens =
        typeof (compressionInputBody as Record<string, unknown>)?.max_tokens === "number"
          ? ((compressionInputBody as Record<string, unknown>).max_tokens as number)
          : null;
      let adaptiveTelemetry:
        import("../services/compression/adaptiveCompression/types.ts").AdaptiveTelemetry | null =
        null;
      const compressionPlan = selectCompressionPlan(
        config,
        compressionComboKey,
        estimatedTokens,
        compressionInputBody,
        { provider, targetFormat, model: effectiveModel, connectionCacheOverride },
        namedCombos,
        compressionHeader,
        {
          modelContextLimit: adaptiveModelContextLimit,
          requestMaxTokens: requestMaxTokens,
          onAdaptive: (t) => {
            adaptiveTelemetry = t;
          },
        }
      );
      const mode = compressionPlan.mode as CompressionConfig["defaultMode"];
      if (adaptiveTelemetry && adaptiveTelemetry.fit === false) {
        log?.warn?.(
          "COMPRESSION",
          `adaptive budget-exceeded: target=${adaptiveTelemetry.target} headroomAfter=${adaptiveTelemetry.headroomAfter} stages=${adaptiveTelemetry.stagesApplied.join(",")} (best-effort plan sent, content preserved)`
        );
      }
      compressionResponseMeta = formatCompressionMeta(compressionPlan);
      // When the per-engine toggle map derives a stacked pipeline (and no named/routing
      // combo already set config.stackedPipeline), feed that derived pipeline through so
      // applyCompressionAsync (which reads config.stackedPipeline for stacked mode) runs the
      // engines the operator actually toggled on instead of the built-in rtk+caveman default.
      if (
        mode === "stacked" &&
        compressionPlan.stackedPipeline.length > 0 &&
        !compressionComboApplied &&
        !config.compressionComboId
      ) {
        config = {
          ...config,
          stackedPipeline: compressionPlan.stackedPipeline as CompressionConfig["stackedPipeline"],
        };
      }
      let compressionAnalyticsRecorded = false;
      if (mode !== "off") {
        // #3890: in a caching context, never compress the system prompt (cacheable prefix)
        // even if the operator disabled preserveSystemPrompt — honors the cache-aware flag
        // that selectCompressionStrategy can only partially apply via the mode string.
        const cacheCtx = { provider, targetFormat, model: effectiveModel, connectionCacheOverride };
        const compressionConfig = resolveCacheAwareConfig(config, compressionInputBody, cacheCtx);
        const compressionPrincipalId = apiKeyInfo?.id ? String(apiKeyInfo.id) : undefined;
        const compressionOptions = {
          model: effectiveModel,
          // #7237: feed the AUTHORITATIVE capability (model spec / models.dev sync / DB
          // override, with the conservative model-id fragment heuristic only as its
          // last-resort fallback) instead of calling the heuristic directly here. The
          // heuristic alone wrongly returned false for e.g. gpt-5.5 (registered
          // supportsVision:true in modelSpecs but absent from the deliberately-conservative
          // fragment list), and lite.ts's gate (`supportsVision !== false`) treated that
          // false as "strip every image_url block". Resolves to `null` for genuinely unknown
          // models, which is intentionally NOT `false` so the gate still preserves images.
          supportsVision: getResolvedModelCapabilities({ provider, model: effectiveModel })
            .supportsVision,
          // Rotas diretas oficiais ('anthropic' API key e 'claude' OAuth) vs agregadores:
          // o engine omniglyph exige 'direct' — agregadores redimensionam imagens
          // (medido 2026-07-06). OAuth 'claude' é rota direta oficial (#7863).
          providerTransport:
            provider === "anthropic" || provider === "claude"
              ? ("direct" as const)
              : ("aggregator" as const),
          config: compressionConfig,
          cachingContext: cacheCtx,
          principalId: compressionPrincipalId,
          // F3.3: stream per-engine progress live (best-effort) before compression.completed.
          onEngineStep: (s) => {
            try {
              const stepPayload = {
                requestId: traceId,
                comboId: null,
                mode,
                stepIndex: s.stepIndex,
                totalSteps: s.totalSteps,
                engine: s.engine,
                state: s.state,
                originalTokens: s.originalTokens,
                compressedTokens: s.compressedTokens,
                savingsPercent: s.savingsPercent,
                ...(s.durationMs !== undefined ? { durationMs: s.durationMs } : {}),
                timestamp: Date.now(),
              };
              emit("compression.step", stepPayload);
              void forwardDashboardEventToLiveWs("compression.step", stepPayload);
            } catch (_stepErr) {
              // best-effort live event — never fail the request
            }
          },
        };
        const runCompression = (input: Record<string, unknown>) =>
          applyCompressionAsync(input, mode, compressionOptions);
        let result: CompressionResult;
        if (compressionConfig.liveZone?.enabled === true) {
          const { applyLiveZoneCompression } = await import("../services/compression/liveZone.ts");
          const explicitSessionId =
            clientRawRequest?.headers && typeof clientRawRequest.headers.get === "function"
              ? clientRawRequest.headers.get("x-omniroute-session-id")
              : getHeaderValueCaseInsensitive(
                  clientRawRequest?.headers ?? null,
                  "x-omniroute-session-id"
                );
          const liveZoneSessionId =
            explicitSessionId ||
            generateSessionId(compressionInputBody, {
              provider,
              connectionId: getCurrentConnectionId() ?? undefined,
            }) ||
            undefined;
          result = await applyLiveZoneCompression(
            compressionInputBody,
            {
              principalId: compressionPrincipalId,
              sessionId: liveZoneSessionId,
              variant: {
                mode,
                provider,
                model: effectiveModel,
                config: compressionConfig,
                cachePrefix: {
                  system: compressionInputBody.system,
                  systemInstruction: compressionInputBody.systemInstruction,
                  system_instruction: compressionInputBody.system_instruction,
                  instructions: compressionInputBody.instructions,
                  tools: compressionInputBody.tools,
                  toolChoice: compressionInputBody.tool_choice,
                },
              },
              ttlMinutes: compressionConfig.cacheMinutes,
            },
            runCompression
          );
        } else {
          result = await runCompression(compressionInputBody);
        }
        if (result.stats) {
          const annotation = formatCompressionAnnotation(result.stats);
          if (annotation) {
            compressionResponseMeta = `${compressionResponseMeta}; ${annotation}`;
          }
          if (result.compressed) {
            body = result.body as typeof body;
            estimatedTokens = result.stats.compressedTokens;
            tokensCompressed = Math.max(
              0,
              result.stats.originalTokens - result.stats.compressedTokens
            );
          }

          // Fire-and-forget: emit live compression event for dashboard (U5).
          // Guard: only emit when compression actually ran and produced stats.
          if (result.compressed && result.stats) {
            try {
              const compressionCompletedPayload = {
                requestId: traceId,
                comboId: result.stats.compressionComboId ?? null,
                mode,
                originalTokens: result.stats.originalTokens,
                compressedTokens: result.stats.compressedTokens,
                savingsPercent: result.stats.savingsPercent,
                // Single-engine modes leave engineBreakdown empty; synthesize a 1-entry
                // breakdown so the studio shows a real engine node instead of an empty pipeline.
                engineBreakdown: ensureEngineBreakdown(result.stats),
                validationWarnings: result.stats.validationWarnings,
                fallbackApplied: result.stats.fallbackApplied,
                ...(adaptiveTelemetry ? { adaptive: adaptiveTelemetry } : {}),
                timestamp: Date.now(),
              };
              emit("compression.completed", compressionCompletedPayload);
              void forwardDashboardEventToLiveWs(
                "compression.completed",
                compressionCompletedPayload
              );
            } catch (_emitErr) {
              // never propagate into the hot path — but log like the sibling
              // fire-and-forget blocks so a throwing event bus isn't fully silent.
              log?.debug?.(
                "COMPRESSION",
                "compression.completed emit skipped: " +
                  (_emitErr instanceof Error ? _emitErr.message : String(_emitErr))
              );
            }
          }

          if (result.compressed || result.stats.fallbackApplied || cavemanOutputModeApplied) {
            trackCompressionStats(result.stats);
            compressionAnalyticsRecorded = true;
            compressionAnalyticsWritePromise = writeCompressionAnalytics({
              stats: result.stats,
              provider,
              effectiveModel,
              effectiveServiceTier,
              comboName,
              mode,
              compressionComboId: config.compressionComboId,
              skillRequestId,
              cavemanOutputModeApplied,
              cavemanOutputModeIntensity,
              log,
            });
            await compressionAnalyticsWritePromise;
          } else {
            // Compression was attempted (mode active, engines ran) but produced no
            // recordable saving — e.g. a Stacked RTK→Caveman pipeline on already-compact
            // context. Record a skip row so analytics can distinguish "ran but saved
            // nothing" from "never ran" instead of dropping it silently (#4268).
            compressionAnalyticsRecorded = true;
            compressionAnalyticsWritePromise = writeCompressionSkip(
              {
                stats: result.stats,
                provider,
                effectiveModel,
                effectiveServiceTier,
                comboName,
                mode,
                compressionComboId: config.compressionComboId,
                skillRequestId,
                cavemanOutputModeApplied,
                cavemanOutputModeIntensity,
                log,
              },
              "no_savings"
            );
            await compressionAnalyticsWritePromise;
          }

          if (result.compressed) {
            recordCompressionCacheStats({
              compressionInputBody,
              provider,
              targetFormat,
              effectiveModel,
              mode,
              stats: result.stats,
              connectionCacheOverride,
              log,
            });
            log?.info?.(
              "COMPRESSION",
              `Prompt compressed (${mode}): ${result.stats.originalTokens} -> ${result.stats.compressedTokens} tokens (${result.stats.savingsPercent}% saved, techniques: ${result.stats.techniquesUsed.join(",")})`
            );
          }
        }
      }
      if (cavemanOutputModeApplied && !compressionAnalyticsRecorded) {
        compressionAnalyticsWritePromise = writeCavemanOutputAnalytics({
          comboName,
          provider,
          compressionComboId: config.compressionComboId,
          estimatedTokens,
          skillRequestId,
          cavemanOutputModeIntensity,
          log,
        });
        await compressionAnalyticsWritePromise;
      }
      emitOutputStyleTelemetry({
        outputStyleResult,
        skillRequestId,
        traceId,
        effectiveModel,
        provider,
        compressionComboId: config.compressionComboId,
        estimatedTokens,
        log,
      });
    } catch (err) {
      log?.warn?.(
        "COMPRESSION",
        "Compression pipeline error (non-fatal): " +
          (err instanceof Error ? err.message : String(err))
      );
    }
    // --- End Modular Compression Pipeline ---

    if (!promptCompressionEnabled) {
      log?.debug?.(
        "CONTEXT",
        "Prompt Compression engines disabled; reactive context compaction still applies when over threshold"
      );
    }
    if (isCombo && comboName) {
      log?.info?.("CONTEXT", `Attempting to resolve combo limits for comboName=${comboName}`);
      try {
        const { getComboByName } = await import("../../src/lib/localDb");
        const { resolveComboTargets } = await import("../services/combo.ts");
        let comboConfig = await getComboByName(comboName);
        if (!comboConfig && comboName.startsWith("combo/")) {
          comboConfig = await getComboByName(comboName.substring(6));
        }
        let comboTargetLimits: number[] = [];
        if (comboConfig) {
          const allCombosData = await getCombosCached();
          const targets = resolveComboTargets(
            comboConfig as unknown as { name: string; models: unknown[] },
            allCombosData as unknown as { name: string; models: unknown[] }[]
          );
          comboTargetLimits = targets.map((t: { modelStr?: string; provider?: string }) =>
            // Fall back to ResolvedComboTarget.provider when modelStr lacks a
            // provider/ prefix — parseModel alone returns provider:null (#8716).
            getComboTargetTokenLimit({
              modelStr: t.modelStr,
              provider: t.provider,
            })
          );
        }
        // chatCore executes per concrete target (handleSingleModel resolves
        // provider/effectiveModel before delegating). Compress against THIS
        // target's window; min(...allTargets) is only a defensive fallback —
        // the old unconditional min compressed a 1M-target request at the
        // smallest sibling's window ("agent keeps forgetting things").
        const resolved = resolveComboContextLimit({
          provider,
          model: effectiveModel,
          comboTargetLimits,
        });
        contextLimit = resolved.limit;
        log?.info?.(
          "CONTEXT",
          `Combo context limit: ${resolved.limit} (source=${resolved.source})`
        );
      } catch (err) {
        log?.warn?.("CONTEXT", "Failed to resolve combo limits for compression: " + err);
      }
    }

    const COMPRESSION_THRESHOLD = 0.7;
    let reservedTokens = 0;
    if (Array.isArray(body.tools)) {
      reservedTokens = estimateTokens(body.tools);
    }
    const threshold = Math.max(
      1,
      Math.floor((Math.max(1, contextLimit) - reservedTokens) * COMPRESSION_THRESHOLD)
    );

    log?.debug?.(
      "CONTEXT",
      `Checking compression: ${estimatedTokens} tokens vs ${threshold} threshold (${contextLimit} limit, ${reservedTokens} reserved)`
    );

    // Capture pre-compression body so translators can access original message
    // content even after compression alters it (e.g. stable Kiro conversationId).
    preCompressionBody = body;

    // Reactive context compaction is independent of optional prompt-compression
    // engines (Caveman/RTK). Codex Desktop / Responses clients need this path even
    // when those engines are off, otherwise multi-turn image sessions hard-reject
    // at the budget check below (#8560).
    if (estimatedTokens > threshold) {
      log?.info?.(
        "CONTEXT",
        `Proactive compression triggered: ${estimatedTokens} tokens > ${threshold} threshold (${contextLimit} limit)`
      );

      // Adapt Responses `input[]` → messages so compressContext can run, then restore.
      const ctxAdapter = adaptBodyForCompression(body as Record<string, unknown>);
      const compressionResult = compressContext(ctxAdapter.body, {
        provider,
        model: effectiveModel,
        maxTokens: threshold,
        reserveTokens: 0,
      });

      if (compressionResult.compressed && compressionResult.body) {
        body = ctxAdapter.adapted
          ? ctxAdapter.restore(compressionResult.body as Record<string, unknown>, {
              dropMissingMappedItems: true,
            })
          : compressionResult.body;
        const stats = compressionResult.stats;
        tokensCompressed = Math.max(0, (stats?.original ?? 0) - (stats?.final ?? 0));
        const layersInfo =
          stats && "layers" in stats && Array.isArray(stats.layers)
            ? ` (layers: ${stats.layers.map((l: { name: string }) => l.name).join(", ")})`
            : "";

        log?.info?.(
          "CONTEXT",
          `Context compressed: ${stats.original} → ${stats.final} tokens${layersInfo}`
        );

        logAuditEvent({
          action: "context.proactive_compression",
          actor: apiKeyInfo?.name || "system",
          target: connectionId || provider || "chat",
          details: {
            provider,
            model: effectiveModel,
            original_tokens: stats.original,
            final_tokens: stats.final,
            layers: "layers" in stats ? stats.layers : undefined,
          },
        });
      } else {
        log?.debug?.("CONTEXT", `Compression not applied: context already fits within target`);
      }
    }
  } else {
    log?.debug?.(
      "CONTEXT",
      `Skipping compression check: body=${!!body}, hasMessages=${Array.isArray(allMessages)}`
    );
  }

  // Re-check the concrete target after all compression passes. Combo compatibility
  // filtering is advisory and may preserve an all-incompatible pool; this is the
  // hard boundary that prevents a too-large prompt (or a negative token budget)
  // from reaching an OpenAI-compatible upstream such as NVIDIA NIM.

  if (retrieveFullContextOriginal) body = retrieveFullContextOriginal();
  let finalEstimatedInputTokens = estimateFullInputTokens(body as Record<string, unknown>);
  // Reuse the already-resolved `contextLimit` (may have been narrowed to the
  // per-target combo window above, resolveComboContextLimit) instead of a bare
  // getTokenLimit(provider, effectiveModel) re-fetch, which would silently
  // discard that combo-aware override and re-widen the last-resort budget.
  const finalContextLimit = contextLimit;
  const toolsReserve = Array.isArray(body?.tools) ? estimateTokens(body.tools) : 0;

  // Last-resort compaction against the concrete input budget (not the 70% threshold).
  // Covers cases where the proactive pass was skipped or still left the request oversized (#8560).
  if (
    !nativeClaudeServerSafeguards &&
    !retrieveFullContextOriginal &&
    finalEstimatedInputTokens >= finalContextLimit &&
    body
  ) {
    const lastResortTarget = Math.max(1, finalContextLimit - toolsReserve - 1);
    const lastResortAdapter = adaptBodyForCompression(body as Record<string, unknown>);
    const lastResortResult = compressContext(lastResortAdapter.body, {
      provider,
      model: effectiveModel,
      maxTokens: lastResortTarget,
      reserveTokens: 0,
    });
    if (lastResortResult.compressed && lastResortResult.body) {
      body = lastResortAdapter.adapted
        ? lastResortAdapter.restore(lastResortResult.body as Record<string, unknown>, {
            dropMissingMappedItems: true,
          })
        : lastResortResult.body;
      finalEstimatedInputTokens = estimateFullInputTokens(body as Record<string, unknown>);
      log?.info?.(
        "CONTEXT",
        `Last-resort context compaction: ${lastResortResult.stats?.original} → ${lastResortResult.stats?.final} tokens ` +
          `(re-estimated input ${finalEstimatedInputTokens}, limit ${finalContextLimit})`
      );
    }
  }

  // Key the lookup by { provider, model } — the bare-string form resolves to
  // `provider: null`, which skips both the registry cap and the operator's
  // `max_token` capability override (#6524), the documented escape hatch for a
  // wrong synced `limit_output`. Clamping against a stale spec while the operator
  // raised the ceiling would silently truncate output.
  if (!nativeClaudeServerSafeguards) {
    const modelOutputCap = toPositiveInteger(
      getExplicitModelOutputCap({ provider, model: effectiveModel })
    );
    const outputBudget = enforceOutputTokenBudget(
      body as Record<string, unknown>,
      finalEstimatedInputTokens,
      finalContextLimit,
      targetFormat === FORMATS.CLAUDE && sourceFormat !== FORMATS.CLAUDE ? DEFAULT_MAX_TOKENS : 0,
      modelOutputCap
    );
    if (!outputBudget.ok) {
      const message =
        `prompt is too long: Input exceeds the context window for ${provider}/${effectiveModel}: ` +
        `estimated ${outputBudget.estimatedInputTokens} input tokens, limit ${outputBudget.contextLimit}. ` +
        "Reduce the prompt or route to a model with a larger context window.";
      log?.warn?.("CONTEXT", message);
      trackPendingRequest(model, provider, connectionId, false);
      return createErrorResult(
        HTTP_STATUS.BAD_REQUEST,
        message,
        null,
        "context_length_exceeded",
        "invalid_request_error"
      );
    }
    if (outputBudget.adjustedFields.length > 0) {
      // A field can also be adjusted by *removal* (invalid/non-positive value), which
      // the cap did not cause — so state the ceiling in effect rather than claiming
      // the cap drove this particular adjustment.
      const modelCapIsBinding =
        modelOutputCap != null && modelOutputCap < outputBudget.availableOutputTokens;
      log?.info?.(
        "CONTEXT",
        `Adjusted invalid or oversized output token fields (${outputBudget.adjustedFields.join(", ")}); ` +
          `${outputBudget.availableOutputTokens} tokens remain for output` +
          (modelCapIsBinding
            ? ` (output ceiling in effect: ${modelOutputCap}, ${provider}/${effectiveModel}'s own cap)`
            : "")
      );
    }
    body = outputBudget.body;
  }

  let translatedBody = body;
  const isClaudePassthrough = sourceFormat === FORMATS.CLAUDE && targetFormat === FORMATS.CLAUDE;
  const isClaudeCodeCompatible = isClaudeCodeCompatibleProvider(provider);
  const isClaudeCodeSemanticPassthrough = isClaudeCodeSemanticPassthroughRequest({
    provider,
    sourceFormat,
    targetFormat,
    headers: clientRawRequest?.headers,
    userAgent,
  });
  // `forceStream` providers (e.g. Cline / ClinePass) only implement upstream
  // streaming — a non-streaming request returns "generateText is not implemented"
  // / an empty body. Force the upstream request to stream even when the client
  // wants JSON; the non-streaming branch below accumulates the SSE and converts
  // it back to JSON (same mechanism already used for Claude-Code-compatible
  // providers via isClaudeCodeCompatible).
  // ROUTING_DEADLINE_STREAM_UPGRADE (default off, see upstreamStall.ts): a stream:false OpenAI
  // format combo attempt that holds the streaming fallback reservation (deadline-aware route,
  // stall failover permitted) streams upstream, so a model that sends nothing is cut at the
  // half-budget first-event cap instead of holding the whole route budget. The client still
  // gets JSON: the !stream drain below converts the SSE, as it does for forceStream providers.
  const deadlineStreamUpgrade =
    isCombo &&
    !stream &&
    !isClaudeCodeCompatible &&
    !providerRequiresStreaming &&
    targetFormat === FORMATS.OPENAI &&
    isDeadlineStreamUpgradeEnabled() &&
    getRoutingStreamFallbackDeadlineAt() !== undefined;
  const upstreamStream =
    stream || isClaudeCodeCompatible || providerRequiresStreaming || deadlineStreamUpgrade;
  // ROUTING_STALL_DEADLINE_MS (default off): a combo attempt whose upstream call streams must
  // produce its first event within the deadline or it is aborted, recorded against the model as
  // 504 upstream_stalled, and the combo moves on. Not applied to non-streaming upstream calls,
  // which legitimately send nothing until the whole answer is done (see upstreamStall.ts),
  // except a structured text attempt given a trusted fallback reservation by the routing guard.
  // A streaming attempt on a deadline-aware route may get its own reservation
  // (DEADLINE_AWARE_FIRST_EVENT_V1, see upstreamStall.ts and routingAttemptSafety.ts).
  const fallbackDeadlineAt = upstreamStream
    ? getRoutingStreamFallbackDeadlineAt()
    : getRoutingFallbackDeadlineAt();
  const upstreamStall = createUpstreamStallWatch({
    deadlineMs:
      isCombo && (upstreamStream || fallbackDeadlineAt) ? resolveRoutingStallDeadlineMs() : 0,
    fallbackDeadlineAt,
    provider: provider || "unknown",
    model: model || "unknown",
    log,
  });
  let ccSessionId: string | null = null;
  const stripTypes = getStripTypesForProviderModel(provider || "", model || "");

  if (
    !nativeClaudeServerSafeguards &&
    Array.isArray(translatedBody?.messages) &&
    stripTypes.length > 0
  ) {
    const stripResult = stripIncompatibleMessageContent(translatedBody.messages, stripTypes);
    if (stripResult.removedParts > 0) {
      translatedBody = {
        ...translatedBody,
        messages: stripResult.messages,
      };
      log?.warn?.(
        "CONTENT",
        `Stripped ${stripResult.removedParts} incompatible content part(s) for ${provider}/${model}`
      );
    }
  }

  // Determine if we should preserve client-side cache_control headers
  // Fetch settings from DB to get user preference
  const cacheControlMode = await getCacheControlSettings().catch(() => "auto" as const);
  const connectionCacheOverride = resolveConnectionCacheOverride(credentials?.providerSpecificData);
  const preserveCacheControl = shouldPreserveCacheControl({
    userAgent,
    isCombo,
    comboStrategy,
    targetProvider: provider,
    targetFormat,
    settings: { alwaysPreserveClientCache: cacheControlMode },
    connectionCacheOverride,
  });

  if (preserveCacheControl) {
    log?.debug?.(
      "CACHE",
      `Preserving client cache_control (client=${userAgent?.substring(0, 20)}, combo=${isCombo}, strategy=${comboStrategy}, provider=${provider})`
    );
  }

  // extractSystemMessagesToBody + normalizeClaudeUpstreamMessages extracted to
  // chatCore/claudeUpstreamMessages.ts (#3501); bind `log` once so the call sites stay byte-identical.
  const normalizeClaudeUpstreamMessages = (
    payload: Record<string, unknown>,
    options?: { preserveToolResultBlocks?: boolean }
  ) => normalizeClaudeUpstreamMessagesFor(payload, options, log);

  const sourceToolSchemas = extractToolSchemaMap(body);

  try {
    if (nativeClaudeServerSafeguards) {
      translatedBody = structuredClone(serverSafeguardsProtocolBody!);
      log?.debug?.("FORMAT", "native Claude server-safeguards protocol relay enabled");
    } else if (nativeCodexPassthrough) {
      translatedBody = { ...body, _nativeCodexPassthrough: true };
      log?.debug?.("FORMAT", "native codex passthrough enabled");
    } else if (isClaudeCodeCompatible) {
      let normalizedForCc = { ...body };

      // Claude Code-compatible providers expect Anthropic Messages-shaped payloads,
      // but we extract only role/text/max_tokens/effort from an OpenAI-like view first.
      if (sourceFormat === FORMATS.CLAUDE && isClaudeCodeSemanticPassthrough) {
        log?.debug?.("FORMAT", "claude-code semantic passthrough enabled for compatible bridge");
      } else if (sourceFormat !== FORMATS.OPENAI) {
        const normalizeToolCallId = getModelNormalizeToolCallId(
          provider || "",
          model || "",
          sourceFormat
        );
        const preserveDeveloperRole = getModelPreserveOpenAIDeveloperRole(
          provider || "",
          model || "",
          sourceFormat
        );
        normalizedForCc = translateRequest(
          sourceFormat,
          FORMATS.OPENAI,
          model,
          { ...body },
          stream,
          credentials,
          provider,
          reqLogger,
          {
            normalizeToolCallId,
            preserveDeveloperRole,
            preserveCacheControl,
            copilotClient: copilotCompatibleReasoning,
          }
        );
      }

      ccSessionId = resolveClaudeCodeCompatibleSessionId(clientRawRequest?.headers);
      const ccRequestDefaults = getClaudeCodeCompatibleRequestDefaults(
        credentials?.providerSpecificData
      );
      translatedBody = buildClaudeCodeCompatibleRequest({
        sourceBody: body,
        normalizedBody: normalizedForCc,
        claudeBody: sourceFormat === FORMATS.CLAUDE ? body : null,
        model,
        stream: upstreamStream,
        sessionId: ccSessionId,
        cwd: process.cwd(),
        now: new Date(),
        preserveCacheControl,
        preserveClaudeMessages: sourceFormat === FORMATS.CLAUDE && isClaudeCodeSemanticPassthrough,
        summarizeThinking: ccRequestDefaults.summarizeThinking === true,
      });
      log?.debug?.("FORMAT", "claude-code-compatible bridge enabled");

      if (isClaudeCodeSemanticPassthrough) {
        // Semantic passthrough: only lift system/developer role messages
        // without converting file/document blocks, tool history, etc.
        extractSystemRoleMessages(translatedBody);
      } else {
        // Non-CC path: full normalization including content type conversion.
        normalizeClaudeUpstreamMessages(translatedBody, { preserveToolResultBlocks: true });
      }
    } else if (isClaudePassthrough) {
      // Pure passthrough: forward the body as-is without OpenAI round-trip.
      // The Claude→OpenAI→Claude double translation was lossy and corrupted
      // payloads at high context (150+ msgs, 100+ tools). Fix: #1359.
      // Claude Code sends well-formed Messages API payloads — trust them
      // regardless of combo strategy or cache_control settings.
      translatedBody = { ...body };
      translatedBody._disableToolPrefix = true;

      // Sanitize historical thinking-block signatures for Anthropic-native Claude OAuth.
      // Only Anthropic's first-party API validates these signatures (token-bound); third-party
      // Claude-shape providers do not. See redactPassthroughThinkingSignatures + issue #2454.
      if (provider === "claude") {
        translatedBody.messages = redactPassthroughThinkingSignatures(
          translatedBody.messages,
          DEFAULT_THINKING_CLAUDE_SIGNATURE,
          translatedBody.thinking
        ) as typeof translatedBody.messages;

        // Anthropic API rejects requests with both temperature and top_p.
        // VS Code Claude extension and similar clients send both; strip top_p.
        if (translatedBody.temperature !== undefined && translatedBody.top_p !== undefined) {
          delete translatedBody.top_p;
        }
      }

      // Fix #2468: always extract role:"system" → top-level system.
      // The semantic passthrough correctly skips the Claude→OpenAI→Claude
      // round-trip, but even pure Claude bodies may carry system content as
      // role:"system" messages rather than the top-level system field, which
      // Anthropic's Messages API now rejects with a 400.
      if (isClaudeCodeSemanticPassthrough) {
        // Only lift system/developer messages — preserves Claude Code's
        // native payload structure (documents, tool chains, thinking, etc.)
        extractSystemRoleMessages(translatedBody);
        if (Array.isArray(translatedBody.messages)) {
          translatedBody.messages = splitMisplacedToolResults(
            translatedBody.messages as ClaudeMessage[]
          ) as typeof translatedBody.messages;
        }
      } else {
        normalizeClaudeUpstreamMessages(translatedBody, { preserveToolResultBlocks: true });
      }

      log?.debug?.("FORMAT", `claude passthrough (preserveCache=${preserveCacheControl})`);

      // Migrate deprecated top-level `output_format` → `output_config.format`.
      // Anthropic returns a 400 on the legacy field; some clients (e.g. ForgeCode)
      // still emit it. Preserves an existing output_config.format if present.
      if (translatedBody.output_format !== undefined) {
        const oc =
          translatedBody.output_config && typeof translatedBody.output_config === "object"
            ? (translatedBody.output_config as Record<string, unknown>)
            : {};
        if (oc.format === undefined) oc.format = translatedBody.output_format;
        translatedBody.output_config = oc;
        delete translatedBody.output_format;
      }

      // Fix #1719: Strip output_config.format for non-Anthropic Claude-compatible providers.
      // Third-party Claude endpoints (MiniMax, DeepSeek via aggregators) reject this field
      // with 400 errors since they don't support Anthropic's structured output / json_schema.
      if (
        provider !== "claude" &&
        translatedBody.output_config &&
        typeof translatedBody.output_config === "object"
      ) {
        const oc = translatedBody.output_config as Record<string, unknown>;
        delete oc.format;
        if (Object.keys(oc).length === 0) {
          delete translatedBody.output_config;
        }
      }
    } else {
      translatedBody = { ...body };

      // Issue #199 + #618: Always disable tool name prefix in Claude passthrough.
      // The proxy_ prefix was designed for OpenAI→Claude translation to avoid
      // conflicts with Claude OAuth tools, but in the passthrough path the tools
      // are already in Claude format. Applying the prefix turns "Bash" into
      // "proxy_Bash", which Claude rejects ("No such tool available: proxy_Bash").
      if (targetFormat === FORMATS.CLAUDE) {
        translatedBody._disableToolPrefix = true;
        normalizeClaudeUpstreamMessages(translatedBody);
      }

      // OpenAI-compatible providers only support function tools.
      // Non-function tool types (computer, mcp, web_search, custom, etc.) are handled:
      //   - tools with a name → converted to function format in-place before translation
      //   - tools without a name AND without .function → dropped (unconvertible)
      // This must happen before translateRequest, which validates and throws on unknown types.
      if (provider?.startsWith("openai-compatible-") && Array.isArray(translatedBody.tools)) {
        const before = (translatedBody.tools as unknown[]).length;
        translatedBody.tools = (translatedBody.tools as Record<string, unknown>[])
          .filter((t) => !t.type || t.type === "function" || !!t.function || !!t.name)
          .map((t) => {
            if (!t.type || t.type === "function" || t.function) return t;
            // Named non-function tool: normalise to function format so the translator
            // does not throw on the unknown type.
            return {
              type: "function",
              function: {
                name: t.name,
                ...(t.description === undefined ? {} : { description: t.description }),
                ...(t.parameters !== undefined || t.input_schema !== undefined
                  ? { parameters: t.parameters ?? t.input_schema ?? {} }
                  : {}),
                ...(t.strict === undefined ? {} : { strict: t.strict }),
              },
            };
          });
        const dropped = before - (translatedBody.tools as unknown[]).length;
        if (dropped > 0) {
          log?.debug?.(
            "TOOLS",
            `Dropped ${dropped} unconvertible tool(s) for openai-compatible provider`
          );
        }
      }

      const normalizeToolCallId = getModelNormalizeToolCallId(
        provider || "",
        model || "",
        sourceFormat
      );
      const preserveDeveloperRole = getModelPreserveOpenAIDeveloperRole(
        provider || "",
        model || "",
        sourceFormat
      );
      translatedBody = translateRequest(
        sourceFormat,
        targetFormat,
        model,
        translatedBody,
        stream,
        credentials,
        provider,
        reqLogger,
        {
          normalizeToolCallId,
          preserveDeveloperRole,
          preserveCacheControl,
          signatureNamespace: connectionId,
          copilotClient: copilotCompatibleReasoning,
          ...(preCompressionBody ? { preCompressionBody } : {}),
          // ROUTING_CLAUDE_MANUAL_LOW_EFFORT_REQUEST_OPTIN: read at translate time only, after
          // the model is chosen. Flag off -> always false. Not a routing/selection input.
          ...(requestOptsIntoClaudeLowEffortNoThinking(
            clientRawRequest?.headers && typeof clientRawRequest.headers.get === "function"
              ? clientRawRequest.headers.get(CLAUDE_LOW_EFFORT_REQUEST_HEADER)
              : getHeaderValueCaseInsensitive(
                  clientRawRequest?.headers ?? null,
                  CLAUDE_LOW_EFFORT_REQUEST_HEADER
                )
          )
            ? { claudeLowEffortNoThinking: true }
            : {}),
        }
      );
    }

    // Final Claude-wire guard: semantic passthrough deliberately bypasses the
    // request translator, but historical cross-provider tool ids can contain
    // punctuation Anthropic rejects. Keep tool_use/tool_result ids paired.
    if (targetFormat === FORMATS.CLAUDE && Array.isArray(translatedBody.messages)) {
      translatedBody.messages = sanitizeClaudeMessageToolIds(
        translatedBody.messages as ClaudeMessage[]
      ) as typeof translatedBody.messages;
    }
  } catch (error) {
    // ── Plugin onError hook ──
    try {
      const { runOnError } = await import("@/lib/plugins/hooks");
      await runOnError(
        { requestId: traceId, body, model, provider, apiKeyInfo, metadata: {} },
        error instanceof Error ? error : new Error(String(error))
      );
    } catch (pluginErr) {
      log?.debug?.(
        "PLUGIN",
        `onError hook error (non-fatal): ${pluginErr instanceof Error ? pluginErr.message : String(pluginErr)}`
      );
    }

    // A typed refusal raised while translating (for example an unsupported reasoning value for
    // the exact target) is a pre-dispatch decision: report it as the known-non-dispatch 422.
    if (error instanceof RequestCompatibilityError) {
      trackPendingRequest(model, provider, connectionId, false);
      log?.warn?.(
        "REQUEST_COMPATIBILITY",
        `translation refusal ${JSON.stringify({ code: error.code, provider, model })}`
      );
      return requestCompatibilityErrorResult(error);
    }

    const parsedStatus = Number(error?.statusCode);
    const statusCode =
      Number.isInteger(parsedStatus) && parsedStatus >= 400 && parsedStatus <= 599
        ? parsedStatus
        : HTTP_STATUS.SERVER_ERROR;
    const message = error?.message || "Invalid request";
    const errorType = typeof error?.errorType === "string" ? error.errorType : null;

    log?.warn?.("TRANSLATE", `Request translation failed: ${message}`);

    if (errorType) {
      trackPendingRequest(model, provider, connectionId, false);
      return {
        success: false,
        status: statusCode,
        error: message,
        response: new Response(
          JSON.stringify({
            error: {
              message,
              type: errorType,
              code: errorType,
            },
          }),
          {
            status: statusCode,
            headers: {
              "Content-Type": "application/json",
            },
          }
        ),
      };
    }

    trackPendingRequest(model, provider, connectionId, false);
    return createErrorResult(statusCode, message);
  }

  trace("post_translation");

  // Keep the request translator's namespace identities separate from toolNameMap:
  // the latter is a Kiro/Claude alias channel with string values, while namespace
  // identities carry `{namespace, name}` for the #7936 response seam. Extract both up
  // front (this also deletes them from the body); the alias map is re-used below.
  const extractedToolMaps = extractRequestToolMaps(translatedBody);
  const requestToolIdentityMap = extractedToolMaps.identityMap;
  let translatedAliasMap = extractedToolMaps.aliasMap;

  // Kiro: sanitize tool schemas before dispatch. Kiro returns 400 "Improperly
  // formed request" for unsupported JSON-Schema keywords (anyOf/$ref/if-then,
  // etc.) and tool names >64 chars. Strip those keys and hash-truncate long
  // names; merge the truncated→original nameMap into the existing
  // `_toolNameMap` so kiro-to-openai maps streamed tool-call names back (#1375).
  if (targetFormat === FORMATS.KIRO) {
    const kiroTools =
      translatedBody?.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext
        ?.tools;
    if (kiroTools) {
      const { tools: sanitizedKiroTools, nameMap: kiroNameMap } = sanitizeKiroTools(kiroTools);
      translatedBody.conversationState.currentMessage.userInputMessage.userInputMessageContext.tools =
        sanitizedKiroTools;
      if (kiroNameMap.size > 0) {
        const existing = translatedAliasMap ?? new Map<string, string>();
        kiroNameMap.forEach((original, truncated) => existing.set(truncated, original));
        translatedAliasMap = existing;
      }
    }
  }

  // Claude: strict Anthropic-compatible gateways (e.g. MiniMax) reject tool
  // definitions that omit the required `type` discriminator with HTTP 400. Default
  // a missing `type` to "custom" before dispatch, mirroring Anthropic's own
  // inference, so legacy Claude-format tool payloads survive strict gateways (#2195).
  if (targetFormat === FORMATS.CLAUDE && Array.isArray(translatedBody.tools)) {
    translatedBody.tools = defaultClaudeToolType(
      translatedBody.tools
    ) as typeof translatedBody.tools;
  }

  // Extract toolNameMap for response translation (Claude OAuth)
  const nativeClaudeToolNameMap = isClaudePassthrough
    ? buildClaudePassthroughToolNameMap(body)
    : null;
  const toolNameMap =
    translatedAliasMap && translatedAliasMap.size > 0
      ? translatedAliasMap
      : nativeClaudeToolNameMap;
  delete translatedBody._disableToolPrefix;
  // ROUTING_CLAUDE_PASSTHROUGH_TOOLNAME_RESTORE: tool names the client declared, used to put a
  // case-drifted tool_use name ("bash") back to the declared one ("Bash"). Claude passthrough only.
  const claudeDeclaredToolNames = isClaudePassthrough ? collectDeclaredClaudeToolNames(body) : null;
  // One low-volume line per rename (no request content): the stored call log only keeps the
  // restored name, so this is the only record of how often the upstream drifts.
  const logToolNameRestore = (rawName: string, restoredName: string) => {
    log?.info?.(
      "TOOLNAME_RESTORE",
      `provider=${provider} model=${model} from=${JSON.stringify(rawName)} to=${JSON.stringify(restoredName)} count=1`
    );
  };

  // Update model in body — use resolved alias so the provider gets the correct model ID (#472)
  // Strip provider/alias prefix if it exactly matches the routing prefix so upstream receives the raw model name (#1261)
  let finalModelToUpstream = effectiveModel;
  // Defense-in-depth: only string-strip when effectiveModel is actually a string.
  // The API guards `model` via Zod (z.string()), but internal callers could pass a
  // non-string and a bare `.startsWith` would crash with `startsWith is not a
  // function` (same class as #2359 / #2463). Mirrors 9router's `?.startsWith?.()`.
  if (typeof finalModelToUpstream === "string") {
    if (finalModelToUpstream.startsWith(`${provider}/`)) {
      finalModelToUpstream = finalModelToUpstream.slice(provider.length + 1);
    } else if (alias && finalModelToUpstream.startsWith(`${alias}/`)) {
      finalModelToUpstream = finalModelToUpstream.slice(alias.length + 1);
    }
  }
  translatedBody.model = finalModelToUpstream;

  // #3554: a combo/route may substitute the upstream model AFTER the client chose its
  // `thinking` value. Claude Code sends `thinking:{type:"disabled"}` for internal calls,
  // which claude-fable-5 (adaptive-only) rejects with a 400. Drop the now-invalid value
  // when the resolved target model rejects it; models that accept `disabled` are untouched.
  if (typeof finalModelToUpstream === "string") {
    translatedBody = normalizeThinkingForModel(translatedBody, finalModelToUpstream);
    // Claude Opus 4.7+/Fable 5 removed manual extended thinking: `thinking.type:"enabled"`
    // or any `thinking.budget_tokens` is a hard 400. Collapse any manual thinking that
    // reached this point (passthrough legacy shape, reasoning_effort buckets, per-model
    // defaults) to `{type:"adaptive"}` — effort stays on `output_config.effort`. Keyed on
    // the resolved upstream model, so it covers every routing mode. See claudeAdaptiveThinking.ts.
    translatedBody = normalizeClaudeAdaptiveThinking(translatedBody, finalModelToUpstream);
    // Opus 5 allows disabled thinking only through high effort on Anthropic's direct
    // Messages API. The helper scopes this constraint to `anthropic` and `claude`;
    // GitHub Copilot and Claude Web use separate upstream contracts.
    translatedBody = normalizeClaudeDisabledThinkingEffort(
      translatedBody,
      finalModelToUpstream,
      provider
    );
    // Claude Haiku rejects `thinking.type:"adaptive"` and `output_config.effort`
    // (both Sonnet 4.6 / Opus 4.5+ only). Several paths can still emit those
    // shapes on a Haiku target — native passthrough, reasoning_effort buckets,
    // per-model defaults — so collapse them to a Haiku-valid shape here, after
    // model substitution. Mirrors upstream 9router 401d93bd5. See
    // services/claudeHaikuConstraints.ts.
    translatedBody = normalizeClaudeHaikuConstraints(translatedBody, finalModelToUpstream);
    // #6879: per-model default reasoning_effort, injected only when the request
    // carries no reasoning field of any shape — an explicit client/combo-leg value
    // always wins. Scoped to the OpenAI Chat Completions dispatch shape (the shape
    // `reasoning_effort` is native to); unset ModelSpec.defaultReasoningEffort is a
    // no-op. #7694: `modelInfo.resolvedThinkingEffort` — set when the request's model
    // id carried a `<prefix>/<model>-{effort}` synced-model alias suffix
    // (`src/sse/services/model.ts`) — takes priority over the static per-model default.
    // See open-sse/services/defaultReasoningEffort.ts.
    if (targetFormat === FORMATS.OPENAI) {
      translatedBody = applyDefaultReasoningEffort(
        translatedBody,
        finalModelToUpstream,
        (modelInfo as { resolvedThinkingEffort?: string })?.resolvedThinkingEffort
      );
    }
  }

  // Xiaomi MiMo controls reasoning ONLY via `thinking:{type:"enabled"|"disabled"}` and
  // rejects unknown/extra params with a strict "400 Param Incorrect". Map OmniRoute's
  // OpenAI reasoning signals onto that native shape: reduce any thinking object to
  // `{type}` and drop `reasoning_effort`/`reasoning`. See services/mimoThinking.ts.
  if (provider === "xiaomi-mimo") {
    translatedBody = normalizeMimoThinking(translatedBody);
  }

  // opencode-go backed providers (ollama-cloud, opencode-go, opencode,
  // opencode-zen) use a Go ChatCompletionRequest struct where `reasoning`
  // is typed as openai.Reasoning (a structured type). A boolean
  // `reasoning: true/false` — valid per the OpenAI API — causes a 400
  // "json: cannot unmarshal bool into Go struct field" on the Go side.
  // Strip the boolean before forwarding. See opencodeReasoningSanitizer.ts.
  if (isOpencodeGoProvider(provider)) {
    translatedBody = stripBooleanReasoning(translatedBody);
  }

  const previousResponseIdPolicy = applyResponsesPreviousResponseIdPolicy(translatedBody, {
    mode: settings.responsesPreviousResponseIdMode,
    sourceFormat,
    targetFormat,
    credentials,
  });
  translatedBody = previousResponseIdPolicy.body as typeof translatedBody;

  // #1789: Prevent output_config.effort from overriding effort encoded in model name (Codex)
  if (provider === "codex" || provider?.startsWith("codex")) {
    const hasEffortSuffix = finalModelToUpstream.match(/-(low|medium|high|xhigh)$/i);
    if (
      hasEffortSuffix &&
      translatedBody.output_config &&
      typeof translatedBody.output_config === "object"
    ) {
      const oc = translatedBody.output_config as Record<string, unknown>;
      if (oc.effort) {
        log?.warn?.(
          "PARAMS",
          `Stripped output_config.effort="${oc.effort}" because model "${finalModelToUpstream}" already encodes effort`
        );
        delete oc.effort;
        if (Object.keys(oc).length === 0) {
          delete translatedBody.output_config;
        }
      }
    }
  }

  // Strip unsupported parameters for reasoning models (o1, o3, etc.) and any
  // provider that can't accept them at all (e.g. AI Horde's raw completion
  // backends). When "tools" is among them, also flattens leftover
  // tool_calls/tool-result messages in history (from a combo failover away
  // from a tool-capable model) — those message shapes break non-tool-calling
  // backends just as much as a live `tools` param does.
  const unsupported = getUnsupportedParams(provider, model);

  // Direct/pinned requests (isCombo: false) have no other target to fail
  // over to. Combo requests are already kept off a tool-incapable target by
  // filterTargetsByRequestCompatibility before ever reaching this point, so
  // this only fires for the case that filter can't protect: a client
  // explicitly asking for this exact model. A clear error beats a 200 that
  // silently can't do what was asked (the model narrates a fake tool call
  // instead — live incident: AI Horde/Behemoth-X-123B).
  const toolCallingCheck = checkToolCallingRequiredButUnsupported(
    translatedBody,
    unsupported,
    isCombo,
    model
  );
  if (toolCallingCheck.blocked) {
    trackPendingRequest(model, provider, connectionId, false);
    return createErrorResult(400, toolCallingCheck.message!, null, "tool_calling_not_supported");
  }

  if (unsupported.length > 0) {
    const { strippedParams } = stripUnsupportedParams(translatedBody, unsupported);
    if (strippedParams.length > 0) {
      log?.warn?.(
        "PARAMS",
        `Stripped unsupported params for ${model}: ${strippedParams.join(", ")}`
      );
    }
  }

  // GPT-5 reasoning models (openai Chat Completions) reject temperature/top_p with a 400
  // whenever a reasoning effort is active, yet accept them under reasoning_effort=none (the
  // GPT-5.1+ default). A static unsupportedParams list can't express that, so strip sampling
  // conditionally here. The codex Responses path is already covered by the executor allowlist.
  translatedBody = stripGpt5SamplingWhenReasoning(
    translatedBody,
    provider,
    finalModelToUpstream,
    log
  );

  // GPT-5.x reasoning models on the raw openai Chat Completions surface reject function
  // `tools` combined with an active `reasoning_effort`: HTTP 400 "Function tools with
  // reasoning_effort are not supported ... Please use /v1/responses instead." This used to
  // be true for every GPT-5.x model on the plain `openai` provider, but #7242 (targetFormat
  // "openai-responses" on GPT_5_6_API_CAPABILITIES) now routes the GPT-5.6 family to
  // /v1/responses instead, which accepts tools + reasoning natively — so the strip must not
  // fire there. Pass the already-resolved `targetFormat` so the guard gates on the actual
  // upstream surface for this request instead of a model-name list. Port of 9router#2540.
  translatedBody = stripGpt5ReasoningWhenTools(
    translatedBody,
    provider,
    finalModelToUpstream,
    targetFormat,
    log
  );

  // Rename max_tokens to max_completion_tokens if not supported (#1961)
  if (!supportsMaxTokens({ provider, model })) {
    if (translatedBody.max_tokens !== undefined) {
      if (translatedBody.max_completion_tokens === undefined) {
        translatedBody.max_completion_tokens = translatedBody.max_tokens;
      }
      delete translatedBody.max_tokens;
      log?.debug?.("PARAMS", `Renamed max_tokens to max_completion_tokens for ${model}`);
    }
  } else if (translatedBody.max_completion_tokens !== undefined) {
    // Symmetric case (#6912): some providers/models (e.g. Volcengine Ark /
    // DeepSeek) only document the legacy `max_tokens` field and silently
    // ignore an unrecognized `max_completion_tokens`, so a client sending the
    // newer field alone would have it dropped upstream with no cap applied.
    if (translatedBody.max_tokens === undefined) {
      translatedBody.max_tokens = translatedBody.max_completion_tokens;
    }
    delete translatedBody.max_completion_tokens;
    log?.debug?.("PARAMS", `Renamed max_completion_tokens to max_tokens for ${model}`);
  }

  // OpenAI's `store` parameter is not supported by most compatible providers and breaks them
  if (provider !== "openai" && "store" in translatedBody) {
    delete translatedBody.store;
  }

  // Chat clients may send stream_options.include_usage, but OpenAI Responses
  // upstreams (including Azure AI Foundry /responses) reject stream_options.
  // ROUTING_DEADLINE_STREAM_UPGRADE: the executor keeps an explicit stream:false from the
  // translated body, so the upgraded attempt must say stream:true itself (the default executor
  // then adds stream_options.include_usage, so usage is still accounted).
  if (deadlineStreamUpgrade && translatedBody && typeof translatedBody === "object") {
    translatedBody.stream = true;
  }
  if (targetFormat === FORMATS.OPENAI_RESPONSES && "stream_options" in translatedBody) {
    delete translatedBody.stream_options;
  }

  // Provider-specific max_tokens caps (#711)
  // Some providers reject requests when max_tokens exceeds their API limit.
  // Cap before sending to avoid upstream HTTP 400 errors.
  const providerCap = PROVIDER_MAX_TOKENS[provider];
  if (providerCap) {
    for (const field of ["max_tokens", "max_completion_tokens"] as const) {
      if (typeof translatedBody[field] === "number" && translatedBody[field] > providerCap) {
        log?.debug?.(
          "PARAMS",
          `Capping ${field} from ${translatedBody[field]} to ${providerCap} for ${provider}`
        );
        translatedBody[field] = providerCap;
      }
    }
  }

  // Resolve executor with optional upstream proxy (CLIProxyAPI) routing.
  // mode="native" (default): returns the native executor unchanged.
  // mode="cliproxyapi": returns the CLIProxyAPI executor instead.
  // mode="fallback": returns a wrapper that tries native first, falls back to CLIProxyAPI on 5xx/network errors.

  // #6339: pass the resolved connection's providerSpecificData so a per-connection
  // cliproxyapiMode="claude-native" override can deep-route this single connection
  // through CLIProxyAPI regardless of the provider-level upstream_proxy_config mode.
  const resolveExecutorWithProxy = (prov: string) =>
    resolveExecutorWithProxyFor(
      prov,
      log,
      (credentials?.providerSpecificData as Record<string, unknown> | null | undefined) ?? null,
      Boolean(routingAttemptToken)
    );

  // === Quota Share enforcement PRE-hook (B/F7) ===
  // Runs after provider/model/credentials/apiKeyInfo are fully resolved,
  // before dispatcher. Fail-open per B16: errors → allow.
  let quotaSoftDeprioritize = false;
  if (apiKeyInfo?.id && credentials?.connectionId) {
    try {
      const { enforceQuotaShare } = await import("@/lib/quota/enforce");
      const decision = await enforceQuotaShare({
        apiKeyId: apiKeyInfo.id,
        connectionId: credentials.connectionId,
        provider: provider ?? "unknown",
        // Resolved model id (post background-redirect / alias) — the same scope the
        // router/log use. Operators configure per-(key,model) caps against THIS id.
        model: model || undefined,
        estimatedCost: {},
      }).catch((err: unknown) => {
        log?.warn?.(
          "QUOTA_SHARE",
          `enforceQuotaShare failed; fail-open: ${err instanceof Error ? err.message : String(err)}`
        );
        return { kind: "allow" as const };
      });

      if (decision.kind === "block") {
        const { buildErrorBody } = await import("../utils/error.ts");
        log?.warn?.(
          "QUOTA_SHARE",
          `[quotaShare] blocked apiKeyId=${apiKeyInfo.id} provider=${provider ?? "unknown"}: ${decision.reason}`
        );
        // Finalize the pending-request slot registered at handler entry — this
        // return path never reaches the upstream, and without the decrement the
        // pending detail lingers as an orphaned status-0 call-log row until the
        // reaper sweeps it (mirrors the other pre-upstream error returns).
        trackPendingRequest(
          model,
          provider,
          connectionId || credentials?.connectionId || null,
          false
        );
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (decision.retryAfterSeconds) {
          headers["Retry-After"] = String(decision.retryAfterSeconds);
        }
        return new Response(JSON.stringify(buildErrorBody(429, decision.reason)), {
          status: 429,
          headers,
        });
      }

      if (decision.kind === "allow" && decision.deprioritize) {
        quotaSoftDeprioritize = true;
        log?.info?.(
          "QUOTA_SHARE",
          `[quotaShare] soft deprioritize active for apiKeyId=${apiKeyInfo.id} provider=${provider ?? "unknown"}`
        );
      }
    } catch (err) {
      // Outer fail-open guard — should not be reached (inner .catch covers it)
      log?.warn?.(
        "QUOTA_SHARE",
        `[quotaShare] enforceQuotaShare unexpected error; fail-open: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  // G2: Propagate soft penalty to the current candidate so combo scoring can deprioritize.
  if (quotaSoftDeprioritize && isCombo && comboStepId) {
    try {
      const { setCandidateQuotaSoftPenalty } = await import("../services/combo");
      setCandidateQuotaSoftPenalty(comboExecutionKey, comboStepId, true);
    } catch (err) {
      log?.warn?.(
        "QUOTA_SHARE",
        `[quotaShare] could not set soft penalty on candidate: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  // === /Quota Share enforcement PRE-hook ===

  if (nativeClaudeServerSafeguards) {
    // The normal chat pipeline above contains provider/model validation and
    // accounting hooks, but none of its payload rewrites belong on Claude's
    // server-safeguards protocol. Restore the captured client payload at the
    // final pre-executor boundary and change only the resolved upstream model.
    translatedBody = structuredClone(serverSafeguardsProtocolBody!);
    translatedBody.model = finalModelToUpstream;
  }

  // Get executor for this provider (with optional upstream proxy routing)
  const executor = await resolveExecutorWithProxy(provider);
  const localNvidiaNegativeResponses = LOCAL_NVIDIA_NEGATIVE_RESPONSES;
  const carryLocalNvidiaResponse = (source: Response, next: Response): Response => {
    // Response reconstruction must retain observed transport origin. Replacing
    // an explicit mismatched URL/redirect with an empty default would otherwise
    // make native-rejection identity checks accept evidence they should reject.
    if (next !== source) {
      for (const key of ["url", "redirected", "type"] as const) {
        Object.defineProperty(next, key, { value: source[key], configurable: true });
      }
    }
    if (localNvidiaNegativeResponses.has(source)) localNvidiaNegativeResponses.add(next);
    if (LOCAL_ACCOUNT_NEGATIVE_RESPONSES.has(source)) LOCAL_ACCOUNT_NEGATIVE_RESPONSES.add(next);
    if (LOCAL_NATIVE_ROUTE_MISS_RESPONSES.has(source)) LOCAL_NATIVE_ROUTE_MISS_RESPONSES.add(next);
    return next;
  };
  const accountAttemptState: { last: AccountModelProof | null } = { last: null };
  const localEligibilityFailure = (response: Response) => {
    const code = LOCAL_NATIVE_ROUTE_MISS_RESPONSES.has(response)
      ? NATIVE_ROUTE_MISS_CODE
      : LOCAL_ACCOUNT_NEGATIVE_RESPONSES.has(response)
        ? ACCOUNT_MODEL_INELIGIBLE_CODE
        : NVIDIA_MODEL_NEGATIVE_CODE;
    finalizePendingScope(pendingScope, { status: 404, error: code, errorCode: code });
    const result = createErrorResult(
      404,
      "Recorded account/model eligibility evidence; choose another eligible target.",
      null,
      code,
      "invalid_request_error"
    );
    markKnownNonDispatch(result.response);
    return result;
  };
  const nvidiaAttemptState: {
    last: {
      connectionId: string;
      model: string;
      revision: string | null;
      routeProof: NativeRouteMissProof | null;
    } | null;
  } = { last: null };
  const executeAdmitted = (args) => {
    // Include repair and credential-refresh entries, not only the first attempt.
    args = { ...args, requiredNoThinking };
    const attemptConnectionId = args.credentials?.connectionId || connectionId;
    if (
      provider === "codex" &&
      executor === getAccountNativeExecutor("codex") &&
      typeof attemptConnectionId === "string" &&
      typeof args.model === "string"
    ) {
      if (getAccountModelNegative(provider, attemptConnectionId, args.model)) {
        const response = Response.json(
          {
            error: {
              code: ACCOUNT_MODEL_INELIGIBLE_CODE,
              type: "invalid_request_error",
              message:
                "This account/model has recorded eligibility rejection; reset or changed account/catalog evidence is required.",
            },
          },
          { status: 404 }
        );
        LOCAL_ACCOUNT_NEGATIVE_RESPONSES.add(response);
        markKnownNonDispatch(response);
        return Promise.resolve({ response, url: "", headers: {}, transformedBody: args.body });
      }
      const proof = args.credentials?.accountModelEligibilityProof;
      accountAttemptState.last =
        executor === getAccountNativeExecutor("codex") &&
        proof?.provider === provider &&
        proof?.connectionId === attemptConnectionId &&
        proof?.model === args.model &&
        typeof proof?.revision === "string" &&
        proof.revision === accountModelRevision(provider, attemptConnectionId, args.model)
          ? { ...proof }
          : null;
    }

    if (
      provider === "nvidia" &&
      typeof attemptConnectionId === "string" &&
      typeof args.model === "string"
    ) {
      if (getNvidiaModelNegative(provider, attemptConnectionId, args.model)) {
        const response = new Response(
          JSON.stringify({
            error: {
              code: NVIDIA_MODEL_NEGATIVE_CODE,
              type: "invalid_request_error",
              message:
                "This account/model has a recorded missing-function result; reset or changed catalog/configuration is required.",
            },
          }),
          { status: 404, headers: { "Content-Type": "application/json" } }
        );
        localNvidiaNegativeResponses.add(response);
        return Promise.resolve({ response, url: "", headers: {}, transformedBody: args.body });
      }
      const proof = args.credentials?.nvidiaModelAvailabilityProof;
      const revision =
        proof?.connectionId === attemptConnectionId &&
        proof?.model === args.model &&
        typeof proof?.revision === "string" &&
        proof.revision === nvidiaAvailabilityRevision(provider, attemptConnectionId, args.model)
          ? proof.revision
          : null;
      let routeProof: NativeRouteMissProof | null = null;
      if (executor === getAccountNativeExecutor("nvidia")) {
        // Derive the actual native endpoint without dispatching or reading credential values.
        try {
          routeProof = captureNativeRouteMissProof(
            provider,
            attemptConnectionId,
            args.model,
            executor.buildUrl(args.model, Boolean(args.stream), 0, args.credentials),
            proof
          );
        } catch {
          /* unavailable cache authority must not change the original attempt */
        }
      }
      nvidiaAttemptState.last = {
        connectionId: attemptConnectionId,
        model: args.model,
        revision,
        routeProof,
      };
      if (routeProof && getNativeRouteMiss(routeProof)) {
        const response = Response.json(
          {
            error: {
              code: NATIVE_ROUTE_MISS_CODE,
              type: "invalid_request_error",
              message: "Selected account/endpoint/model has a recent verified route miss.",
            },
          },
          { status: 404 }
        );
        localNvidiaNegativeResponses.add(response);
        LOCAL_NATIVE_ROUTE_MISS_RESPONSES.add(response);
        markKnownNonDispatch(response);
        return Promise.resolve({ response, url: "", headers: {}, transformedBody: args.body });
      }
    }
    return executeWithZeroCostAdmission(
      immutableCostRequired,
      immutableCostScope,
      provider,
      args,
      () => {
        // One executor invocation per combo attempt; internal retries must return
        // control to the shared request owner, not launch unaccounted work.
        routingAttemptToken?.enter();
        return executor.execute(args);
      },
      immutableConfiguredAccountPolicy
    );
  };

  const getExecutionCredentials = () =>
    resolveExecutionCredentialsFor({
      credentials,
      nativeCodexPassthrough,
      endpointPath,
      targetFormat,
      provider,
      ccSessionId,
      modelInfo,
    });

  let onPipelineStreamError: streamFailure.PipelineStreamErrorHandler | null = null;
  let onClientDisconnectFinalize:
    ((event: { reason: string; duration: number }) => boolean) | null = null;

  // Create stream controller for disconnect detection
  const streamController = createStreamController({
    onDisconnect: (event) => {
      let finalized = false;
      try {
        finalized = onClientDisconnectFinalize?.(event) === true;
      } catch {}
      if (!finalized) {
        try {
          finalizePendingScope(pendingScope, {
            status: 499,
            error: `Client disconnected: ${event.reason}`,
            errorCode: "client_disconnected",
          });
          finalized = true;
        } catch {}
      }
      try {
        onDisconnect?.(event);
      } catch {}
      return finalized;
    },
    onError: (event) => onPipelineStreamError?.(event),
    provider,
    model,
    connectionId,
    clientResponseFormat,
    clientAbortSignal: clientRawRequest?.signal,
  });

  const dedupRequestBody = {
    ...translatedBody,
    model: `${provider}/${model}`,
    stream,
    ...(provider === "codex"
      ? {
          _accountEligibility: {
            connectionId: getCurrentConnectionId(),
            revision: credentials?.accountModelEligibilityProof?.revision ?? null,
          },
        }
      : {}),
    ...(provider === "nvidia"
      ? {
          _nvidiaAvailabilityAccount: {
            connectionId: getCurrentConnectionId(),
            revision: credentials?.nvidiaModelAvailabilityProof?.revision ?? null,
          },
        }
      : {}),
  };
  const dedupEnabled = shouldDeduplicate(dedupRequestBody);
  const dedupHash = dedupEnabled ? computeRequestHash(dedupRequestBody) : null;

  const executeProviderRequest = async (modelToCall = effectiveModel, allowDedup = false) => {
    const execute = async () => {
      // Upstream body preparation extracted to chatCore/upstreamBody.ts (#3501 — first internal
      // sub-slice of executeProviderRequest); produces the body sent upstream (payload rules +
      // tool-limit truncation + prompt_cache_key injection).
      let bodyToSend = await prepareUpstreamBody({
        translatedBody,
        modelToCall,
        provider,
        targetFormat,
        credentials,
        log,
        bypassDefaultToolLimit: isOpencodeClient,
        preserveProtocol: nativeClaudeServerSafeguards,
        requiredNoThinking,
      });

      updatePendingScope(pendingScope, {
        providerRequest: bodyToSend,
        stage: "payload_prepared",
      });

      let releaseRawResultAccountSemaphore = () => {};
      try {
        const rawResult = await (async () => {
          let attempts = 0;
          const isModelScopeForRequest = isModelScope();
          const maxAttempts = isModelScopeForRequest ? 3 : provider === "codex" ? 3 : 1;

          // ── Codex 429 account-rotation state ─────────────────────────────────
          // Track excluded connection IDs for codex failover across attempts.
          const codexExcludedIds: string[] = [];
          // Derive session affinity key once for codex failover (used to clear affinity on 429).
          const codexSessionAffinityKey =
            provider === "codex"
              ? (extractSessionAffinityKey(body, clientRawRequest?.headers) ?? null)
              : null;

          while (attempts < maxAttempts) {
            trace("pre_executor", { attempt: attempts });
            updatePendingScope(pendingScope, {
              stage: "sending_to_provider",
            });
            const execCreds = getExecutionCredentials();
            const attemptConnectionId = execCreds?.connectionId || connectionId;
            const accountSemaphoreMaxConcurrency = resolveAccountSemaphoreMaxConcurrency(execCreds);
            const accountSemaphoreKey = resolveAccountSemaphoreKey({
              provider,
              model: modelToCall,
              connectionId: attemptConnectionId,
              credentials: execCreds,
            });

            trace("pre_semaphore", {
              semaphoreKey: accountSemaphoreKey,
              max: accountSemaphoreMaxConcurrency,
            });
            if (accountSemaphoreKey && accountSemaphoreMaxConcurrency != null) {
              updatePendingScope(pendingScope, {
                stage: "waiting_account_slot",
              });
            }
            const releaseAccountSemaphore =
              accountSemaphoreKey && accountSemaphoreMaxConcurrency != null
                ? await acquireAccountSemaphore(accountSemaphoreKey, {
                    maxConcurrency: accountSemaphoreMaxConcurrency,
                    signal: streamController.signal,
                  })
                : () => {};
            trace("post_semaphore");
            updatePendingScope(pendingScope, {
              stage: "waiting_rate_limit",
            });

            try {
              trace("pre_rate_limit", { connectionId: attemptConnectionId });
              const rawExecutorResult = await withRateLimit(
                provider,
                attemptConnectionId,
                modelToCall,
                async () => {
                  trace("inside_rate_limit", { connectionId: attemptConnectionId });
                  updatePendingScope(pendingScope, {
                    stage: "rate_limit_slot_acquired",
                  });
                  // The stall deadline counts from dispatch, after any local queue wait.
                  const stallSignal = upstreamStall.beginAttempt();
                  return executeWithUpstreamStartTimeout({
                    executor,
                    provider,
                    model: modelToCall,
                    // composeAbortSignals, not AbortSignal.any: the native composite kept the whole
                    // request body reachable after the request (gateway-heap, 2026-12-12).
                    signal: stallSignal
                      ? composeAbortSignals([streamController.signal, stallSignal]).signal
                      : streamController.signal,
                    // A streaming client consumes the body live, so its disconnect must reach the
                    // upstream. A non-streaming request reads the body here and still wants the
                    // result for accounting after the client is gone.
                    abortAfterStart: Boolean(stream),
                    log,
                    execute: (signal) =>
                      runWithCapture(providerRequestCapture, () =>
                        executeAdmitted({
                          model: modelToCall,
                          body: bodyToSend,
                          stream: upstreamStream,
                          credentials: execCreds,
                          signal,
                          log,
                          extendedContext,
                          upstreamExtraHeaders: buildUpstreamHeadersForExecute(modelToCall),
                          clientHeaders: buildExecutorClientHeaders(
                            clientRawRequest?.headers,
                            userAgent
                          ),
                          clientResponseFormat,
                          onCredentialsRefreshed,
                          skipUpstreamRetry,
                          contextEditing: { enabled: contextEditingEnabled },
                        })
                      ),
                  });
                },
                streamController.signal
              );
              const res = normalizeExecutorResult(rawExecutorResult);
              // Headers are in. A streaming client next waits for the first SSE event (stream
              // readiness) under the stall budget. A body drained server-side, or a stream:true
              // call answered with a JSON body (read whole by maybeConvertJsonBodyToSse), is
              // not watched past this point: a JSON body legitimately arrives all at once.
              upstreamStall.markHeaders(
                (Boolean(stream) || deadlineStreamUpgrade) &&
                  res.response.ok &&
                  !/application\/json/i.test(res.response.headers.get("content-type") || "")
              );
              trace("post_executor", { status: res?.response?.status });

              // Track Gemini RPM + RPD request counts for 429 classification
              if (provider === "gemini") {
                incrementRequestCount(modelToCall);
              }

              updatePendingScope(pendingScope, {
                stage: "provider_response_started",
              });

              if (res.response.status === 401 && execCreds?.connectionId) {
                recordKeyHealthStatus(401, execCreds);
              }

              if (
                !routingAttemptToken &&
                isModelScope() &&
                res.response.status === 429 &&
                attempts < maxAttempts - 1
              ) {
                const bodyPeek = await res.response
                  .clone()
                  .text()
                  .catch(() => "");
                const normalizedHeaders = normalizeHeaders(res.response.headers);
                const decision = classifyModelScope429(bodyPeek, normalizedHeaders);
                if (decision.retryable) {
                  const delay = getModelScopeRetryDelayMs(normalizedHeaders, attempts);
                  log?.warn?.(
                    "MODELSCOPE_RETRY",
                    `429 ${decision.kind}; retrying in ${delay}ms (model remaining: ${decision.snapshot.modelRemaining ?? "unknown"})`
                  );
                  releaseAccountSemaphore();
                  await new Promise((r) => setTimeout(r, delay));
                  attempts++;
                  continue;
                }
              }

              // Codex 429 account-rotation failover (disabled for context-relay so combo.ts can inject handoff)
              if (
                !routingAttemptToken &&
                provider === "codex" &&
                comboStrategy !== "context-relay" &&
                res.response.status === 429 &&
                attempts < maxAttempts - 1
              ) {
                const failedConnectionId =
                  execCreds?.connectionId || credentials?.connectionId || connectionId;
                const normalizedHeaders = normalizeHeaders(res.response.headers);
                const retryAfterHeader = normalizedHeaders["retry-after"] ?? null;
                const retryAfterMs = retryAfterHeader
                  ? Number.parseFloat(retryAfterHeader) * 1000
                  : null;

                log?.warn?.(
                  "CODEX_FAILOVER",
                  `429 on connection ${String(failedConnectionId).slice(0, 8)} (attempt ${attempts + 1}/${maxAttempts}), rotating account`
                );

                // Mark only the current Codex model scope as rate-limited.
                if (failedConnectionId) {
                  await markCodexScopeRateLimited({
                    failedConnectionId: String(failedConnectionId),
                    model: modelToCall || model || requestedModel || null,
                    rateLimitedUntil: new Date(Date.now() + (retryAfterMs || 60_000)).toISOString(),
                    credentials,
                  });
                  // Fix B: also persist the cooldown to
                  // `provider_connections.rate_limited_until`. Without this,
                  // the Codex 429 cascade survives the current request (via
                  // `markCodexScopeRateLimited`'s in-memory Map) but is lost
                  // on process restart — the same exhausted Codex key is
                  // re-picked on the very next request. Mirrors
                  // `open-sse/executors/antigravity.ts:343`.
                  // Best-effort: never crash the chat path on DB write failure.
                  try {
                    const { setConnectionRateLimitUntil } = await import("@/lib/db/providers");
                    const untilMs = Date.now() + (retryAfterMs || 60_000);
                    setConnectionRateLimitUntil(String(failedConnectionId), untilMs);
                  } catch {
                    // ignore — best effort
                  }
                  if (!codexExcludedIds.includes(String(failedConnectionId))) {
                    codexExcludedIds.push(String(failedConnectionId));
                  }
                }

                // Clear session affinity so next request won't be pinned to the failing account
                if (codexSessionAffinityKey) {
                  try {
                    deleteSessionAccountAffinity(codexSessionAffinityKey, "codex");
                  } catch {
                    // best-effort
                  }
                }

                // Fetch next available codex connection (excluding all previously failed ones)
                const nextCreds = await getProviderCredentials(
                  "codex",
                  null,
                  null,
                  modelToCall || model || requestedModel || null,
                  {
                    excludeConnectionIds: [...codexExcludedIds],
                  }
                ).catch(() => null);

                if (!nextCreds || nextCreds.allRateLimited) {
                  log?.warn?.("CODEX_FAILOVER", "No more codex accounts available — returning 429");
                  if (stream) {
                    releaseAccountSemaphore();
                    return {
                      ...res,
                      _executionCredentials: execCreds,
                    };
                  }
                  return {
                    ...res,
                    _accountSemaphoreRelease: releaseAccountSemaphore,
                    _executionCredentials: execCreds,
                  };
                }

                const newConnectionId = nextCreds.connectionId;
                log?.info?.(
                  "CODEX_FAILOVER",
                  `Rotating codex account: ${String(failedConnectionId).slice(0, 8)} → ${newConnectionId.slice(0, 8)} (attempt ${attempts + 2}/${maxAttempts})`
                );

                logAuditEvent({
                  action: "codex.account_rotation",
                  actor: apiKeyInfo?.name || "system",
                  target: newConnectionId,
                  details: {
                    failed_connection_id: failedConnectionId,
                    new_connection_id: newConnectionId,
                    attempt: attempts + 1,
                    retry_after_ms: retryAfterMs,
                  },
                });

                // Update credentials in-place so getExecutionCredentials() picks up the new account
                Object.assign(credentials, nextCreds);

                releaseAccountSemaphore();
                attempts++;
                continue;
              }

              // For streaming: release the semaphore when the client drains or cancels the stream.
              if (stream) {
                const originalBody = res.response.body;
                if (!originalBody) {
                  releaseAccountSemaphore();
                  return res;
                }

                // Opt-in transparent stream recovery (free-claude-code port, default OFF).
                // Only engages for a successful (2xx) stream — an error body must never be
                // held or replayed. Setting is read once here from the cached resolved
                // resilience settings; the default path is byte-for-byte unchanged.
                const okStatus = res.response.status >= 200 && res.response.status < 300;
                let streamRecoveryEnabled = false;
                let continueMidStreamEnabled = false;
                if (okStatus && !routingAttemptToken) {
                  try {
                    // Reuse the request-consolidated settings read (see line ~2076) — no
                    // second DB/cache hit. Default OFF when the setting is absent.
                    const sr = resolveResilienceSettings(settings).streamRecovery;
                    // Fail-closed: the agent-goal-policy heuristic may only ADD recovery
                    // when the operator has no explicit configuration. If the operator
                    // explicitly configured stream recovery (env var or DB/settings
                    // override), that value always wins — the goal policy must never
                    // re-enable recovery the operator explicitly turned off.
                    const operatorExplicit = isStreamRecoveryExplicitlyConfigured(settings);
                    const goalOverride = !operatorExplicit && agentGoalPolicy.streamRecoveryEnabled;
                    streamRecoveryEnabled = sr.enabled || goalOverride;
                    continueMidStreamEnabled = sr.continueMidStream === true;
                    if (goalOverride && !sr.enabled) {
                      log?.info?.(
                        "AGENT_GOAL",
                        `agentGoalPolicy override: stream recovery enabled for goal request requestId=${traceId} model=${modelToCall || model || requestedModel || "unknown"}`
                      );
                    }
                  } catch {
                    streamRecoveryEnabled = false;
                    continueMidStreamEnabled = false;
                  }
                }

                let clientBody: ReadableStream<Uint8Array>;
                if (streamRecoveryEnabled) {
                  // Run the SAME upstream (same account/creds) with a given body and return
                  // its 2xx stream, or null. Used both by the early-retry re-open (same body)
                  // and the mid-stream continuation (assistant-prefilled body).
                  const runUpstreamStream = async (
                    body: unknown
                  ): Promise<ReadableStream<Uint8Array> | null> => {
                    try {
                      const retryRaw = await executeWithUpstreamStartTimeout({
                        executor,
                        provider,
                        model: modelToCall,
                        signal: streamController.signal,
                        abortAfterStart: Boolean(stream),
                        log,
                        execute: (signal) =>
                          runWithCapture(providerRequestCapture, () =>
                            executeAdmitted({
                              model: modelToCall,
                              body,
                              stream: upstreamStream,
                              credentials: execCreds,
                              signal,
                              log,
                              extendedContext,
                              upstreamExtraHeaders: buildUpstreamHeadersForExecute(modelToCall),
                              clientHeaders: buildExecutorClientHeaders(
                                clientRawRequest?.headers,
                                userAgent
                              ),
                              clientResponseFormat,
                              onCredentialsRefreshed,
                              skipUpstreamRetry,
                              contextEditing: { enabled: contextEditingEnabled },
                            })
                          ),
                      });
                      const retryRes = normalizeExecutorResult(retryRaw);
                      const retryOk =
                        retryRes.response.status >= 200 && retryRes.response.status < 300;
                      if (retryOk && retryRes.response.body) {
                        return retryRes.response.body as ReadableStream<Uint8Array>;
                      }
                      await retryRes.response.body?.cancel().catch(() => {});
                      return null;
                    } catch (recoveryError) {
                      if (recoveryError instanceof ZeroCostAdmissionError) throw recoveryError;
                      return null;
                    }
                  };

                  // Mid-stream continuation (Fase 4.4): re-request with the partial text as an
                  // assistant prefill. Gated by its own setting and only for OpenAI-compatible
                  // bodies (makeContinuationBody returns null otherwise).
                  const continueStream = continueMidStreamEnabled
                    ? (assistantSoFar: string) => {
                        const continuationBody = makeContinuationBody(
                          bodyToSend as Record<string, unknown>,
                          assistantSoFar
                        );
                        return continuationBody
                          ? runUpstreamStream(continuationBody)
                          : Promise.resolve(null);
                      }
                    : undefined;

                  clientBody = createRecoverableStream(
                    originalBody as ReadableStream<Uint8Array>,
                    () => runUpstreamStream(bodyToSend),
                    {
                      finalize: releaseAccountSemaphore,
                      isTerminalRecoveryError: (error) => error instanceof ZeroCostAdmissionError,
                      onRetry: (attempt, err) =>
                        log?.warn?.(
                          "STREAM_RECOVERY",
                          `transparent early-retry ${attempt}/${STREAM_RECOVERY.EARLY_RETRY_MAX} after ${
                            (err as { name?: string })?.name || "truncation"
                          }`
                        ),
                      continueStream,
                      onContinue: (attempt) =>
                        log?.warn?.(
                          "STREAM_RECOVERY",
                          `mid-stream continuation attempt ${attempt}/${STREAM_RECOVERY.EARLY_RETRY_MAX}`
                        ),
                    }
                  );
                } else {
                  clientBody = wrapReadableStreamWithFinalize(
                    originalBody,
                    releaseAccountSemaphore
                  );
                }

                return {
                  ...res,
                  _executionCredentials: execCreds,
                  response: carryLocalNvidiaResponse(
                    res.response,
                    new Response(clientBody, {
                      status: res.response.status,
                      statusText: res.response.statusText,
                      headers: new Headers(normalizeHeaders(res.response.headers)),
                    })
                  ),
                };
              }

              return {
                ...res,
                _executionCredentials: execCreds,
                _accountSemaphoreRelease: releaseAccountSemaphore,
              };
            } catch (error) {
              releaseAccountSemaphore();
              upstreamStall.endAttempt();
              throw error;
            }
          }
        })();

        if (stream) {
          return rawResult;
        }

        // Non-stream: release semaphore immediately after reading full response body.
        const status = rawResult.response.status;

        // Use execution credentials captured during request processing
        if (
          !localNvidiaNegativeResponses.has(rawResult.response) &&
          !LOCAL_ACCOUNT_NEGATIVE_RESPONSES.has(rawResult.response) &&
          rawResult._executionCredentials?.connectionId &&
          rawResult._executionCredentials?.apiKey
        ) {
          recordKeyHealthStatus(status, rawResult._executionCredentials, rawResult.transport);
        }
        releaseRawResultAccountSemaphore =
          typeof rawResult._accountSemaphoreRelease === "function"
            ? rawResult._accountSemaphoreRelease
            : () => {};

        const statusText = rawResult.response.statusText;
        const headersObj = normalizeHeaders(rawResult.response.headers);
        const responseHeaders = new Headers(headersObj);
        stripStaleForwardingHeaders(responseHeaders);
        stripNextMiddlewareControlHeaders(responseHeaders);
        const contentType = (responseHeaders.get("content-type") || "").toLowerCase();
        let drainSource = rawResult.response;
        if (
          deadlineStreamUpgrade &&
          rawResult.response.ok &&
          !/application\/json/i.test(contentType) &&
          Number.isFinite(upstreamStall.reservedCapMs())
        ) {
          // ROUTING_DEADLINE_STREAM_UPGRADE: wait for the first model event under the reserved
          // half-budget cap before draining. Nothing reaches the client before the drain ends,
          // so a cut here is a clean stall: the combo may fail over (replay-safety guard).
          const capMs = upstreamStall.reservedCapMs();
          const readiness = await ensureStreamReadiness(rawResult.response, {
            timeoutMs: capMs,
            provider,
            model: modelToCall,
            log,
            abortSignal: clientRawRequest?.signal ?? null,
          });
          if (readiness.ok === false) {
            upstreamStall.endAttempt();
            releaseRawResultAccountSemaphore();
            releaseRawResultAccountSemaphore = () => {};
            if (readiness.code === "STREAM_READINESS_TIMEOUT") {
              const stallError = createUpstreamStalledError(
                upstreamStall.deadlineMs,
                provider || "unknown",
                modelToCall || "unknown"
              );
              log?.warn?.("STALL", `${stallError.message}; no first stream event (stream:false)`);
              throw stallError;
            }
            const abortError = new Error(readiness.reason || "Request aborted");
            abortError.name = "AbortError";
            throw abortError;
          }
          const firstEventMs = upstreamStall.markFirstEvent();
          if (firstEventMs !== null) {
            log?.info?.(
              "STALL",
              `first stream event after ${firstEventMs}ms (${provider}/${modelToCall}, stream:false)`
            );
          }
          drainSource = readiness.response;
        } else if (deadlineStreamUpgrade) {
          upstreamStall.endAttempt();
        }
        const payload = await readNonStreamingResponseBody(
          drainSource,
          contentType,
          upstreamStream
        );
        releaseRawResultAccountSemaphore();
        releaseRawResultAccountSemaphore = () => {};

        return {
          ...rawResult,
          response: carryLocalNvidiaResponse(
            rawResult.response,
            new Response(payload, { status, statusText, headers: responseHeaders })
          ),
          _dedupSnapshot: {
            status,
            statusText,
            headers: (() => {
              const arr: [string, string][] = [];
              responseHeaders.forEach((v, k) => arr.push([k, v]));
              return arr;
            })(),
            payload,
          },
        };
      } catch (error) {
        releaseRawResultAccountSemaphore();
        throw error;
      }
    };

    if (allowDedup && dedupEnabled && dedupHash) {
      const dedupResult = await deduplicate(dedupHash, execute);
      if (dedupResult.wasDeduplicated) {
        log?.debug?.("DEDUP", `Joined in-flight request hash=${dedupHash}`);
      }
      const materialized = materializeDeduplicatedExecutionResult(dedupResult.result);
      carryLocalNvidiaResponse(dedupResult.result.response, materialized.response);
      return materialized;
    }

    return execute();
  };

  const registeredProviderRequest =
    translatedBody && typeof translatedBody === "object" && !Array.isArray(translatedBody)
      ? {
          ...(translatedBody as Record<string, unknown>),
          model:
            typeof (translatedBody as Record<string, unknown>).model === "string"
              ? (translatedBody as Record<string, unknown>).model
              : effectiveModel,
          ...(!Array.isArray((translatedBody as Record<string, unknown>).messages) &&
          Array.isArray((body as Record<string, unknown>).messages)
            ? { messages: (body as Record<string, unknown>).messages }
            : {}),
        }
      : translatedBody;

  updatePendingScope(pendingScope, {
    providerRequest: registeredProviderRequest,
  });
  // T5: track which models we've tried for intra-family fallback
  const triedModels = new Set<string>([effectiveModel]);
  let currentModel = effectiveModel;

  // Log start
  appendRequestLog({ model, provider, connectionId, status: "PENDING" }).catch(() => {});

  const msgCount =
    translatedBody.messages?.length ||
    translatedBody.contents?.length ||
    translatedBody.request?.contents?.length ||
    (translatedBody.conversationState?.history?.length ?? 0) +
      (translatedBody.conversationState?.currentMessage ? 1 : 0) ||
    0;
  log?.debug?.("REQUEST", `${provider?.toUpperCase()} | ${model} | ${msgCount} msgs`);

  // ── Tier 2: Authoritative per-model/provider token-limit check (provider now resolved) ──
  if (apiKeyInfo?.id) {
    try {
      const tokenBreach = checkTokenLimits(
        apiKeyInfo.id,
        provider || undefined,
        model || undefined
      );
      if (tokenBreach) {
        const scopeLabel =
          tokenBreach.scopeType === "global"
            ? "account"
            : `${tokenBreach.scopeType} "${tokenBreach.scopeValue}"`;
        // FIX 6: clear the pending request marker before the early return so we do
        // not leak a phantom pending request (start was tracked at line ~1847).
        trackPendingRequest(model, provider, connectionId, false);
        // FIX 5: tag this as a per-API-key token-limit breach (errorCode
        // TOKEN_LIMIT_EXCEEDED) so the combo loop can distinguish it from an
        // upstream 429 and NOT cool shared accounts / retry it transiently.
        return createErrorResult(
          HTTP_STATUS.RATE_LIMITED,
          `Token limit exceeded for ${scopeLabel}: ${tokenBreach.tokensUsed}/${tokenBreach.limitValue} tokens used in the current window. Please try again later.`,
          null,
          "TOKEN_LIMIT_EXCEEDED"
        );
      }
    } catch (err) {
      // Fail-open at Tier 2: Tier 1 already enforced the model/global limit pre-dispatch.
      // A transient counter read error here must not break an otherwise-valid request.
      log?.warn?.("TOKEN_LIMIT", "Tier 2 token-limit check failed; allowing request", { err });
    }
  }

  // ── Gemini pre-dispatch TPM / RPM guard ──────────────────────────────────
  // Avoids guaranteed upstream 429 by checking local sliding-window counters
  // before dispatch. Fail-open: counter errors → allow through.
  if (provider === "gemini") {
    try {
      if (isTpmExhausted(effectiveModel)) {
        trackPendingRequest(model, provider, connectionId, false);
        return createErrorResult(
          HTTP_STATUS.RATE_LIMITED,
          `Gemini TPM rate limit reached for ${effectiveModel}. Please try again later.`,
          null,
          "GEMINI_TPM_EXHAUSTED"
        );
      }
    } catch (err) {
      log?.warn?.("GEMINI_RATE_LIMIT", "Pre-dispatch TPM check failed; allowing request", { err });
    }
  }

  // Execute request using executor (handles URL building, headers, fallback, transform)
  let providerResponse;
  let providerUrl;
  let providerHeaders;
  let finalBody;
  let claudePromptCacheLogMeta = null;

  try {
    const result = await executeProviderRequest(effectiveModel, true);

    providerResponse = result.response;
    providerUrl = result.url;
    providerHeaders = result.headers;
    finalBody = providerRequestCapture.body(result.transformedBody);
    const responseConnectionId = getCurrentConnectionId();
    effectiveServiceTier = resolveEffectiveServiceTier(finalBody);
    claudePromptCacheLogMeta = buildClaudePromptCacheLogMeta(
      targetFormat,
      finalBody,
      providerHeaders,
      clientRawRequest?.headers
    );

    // Log target request (final request to provider)
    reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
    updatePendingScope(pendingScope, {
      providerRequest: finalBody,
      providerUrl,
      stage: "provider_response_started",
    });
    // Update rate limiter from response headers (learn limits dynamically)
    updateFromHeaders(
      provider,
      responseConnectionId,
      providerResponse.headers,
      providerResponse.status,
      model
    );

    // Store rate-limit headers for quota saturation signals
    try {
      const { storeRateLimitHeaders } = await import("@/lib/quota/saturationSignals");
      storeRateLimitHeaders(
        responseConnectionId,
        provider,
        providerResponse.headers as Record<string, string>
      );
    } catch {
      // fail-open: saturation signal is best-effort
    }
  } catch (error) {
    trackPendingRequest(model, provider, connectionId, false);
    if (error instanceof RequestCompatibilityError) {
      // COMPAT_REFUSAL_DIAGNOSTICS: refusals raised after translation (tool limit on the
      // translated body, protocol integrity) used to return 422 with no operator trace.
      log?.warn?.(
        "REQUEST_COMPATIBILITY",
        `post-translation refusal ${JSON.stringify({
          code: error.code,
          provider,
          model,
          // COMPAT_REFUSED_CONTROL_V1: which field the translated body could not carry.
          controls: error.controls,
        })}`
      );
      return requestCompatibilityErrorResult(error);
    }
    if (error instanceof ZeroCostAdmissionError) return zeroCostErrorResult(error);
    if (isUpstreamStalledError(error)) {
      // Our own stall deadline cut this attempt before any response headers. Record it against
      // the model and hand the combo a JSON failure (nothing reached the client yet). It must
      // carry errorType "stream_timeout", the same class as a stream-readiness stall: chat.ts
      // then returns it without cooling the connection down, and the combo neither retries the
      // same model nor trips the provider breaker. The generic catch below would tag it
      // "upstream_timeout", which takes a different path. Antigravity is the one exception, as
      // it already is for readiness stalls: its own policy cools the account on stream_timeout.
      // Whether the combo may then fail over is the replay-safety guard's decision.
      const stallMessage = (error as Error).message;
      appendRequestLog({
        model,
        provider,
        connectionId,
        status: `FAILED ${HTTP_STATUS.GATEWAY_TIMEOUT}`,
      }).catch(() => {});
      persistAttemptLogs({
        status: HTTP_STATUS.GATEWAY_TIMEOUT,
        error: stallMessage,
        providerRequest: finalBody || translatedBody,
        clientResponse: buildErrorBody(HTTP_STATUS.GATEWAY_TIMEOUT, stallMessage),
        claudeCacheMeta: claudePromptCacheLogMeta,
        cacheSource: "upstream",
      });
      persistFailureUsage(HTTP_STATUS.GATEWAY_TIMEOUT, UPSTREAM_STALLED_CODE);
      return {
        success: false,
        status: HTTP_STATUS.GATEWAY_TIMEOUT,
        error: stallMessage,
        errorType: "stream_timeout",
        errorCode: UPSTREAM_STALLED_CODE,
        // ROUTING_STALL_FAILOVER: headers-phase stall, no response headers arrived and nothing
        // reached the client. The guard decides whether the combo may move on.
        response: isStallFailoverEnabled()
          ? markStallReplayCandidate(createUpstreamStalledResponse(stallMessage))
          : createUpstreamStalledResponse(stallMessage),
      };
    }
    if (isSemaphoreCapacityError(error)) {
      appendRequestLog({
        model,
        provider,
        connectionId,
        status: `FAILED ${error.code}`,
      }).catch(() => {});
      const failureMessage = error.message || "Semaphore timeout";
      persistAttemptLogs({
        status: HTTP_STATUS.RATE_LIMITED,
        error: failureMessage,
        providerRequest: finalBody || translatedBody,
        clientResponse: buildErrorBody(HTTP_STATUS.RATE_LIMITED, failureMessage),
        claudeCacheMeta: claudePromptCacheLogMeta,
        cacheSource: "upstream",
      });
      persistFailureUsage(HTTP_STATUS.RATE_LIMITED, error.code);
      const result = stream
        ? createStreamingErrorResult(HTTP_STATUS.RATE_LIMITED, failureMessage, error.code)
        : createErrorResult(HTTP_STATUS.RATE_LIMITED, failureMessage);
      return {
        ...result,
        errorType: "account_semaphore_capacity",
        errorCode: error.code,
      };
    }
    // abort(reason) can reject the upstream fetch with a raw string reason
    // (e.g. "request_signal_aborted") that has no `name`/`status`; classify
    // via isLocalStreamLifecycleError so those map to 499 instead of falling
    // through to the 502 provider-failure default.
    const isRequestAborted = isLocalStreamLifecycleError(error);
    // #8376: an unreachable upstream proxy (ECONNREFUSED/ECONNRESET/...) is tagged by
    // proxyFetch.ts (tagProxyUnreachable) with `.errorCode = "proxy_unreachable"` before
    // it reaches this catch. Classify it explicitly to 502 instead of falling through
    // the generic `error.status` branch (a raw connect-refused error has no `.status` at
    // all, so it used to collapse into an ordinary 502/504 the provider-breaker predicate
    // can't tell apart from a per-model 5xx).
    const isProxyUnreachableFailure =
      !isRequestAborted && (error as { errorCode?: unknown })?.errorCode === "proxy_unreachable";
    const errorCode = getUpstreamErrorIdentifier(error);
    const isLocalQueueTimeout = errorCode === "RATE_LIMIT_QUEUE_TIMEOUT";
    const failureStatus = isRequestAborted
      ? 499
      : isProxyUnreachableFailure
        ? HTTP_STATUS.BAD_GATEWAY
        : isLocalQueueTimeout
          ? HTTP_STATUS.SERVICE_UNAVAILABLE
          : errorCode === "RATE_LIMIT_EXECUTION_TIMEOUT" ||
              error.name === "TimeoutError" ||
              error.name === "BodyTimeoutError"
            ? HTTP_STATUS.GATEWAY_TIMEOUT
            : error.status && typeof error.status === "number"
              ? error.status
              : HTTP_STATUS.BAD_GATEWAY;
    const failureMessage = isRequestAborted
      ? "Request aborted"
      : formatProviderError(error, provider, model, failureStatus);
    const upstreamErrorCode = isProxyUnreachableFailure ? "proxy_unreachable" : errorCode;
    // Tag our own deadline timeouts (fetch-start TimeoutError / body BodyTimeoutError,
    // both surfaced as a 504) as "upstream_timeout" so the cooldown layer can tell a
    // slow-but-not-failed request apart from a real provider 5xx. (Antigravity already
    // tags its pre-response timeout via the code below.)
    const isOwnDeadlineTimeout =
      failureStatus === HTTP_STATUS.GATEWAY_TIMEOUT &&
      (error.name === "TimeoutError" || error.name === "BodyTimeoutError");
    const upstreamErrorType =
      upstreamErrorCode === ANTIGRAVITY_PRE_RESPONSE_TIMEOUT_CODE || isOwnDeadlineTimeout
        ? "upstream_timeout"
        : failureStatus === 401
          ? "authentication_error"
          : undefined;
    appendRequestLog({
      model,
      provider,
      connectionId,
      status: `FAILED ${failureStatus}`,
    }).catch(() => {});
    persistAttemptLogs({
      status: failureStatus,
      error: failureMessage,
      providerRequest: finalBody || translatedBody,
      // On a client-abort (AbortError), the client already disconnected before
      // we ever got here — this body is what we WOULD have sent, not what was
      // actually delivered. Logging it as `clientResponse` is misleading (the
      // dashboard reads that field as "what the client received"), so omit it
      // for this case; `error` above already records the failure reason.
      clientResponse:
        error.name === "AbortError" ? undefined : buildErrorBody(failureStatus, failureMessage),
      claudeCacheMeta: claudePromptCacheLogMeta,
      cacheSource: "upstream",
    });
    if (isRequestAborted) {
      persistProbeDeadlineUsage();
      streamController.handleError(error);
      return createErrorResult(499, "Request aborted");
    }
    persistFailureUsage(
      failureStatus,
      upstreamErrorCode || (error instanceof Error && error.name ? error.name : "upstream_error")
    );
    console.log(`${COLORS.red}[ERROR] ${failureMessage}${COLORS.reset}`);
    // LOCAL_QUEUE_NONDISPATCH_V1: our own rate-limit queue refused the request before dispatch
    // (queue wait budget exceeded, or queue full at admission), so nothing reached the provider
    // and the routing owner may move on, for tool requests too. Live: two terminal-claude tool
    // requests stopped on RATE_LIMIT_QUEUE_TIMEOUT 503 (2026-12-01 02:41Z). Not the wedged-queue
    // reset or the execution timeout, which can follow a dispatch.
    const localQueueNonDispatch =
      !isRequestAborted &&
      (errorCode === "RATE_LIMIT_QUEUE_TIMEOUT" || errorCode === "RATE_LIMIT_QUEUE_FULL");
    if (stream && upstreamErrorCode) {
      const result = createStreamingErrorResult(
        failureStatus,
        failureMessage,
        upstreamErrorCode,
        upstreamErrorType
      );
      if (localQueueNonDispatch) markKnownNonDispatch(result.response);
      return {
        ...result,
        errorType: upstreamErrorType,
        errorCode: upstreamErrorCode,
      };
    }
    const failure = createErrorResult(
      failureStatus,
      failureMessage,
      null,
      upstreamErrorCode,
      upstreamErrorType
    );
    if (localQueueNonDispatch) markKnownNonDispatch(failure.response);
    return failure;
  }
  let upstreamErrorParsed = false;
  let parsedStatusCode = providerResponse.status;
  let parsedMessage = "";
  let parsedRetryAfterMs: number | null = null;
  let upstreamErrorBody: unknown = null;

  // Track whether stream_options was present and stripped — if so, 401/403 after
  // that may be from the modification rather than a genuine auth failure, so we
  // skip the credential refresh attempt in that case.
  const hadStreamOptions =
    targetFormat === FORMATS.OPENAI_RESPONSES && "stream_options" in translatedBody;
  if (hadStreamOptions) {
    delete translatedBody.stream_options;
  }

  // Handle 401/403 - try token refresh using executor
  if (
    !routingAttemptToken &&
    (providerResponse.status === HTTP_STATUS.UNAUTHORIZED ||
      providerResponse.status === HTTP_STATUS.FORBIDDEN) &&
    !hadStreamOptions // Skip refresh if failure may be from stream_options removal, not auth
  ) {
    // Fix A: wrap refreshCredentials in runWithOnPersist so the persist callback
    // executes INSIDE the per-connection mutex held by getAccessToken. This makes
    // [network refresh + DB write + outer-state mutation] one atomic step and
    // prevents concurrent requests from reading a stale refreshToken before the
    // DB has been updated (refresh_token_reused on Codex/OpenAI).
    //
    // Not every executor routes refresh through getAccessToken (e.g. github.ts
    // calls refreshCopilotToken directly). When the persistFn doesn't fire from
    // inside getAccessToken, we still need to do the credentials mutation + user
    // callback after refreshCredentials returns. The `persistFnRan` flag tracks
    // which path executed so we don't double-fire (race-prone) or skip (regression).
    // Front 3: remember the refresh_token we are about to present so that, if the
    // refresh fails as unrecoverable, we can tell a genuine death apart from a
    // stale-token reuse that a concurrent/sibling refresh already rotated past.
    const attemptedRefreshToken =
      typeof credentials?.refreshToken === "string" ? credentials.refreshToken : null;
    let persistFnRan = false;
    const persistFn = onCredentialsRefreshed
      ? async (refreshResult: Record<string, unknown>) => {
          persistFnRan = true;
          // Mutate the shared credentials object so subsequent executor calls
          // in this request see the new tokens. Runs INSIDE the mutex.
          Object.assign(credentials, refreshResult);
          await onCredentialsRefreshed(refreshResult);
        }
      : undefined;

    // #4038: build a compare-and-swap reread so getAccessToken can skip the persist if a
    // concurrent writer (sibling request / HealthCheck / replica) already rotated this
    // connection's refresh_token past the one we presented — overwriting would revert it
    // and revoke the token family. No connectionId ⇒ no guard (behavior unchanged).
    const casConnectionId =
      typeof credentials?.connectionId === "string" ? credentials.connectionId.trim() : "";
    const casReread = casConnectionId
      ? async () => {
          const latest = await getProviderConnectionById(casConnectionId);
          return typeof latest?.refreshToken === "string" ? latest.refreshToken : null;
        }
      : null;

    const newCredentials = (await refreshWithRetry(
      () =>
        runWithCasGuard(
          casReread ? { expectedRefreshToken: attemptedRefreshToken, reread: casReread } : null,
          () => runWithOnPersist(persistFn, () => executor.refreshCredentials(credentials, log))
        ),
      3,
      log,
      provider // Explicitly pass the provider to avoid universally tripping the "unknown" circuit breaker
    )) as null | {
      accessToken?: string;
      copilotToken?: string;
    };

    if (newCredentials?.accessToken || newCredentials?.copilotToken) {
      log?.info?.("TOKEN", `${provider?.toUpperCase()} | refreshed`);

      // Fall back to post-mutex mutation only for executors that don't route
      // through getAccessToken (and therefore never fire onPersist). For
      // executors that DO route through it (Codex, Claude, Gemini, etc.) the
      // mutation already happened atomically inside the mutex.
      if (!persistFnRan) {
        Object.assign(credentials, newCredentials);
        if (onCredentialsRefreshed) {
          await onCredentialsRefreshed(newCredentials);
        }
      }

      // Retry with new credentials — model + extra headers follow translatedBody.model so they
      // stay aligned if this block ever runs after a path that mutates body.model (e.g. fallback).
      try {
        const retryModelId = String(translatedBody.model || effectiveModel);
        const retryResult = await runWithCapture(providerRequestCapture, () =>
          executeAdmitted({
            model: retryModelId,
            body: translatedBody,
            stream: upstreamStream,
            credentials: getExecutionCredentials(),
            signal: streamController.signal,
            log,
            extendedContext,
            upstreamExtraHeaders: buildUpstreamHeadersForExecute(retryModelId),
            clientHeaders: buildExecutorClientHeaders(clientRawRequest?.headers, userAgent),
            clientResponseFormat,
            onCredentialsRefreshed,
            skipUpstreamRetry: isCombo,
            contextEditing: { enabled: contextEditingEnabled },
          })
        );

        if (retryResult.response.ok) {
          providerResponse = retryResult.response;
          providerUrl = retryResult.url;
          providerHeaders = new Headers(retryResult.headers || {});
          finalBody = providerRequestCapture.body(retryResult.transformedBody);
          reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
          updatePendingScope(pendingScope, {
            providerRequest: finalBody,
            providerUrl,
            stage: "provider_response_started",
          });
          upstreamErrorParsed = false; // Reset since new response is OK
        } else {
          providerResponse = retryResult.response;
          upstreamErrorParsed = false; // Let it be parsed downstream
        }
      } catch (retryErr) {
        if (retryErr instanceof ZeroCostAdmissionError) {
          trackPendingRequest(model, provider, connectionId, false);
          return zeroCostErrorResult(retryErr);
        }
        // Refresh succeeded but the retry leg failed (network blip, AbortError,
        // executor throw). Don't swallow — the operator-visible signal "the user
        // saw 401 even though auth was actually fixed" is much more confusing
        // than the original 401 alone. Surface at error level with sanitization.
        log?.error?.(
          "TOKEN",
          `${provider?.toUpperCase()} | retry after refresh failed: ${sanitizeErrorMessage(retryErr)}`
        );
      }
    } else {
      log?.warn?.("TOKEN", `${provider?.toUpperCase()} | refresh failed`);
      if (isUnrecoverableRefreshError(newCredentials) && onCredentialsRefreshed) {
        // Front 3 (reuse-race tolerance): before deactivating, re-read the DB.
        // If a sibling/concurrent refresh already rotated this connection's
        // refresh_token (common for Codex/OpenAI under one shared Auth0 client),
        // the failure we saw was a stale-token reuse — the account is healthy
        // with the newer token, so keep it active instead of killing it.
        let alreadyRotated = false;
        if (typeof connectionId === "string" && connectionId && attemptedRefreshToken) {
          try {
            const latest = await getProviderConnectionById(connectionId);
            if (wasRefreshTokenRotated(attemptedRefreshToken, latest?.refreshToken)) {
              alreadyRotated = true;
              log?.warn?.(
                "TOKEN",
                `${provider.toUpperCase()} | refresh_token already rotated by a concurrent refresh — keeping connection active`
              );
            }
          } catch {
            // DB read failed — fall through to the safe default (deactivate).
          }
        }
        if (!alreadyRotated) {
          await onCredentialsRefreshed({ testStatus: "expired", isActive: false });
        }
      }
    }
  }

  await persistCodexQuotaState(normalizeHeaders(providerResponse.headers), providerResponse.status);

  // Check provider response - return error info for fallback handling
  providerFailure: if (!providerResponse.ok) {
    trackPendingRequest(model, provider, connectionId, false);
    // Local negative availability is a target-scoped admission decision, not a new upstream failure.
    if (
      localNvidiaNegativeResponses.has(providerResponse) ||
      LOCAL_ACCOUNT_NEGATIVE_RESPONSES.has(providerResponse)
    ) {
      return localEligibilityFailure(providerResponse);
    }

    let statusCode = providerResponse.status;
    let message = "";
    let retryAfterMs: number | null = null;
    let upstreamErrorCode: string | undefined;
    let upstreamErrorType: string | undefined;

    if (upstreamErrorParsed) {
      statusCode = parsedStatusCode;
      message = parsedMessage;
      retryAfterMs = parsedRetryAfterMs;
    } else {
      const details = await parseUpstreamError(providerResponse, provider);
      statusCode = details.statusCode;
      message = details.message;
      retryAfterMs = details.retryAfterMs;
      upstreamErrorBody = details.responseBody;
      upstreamErrorCode = details.errorCode as string | undefined;
      upstreamErrorType = details.errorType as string | undefined;
    }

    const nvidiaRejectionEvidence = {
      provider,
      nativeExecutor: executor === getAccountNativeExecutor("nvidia"),
      status: providerResponse.status,
      endpoint: providerUrl,
      responseUrl: providerResponse.url,
      redirected: providerResponse.redirected,
      body: upstreamErrorBody,
      expectedModel: currentModel,
      attemptModel: nvidiaAttemptState.last?.model,
      expectedConnection: getCurrentConnectionId(),
      attemptConnection: nvidiaAttemptState.last?.connectionId,
    };
    const nativeNvidiaRejection = isNativeNvidiaEntitlementRejection(nvidiaRejectionEvidence);
    if (nativeNvidiaRejection) upstreamErrorCode = NVIDIA_MODEL_NEGATIVE_CODE;
    if (isCodexSelectionUnsupported(provider, statusCode, currentModel, message))
      upstreamErrorCode = ACCOUNT_MODEL_INELIGIBLE_CODE;

    // ROUTING_LEARNED_CONTEXT_CAP: a clear "too long for the context" rejection is a fact about
    // this provider and model. Record the size it rejected (no-op unless learn or enforce).
    if (isLearnableContextRejection(statusCode, message)) {
      try {
        recordContextRejection({
          provider,
          model: currentModel,
          connectionId: getCurrentConnectionId(),
          requiredTokens: deriveRequestCompatibilityRequirements(body).requiredContextTokens,
          status: statusCode,
          message,
        });
      } catch {
        /* learning must never change the failure path */
      }
    }

    const signatureRecovery = routingAttemptToken
      ? { attempted: false, succeeded: false, execution: null, error: null }
      : await recoverAnthropicThinkingSignature({
          provider,
          statusCode,
          message,
          body: translatedBody,
          execute: async (recoveryBody) => {
            translatedBody = recoveryBody as typeof translatedBody;
            return executeProviderRequest(currentModel, false);
          },
          parseError: (response) => parseUpstreamError(response, provider),
        });
    if (signatureRecovery.attempted && signatureRecovery.execution) {
      providerResponse = signatureRecovery.execution.response;
      if (signatureRecovery.succeeded) {
        providerUrl = signatureRecovery.execution.url;
        providerHeaders = signatureRecovery.execution.headers;
        finalBody = providerRequestCapture.body(signatureRecovery.execution.transformedBody);
        reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
        updatePendingScope(pendingScope, {
          providerRequest: finalBody,
          providerUrl,
          stage: "provider_response_started",
        });
        log?.info?.(
          "THINKING_SIGNATURE",
          `Recovered ${provider}/${currentModel} after one historical-thinking retry`
        );
      } else if (signatureRecovery.error) {
        statusCode = signatureRecovery.error.statusCode;
        message = signatureRecovery.error.message;
        retryAfterMs = signatureRecovery.error.retryAfterMs;
        upstreamErrorBody = signatureRecovery.error.responseBody;
        upstreamErrorCode = signatureRecovery.error.errorCode as string | undefined;
        upstreamErrorType = signatureRecovery.error.errorType as string | undefined;
      }
    }

    if (signatureRecovery.succeeded) break providerFailure;

    // T06/T10/T36: classify provider errors and persist terminal account states.
    let errorType = classifyProviderError(statusCode, message, provider);
    if (statusCode === 429 && isModelScope()) {
      const decision = classifyModelScope429(message, normalizeHeaders(providerResponse.headers));
      errorType =
        decision.kind === "quota_exhausted"
          ? PROVIDER_ERROR_TYPES.QUOTA_EXHAUSTED
          : PROVIDER_ERROR_TYPES.RATE_LIMITED;
      log?.warn?.(
        "MODELSCOPE_429",
        `${decision.kind} (model remaining: ${decision.snapshot.modelRemaining ?? "unknown"}, total remaining: ${decision.snapshot.totalRemaining ?? "unknown"})`
      );
    }
    const errorConnectionId = getCurrentConnectionId();
    if (errorConnectionId && errorType) {
      try {
        if (errorType === PROVIDER_ERROR_TYPES.FORBIDDEN) {
          await updateProviderConnection(errorConnectionId, {
            isActive: false,
            testStatus: "banned",
            lastErrorType: errorType,
            lastError: message,
            errorCode: statusCode,
          });
          console.warn(
            `[provider] Node ${errorConnectionId} banned (${statusCode}) — disabling permanently`
          );
        } else if (errorType === PROVIDER_ERROR_TYPES.ACCOUNT_DEACTIVATED) {
          // Plan A: if connection has extra API keys, don't disable — only the failing key is affected.
          // Single-key connections still get disabled as before.
          if (
            connectionHasExtraKeys(
              errorConnectionId,
              (credentials?.providerSpecificData as Record<string, unknown> | undefined)
                ?.extraApiKeys as string[] | undefined
            )
          ) {
            await updateProviderConnection(errorConnectionId, {
              lastErrorType: errorType,
              lastError: message,
              errorCode: statusCode,
            });
            console.warn(
              `[provider] Node ${errorConnectionId} account deactivated (${statusCode}) — has extra keys, keeping connection active`
            );
          } else {
            await updateProviderConnection(errorConnectionId, {
              isActive: false,
              testStatus: "deactivated",
              lastErrorType: errorType,
              lastError: message,
              errorCode: statusCode,
            });
            console.warn(
              `[provider] Node ${errorConnectionId} account deactivated (${statusCode}) — disabling permanently`
            );
          }
        } else if (errorType === PROVIDER_ERROR_TYPES.QUOTA_EXHAUSTED) {
          // Providers with per-model quotas — lock the model only, not the connection
          const quotaCooldownMs = retryAfterMs || COOLDOWN_MS.rateLimit;
          const accountSemaphoreKey = resolveAccountSemaphoreKey({
            provider,
            model: currentModel,
            connectionId: errorConnectionId,
            credentials,
          });
          if (accountSemaphoreKey) {
            markAccountSemaphoreBlocked(accountSemaphoreKey, quotaCooldownMs);
          }
          if (isModelScope() && errorConnectionId) {
            lockModel(provider, errorConnectionId, model, "quota_exhausted", quotaCooldownMs);
            console.warn(
              `[provider] Node ${errorConnectionId} ModelScope model quota exhausted (${statusCode}) for ${model} - ${Math.ceil(quotaCooldownMs / 1000)}s (connection stays active)`
            );
          } else if (
            lockModelIfPerModelQuota(
              provider,
              errorConnectionId,
              model,
              "quota_exhausted",
              quotaCooldownMs
            )
          ) {
            const quotaScope = getQuotaScopeLabelForProvider(provider, model);
            console.warn(
              `[provider] Node ${errorConnectionId} ${quotaScope}-only quota exhausted (${statusCode}) for ${model} - ${Math.ceil(quotaCooldownMs / 1000)}s (cooldown_scope=${quotaScope}, ttl_source=${retryAfterMs ? "upstream" : "inferred"}, connection stays active)`
            );
          } else {
            await updateProviderConnection(errorConnectionId, {
              testStatus: "credits_exhausted",
              lastErrorType: errorType,
              lastError: message,
              errorCode: statusCode,
            });
            console.warn(`[provider] Node ${errorConnectionId} exhausted quota (${statusCode})`);
          }
        } else if (errorType === PROVIDER_ERROR_TYPES.UNAUTHORIZED) {
          // Normal 401 (token/session auth issue): keep account active for refresh/re-auth.
          await updateProviderConnection(errorConnectionId, {
            lastErrorType: errorType,
            lastError: message,
            errorCode: statusCode,
          });
        } else if (errorType === PROVIDER_ERROR_TYPES.OAUTH_INVALID_TOKEN) {
          // OAuth 401 with invalid credentials - token refresh can recover
          await updateProviderConnection(errorConnectionId, {
            lastErrorType: errorType,
            lastError: message,
            errorCode: statusCode,
          });
          console.warn(
            `[provider] Node ${errorConnectionId} OAuth token invalid (${statusCode}) — token refresh available`
          );
        } else if (errorType === PROVIDER_ERROR_TYPES.PROJECT_ROUTE_ERROR) {
          // Cloud Code 403 with stale project: not a ban, keep account active.
          await updateProviderConnection(errorConnectionId, {
            lastErrorType: errorType,
            lastError: message,
            errorCode: statusCode,
          });
          console.warn(
            `[provider] Node ${errorConnectionId} project routing error (${statusCode}) — not banning`
          );
        } else if (errorType === PROVIDER_ERROR_TYPES.MODEL_NOT_FOUND) {
          // 404 — model/endpoint does not exist upstream. Lock the model so the
          // retry/backoff loop stops hammering the dead endpoint (which would
          // otherwise degenerate into a 429 rate-limit storm). Connection stays
          // active since only the specific model is unavailable. (#6827)
          if (
            nativeNvidiaRejection &&
            nvidiaAttemptState.last?.connectionId === errorConnectionId &&
            nvidiaAttemptState.last?.model === currentModel
          ) {
            const recorded = recordNvidiaModelNegative(
              errorConnectionId,
              currentModel,
              nvidiaAttemptState.last.revision
            );
            if (recorded)
              console.info(
                JSON.stringify({
                  event: "nvidia_model_negative_recorded",
                  provider,
                  connectionId: errorConnectionId,
                  model: currentModel,
                  contextRevision: nvidiaAttemptState.last.revision,
                  reason: "account_function_not_found",
                  requiresReset: true,
                })
              );
          }
          if (
            recordAccountModelNegative(
              accountAttemptState.last,
              provider,
              errorConnectionId,
              currentModel,
              statusCode,
              message
            )
          ) {
            console.info(
              JSON.stringify({
                event: "account_model_negative_recorded",
                provider,
                connectionId: errorConnectionId,
                model: currentModel,
                reason: "account_model_unsupported",
                requiresReset: false,
              })
            );
          }
          const notFoundCooldownMs = COOLDOWN_MS.notFound;
          lockModel(
            provider,
            errorConnectionId,
            currentModel,
            "model_not_found",
            notFoundCooldownMs
          );
          console.warn(
            `[provider] Node ${errorConnectionId} model not found (${statusCode}) for ${currentModel} - locking model for ${Math.ceil(notFoundCooldownMs / 1000)}s (connection stays active)`
          );
        }
      } catch {
        // Best-effort state update; request flow should continue with fallback handling.
      }
    }

    appendRequestLog({
      model,
      provider,
      connectionId: errorConnectionId,
      status: `FAILED ${statusCode}`,
    }).catch(() => {});

    const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
    console.log(`${COLORS.red}[ERROR] ${errMsg}${COLORS.reset}`);

    // Log Antigravity retry time if available
    if (retryAfterMs && provider === "antigravity") {
      const retrySeconds = Math.ceil(retryAfterMs / 1000);
      log?.debug?.("RETRY", `Antigravity quota reset in ${retrySeconds}s (${retryAfterMs}ms)`);
    }

    // Log error with full request body for debugging
    reqLogger.logError(new Error(message), finalBody || translatedBody);
    reqLogger.logProviderResponse(
      providerResponse.status,
      providerResponse.statusText,
      providerResponse.headers,
      upstreamErrorBody
    );

    // Update rate limiter from error response headers
    updateFromHeaders(provider, errorConnectionId, providerResponse.headers, statusCode, model);
    if (errorConnectionId && upstreamErrorBody !== null && upstreamErrorBody !== undefined) {
      updateFromResponseBody(provider, errorConnectionId, upstreamErrorBody, statusCode, model);
    }

    if (
      routingAttemptToken &&
      executor === getAccountNativeExecutor("codex") &&
      isCodexSelectionUnsupported(provider, statusCode, currentModel, message)
    ) {
      // The outer owner may advance after this exact pre-inference rejection.
      // Never derive this trusted marker from an upstream/client error code.
      persistAttemptLogs({
        status: statusCode,
        error: errMsg,
        providerRequest: finalBody || translatedBody,
        providerResponse: upstreamErrorBody,
        clientResponse: buildErrorBody(statusCode, errMsg),
        cacheSource: "upstream",
      });
      persistFailureUsage(statusCode, ACCOUNT_MODEL_INELIGIBLE_CODE);
      const rejected = createErrorResult(
        400,
        "Selected account does not support this model.",
        null,
        ACCOUNT_MODEL_INELIGIBLE_CODE,
        "invalid_request_error"
      );
      markDefiniteRejection(rejected.response);
      return rejected;
    }

    // ROUTING_MODEL_404_FAILOVER (default off, combo/anthropicModelNotFound.ts): Anthropic's own
    // exact "model: <id>" not_found_error is refused before any generation, so the attempt owner
    // may move a tool request to the next target. Exact native evidence only; never derived from
    // a client or relay error code.
    if (
      routingAttemptToken &&
      isModel404FailoverEnabled() &&
      isAnthropicModelNotFound({
        provider,
        nativeExecutor: isNativeExecutorForAttempt(executor, getAccountNativeExecutor(provider)),
        status: statusCode,
        endpoint: providerUrl,
        responseUrl: providerResponse.url,
        redirected: providerResponse.redirected,
        errorType: upstreamErrorType,
        message,
        model: currentModel,
      })
    ) {
      persistAttemptLogs({
        status: statusCode,
        error: errMsg,
        providerRequest: finalBody || translatedBody,
        providerResponse: upstreamErrorBody,
        clientResponse: buildErrorBody(statusCode, errMsg),
        cacheSource: "upstream",
      });
      persistFailureUsage(statusCode, ANTHROPIC_MODEL_NOT_FOUND_CODE);
      const rejected = createErrorResult(
        404,
        "The selected model is not available from this provider right now.",
        null,
        ANTHROPIC_MODEL_NOT_FOUND_CODE,
        "invalid_request_error"
      );
      markDefiniteRejection(rejected.response);
      return rejected;
    }

    // Only the central attempt owner may advance after this native rejection.
    // Cost admission and rejection evidence are independent: provider-managed
    // accounts need the same trusted handoff as strict zero-cost accounts.
    // Both helpers still require exact native endpoint/model/account evidence;
    // generic404, proxy responses and uncertain execution remain fail-closed.
    // Strict cost/account admission above dispatch is unchanged.
    const nvidiaRejection =
      routingAttemptToken && nvidiaRejectionEvidence.nativeExecutor
        ? nativeNvidiaRejection
          ? nvidiaFunctionRejectionResult(provider, statusCode, message)
          : nvidiaStarCoderRouteMiss(nvidiaRejectionEvidence, message)
        : null;
    if (nvidiaRejection) {
      if (nvidiaRejection.errorCode === NATIVE_ROUTE_MISS_CODE) {
        // Storage is best effort, exact native wire evidence only. It cannot
        // change this already-qualified rejection or authorize another attempt.
        recordNativeRouteMiss(
          nvidiaAttemptState.last?.routeProof ?? null,
          nvidiaRejectionEvidence,
          message
        );
      }
      persistAttemptLogs({
        status: statusCode,
        error: errMsg,
        providerRequest: finalBody || translatedBody,
        providerResponse: upstreamErrorBody,
        clientResponse: buildErrorBody(statusCode, nvidiaRejection.error),
        cacheSource: "upstream",
      });
      persistFailureUsage(statusCode, nvidiaRejection.errorCode);
      return nvidiaRejection;
    }

    // ── T5: Intra-family model fallback ──────────────────────────────────────
    // Before returning a model-unavailable error upstream, try sibling models
    // from the same family. This keeps the request alive on the same account
    // instead of failing the entire combo.
    if (!routingAttemptToken && isModelUnavailableError(statusCode, message)) {
      const nextModel = routingAttemptToken
        ? null
        : getNextFamilyFallback(currentModel, triedModels);
      if (nextModel) {
        triedModels.add(nextModel);
        currentModel = nextModel;
        translatedBody.model = nextModel;
        log?.info?.("MODEL_FALLBACK", `${model} unavailable (${statusCode}) → trying ${nextModel}`);
        // Re-execute with the fallback model
        try {
          const fallbackResult = await executeProviderRequest(nextModel, false);
          if (
            localNvidiaNegativeResponses.has(fallbackResult.response) ||
            LOCAL_ACCOUNT_NEGATIVE_RESPONSES.has(fallbackResult.response)
          ) {
            return localEligibilityFailure(fallbackResult.response);
          }
          if (fallbackResult.response.ok) {
            providerResponse = fallbackResult.response;
            providerUrl = fallbackResult.url;
            providerHeaders = fallbackResult.headers;
            finalBody = providerRequestCapture.body(fallbackResult.transformedBody);
            reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
            updatePendingScope(pendingScope, {
              providerRequest: finalBody,
              providerUrl,
              stage: "provider_response_started",
            });
            // Continue processing with the fallback response — skip error return
            log?.info?.("MODEL_FALLBACK", `Serving ${nextModel} as fallback for ${model}`);
            // Jump to streaming/non-streaming handling below
            // We fall through by NOT returning here
          } else {
            // Fallback also failed — return original error
            persistAttemptLogs({
              status: statusCode,
              error: errMsg,
              providerRequest: finalBody || translatedBody,
              providerResponse: upstreamErrorBody,
              clientResponse: buildErrorBody(statusCode, errMsg),
              cacheSource: "upstream",
            });
            persistFailureUsage(statusCode, "model_unavailable");
            return createErrorResult(
              statusCode,
              errMsg,
              retryAfterMs,
              upstreamErrorCode,
              upstreamErrorType,
              upstreamErrorBody,
              { passthrough: sourceFormat === FORMATS.CLAUDE }
            );
          }
        } catch (costAttemptError) {
          if (costAttemptError instanceof ZeroCostAdmissionError) {
            trackPendingRequest(model, provider, connectionId, false);
            return zeroCostErrorResult(costAttemptError);
          }
          persistAttemptLogs({
            status: statusCode,
            error: errMsg,
            providerRequest: finalBody || translatedBody,
            providerResponse: upstreamErrorBody,
            clientResponse: buildErrorBody(statusCode, errMsg),
            cacheSource: "upstream",
          });
          persistFailureUsage(statusCode, "model_unavailable");
          return createErrorResult(
            statusCode,
            errMsg,
            retryAfterMs,
            upstreamErrorCode,
            upstreamErrorType,
            upstreamErrorBody,
            { passthrough: sourceFormat === FORMATS.CLAUDE }
          );
        }
      } else {
        persistAttemptLogs({
          status: statusCode,
          error: errMsg,
          providerRequest: finalBody || translatedBody,
          providerResponse: upstreamErrorBody,
          clientResponse: buildErrorBody(statusCode, errMsg),
          cacheSource: "upstream",
        });
        persistFailureUsage(statusCode, "model_unavailable");
        return createErrorResult(
          statusCode,
          errMsg,
          retryAfterMs,
          upstreamErrorCode,
          upstreamErrorType,
          upstreamErrorBody,
          { passthrough: sourceFormat === FORMATS.CLAUDE }
        );
      }
    } else if (!routingAttemptToken && isContextOverflowError(statusCode, message)) {
      const familyCandidates = getModelFamily(currentModel).filter(
        (m) => m !== currentModel && !triedModels.has(m)
      );
      const nextModel =
        findLargerContextModel(currentModel, familyCandidates) ??
        getNextFamilyFallback(currentModel, triedModels);
      if (nextModel) {
        triedModels.add(nextModel);
        currentModel = nextModel;
        translatedBody.model = nextModel;
        log?.info?.("CONTEXT_OVERFLOW_FALLBACK", `${model} context overflow → trying ${nextModel}`);
        try {
          const fallbackResult = await executeProviderRequest(nextModel, false);
          if (
            localNvidiaNegativeResponses.has(fallbackResult.response) ||
            LOCAL_ACCOUNT_NEGATIVE_RESPONSES.has(fallbackResult.response)
          ) {
            return localEligibilityFailure(fallbackResult.response);
          }
          if (fallbackResult.response.ok) {
            providerResponse = fallbackResult.response;
            providerUrl = fallbackResult.url;
            providerHeaders = fallbackResult.headers;
            finalBody = providerRequestCapture.body(fallbackResult.transformedBody);
            reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
            updatePendingScope(pendingScope, {
              providerRequest: finalBody,
              providerUrl,
              stage: "provider_response_started",
            });
            log?.info?.(
              "CONTEXT_OVERFLOW_FALLBACK",
              `Serving ${nextModel} as fallback for ${model}`
            );
          } else {
            persistAttemptLogs({
              status: statusCode,
              error: errMsg,
              providerRequest: finalBody || translatedBody,
              providerResponse: upstreamErrorBody,
              clientResponse: buildErrorBody(statusCode, errMsg),
              cacheSource: "upstream",
            });
            persistFailureUsage(statusCode, "context_overflow");
            return createErrorResult(
              statusCode,
              errMsg,
              retryAfterMs,
              upstreamErrorCode,
              upstreamErrorType,
              upstreamErrorBody,
              { passthrough: sourceFormat === FORMATS.CLAUDE }
            );
          }
        } catch (costAttemptError) {
          if (costAttemptError instanceof ZeroCostAdmissionError) {
            trackPendingRequest(model, provider, connectionId, false);
            return zeroCostErrorResult(costAttemptError);
          }
          persistAttemptLogs({
            status: statusCode,
            error: errMsg,
            providerRequest: finalBody || translatedBody,
            providerResponse: upstreamErrorBody,
            clientResponse: buildErrorBody(statusCode, errMsg),
            cacheSource: "upstream",
          });
          persistFailureUsage(statusCode, "context_overflow");
          return createErrorResult(
            statusCode,
            errMsg,
            retryAfterMs,
            upstreamErrorCode,
            upstreamErrorType,
            upstreamErrorBody,
            { passthrough: sourceFormat === FORMATS.CLAUDE }
          );
        }
      } else {
        persistAttemptLogs({
          status: statusCode,
          error: errMsg,
          providerRequest: finalBody || translatedBody,
          providerResponse: upstreamErrorBody,
          clientResponse: buildErrorBody(statusCode, errMsg),
          cacheSource: "upstream",
        });
        persistFailureUsage(statusCode, "context_overflow");
        return createErrorResult(
          statusCode,
          errMsg,
          retryAfterMs,
          upstreamErrorCode,
          upstreamErrorType,
          upstreamErrorBody,
          { passthrough: sourceFormat === FORMATS.CLAUDE }
        );
      }
    } else {
      persistAttemptLogs({
        status: statusCode,
        error: errMsg,
        providerRequest: finalBody || translatedBody,
        providerResponse: upstreamErrorBody,
        clientResponse: buildErrorBody(statusCode, errMsg),
        cacheSource: "upstream",
      });
      persistFailureUsage(statusCode, `upstream_${statusCode}`);

      // Emergency budget fallback is orchestrated exclusively by the routing layer
      // (src/sse/handlers/chat.ts), which resolves credentials FOR the emergency
      // provider through account selection. The executor-level hop that used to
      // live here re-sent the FAILING provider's credentials to the emergency
      // provider's endpoint (e.g. the OpenAI API key to integrate.api.nvidia.com)
      // — a cross-provider credential leak that also never succeeded upstream.
      const failureResult = createErrorResult(
        statusCode,
        errMsg,
        retryAfterMs,
        upstreamErrorCode,
        upstreamErrorType,
        upstreamErrorBody,
        { passthrough: sourceFormat === FORMATS.CLAUDE }
      );
      // ROUTING_OVERLOAD_FAILOVER: the upstream refused with an error status before any output.
      // When that refusal is a classified overload, mark it so the routing guard may treat it
      // like a 429 (combo/overloadFailover.ts). Only this pre-output path ever marks.
      try {
        if (
          isOverloadFailoverEnabled() &&
          failureResult.response &&
          classifyOverloadRefusal({
            status: statusCode,
            body: upstreamErrorBody,
            message,
            errorCode: upstreamErrorCode,
            errorType: upstreamErrorType,
            retryAfterMs,
          }).overload
        ) {
          markOverloadRefusal(failureResult.response);
        }
      } catch {
        /* classification must never change the failure path */
      }
      return failureResult;
    }
    // ── End T5 ───────────────────────────────────────────────────────────────
  }

  if (nativeClaudeServerSafeguards) {
    if (onRequestSuccess) {
      await onRequestSuccess();
    }

    const relayHeaders = new Headers(providerResponse.headers);
    stripStaleForwardingHeaders(relayHeaders);
    stripNextMiddlewareControlHeaders(relayHeaders);
    const responseStatus = providerResponse.status;
    // USAGE_CONTENT_TIMING_V1: only an SSE relay has events to time; a JSON body is not observed.
    const relayContentTimer =
      stream && isContentTimingEnabled() ? createStreamContentTimer(startTime) : null;
    const finalizeRelay = (meta?: { usage?: unknown; responseBody?: unknown }) => {
      // SAFEGUARDS_USAGE_TEE_V1: forward usage/body recovered by the relay tee.
      finalizePendingScope(pendingScope, {
        status: responseStatus,
        providerResponse: { _nativeClaudeServerSafeguards: true },
        clientResponse: { _nativeClaudeServerSafeguards: true },
      });
      appendRequestLog({
        model,
        provider,
        connectionId: getCurrentConnectionId(),
        status: `${responseStatus} OK`,
      }).catch(() => {});
      persistAttemptLogs({
        status: responseStatus,
        providerRequest: finalBody || translatedBody,
        cacheSource: "upstream",
        tokens: meta?.usage,
        responseBody: meta?.responseBody,
      });
      // SAFEGUARDS_USAGE_LEDGER_V1: the relay returns before the normal stream-complete block, so
      // call the same usage_history, per-key cost and quota-share recorders that block calls.
      recordSafeguardsRelayUsage(meta?.usage, {
        status: responseStatus,
        provider,
        model,
        startTime,
        connectionId: getCurrentConnectionId(),
        apiKeyInfo,
        effectiveServiceTier,
        isCombo,
        comboStrategy,
        endpoint: endpointPath,
        contentTiming: toUsageContentTimingFields(relayContentTimer),
        maxTokens: requestedMaxTokens,
        cashClass: resolveCashClass(credentials?.providerSpecificData),
        costProvider: credentials?.provider,
        calculateCost,
        recordCost,
        log,
      });
    };

    log?.info?.(
      "CLAUDE_SERVER_SAFEGUARDS_RELAY",
      `status=${responseStatus} stream=${stream}; response payload preserved`
    );
    return {
      success: true,
      response: relayClaudeServerSafeguardsResponse(
        new Response(providerResponse.body, {
          status: responseStatus,
          statusText: providerResponse.statusText,
          headers: relayHeaders,
        }),
        finalizeRelay,
        relayContentTimer
      ),
    };
  }

  // Non-streaming response
  if (!stream) {
    const parsed = await parseNonStreamingResponseBody({
      providerResponse,
      upstreamStream,
      providerHeaders,
      finalBody,
      targetFormat,
      model,
      log,
    });
    const normalizedProviderPayload = parsed.normalizedProviderPayload;
    const looksLikeSSE = parsed.looksLikeSSE;

    if (parsed.kind === "invalid_sse") {
      appendRequestLog({
        model,
        provider,
        connectionId,
        status: `FAILED ${HTTP_STATUS.BAD_GATEWAY}`,
      }).catch(() => {});
      const invalidSseMessage = parsed.message;
      persistAttemptLogs({
        status: HTTP_STATUS.BAD_GATEWAY,
        error: invalidSseMessage,
        providerRequest: finalBody || translatedBody,
        providerResponse: normalizedProviderPayload,
        clientResponse: buildErrorBody(HTTP_STATUS.BAD_GATEWAY, invalidSseMessage),
        cacheSource: "upstream",
      });
      persistFailureUsage(HTTP_STATUS.BAD_GATEWAY, "invalid_sse_payload");
      trackPendingRequest(model, provider, pendingConnId, false);
      return createErrorResult(HTTP_STATUS.BAD_GATEWAY, invalidSseMessage);
    }

    if (parsed.kind === "invalid_json") {
      appendRequestLog({
        model,
        provider,
        connectionId,
        status: `FAILED ${HTTP_STATUS.BAD_GATEWAY}`,
      }).catch(() => {});
      const detailedError = parsed.detailedError;
      const invalidJsonMessage = parsed.message;
      persistAttemptLogs({
        status: HTTP_STATUS.BAD_GATEWAY,
        error: detailedError,
        providerRequest: finalBody || translatedBody,
        providerResponse: normalizedProviderPayload,
        clientResponse: buildErrorBody(HTTP_STATUS.BAD_GATEWAY, invalidJsonMessage),
        cacheSource: "upstream",
      });
      persistFailureUsage(HTTP_STATUS.BAD_GATEWAY, "invalid_json_payload");
      trackPendingRequest(model, provider, connectionId, false);
      return createErrorResult(HTTP_STATUS.BAD_GATEWAY, invalidJsonMessage);
    }

    let responseBody = parsed.responseBody;
    let responsePayloadFormat = parsed.responsePayloadFormat;

    // ── ClinePass {success,data} envelope unwrap (before translation) ──────────
    // ClinePass wraps non-streaming JSON in a {success, data} envelope; errors
    // use {success:false, error}. Transient {success:false, error:"empty..."}
    // responses get one 2s retry before surfacing. CLINEPASS-GATED — untouched
    // for every other provider. Envelope errors route through createErrorResult
    // (→ buildErrorBody/sanitizeErrorMessage, Rule #12).
    if (provider === "clinepass") {
      let { body: unwrapped, error: envError } = unwrapClinepassEnvelope(responseBody, provider);
      if (!routingAttemptToken && envError && /empty/i.test(envError.message || "")) {
        log?.warn?.("RETRY", "clinepass returned empty content, retrying once after 2s");
        await new Promise((r) => setTimeout(r, 2000));
        try {
          const retryResult = await executeProviderRequest(effectiveModel, false);
          if (
            localNvidiaNegativeResponses.has(retryResult.response) ||
            LOCAL_ACCOUNT_NEGATIVE_RESPONSES.has(retryResult.response)
          ) {
            return localEligibilityFailure(retryResult.response);
          }
          if (retryResult?.response?.ok) {
            const retryParsed = await parseNonStreamingResponseBody({
              providerResponse: retryResult.response,
              upstreamStream: undefined,
              providerHeaders: retryResult.headers,
              finalBody: retryResult.transformedBody,
              targetFormat,
              model,
              log,
            });
            if (retryParsed.kind !== "invalid_sse" && retryParsed.kind !== "invalid_json") {
              providerResponse = retryResult.response;
              providerUrl = retryResult.url;
              providerHeaders = retryResult.headers;
              finalBody = providerRequestCapture.body(retryResult.transformedBody);
              ({ body: unwrapped, error: envError } = unwrapClinepassEnvelope(
                retryParsed.responseBody,
                provider
              ));
            }
          }
        } catch (retryErr) {
          if (retryErr instanceof ZeroCostAdmissionError) {
            trackPendingRequest(model, provider, connectionId, false);
            return zeroCostErrorResult(retryErr);
          }
          log?.warn?.(
            "RETRY",
            `clinepass retry failed: ${
              retryErr instanceof Error ? retryErr.message : String(retryErr)
            }`
          );
        }
      }
      if (envError) {
        appendRequestLog({
          model,
          provider,
          connectionId,
          status: `FAILED ${HTTP_STATUS.BAD_GATEWAY}`,
        }).catch(() => {});
        persistFailureUsage(HTTP_STATUS.BAD_GATEWAY, "clinepass_envelope_error");
        trackPendingRequest(model, provider, connectionId, false);
        return createErrorResult(HTTP_STATUS.BAD_GATEWAY, envError.message);
      }
      responseBody = unwrapped;
    }
    responseBody = unwrapClineNonStreamingEnvelope(provider, responseBody);

    // Check for empty content response (fake success) - trigger fallback
    if (isEmptyContentResponse(responseBody)) {
      appendRequestLog({
        model,
        provider,
        connectionId,
        status: `FAILED ${HTTP_STATUS.BAD_GATEWAY}`,
      }).catch(() => {});
      const emptyContentMessage = "Provider returned empty content";
      persistAttemptLogs({
        status: HTTP_STATUS.BAD_GATEWAY,
        error: emptyContentMessage,
        providerRequest: finalBody || translatedBody,
        providerResponse: normalizedProviderPayload,
        clientResponse: buildErrorBody(HTTP_STATUS.BAD_GATEWAY, emptyContentMessage),
        cacheSource: "upstream",
      });
      persistFailureUsage(HTTP_STATUS.BAD_GATEWAY, "empty_content");

      // Trigger non-recursive fallback for empty content
      const nextModel = routingAttemptToken
        ? null
        : getNextFamilyFallback(currentModel, triedModels);
      if (nextModel) {
        triedModels.add(nextModel);
        currentModel = nextModel;
        translatedBody.model = nextModel;
        log?.info?.(
          "EMPTY_CONTENT_FALLBACK",
          `${model} returned empty content → trying ${nextModel}`
        );
        try {
          const fallbackResult = await executeProviderRequest(nextModel, false);
          if (
            localNvidiaNegativeResponses.has(fallbackResult.response) ||
            LOCAL_ACCOUNT_NEGATIVE_RESPONSES.has(fallbackResult.response)
          ) {
            return localEligibilityFailure(fallbackResult.response);
          }
          if (fallbackResult.response.ok) {
            const fallbackRaw = await withBodyTimeout<string>(fallbackResult.response.text());
            try {
              responseBody = fallbackRaw ? JSON.parse(fallbackRaw) : {};
              providerUrl = fallbackResult.url;
              providerHeaders = fallbackResult.headers;
              finalBody = providerRequestCapture.body(fallbackResult.transformedBody);
              reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
              log?.info?.(
                "EMPTY_CONTENT_FALLBACK",
                `Serving ${nextModel} as fallback for ${model}`
              );
              // Fall through — continue processing with the new responseBody
            } catch {
              trackPendingRequest(model, provider, connectionId, false);
              return createErrorResult(HTTP_STATUS.BAD_GATEWAY, emptyContentMessage);
            }
          } else {
            trackPendingRequest(model, provider, connectionId, false);
            return createErrorResult(HTTP_STATUS.BAD_GATEWAY, emptyContentMessage);
          }
        } catch (costAttemptError) {
          if (costAttemptError instanceof ZeroCostAdmissionError) {
            trackPendingRequest(model, provider, connectionId, false);
            return zeroCostErrorResult(costAttemptError);
          }
          trackPendingRequest(model, provider, connectionId, false);
          return createErrorResult(HTTP_STATUS.BAD_GATEWAY, emptyContentMessage);
        }
      } else {
        trackPendingRequest(model, provider, connectionId, false);
        return createErrorResult(HTTP_STATUS.BAD_GATEWAY, emptyContentMessage);
      }
    }

    const responseToolNameMap = restoreDeclaredToolNameCase(
      mergeResponseToolNameMap(
        toolNameMap,
        (finalBody as Record<string, unknown> | null | undefined) ?? null
      ),
      claudeDeclaredToolNames,
      process.env,
      logToolNameRestore
    );

    if (sourceFormat === FORMATS.CLAUDE && targetFormat === FORMATS.CLAUDE) {
      responseBody = restoreClaudePassthroughToolNames(responseBody, responseToolNameMap);
    }
    reqLogger.logProviderResponse(
      providerResponse.status,
      providerResponse.statusText,
      providerResponse.headers,
      looksLikeSSE
        ? {
            _streamed: true,
            _format: "sse-json",
            summary: responseBody,
          }
        : responseBody
    );
    effectiveServiceTier = resolveReportedServiceTier(responseBody) ?? effectiveServiceTier;

    // Notify success - caller can clear error status if needed
    if (onRequestSuccess) {
      await onRequestSuccess();
    }
    const successConnectionId = getCurrentConnectionId();
    await maybeSyncClaudeExtraUsageState({
      provider,
      connectionId: successConnectionId,
      providerSpecificData: credentials?.providerSpecificData,
      log,
    });

    // Log usage for non-streaming responses
    const usage = extractUsageFromResponse(responseBody, provider);
    if (usage && typeof usage === "object") {
      attachCompressionUsageReceiptAfterAnalytics(usage as Record<string, unknown>, "provider");
      // Track Gemini token consumption for TPM rate-limit pre-check
      if (provider === "gemini") {
        const promptTokens =
          typeof (usage as Record<string, unknown>).prompt_tokens === "number"
            ? ((usage as Record<string, unknown>).prompt_tokens as number)
            : 0;
        if (promptTokens > 0) incrementTokenUsage(model, promptTokens);
      }
    }

    // Context Editing telemetry: when the delegated server-side clear actually ran,
    // record the provider's cleared-token receipt under engine "context-editing" so
    // it surfaces in compression analytics. Best-effort, Claude-only, non-streaming.
    recordContextEditingTelemetryHook({
      contextEditingEnabled,
      provider,
      responseBody,
      skillRequestId,
      log,
    });
    appendRequestLog({
      model,
      provider,
      connectionId: successConnectionId,
      tokens: usage,
      status: "200 OK",
    }).catch(() => {});

    // Save structured call log with full payloads
    const cacheUsageLogMeta = buildCacheUsageLogMeta(usage);
    const nonStreamingUsageCtx = {
      traceEnabled,
      provider,
      connectionId: successConnectionId,
      model,
      startTime,
      apiKeyInfo,
      effectiveServiceTier,
      isCombo,
      comboStrategy,
      endpoint: endpointPath,
      maxTokens: requestedMaxTokens,
      endTime: Date.now(),
    };
    // The usage ROW waits until the translated response is known to be usable: a 200 that turns
    // out malformed below writes only its failure row (it used to write a success row here AND
    // the failure row, so every malformed answer also counted as a success in the ranking
    // evidence). Trace and the per-key billable-token counter still run here, as before.
    recordNonStreamingUsageStats(usage, { ...nonStreamingUsageCtx, deferUsageRow: true });
    // Exactly one usage row per request: success (below), malformed or guardrail-blocked (inside).
    // If a post-processing step throws (translation, tool execution, guardrails, cost), none of
    // those runs, so the finally writes the failure row, with the tokens the provider reported
    // (the billable-token counter above already counted them).
    let nonStreamUsageRowWritten = false;
    // Declared outside the try because the response path after it reads them.
    let translatedResponse: typeof responseBody;
    let responseUsage: typeof responseBody = null;
    let estimatedCost = 0;
    try {
      // Translate response to client's expected format (usually OpenAI)
      // Pass toolNameMap so Claude OAuth proxy_ prefix is stripped in tool_use blocks (#605)
      translatedResponse = needsTranslation(responsePayloadFormat, clientResponseFormat)
        ? translateNonStreamingResponse(
            responseBody,
            responsePayloadFormat,
            clientResponseFormat,
            responseToolNameMap,
            sourceToolSchemas
          )
        : responseBody;
      const memoryExtractionResponse = translatedResponse;

      // T26: Strip markdown code blocks if provider format is Claude
      if (sourceFormat === "claude" && !stream) {
        if (typeof translatedResponse?.choices?.[0]?.message?.content === "string") {
          translatedResponse.choices[0].message.content = stripMarkdownCodeFence(
            translatedResponse.choices[0].message.content
          ) as string;
        }
      }

      // T18: Normalize finish_reason to 'tool_calls' if tool calls are present
      if (translatedResponse?.choices) {
        for (const choice of translatedResponse.choices) {
          if (
            choice.message?.tool_calls &&
            choice.message.tool_calls.length > 0 &&
            choice.finish_reason !== "tool_calls"
          ) {
            choice.finish_reason = "tool_calls";
          }
        }
      }

      // Reasoning Replay Cache (#1628): Capture reasoning_content from non-streaming responses
      // with tool_calls so it can be replayed on subsequent turns (DeepSeek V4, Kimi K2, etc.)
      try {
        const firstChoice = translatedResponse?.choices?.[0];
        const msg = firstChoice?.message;
        cacheReasoningFromAssistantMessage(msg, provider, model, {
          requestId: skillRequestId,
          messageIndex: 0,
        });
      } catch {
        // Cache capture is non-critical — never block the response
      }
      // Sanitize response for OpenAI SDK compatibility
      // Strips non-standard fields (x_groq, usage_breakdown, service_tier, etc.)
      // Extracts <think> and <thinking> tags into reasoning_content
      // Source format determines output shape. If we are outputting OpenAI shape or pseudo-OpenAI shape, sanitize.
      if (clientResponseFormat === FORMATS.OPENAI_RESPONSES) {
        translatedResponse = sanitizeResponsesApiResponse(translatedResponse);
        // Responses-API non-stream path: restore `{namespace, name}` on every
        // `function_call` item that was flattened from a namespace sub-tool on
        // the request side (#7936 round-trip closure).
        const responseOutput = translatedResponse?.output;
        if (requestToolIdentityMap && Array.isArray(responseOutput)) {
          for (const item of responseOutput) {
            if (item?.type !== "function_call") continue;
            const identity = requestToolIdentityMap.get(item.name);
            if (identity) {
              item.namespace = identity.namespace;
              item.name = identity.name;
            }
          }
        }
      } else if (clientResponseFormat === FORMATS.OPENAI) {
        // Port of decolua/9router#517: opt-in `x-omniroute-strip-reasoning` header
        // unconditionally drops `reasoning_content` from the final non-streaming
        // JSON for clients (e.g. Firecrawl AI SDK) whose JSON parsers break on
        // that non-standard field. Reasoning replay cache is captured above this
        // sanitize step, so the cache feature is unaffected.
        const stripReasoning = isStripReasoningRequested(clientRawRequest?.headers ?? null);
        translatedResponse = sanitizeOpenAIResponse(translatedResponse, {
          stripReasoning,
          parseTextualReasoningTags: shouldParseTextualReasoningTags(provider, model),
        });
      }

      // #8331: keep the client-visible metering fields real everywhere except Claude-Code-compatible
      // providers, where Claude Code's own context accounting relies on the buffered number — see
      // clientUsageBuffer.ts module docstring.
      applyClientUsageBuffer(translatedResponse, body, clientResponseFormat, {
        preserveContextBudgetInVisibleUsage: isClaudeCodeCompatible,
      });

      if (memoryOwnerId && memorySettings?.enabled && memorySettings.maxTokens > 0) {
        const requestMemoryText = extractMemoryTextFromRequestBody(body as Record<string, unknown>);
        if (requestMemoryText) {
          extractFacts(requestMemoryText, memoryOwnerId, pipelineSessionId);
        }

        const memoryText = extractMemoryTextFromResponse(memoryExtractionResponse);
        if (memoryText) {
          extractFacts(memoryText, memoryOwnerId, pipelineSessionId);
        }
      }

      const customSkillExecutionEnabled =
        Boolean(memoryOwnerId) && memorySettings?.skillsEnabled === true;
      const builtinToolNames = [
        webSearchFallbackPlan.toolName,
        webFetchFallbackPlan.toolName,
      ].filter((name): name is string => Boolean(name));
      if (customSkillExecutionEnabled || builtinToolNames.length > 0) {
        const skillSessionId = pipelineSessionId;

        translatedResponse = await handleToolCallExecution(
          translatedResponse,
          getSkillsModelIdForFormat(sourceFormat),
          {
            apiKeyId: memoryOwnerId || "local",
            sessionId: skillSessionId,
            requestId: skillRequestId,
            builtinToolNames,
            customSkillExecutionEnabled,
            provider,
            model: effectiveModel,
          }
        );
      }

      const guardrailContext = buildPostCallGuardrailContext({
        apiKeyInfo,
        body,
        clientRawRequest,
        log,
        model,
        provider,
        responsePayloadFormat,
        clientResponseFormat,
      });
      const postCallGuardrails = await guardrailRegistry.runPostCallHooks(
        translatedResponse,
        guardrailContext
      );
      translatedResponse = postCallGuardrails.response;

      responseUsage =
        (usage && typeof usage === "object" ? usage : null) ||
        (translatedResponse?.usage && typeof translatedResponse.usage === "object"
          ? translatedResponse.usage
          : null);
      estimatedCost = responseUsage
        ? await calculateCost(provider, model, responseUsage, { serviceTier: effectiveServiceTier })
        : 0;

      if (postCallGuardrails.blocked) {
        const guardrailMessage = postCallGuardrails.message || "Response blocked by guardrail";
        persistAttemptLogs({
          status: HTTP_STATUS.BAD_REQUEST,
          tokens: usage,
          responseBody,
          providerRequest: finalBody || translatedBody,
          providerResponse: looksLikeSSE
            ? {
                _streamed: true,
                _format: "sse-json",
                summary: responseBody,
              }
            : responseBody,
          clientResponse: buildErrorBody(HTTP_STATUS.BAD_REQUEST, guardrailMessage),
          claudeCacheMeta: claudePromptCacheLogMeta,
          claudeCacheUsageMeta: cacheUsageLogMeta,
          cacheSource: "upstream",
        });
        if (apiKeyInfo?.id && estimatedCost > 0) {
          recordConnectionCost(recordCost, apiKeyInfo.id, estimatedCost, credentials);
        }
        // The provider answered usably; the block is OmniRoute's own policy. Keep the success row
        // this path has always written.
        persistNonStreamingUsageRow(usage, nonStreamingUsageCtx);
        nonStreamUsageRowWritten = true;
        log?.warn?.(
          "GUARDRAIL",
          `Response blocked by ${postCallGuardrails.guardrail || "guardrail"}: ${guardrailMessage}`
        );
        finalizePendingScope(pendingScope, {
          providerResponse: responseBody,
          clientResponse: translatedResponse,
        });
        return createErrorResult(HTTP_STATUS.BAD_REQUEST, guardrailMessage);
      }

      // Validate the *translated* response actually carries client-usable output.
      // isEmptyContentResponse (above) runs on the raw responseBody before translation;
      // this check runs after translation + sanitization + tool-call execution to catch
      // cases where a provider returns a structurally valid raw body that translates into
      // choices:[] or output:[] with no usable content (Responses API shape included).
      const malformedTranslatedReason = detectMalformedNonStream(translatedResponse);
      if (malformedTranslatedReason) {
        const totalLatency = Date.now() - startTime;
        const rawBytes = (() => {
          try {
            return JSON.stringify(responseBody || {}).length;
          } catch {
            return -1;
          }
        })();
        reportMalformed200({
          mode: "nonstream",
          provider,
          model,
          connectionId,
          reason: malformedTranslatedReason,
          recvBytes: rawBytes,
          recvLines: -1,
          emitted: -1,
          events: {},
          ttftMs: totalLatency,
          elapsedMs: totalLatency,
        });
        appendRequestLog({
          model,
          provider,
          connectionId,
          status: `FAILED ${HTTP_STATUS.BAD_GATEWAY}`,
        }).catch(() => {});
        const malformed = describeMalformedNonStream(translatedResponse, malformedTranslatedReason);
        const malformedMessage = `[${provider}/${model}] ${malformed.message}`;
        // R4 P5 diagnostic, content-free: the TYPE names the reply carried (never text), to tell
        // a reasoning-only reply from a translator that dropped an item type. Only with the flag
        // on, so the flag-off output stays exactly as before.
        if (isEmptyOutputFailoverEnabled())
          log?.warn?.(
            "EMPTY_OUTPUT",
            JSON.stringify({
              provider,
              model,
              reason: malformedTranslatedReason,
              code: malformed.code,
              translatedItemTypes: describeOutputItemTypes(translatedResponse),
              upstreamItemTypes: describeOutputItemTypes(responseBody),
            })
          );
        const malformedClientBody = buildErrorBody(HTTP_STATUS.BAD_GATEWAY, malformedMessage);
        malformedClientBody.error.code = malformed.code;
        malformedClientBody.error.type = malformed.type;
        persistAttemptLogs({
          status: HTTP_STATUS.BAD_GATEWAY,
          tokens: usage,
          responseBody,
          providerRequest: finalBody || translatedBody,
          providerResponse: looksLikeSSE
            ? { _streamed: true, _format: "sse-json", summary: responseBody }
            : responseBody,
          clientResponse: malformedClientBody,
          claudeCacheMeta: claudePromptCacheLogMeta,
          claudeCacheUsageMeta: cacheUsageLogMeta,
          cacheSource: "upstream",
        });
        // The provider reported usage, so it billed this call even though the translated answer is
        // unusable. Charge it to the key's spend ledger like the 200 and guardrail-block paths do:
        // per-key budgets, the __global__ cash cap and the provider-share limit read only that
        // ledger, and without this a billed failure on a metered connection was invisible to them.
        // Only provider-reported usage counts here (estimatedCost is priced from it when present):
        // with none, the translated body carries a local estimate, and the failure row, call_logs
        // and this ledger must all agree that nothing was reported.
        if (apiKeyInfo?.id && usage && typeof usage === "object" && estimatedCost > 0) {
          recordConnectionCost(recordCost, apiKeyInfo.id, estimatedCost, credentials);
        }
        // The only usage row of this request: a failure, with the tokens the provider reported.
        persistFailureUsage(
          HTTP_STATUS.BAD_GATEWAY,
          "malformed_translated_response",
          usage && typeof usage === "object" ? usage : null
        );
        nonStreamUsageRowWritten = true;
        trackPendingRequest(model, provider, pendingConnId, false);
        const malformedResult = createErrorResult(
          HTTP_STATUS.BAD_GATEWAY,
          malformedMessage,
          null,
          malformed.code,
          malformed.type
        );
        // R4 P5 (ROUTING_EMPTY_OUTPUT_FAILOVER, default off): a complete reply with no usable
        // output, held here before anything reached the client, is a failover candidate. The mark
        // is process-local; the routing guard still applies every other condition.
        if (
          isEmptyOutputFailoverEnabled() &&
          malformedTranslatedReason === "empty_choices" &&
          malformed.code === "upstream_empty_response"
        )
          markEmptyOutputCandidate(malformedResult.response);
        return malformedResult;
      }

      persistNonStreamingUsageRow(usage, nonStreamingUsageCtx);
      nonStreamUsageRowWritten = true;
    } finally {
      if (!nonStreamUsageRowWritten) {
        persistFailureUsage(
          HTTP_STATUS.SERVER_ERROR,
          "post_processing_error",
          usage && typeof usage === "object" ? usage : null
        );
      }
    }

    // ── Phase 9.1: Cache store (non-streaming, temp=0) ──
    storeSemanticCacheResponse({
      enabled: semanticCacheEnabled,
      body,
      headers: clientRawRequest?.headers,
      translatedResponse,
      model,
      apiKeyId: apiKeyInfo?.id ?? undefined,
      usage,
      log,
    });

    // ── Phase 9.2: Save for idempotency ──
    // Reuse the key resolved by checkIdempotencyCache() above (single derivation per
    // request). (#3821-review LEDGER-6)
    saveIdempotency(idempotencyKey, translatedResponse, 200);
    reqLogger.logConvertedResponse(translatedResponse);
    persistAttemptLogs({
      status: 200,
      tokens: usage,
      responseBody,
      providerRequest: finalBody || translatedBody,
      providerResponse: looksLikeSSE
        ? {
            _streamed: true,
            _format: "sse-json",
            summary: responseBody,
          }
        : responseBody,
      clientResponse: translatedResponse,
      claudeCacheMeta: claudePromptCacheLogMeta,
      claudeCacheUsageMeta: cacheUsageLogMeta,
      cacheSource: "upstream",
    });
    if (apiKeyInfo?.id && estimatedCost > 0) {
      recordConnectionCost(recordCost, apiKeyInfo.id, estimatedCost, credentials);
    }

    // === Quota Share POST-hook (B/F7) — fire-and-forget, fail-open ===
    await scheduleQuotaShareConsumption({
      apiKeyId: apiKeyInfo?.id,
      connectionId: credentials?.connectionId,
      provider,
      model,
      usage,
      estimatedCost,
      log,
    });
    // === /Quota Share POST-hook ===

    // ── Gamification event (fire-and-forget) ──
    await emitRequestGamificationEvent({ apiKeyId: apiKeyInfo?.id, model, provider });

    finalizePendingScope(pendingScope, {
      providerResponse: responseBody,
      clientResponse: translatedResponse,
    });
    const responseHeaders = buildNonStreamingResponseHeaders({
      provider,
      model,
      startTime,
      responseUsage,
      estimatedCost,
      requestId: skillRequestId,
      compressionResponseMeta,
      comboStrategy,
    });
    const qualityScope = qualityContract(body);
    if (qualityScope && apiKeyInfo?.id && comboName && provider && model && pendingConnId) {
      try {
        const receipt = createAnswerQualityReceipt({
          owner: apiKeyInfo.id,
          combo: comboName,
          contract: qualityScope,
          provider,
          model,
          connectionId: pendingConnId,
        });
        if (receipt) responseHeaders["x-omniroute-quality-receipt"] = receipt;
      } catch {
        log.warn("QUALITY", "Answer quality receipt unavailable");
      }
    }
    // #6426: align response body `model` with the `X-OmniRoute-Model` header
    // (both must be the resolved backend model). Some upstreams (notably legacy
    // /v1/completions text-completion path) return a body `model` field that
    // differs from the resolved backend id we advertised in the header, leaving
    // strict clients unable to reconcile the two. Rewrite body.model to `model`
    // FIRST, then let #1311 echo override it when the opt-in setting is on.
    if (typeof model === "string" && model) echoModelInObject(translatedResponse, model);
    // #1311: echo the requested alias/combo name in the non-streaming response model.
    if (echoModel) echoModelInObject(translatedResponse, echoModel);

    // ── Plugin onResponse hook (fire-and-forget) ──
    // #8395: the streaming branch below already calls this; the non-streaming
    // (stream:false) branch returned without it, so onResponse never fired for
    // non-streaming requests at all.
    await runPluginOnResponseHook({
      requestId: traceId,
      body,
      model,
      provider,
      apiKeyInfo,
      response: { status: 200, data: translatedResponse },
    });

    return {
      success: true,
      response: buildNonStreamingJsonResponse(translatedResponse, responseHeaders),
    };
  }

  // Streaming response
  // #3089 — some "reasoning" openai-compatible upstreams ignore a stream:true
  // request and return a complete application/json chat-completion body instead
  // of an SSE stream. The readiness check below only recognizes SSE `data:`
  // frames, so that body produced a spurious STREAM_EARLY_EOF / HTTP 502 even
  // though it carried valid content/reasoning_content. Detect a JSON (non-SSE)
  // upstream body and synthesize an equivalent OpenAI SSE stream so the
  // streaming pipeline (and the client) get a valid stream.
  try {
    providerResponse = await maybeConvertJsonBodyToSse(providerResponse, { log, provider, model });
  } catch (error) {
    if (!isLocalStreamLifecycleError(error)) throw error;
    // The server reads this plain JSON body itself, after the handler above that maps an abort to
    // a 499. Now that a streaming client's disconnect (or a probe deadline) also aborts the
    // upstream body, an abort during this read must end the same way instead of escaping.
    persistProbeDeadlineUsage();
    streamController.handleError(error);
    return createErrorResult(499, "Request aborted");
  }
  const streamReadinessPolicy = resolveStreamReadinessTimeout({
    baseTimeoutMs: STREAM_READINESS_TIMEOUT_MS,
    provider,
    model,
    body: (finalBody || translatedBody) as Record<string, unknown> | null | undefined,
    maxTimeoutMs: agentGoalPolicy.detected
      ? Math.max(STREAM_READINESS_MAX_TIMEOUT_MS, agentGoalPolicy.readinessMaxTimeoutMs)
      : STREAM_READINESS_MAX_TIMEOUT_MS,
  });
  if (streamReadinessPolicy.timeoutMs !== streamReadinessPolicy.baseTimeoutMs) {
    log?.debug?.(
      "STREAM",
      `adaptive readiness timeout=${streamReadinessPolicy.timeoutMs}ms base=${streamReadinessPolicy.baseTimeoutMs}ms reason=${streamReadinessPolicy.reasons.join(",")}`
    );
  }

  // With the stall deadline on, the first-event wait is max(readiness's own adaptive timeout,
  // what is left of the stall budget counted from dispatch): the deadline never shortens what
  // readiness grants, and a timeout is labelled by whichever bound was binding. Exception: a
  // binding fallback reservation on a deadline-aware route caps the wait at half the remaining
  // route budget, so one stall failover still fits (DEADLINE_AWARE_FIRST_EVENT_V1).
  const firstEventWait = resolveFirstEventWait(
    streamReadinessPolicy.timeoutMs,
    upstreamStall.remainingMs(),
    upstreamStall.reservedCapMs()
  );
  const readinessStartedAt = Date.now();
  // Stage A baseline: true ms from request start to the first upstream event (usage_history
  // first_event_ms). ttft_ms keeps its old meaning because the speed ranking reads it.
  let upstreamFirstEventMs: number | null = null;
  let streamReadiness = await ensureStreamReadiness(providerResponse, {
    timeoutMs: firstEventWait.timeoutMs,
    provider,
    model,
    log,
    abortSignal: clientRawRequest?.signal ?? null,
  });
  if (
    streamReadiness.ok === false &&
    streamReadiness.code === "STREAM_READINESS_TIMEOUT" &&
    firstEventWait.stallBound
  ) {
    const stallMessage = `Upstream produced no response within ${upstreamStall.deadlineMs}ms (${provider}/${model})`;
    log?.warn?.("STALL", `${stallMessage}; no first stream event`);
    streamReadiness = {
      ok: false,
      reason: stallMessage,
      code: UPSTREAM_STALLED_CODE,
      type: "stream_timeout",
      // ROUTING_STALL_FAILOVER: first-event-phase stall, headers but no non-ping event arrived
      // (readiness confirmed none) and nothing reached the client.
      response: isStallFailoverEnabled()
        ? markStallReplayCandidate(createUpstreamStalledResponse(stallMessage))
        : createUpstreamStalledResponse(stallMessage),
    };
  } else if (
    streamReadiness.ok === false &&
    streamReadiness.code === "STREAM_READINESS_TIMEOUT" &&
    upstreamStall.enabled &&
    isStallFailoverEnabled()
  ) {
    // ROUTING_STALL_FAILOVER: stream readiness was the binding bound (its adaptive window is
    // longer than what was left of the stall deadline) and it ran out with no non-ping event.
    // That is the same thing as upstream_stalled: our own abort, no model output reached the
    // gateway, nothing sent to the client. It becomes a stall-failover candidate under exactly
    // the same guard conditions. The row keeps its own code (504 STREAM_READINESS_TIMEOUT).
    markStallReplayCandidate(streamReadiness.response);
  }
  if (streamReadiness.ok === true) {
    upstreamFirstEventMs = Date.now() - startTime;
    const firstEventMs = upstreamStall.markFirstEvent();
    // Real time to first event, for tuning ROUTING_STALL_DEADLINE_MS (usage_history.ttft_ms
    // records total latency for streams). Logged only while the flag is on.
    if (firstEventMs !== null) {
      log?.info?.("STALL", `first stream event after ${firstEventMs}ms (${provider}/${model})`);
    }
  } else {
    upstreamStall.endAttempt();
  }
  if (streamReadiness.ok === false && streamReadiness.code === STREAM_READINESS_CLIENT_ABORT_CODE) {
    // The request's own signal aborted while the first event was awaited. Exactly one usage row:
    // a probe or routing deadline when that was the cause; otherwise, by how long the model had
    // already been given, a model failure (it stalled and outlasted the client) or a 499
    // client_disconnected (a quick Escape). The response is a 499 either way: nobody is listening.
    trackPendingRequest(model, provider, connectionId, false);
    appendRequestLog({ model, provider, connectionId, status: "FAILED 499" }).catch(() => {});
    persistAttemptLogs({
      status: 499,
      error: streamReadiness.reason,
      providerRequest: finalBody || translatedBody,
      // Nothing was delivered to the client (see the pre-headers abort path).
      clientResponse: undefined,
      claudeCacheMeta: claudePromptCacheLogMeta,
      cacheSource: "upstream",
    });
    if (!persistProbeDeadlineUsage()) {
      const row = classifyFirstEventClientAbort({
        stallDeadlineMs: upstreamStall.deadlineMs,
        attemptElapsedMs: upstreamStall.attemptElapsedMs(),
        baseReadinessTimeoutMs: streamReadinessPolicy.baseTimeoutMs,
        readinessElapsedMs: Date.now() - readinessStartedAt,
      });
      persistFailureUsage(row.status, row.code);
    }
    return createErrorResult(499, "Request aborted");
  }
  if (streamReadiness.ok === false) {
    const { response: failureResponse, reason } = streamReadiness;
    const failure = {
      status: failureResponse.status,
      message: reason,
      code: streamReadiness.code,
      type: streamReadiness.type,
    };
    trackPendingRequest(model, provider, connectionId, false);
    appendRequestLog({
      model,
      provider,
      connectionId,
      status: `FAILED ${failureResponse.status}`,
    }).catch(() => {});
    persistAttemptLogs({
      status: failureResponse.status,
      error: reason,
      providerRequest: finalBody || translatedBody,
      clientResponse: buildErrorBody(failureResponse.status, reason),
      claudeCacheMeta: claudePromptCacheLogMeta,
      cacheSource: "upstream",
    });
    persistFailureUsage(failureResponse.status, streamReadiness.code);
    // Do NOT call onStreamFailure — a stream stall is an upstream issue,
    // not an account/quota failure. Marking the account unavailable here
    // would lock out legitimate accounts when the upstream hangs.
    return {
      success: false,
      status: failureResponse.status,
      error: reason,
      errorType: streamReadiness.type,
      errorCode: streamReadiness.code,
      response: failureResponse,
    };
  }
  providerResponse = streamReadiness.response;
  if (isContentTimingEnabled()) {
    // Observation tap: bytes pass through unchanged. Times are ms from request start.
    contentTimer = createStreamContentTimer(startTime);
    providerResponse = tapResponseForContentTiming(providerResponse, contentTimer);
  }

  // Notify success - caller can clear error status if needed
  if (onRequestSuccess) {
    await onRequestSuccess();
  }

  const responseHeaders = assembleStreamingResponseHeaders({
    providerHeaders: providerResponse.headers,
    provider,
    model,
    pendingRequestId,
    compressionResponseMeta,
    comboStrategy,
  });

  // Create transform stream with logger for streaming response
  let transformStream;
  const responseToolNameMap = restoreDeclaredToolNameCase(
    mergeResponseToolNameMap(
      toolNameMap,
      (finalBody as Record<string, unknown> | null | undefined) ?? null
    ),
    claudeDeclaredToolNames,
    process.env,
    logToolNameRestore
  );

  let streamCompletionRecorded = false;
  let streamFailureCompletionRecorded = false;

  // Callback to save call log when stream completes (include responseBody when provided by stream)
  const onStreamComplete = ({
    status: streamStatus,
    usage: streamUsage,
    responseBody: streamResponseBody,
    providerPayload,
    clientPayload,
    error: streamError,
    errorCode: streamErrorCode,
    ttft,
    incomplete: streamIncomplete,
  }) => {
    const normalizedStreamStatus = streamStatus || 200;
    if (streamCompletionRecorded) return;
    streamCompletionRecorded = true;
    if (normalizedStreamStatus !== 200) {
      if (streamFailureCompletionRecorded) return;
      streamFailureCompletionRecorded = true;
    }
    const cacheUsageLogMeta = buildCacheUsageLogMeta(streamUsage);
    const streamConnectionId = getCurrentConnectionId();

    if (normalizedStreamStatus === 200) {
      void maybeSyncClaudeExtraUsageState({
        provider,
        connectionId: streamConnectionId,
        providerSpecificData: credentials?.providerSpecificData,
        log,
      });
    }

    // Reasoning Replay Cache (#1628): Capture reasoning_content from streaming responses
    // with tool_calls so it can be replayed on subsequent turns (DeepSeek V4, Kimi K2, etc.)
    if (normalizedStreamStatus === 200 && streamResponseBody) {
      try {
        const body = streamResponseBody as Record<string, unknown>;
        const choices = body.choices as { message?: Record<string, unknown> }[] | undefined;
        const msg = choices?.[0]?.message;
        cacheReasoningFromAssistantMessage(msg, provider, model, {
          requestId: skillRequestId,
          messageIndex: 0,
        });
      } catch {
        // Cache capture is non-critical — never block the stream
      }
    }
    effectiveServiceTier = resolveReportedServiceTier(streamResponseBody) ?? effectiveServiceTier;

    // Context Editing telemetry (streaming): the reconstructed stream body now carries
    // context_management.applied_edits from the final message_delta snapshot. Mirror the
    // non-streaming hook so streaming context-clear savings also surface under engine
    // "context-editing" in compression analytics. Best-effort, Claude-only.
    if (normalizedStreamStatus === 200) {
      recordContextEditingTelemetryHook({
        contextEditingEnabled,
        provider,
        responseBody: streamResponseBody,
        skillRequestId,
        log,
      });
    }

    streamFailure.finalizeStreamRequestLog({
      pendingRequestId,
      model,
      provider,
      connectionId: streamConnectionId,
      providerResponse: providerPayload ?? streamResponseBody ?? undefined,
      clientResponse: clientPayload ?? streamResponseBody ?? undefined,
      status: normalizedStreamStatus,
      error: streamError,
      errorCode: streamErrorCode,
    });

    // Track cache token metrics for streaming responses
    if (streamUsage && typeof streamUsage === "object") {
      attachCompressionUsageReceiptAfterAnalytics(streamUsage as Record<string, unknown>, "stream");
      // Track Gemini token consumption for TPM rate-limit pre-check
      if (provider === "gemini") {
        const promptTokens =
          typeof (streamUsage as Record<string, unknown>).prompt_tokens === "number"
            ? ((streamUsage as Record<string, unknown>).prompt_tokens as number)
            : 0;
        if (promptTokens > 0) incrementTokenUsage(model, promptTokens);
      }
    }
    recordStreamingUsageStats(streamUsage, {
      provider,
      model,
      streamStatus: normalizedStreamStatus,
      startTime,
      ttft,
      firstEventMs: upstreamFirstEventMs,
      contentTiming: toUsageContentTimingFields(contentTimer),
      maxTokens: requestedMaxTokens,
      streamErrorCode,
      streamIncomplete,
      connectionId: streamConnectionId,
      apiKeyInfo,
      effectiveServiceTier,
      isCombo,
      comboStrategy,
      endpoint: endpointPath,
    });

    persistAttemptLogs({
      status: normalizedStreamStatus,
      error: streamError || undefined,
      tokens: streamUsage || {},
      responseBody: streamResponseBody ?? undefined,
      providerRequest: finalBody || translatedBody,
      providerResponse: providerPayload,
      clientResponse: clientPayload ?? streamResponseBody ?? undefined,
      claudeCacheMeta: claudePromptCacheLogMeta,
      claudeCacheUsageMeta: cacheUsageLogMeta,
      cacheSource: "upstream",
    });

    recordStreamingCost({
      apiKeyId: apiKeyInfo?.id,
      provider,
      model,
      streamUsage,
      serviceTier: effectiveServiceTier,
      cashClass: resolveCashClass(credentials?.providerSpecificData),
      costProvider: credentials?.provider,
      calculateCost,
      recordCost,
    });

    // === Quota Share POST-hook streaming (B/F7) — fire-and-forget, fail-open ===
    // Resolve the real per-request cost (calculateCost) so USD-unit pools accrue
    // on streaming traffic too; this previously recorded usd:0 hardcoded, which
    // meant DeepSeek-style `usd/monthly` shared pools never blocked on streams.
    scheduleStreamingQuotaShareConsumption({
      apiKeyId: apiKeyInfo?.id,
      connectionId: credentials?.connectionId,
      provider,
      model,
      streamUsage,
      streamStatus: normalizedStreamStatus,
      serviceTier: effectiveServiceTier,
      calculateCost,
      log,
    });
    // === /Quota Share POST-hook streaming ===

    if (
      memoryOwnerId &&
      memorySettings?.enabled &&
      memorySettings.maxTokens > 0 &&
      streamStatus === 200
    ) {
      const requestMemoryText = extractMemoryTextFromRequestBody(body as Record<string, unknown>);
      if (requestMemoryText) {
        extractFacts(requestMemoryText, memoryOwnerId, pipelineSessionId);
      }

      const streamedMemoryText = extractMemoryTextFromResponse(
        (streamResponseBody ?? null) as Record<string, unknown> | null
      );
      if (streamedMemoryText) {
        extractFacts(streamedMemoryText, memoryOwnerId, pipelineSessionId);
      }
    }

    // Semantic cache: store assembled streaming response for future cache hits
    storeStreamingSemanticCacheResponse({
      enabled: semanticCacheEnabled,
      streamStatus,
      streamResponseBody,
      body,
      headers: clientRawRequest?.headers,
      model,
      apiKeyId: apiKeyInfo?.id ?? undefined,
      streamUsage,
      log,
    });
  };

  // The stream failure path writes its usage row as a 499 for any client close. For a canary probe
  // (carries the provenance tag) whose own signal is aborted, that close is the probe's deadline
  // firing on a stream that had already started, which is a provider reliability failure. Live,
  // those rows were written as 499 `client_disconnected`, so the selector read a slow model's
  // stall as a client leaving. The tag is captured when the request starts: stream callbacks run
  // from the abort, which is not guaranteed to be inside the probe's async context.
  //
  // The request's own signal is not enough on its own. The request the pipeline sees follows the
  // probe's abort signal through a weak reference, so after a long stall and some garbage
  // collections it is never marked aborted, and the deadline reaches the pipeline only as the
  // probe cancelling the response body (disconnect reason "cancelled"). That is what the live
  // 45 s stalls looked like. Only a consumer cancels a response body, and for a tagged request the
  // consumer is the canary, which gives up only at its deadline; a completed stream returns early
  // in the failure finalizer, so a probe that finished is never relabelled.
  let streamDisconnectReason: string | null = null;
  const persistStreamFailureUsage = (statusCode: number, errorCode?: string | null) => {
    if (
      statusCode === 499 &&
      errorCode === "client_disconnected" &&
      requestUsageSource &&
      (clientRawRequest?.signal?.aborted || streamDisconnectReason === "cancelled")
    ) {
      // Bind the tag for the write itself: the abort callback may run outside the probe's context.
      runWithUsageSource(requestUsageSource, () =>
        persistFailureUsage(HTTP_STATUS.GATEWAY_TIMEOUT, "probe_deadline")
      );
      return;
    }
    // ROUTING_STREAM_DISCONNECT_STALL_MARK (default off): a close with no content ever seen, after
    // a stall-length wait, or cut by the gateway's own routing deadline, is the model's stall and
    // is written as the stall row the readers already consume (see streamDisconnectStall.ts).
    // Flag off: classifyStreamDisconnectStall returns null without reading anything else.
    const disconnectStall = classifyStreamDisconnectStall({
      enabled: isStreamDisconnectStallMarkEnabled(),
      statusCode,
      errorCode,
      timing: contentTimer
        ? {
            sawContent: contentTimer.snapshot().sawContent,
            // A timer without isReliable cannot vouch for a negative: unknown, never "no content".
            reliable: contentTimer.isReliable ? contentTimer.isReliable() : false,
          }
        : null,
      requestClass: requestClassAtStart,
      waitedMs: Date.now() - startTime,
      minWaitMs: resolveStreamDisconnectStallMinMs(),
      deadlineKind: routingDeadlineKind(clientRawRequest?.signal?.reason),
    });
    if (disconnectStall) {
      // Bind the class captured at start: the row is written from the abort callback.
      runWithRequestClass(disconnectStall.requestClass, () =>
        persistFailureUsage(disconnectStall.status, disconnectStall.code)
      );
      return;
    }
    persistFailureUsage(statusCode, errorCode);
  };

  // Every stream callback below can fire from outside the request's async context: a socket
  // closing, the client's abort signal being fired by its owner, a stream pump. The usage row and
  // the call log row are both written by those callbacks and both read the provenance tag from the
  // async context, so each entry point binds the tag captured at request start. Without this a
  // marked key's mid-stream disconnect wrote its call log row untagged.
  const bindRequestSource = <A extends unknown[], R>(fn: (...args: A) => R) =>
    requestUsageSource
      ? (...args: A): R => runWithUsageSource(requestUsageSource, () => fn(...args))
      : fn;
  const onStreamCompleteBound = bindRequestSource(onStreamComplete);

  const streamFailureFinalizers = streamFailure.createStreamFailureFinalizers({
    isFailureCompletionRecorded: () => streamFailureCompletionRecorded,
    isStreamCompletionRecorded: () => streamCompletionRecorded,
    onStreamComplete,
    persistFailureUsage: persistStreamFailureUsage,
    onStreamFailure,
  });
  const handleStreamFailure = bindRequestSource(streamFailureFinalizers.handleStreamFailure);
  onPipelineStreamError = bindRequestSource(streamFailureFinalizers.onPipelineStreamError);
  onClientDisconnectFinalize = (event) => {
    streamDisconnectReason = event.reason;
    return handleStreamFailure({
      status: 499,
      message: `Client disconnected: ${event.reason}`,
      code: "client_disconnected",
      type: "client_disconnected",
    });
  };

  // For providers using Responses API format, translate stream back to openai (Chat Completions) format
  // UNLESS client is Droid CLI which expects openai-responses format back
  const needsResponsesTranslation =
    targetFormat === FORMATS.OPENAI_RESPONSES &&
    clientResponseFormat === FORMATS.OPENAI &&
    !isResponsesEndpoint &&
    !isDroidCLI;
  const streamStateBody = finalBody || body;

  if (needsResponsesTranslation) {
    // Provider returns openai-responses, translate to openai (Chat Completions) that clients expect
    log?.debug?.("STREAM", `Responses translation mode: openai-responses → openai`);
    transformStream = createSSETransformStreamWithLogger(
      "openai-responses",
      "openai",
      provider,
      reqLogger,
      responseToolNameMap,
      model,
      connectionId,
      streamStateBody,
      onStreamCompleteBound,
      apiKeyInfo,
      handleStreamFailure,
      copilotCompatibleReasoning,
      // openai-responses → openai translation still wants the namespace identity
      // map for #7936-style round-trip closure when the client also speaks
      // Responses (Codex CLI).
      false,
      new Set(),
      requestToolIdentityMap,
      sourceToolSchemas
    );
  } else if (needsTranslation(targetFormat, clientResponseFormat)) {
    // Standard translation for other providers
    log?.debug?.("STREAM", `Translation mode: ${targetFormat} → ${clientResponseFormat}`);
    transformStream = createSSETransformStreamWithLogger(
      targetFormat,
      clientResponseFormat,
      provider,
      reqLogger,
      responseToolNameMap,
      model,
      connectionId,
      streamStateBody,
      onStreamCompleteBound,
      apiKeyInfo,
      handleStreamFailure,
      copilotCompatibleReasoning,
      // Suppress the `</think>` close marker for clients that render it verbatim
      // (e.g. OpenCode by UA; any client via `x-omniroute-thinking-marker: off`);
      // preserved for Claude Code / Cursor and unknown clients by default (#5245 /
      // #5312). Responses API clients always suppress it (structured reasoning
      // items make the marker meaningless); otherwise the header wins over the
      // UA allowlist.
      resolveSuppressThinkClose({
        userAgent: streamUserAgent,
        thinkingMarkerHeader,
        clientResponseFormat,
      }),
      customToolNames,
      requestToolIdentityMap,
      sourceToolSchemas
    );
  } else {
    log?.debug?.("STREAM", `Standard passthrough mode`);
    transformStream = createPassthroughStreamWithLogger(
      provider,
      reqLogger,
      responseToolNameMap,
      model,
      connectionId,
      streamStateBody,
      onStreamCompleteBound,
      apiKeyInfo,
      handleStreamFailure,
      clientResponseFormat,
      requestToolIdentityMap
    );
  }

  const finalStream = assembleStreamingPipeline({
    providerResponse,
    transformStream,
    streamController,
    createPiiTransform,
    clientRawRequestHeaders: clientRawRequest?.headers,
    clientResponseFormat,
    echoModel,
    responseHeaders,
  });

  // ── Gamification event (fire-and-forget) ──
  await emitRequestGamificationEvent({ apiKeyId: apiKeyInfo?.id, model, provider });

  // ── Plugin onResponse hook (fire-and-forget) ──
  await runPluginOnResponseHook({
    requestId: traceId,
    body,
    model,
    provider,
    apiKeyInfo,
    response: { status: 200, streamed: true },
  });

  return {
    success: true,
    response: new Response(finalStream, {
      headers: responseHeaders,
    }),
  };
}

export function isTokenExpiringSoon(expiresAt, bufferMs = 5 * 60 * 1000) {
  if (!expiresAt) return false;
  const expiresAtMs = new Date(expiresAt).getTime();
  return expiresAtMs - Date.now() < bufferMs;
}
