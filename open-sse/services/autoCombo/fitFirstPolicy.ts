import {
  qualityCandidateKey,
  validatedQualityAdjustment,
  type AnswerQualityEvidence,
} from "./validatedAnswerQuality.ts";
import { operationalReliability, type ReliabilityEvidence } from "./rankingEvidence.ts";
import { durableHealth } from "./durableEvidence.ts";
import { deriveRequestClass, requestClassTier } from "./requestClass.ts";
import {
  classHealthFactor,
  classReliability,
  tierCovered,
  type ClassReliability,
  type PoolClassEvidence,
} from "./classEvidence.ts";
import { fairSelectionSettings, type FairSelectionSettings } from "./fairSelectionSettings.ts";
import { applyBand, type BandNote } from "./bandSelection.ts";
import { TASK_LEVELS, type TaskProfileResolution, type TaskProfile } from "./taskProfile.ts";
import { providerSupportsEmulatedToolCalling } from "../combo/comboStructure.ts";
import {
  healthEvidenceHasRecentSamples,
  healthEvidenceSupportsHardVeto,
  type CandidateProvenance,
} from "./candidateProvenance.ts";
import { classifyToolContinuation } from "./toolContinuation.ts";
import { v3ShadowEnabled, v3ShadowRuntime } from "./v3EvidenceShadow.ts";
import { createHash } from "node:crypto";
import { effectiveZeroCostProviders } from "./sharedZeroCostProviders.ts";
import { localFallbackTier } from "./localFallbackPolicy.ts";
import { noThinkingIntent, noThinkingHandling } from "../reasoningEffortCompatibility.ts";

import type { ComboLike, DurableEvidenceNote } from "../combo/types.ts";
import { getResolvedModelCapabilities } from "../modelCapabilities.ts";
import { capabilityStrength } from "../capabilityStrength.ts";
import { resolveCanonicalProviderModel } from "../model.ts";
import {
  classifyTask,
  getConversationTieKey,
  isLightByAskEnabled,
  scoreModelForTask,
  TASK_LEVEL_WEIGHT,
} from "../taskAwareRouting.ts";
import {
  latencyEvidenceFit,
  lightEvidenceWeights,
  type LightEvidenceCoverage,
  type LightWeights,
} from "./lightEvidenceProfile.ts";
import { getTaskFitnessWithSource, getTaskQualityWithSource } from "./taskFitness.ts";
import type { BrokenNow } from "./qualityFirst.ts";
import {
  demoteAvoidedCandidates,
  failureAvoidanceTier,
  type FailureAvoidance,
} from "./failureEvidence.ts";
import { FIRST_TEXT_MIN_SAMPLES } from "./firstTextEvidence.ts";
import { getCatalogToolCallVerdict } from "../../../src/lib/db/catalogToolEvidence.ts";
import { ageHours as qualityAgeHours, QUALITY_STALE_AFTER_HOURS } from "./qualityAge.ts";
import type { ProviderCandidate } from "./scoring.ts";
import { quotaRankingFactor } from "./scoring.ts";
import { tieredTaskTier } from "../taskAwareRouting.ts";
import {
  BENCH_SPEED_ANCHORS,
  benchMinRankings,
  benchOrder,
  benchProfileEnabled,
  benchQuality,
  benchStanding,
  benchVariantOrder,
  EMPTY_BENCH_PROFILE,
  loadBenchProfile,
  type BenchProfile,
  type BenchStanding,
} from "./benchProfile.ts";
import {
  measurementSettings,
  requestHasTools,
  type MeasurementFactors,
  type MeasurementSettings,
} from "./measurementLane.ts";
import {
  anchoredSpeed,
  effortVariant,
  pickEffortVariant,
  DEFAULT_SPEED_FAST_MS,
  DEFAULT_SPEED_SLOW_MS,
  explorationBucket,
  explorationPick,
  neutralSpeedMs,
  normalizeQuality,
  shrinkSpeed,
  SPEED_MIN_SAMPLES,
  taskTierForLevel,
  tieredScore,
  tieredSettings,
  TIER_WEIGHTS,
  type SpeedEvidence,
  type TaskTier,
  type TieredFactors,
  type TieredSettings,
} from "./tieredSelection.ts";

export const FIT_FIRST_FREE_POLICY = "fit-first-free" as const;

export type FitFirstTaskType =
  | "coding"
  | "debugging"
  | "review"
  | "planning"
  | "analysis"
  | "documentation"
  | "math"
  | "creative"
  | "general";

export interface FitFirstCandidate extends ProviderCandidate {
  provenance?: CandidateProvenance;
  modelStr?: string;
  executionKey?: string;
  stepId?: string;
  quotaCutoffBlocked?: boolean;
  statusPenalty?: boolean;
  /**
   * Class-specific outcome evidence of the whole pool (shared by every candidate of one
   * assembly). Read only while ROUTING_CLASS_EVIDENCE is on; see classEvidence.ts.
   */
  classEvidencePool?: PoolClassEvidence;
  /** Set by assembly when class evidence was requested but could not be read: "unavailable:<why>". */
  classEvidenceStatus?: string;
  /** Only bounded successful-request timings can earn measured speed credit. */
  latencySampleSource?: "successful_usage_24h" | "successful_usage_durable" | "unqualified";
  /** Set by assembly while ROUTING_DURABLE_EVIDENCE is on and the request has a class. */
  durableEvidence?: DurableEvidenceNote;
  successfulLatencySampleCount?: number;
  /** ROUTING_QUALITY_FIRST only, set by assembly: broken right now (excluded), or null. */
  brokenNow?: BrokenNow | null;
  /**
   * Set by assembly (failureEvidence.ts): a recent stall or empty answer for this request class,
   * or unreliable for this class. Ordered after every candidate without one; never excluded.
   */
  failureAvoidance?: FailureAvoidance | null;
  /**
   * ROUTING_QUALITY_BAND_FIRST_TEXT only, set by assembly: this model's measured median time to the
   * first text delta for the request class, with its row count; null or absent: no evidence.
   */
  firstTextEvidence?: { medianMs: number; samples: number } | null;
  /** ROUTING_TIERED_WEIGHTS only, set by assembly: any-class expected time (exploration prior). */
  speedPriorMs?: number | null;
  /** ROUTING_MODEL_MEASUREMENT only, set by assembly: outcomes toward a speed record (0 = none yet). */
  measurementSamples?: number | null;
  /** ROUTING_TIERED_WEIGHTS only, set by assembly: this model's own any-class speed, or null. */
  anyClassSpeedEvidence?: SpeedEvidence | null;
  /** ROUTING_TIERED_WEIGHTS only, set by the ranker: other effort variants folded into this one. */
  effortSiblings?: string[];
  /**
   * ROUTING_TIERED_WEIGHTS only, set by assembly: measured speed of this model for the request's
   * class (tieredSelection.computeSpeedEvidence), or null when it has too few samples.
   */
  speedEvidence?: SpeedEvidence | null;
}

export type QualityEvidenceKind =
  "measured" | "capability_tier" | "capability_derived" | "no_evidence";

export interface FitFirstFactors {
  deadlineResponsiveness?: {
    source: "verified_native_deadline_observations";
    deadlineMs: number;
    late: number;
    timely: number;
    censored: number;
    demoted: boolean;
  };
  responsiveness?: {
    source: "call_logs_provider_responsiveness";
    deadlineMisses: number;
    timelyResponses: number;
    baseFitScore: number;
    adjustment: number;
  };
  taskFitness: number;
  taskFitnessSource: string;
  complexityFit: number;
  health: number;
  quota: number;
  reliability: number;
  reliabilityConfidence: number;
  reliabilitySampleCount: number;
  reliabilitySource: string;
  answerQuality: number | null;
  answerQualityPenalty?: number;
  answerQualitySamples?: number;
  answerQualitySource: "unavailable" | "client_validated_contract";
  latencyEvidence: "observed" | "neutral_prior";
  latencyFit: number;
  score: number;
  /**
   * Present only for `light` asks while ROUTING_LIGHT_BY_ASK is on. Raw inputs behind the
   * evidence-weighted light profile, so every decision shows why it ranked as it did.
   */
  lightProfile?: "evidence-weighted";
  lightWeights?: LightWeights;
  lightCoverage?: LightEvidenceCoverage;
  latencySamples?: number;
  latencyP95Ms?: number | null;
  latencyShrink?: number;
  reliabilityMeasured?: boolean;
  /** Where the task-fitness value came from: a measurement, a capability tier, capabilities, or nothing. */
  qualityEvidence?: QualityEvidenceKind;
  /**
   * Present only while ROUTING_CLASS_EVIDENCE is on: "active", "no_rows" (nothing to read yet) or
   * "unavailable:<why>" (the read failed). The last two mean the OLD evidence was used.
   */
  classEvidenceStatus?: string;
  /** Present only while ROUTING_CLASS_EVIDENCE is on and the pool has classified rows. */
  requestClass?: string;
  classEvidence?: {
    score: number;
    rate: number;
    tier: "light" | "heavy";
    cellSamples: number;
    tierSamples: number;
    tierRate: number;
    poolRate: number;
    verified: boolean;
  };
  /** Present when band selection chose this entry (see bandSelection.ts). */
  bandSelection?: BandNote;
  /**
   * Present only while ROUTING_DURABLE_EVIDENCE is on and the request has a class: which evidence
   * ranked this candidate. "active" = 7-day decayed rows of evidenceClassFamily only;
   * "unavailable:<why>" = the read failed and the 24 h evidence was used.
   */
  evidenceStatus?: string;
  evidenceWindowHours?: number;
  evidenceHalfLifeHours?: number;
  evidenceClassFamily?: "tools" | "chat";
  /** Classified rows from a smaller size bucket than this were not evidence (0, 1 or 2). */
  evidenceMinSizeBucket?: number;
  evidenceRowsUsed?: number;
  evidenceRowsExcluded?: number;
  /**
   * Present only while ROUTING_QUALITY_FIRST is on: `score` IS the task quality score and no
   * usage-history factor (health, reliability, latency, quota, answer quality, the canary or
   * durable evidence) changed it. The other factors above are recorded for diagnosis only.
   */
  rankingPolicy?: "quality_first" | "tiered_quality_speed";
  qualityScore?: number;
  /** "lmarena", "user_override" or "neutral_no_quality_data". */
  qualitySource?: string;
  /** Stored task category that ranked the request ("default" for the general task). */
  qualityCategory?: string;
  qualityKey?: string | null;
  /** Unproven candidates only: the pool's lowest measured quality, or the scale midpoint. */
  qualityNeutralBasis?: "pool_min" | "scale_midpoint";
  qualityKeySource?: "benchmark_mapping" | "name_normalisation";
  qualityElo?: number | null;
  /** Hours since the quality row was synced (null for neutral / override). */
  qualityAgeHours?: number | null;
  /** True when the quality row is older than QUALITY_STALE_AFTER_HOURS. */
  qualityStale?: boolean;
  /** Which tie-break ordered exact quality ties: the provider-spread conversation hash. */
  tieBreak?: "spread_conversation_hash";
  /** ROUTING_QUALITY_BAND > 0 only: the band, how many candidates were in it, and who won it. */
  qualityBand?: number;
  qualityBandSize?: number;
  qualityBandMember?: boolean;
  qualityBandWinner?: string;
  /** Set when the conversation had a prior model: true when it was kept as the band winner. */
  qualityBandKeptPrior?: boolean;
  /** ROUTING_QUALITY_BAND_FIRST_TEXT on: how the band was ordered, and each member's first-text evidence. */
  qualityBandOrder?: "hash" | "first_text";
  qualityBandFirstTextMs?: number;
  qualityBandFirstTextSamples?: number;
  /** Quality-first could not rank this request on quality and used the blended ranking. */
  qualityFallback?: "no_measured_candidates";
  /** Demoted for failures (failureEvidence.ts): ordered after every candidate without this. */
  failureAvoidance?: FailureAvoidance;
  /**
   * ROUTING_TIERED_WEIGHTS only (rankingPolicy "tiered_quality_speed"): `score` is
   * wq * qualityNorm + ws * speedNorm for the request's tier (tieredSelection.ts).
   */
  tiered?: TieredFactors;
  /** ROUTING_MODEL_MEASUREMENT: set on the model a measurement draw put first (measurementLane.ts). */
  measurement?: MeasurementFactors;
}

export interface RankedFitFirstCandidate {
  candidate: FitFirstCandidate;
  factors: FitFirstFactors;
  tieBreaker: string;
}

export interface FitFirstExclusion {
  provider: string;
  model: string;
  reason: string;
  provenance?: CandidateProvenance;
}

export interface FitFirstDecision {
  taskIntent: Omit<FitFirstIntent, "profile">;
  taskType: FitFirstTaskType;
  taskSource: "ask" | "project" | "fallback" | "interpreter";
  taskProfileSource: "interpreter" | "deterministic";
  taskProfileFallbackReason: TaskProfileResolution["fallbackReason"];
  taskProfileConfidence: number;
  taskLevel: ReturnType<typeof classifyTask>["level"];
  taskReasons: string[];
  requiredCapabilities: string[];
  ranked: RankedFitFirstCandidate[];
  excluded: FitFirstExclusion[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
}

function autoConfigSource(combo: ComboLike): Record<string, unknown> {
  if (isRecord(combo.autoConfig)) return combo.autoConfig;
  if (isRecord(combo.config?.auto)) return combo.config.auto;
  return isRecord(combo.config) ? combo.config : {};
}

export function resolveFitFirstFreeConfig(combo: ComboLike): {
  enabled: boolean;
  zeroAdditionalCostProviders: string[];
  localFallbackPolicy: "last" | null;
} {
  const source = autoConfigSource(combo);
  const enabled = source.selectionPolicy === FIT_FIRST_FREE_POLICY;
  // Shared list (when configured) bounds this combo; its own list can only narrow it.
  const zeroAdditionalCostProviders = effectiveZeroCostProviders(
    stringArray(source.zeroAdditionalCostProviders)
  );
  return {
    enabled,
    zeroAdditionalCostProviders,
    localFallbackPolicy: source.localFallbackPolicy === "last" ? "last" : null,
  };
}

function textFromContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((entry) => {
      if (!isRecord(entry)) return "";
      if (typeof entry.text === "string") return entry.text;
      if (typeof entry.input_text === "string") return entry.input_text;
      if (typeof entry.content === "string") return entry.content;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function roleText(messages: unknown, roles: Set<string>, lastOnly = false): string {
  if (!Array.isArray(messages)) return "";
  const matches = messages
    .filter((entry): entry is Record<string, unknown> => {
      return isRecord(entry) && roles.has(String(entry.role ?? "").toLowerCase());
    })
    .map((entry) => textFromContent(entry.content ?? entry.parts ?? entry.text))
    .filter(Boolean);
  return lastOnly ? (matches.at(-1) ?? "") : matches.join("\n");
}

function selectorInputs(body: Record<string, unknown>): {
  ask: string;
  project: string;
  recentUserAsks: string[];
} {
  const nested = isRecord(body.request) ? body.request.contents : undefined;
  const messages = body.messages ?? body.input ?? body.contents ?? nested;
  const userTexts = Array.isArray(messages)
    ? messages
        .filter(
          (entry): entry is Record<string, unknown> =>
            isRecord(entry) && String(entry.role ?? "").toLowerCase() === "user"
        )
        .map((entry) => textFromContent(entry.content ?? entry.parts ?? entry.text))
        .filter(Boolean)
    : [];
  const ask =
    userTexts.at(-1) ||
    (typeof body.input === "string" ? body.input : "") ||
    (typeof body.prompt === "string" ? body.prompt : "") ||
    (typeof body.query === "string" ? body.query : "");
  const metadata = isRecord(body.metadata) ? body.metadata : {};
  const project = [
    textFromContent(body.system),
    textFromContent(body.instructions),
    roleText(messages, new Set(["system", "developer"])),
    metadata.project,
    metadata.projectName,
    metadata.repository,
    metadata.repo,
    metadata.cwd,
    body.project,
    body.repository,
  ]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join("\n");
  return { ask, project, recentUserAsks: userTexts.slice(-9, -1) };
}

/** Advisory operation parsing only: never rewrite input or establish admission. */
export type FitFirstOperation =
  | "unknown"
  | "debug"
  | "review"
  | "plan"
  | "document"
  | "implement"
  | "calculate"
  | "compose"
  | "analyze"
  | "translate"
  | "edit_text"
  | "summarize"
  | "constrained_output"
  | "greeting"
  | "explain";
export interface FitFirstIntent {
  taskType: FitFirstTaskType;
  source: "ask" | "project" | "fallback";
  contextOrigin: "current_ask" | "recent_user_history" | "project_context" | "unknown";
  primaryOperation: FitFirstOperation;
  secondaryOperations: FitFirstOperation[];
  language: "en" | "es" | "tr" | "mixed" | "unknown";
  uncertainty:
    | "none"
    | "no_explicit_operation"
    | "competing_operations"
    | "context_inherited"
    | "bounded_input";
  outputContract: "json" | "csv" | "code" | "brief" | "verbatim" | null;
  evidenceRequirements: Array<"citations" | "calculation" | "code_examples">;
  // Standard is an advisory placeholder, never a replacement for structural admission.
  // Confidence expresses rule specificity, not a calibrated answer-quality probability.
  profile: TaskProfile;
}

type OperationMatch = {
  taskType: FitFirstTaskType;
  operation: FitFirstOperation;
  language: "en" | "es" | "tr";
  start: number;
  end: number;
  specificity: number;
};
type OperationRule = Omit<OperationMatch, "start" | "end"> & { pattern: RegExp };

/** Bound classifier work without truncating the inference request. Offsets stay stable. */
function operationText(text: string): string {
  const source = text
    .slice(0, 12000)
    .replace(/<(system-reminder|untrusted_text|example|data)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, (match) =>
      " ".repeat(match.length)
    );
  const blank = (start: number, end: number) => {
    // Work in UTF-16 indices to agree with RegExp.index and String offsets.
    for (let index = start; index < end; index++) chars[index] = " ";
  };
  const chars = source.split("");
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    const fenced = source.startsWith("```", i);
    const quote =
      c === '"' ||
      c === "`" ||
      c === "“" ||
      c === "‘" ||
      (c === "'" && !/[\p{L}\p{N}]/u.test(source[i - 1] ?? ""));
    if (fenced || quote) {
      const closing = fenced ? "```" : c === "“" ? "”" : c === "‘" ? "’" : c;
      let end = i + (fenced ? 3 : 1);
      while (end < source.length) {
        if (source[end] === "\\") {
          end += 2;
          continue;
        }
        if (source.startsWith(closing, end)) {
          end += closing.length;
          break;
        }
        end++;
      }
      blank(i, Math.min(end, source.length));
      i = end - 1;
    } else if (c === "{" || c === "[") {
      const stack = [c === "{" ? "}" : "]"];
      let end = i + 1;
      for (; end < source.length && stack.length; end++) {
        const next = source[end];
        if (next === '"' || next === "'") {
          const q = next;
          for (end++; end < source.length; end++) {
            if (source[end] === "\\") {
              end++;
              continue;
            }
            if (source[end] === q) break;
          }
        } else if (next === "{" || next === "[") stack.push(next === "{" ? "}" : "]");
        else if (next === stack.at(-1)) stack.pop();
      }
      // Unbalanced data is ambiguous too; it cannot supply a trusted operation.
      blank(i, Math.min(end, source.length));
      i = end - 1;
    }
  }
  return chars
    .join("")
    .replace(
      /\b(?:rather\s+than|instead\s+of|without)\b[^,.!?;\n]*(?:,|(?=\b(?:but|instead)\b|[.!?;\n]|$))/gi,
      (match) => " ".repeat(match.length)
    )
    .replace(
      /\b(?:do\s+not|don['’]t|never|avoid|without|no\s+need\s+to|not(?!\s+only\b))\b[^.!?;\n]*?(?=\b(?:but|instead|however)\b|[.!?;\n]|$)/gi,
      (match) => " ".repeat(match.length)
    )
    .replace(
      /\b(?:no|nunca|sin)\s+(?:debug(?:ging)?|review|fix|depur\w*|revis\w*|arregl\w*|escrib\w*|program\w*)\b[^.!?;\n]*?(?=\b(?:pero|sino)\b|[.!?;\n]|$)/giu,
      (match) => " ".repeat(match.length)
    )
    .replace(/[^.!?;\n]*\b(?:yapma|yazma|inceleme)\b[^.!?;\n]*/giu, (match) =>
      " ".repeat(match.length)
    );
}

const OPERATION_RULES: OperationRule[] = [];
function operationRule(
  taskType: FitFirstTaskType,
  operation: FitFirstOperation,
  language: OperationMatch["language"],
  pattern: RegExp,
  specificity = 1
) {
  OPERATION_RULES.push({ taskType, operation, language, pattern, specificity });
}
operationRule(
  "debugging",
  "debug",
  "en",
  /\b(?:debug(?:ging)?|troubleshoot(?:ing)?|find\s+(?:the\s+)?root\s+cause)\b/giu
);
operationRule(
  "debugging",
  "debug",
  "en",
  /\b(?:fix|repair|resolve)\b(?=[^.!?;\n]{0,100}\b(?:bug|error|exception|regression|function|test|crash|incident|failure)\b)/giu
);
operationRule("review", "review", "en", /\b(?:review|audit|inspect|assess|critique|verify)\b/giu);
operationRule(
  "review",
  "review",
  "en",
  /\b(?:write|provide|give|perform|do|conduct)\s+(?:(?:a|an|the|brief|detailed|code)\s+){0,5}(?:review|audit|assessment)\b/giu,
  3
);
operationRule("general", "explain", "en", /\b(?:explain|describe|define)\b/giu, 2);
operationRule("planning", "plan", "en", /\b(?:plan|planning|architect|design|strategize)\b/giu);
operationRule(
  "documentation",
  "document",
  "en",
  /\b(?:document|write\s+(?:(?:a|an|the|brief|new)\s+){0,4}(?:readme|docs|documentation|manual|changelog|release\s+notes))\b/giu,
  2
);
operationRule("coding", "implement", "en", /\b(?:implement|refactor|program)\b/giu);
operationRule(
  "coding",
  "implement",
  "en",
  /\b(?:write|create|produce|generate)\s+(?:(?:a|an|the|simple|new|short|small|python|typescript|javascript|sql|rust|java|go)\s+){0,6}(?:function|code|script|class|algorithm|query|tests?|test\s+suite)\b/giu,
  2
);
operationRule(
  "math",
  "calculate",
  "en",
  /\b(?:calculate|compute|solve|derive|prove|integrate|differentiate)\b/giu
);
operationRule(
  "creative",
  "compose",
  "en",
  /\b(?:write|compose|create|generate|design)\s+(?:(?:a|an|the|short|new|brief|humorous|four-line|little)\s+){0,6}(?:poem|story|slogan|screenplay|logo|song|copywriting)\b/giu,
  3
);
operationRule("creative", "compose", "en", /\bbrainstorm\b/giu);
operationRule(
  "analysis",
  "analyze",
  "en",
  /\b(?:analy[sz]e|compare|investigate|research|reason|evaluate|diagnose|synthesize)\b/giu
);
operationRule("general", "translate", "en", /\btranslate\b/giu, 2);
operationRule(
  "general",
  "edit_text",
  "en",
  /\b(?:(?:fix|correct)\s+(?:the\s+)?(?:grammar|spelling)|rewrite)\b/giu,
  3
);
operationRule("general", "summarize", "en", /\bsummari[sz]e\b/giu, 2);
operationRule(
  "general",
  "constrained_output",
  "en",
  /\b(?:return|output|reply|respond|format)\b/giu
);
operationRule("general", "greeting", "en", /^\s*(?:hi|hello|thanks|thank\s+you)[.!\s]*$/giu, 2);
operationRule("math", "calculate", "es", /\b(?:calcula|calcular|resuelve|demuestra)\b/giu, 2);
operationRule(
  "coding",
  "implement",
  "es",
  /\b(?:escribe|crea|implementa|refactoriza)\s+(?:(?:una?|la|el|de|python|simple)\s+){0,6}(?:funci[oó]n|c[oó]digo|programa|algoritmo)\b/giu,
  3
);
operationRule(
  "creative",
  "compose",
  "es",
  /\b(?:escribe|crea|redacta|diseña|disena)\s+(?:(?:una?|la|el|breve|corta?)\s+){0,5}(?:poema|historia|cuento|eslogan)\b/giu,
  3
);
operationRule("documentation", "document", "es", /\bdocumenta\b/giu, 2);
operationRule("review", "review", "es", /\b(?:revisa|audita)\b/giu, 2);
operationRule("planning", "plan", "es", /\b(?:planifica|diseña|disena)\b/giu);
operationRule("analysis", "analyze", "es", /\b(?:analiza|compara|investiga|evalúa|evalua)\b/giu, 2);
operationRule("general", "translate", "es", /\btraduce\b/giu, 2);
operationRule("general", "constrained_output", "es", /\b(?:devuelve|responde)\b/giu);
operationRule(
  "math",
  "calculate",
  "tr",
  /(?<![\p{L}\p{N}_])(?:hesapla|çöz|coz|kanıtla|kanitla)(?![\p{L}\p{N}_])/giu,
  2
);
operationRule(
  "creative",
  "compose",
  "tr",
  /(?<![\p{L}\p{N}_])(?:şiir|siir|hikaye|hikâye|slogan)(?:\s+[\p{L}-]+){0,3}\s+(?:yaz|oluştur|olustur|tasarla)(?![\p{L}\p{N}_])/giu,
  3
);
operationRule(
  "coding",
  "implement",
  "tr",
  /(?<![\p{L}\p{N}_])(?:fonksiyon\w*|kod|program)(?:\s+[\p{L}-]+){0,3}\s+(?:yaz|oluştur|olustur)(?![\p{L}\p{N}_])/giu,
  3
);
operationRule(
  "documentation",
  "document",
  "tr",
  /(?<![\p{L}\p{N}_])belgele(?![\p{L}\p{N}_])/giu,
  2
);
operationRule(
  "review",
  "review",
  "tr",
  /(?<![\p{L}\p{N}_])(?:incele|gözden\s+geçir)(?![\p{L}\p{N}_])/giu,
  2
);
operationRule("planning", "plan", "tr", /(?<![\p{L}\p{N}_])(?:planla|tasarla)(?![\p{L}\p{N}_])/giu);
operationRule(
  "analysis",
  "analyze",
  "tr",
  /(?<![\p{L}\p{N}_])(?:analiz\s+et|karşılaştır)(?![\p{L}\p{N}_])/giu,
  2
);
operationRule("general", "translate", "tr", /(?<![\p{L}\p{N}_])çevir(?![\p{L}\p{N}_])/giu, 2);
operationRule(
  "general",
  "constrained_output",
  "tr",
  /(?<![\p{L}\p{N}_])(?:yanıtla|cevapla)(?![\p{L}\p{N}_])/giu
);

/** Distinguish a directed operation from an operation merely named as background. */
function directedEnglishOperation(
  text: string,
  start: number,
  end: number,
  activityContext: boolean
): boolean {
  const before = text.slice(Math.max(0, start - 160), start);
  let boundary = 0;
  for (const match of before.matchAll(/[.!?;:,\n]|\b(?:then|but)\b/giu)) {
    boundary = match.index! + match[0].length;
  }
  const prefix = before.slice(boundary).trim();
  const suffix = text.slice(end, end + 64);
  // "Review completed" is a status, whereas "Review the completed plan" is a directive.
  if (
    /^\s+(?:(?:is|was|has\s+been|had\s+been)\s+)?(?:completed?|done|finished|ready|pending)\b/i.test(
      suffix
    )
  )
    return false;
  if (
    /^(?:(?:please|now|first|next|also|just|kindly|finally|instead|not\s+only)\s*)*(?:(?:(?:can|could|would|will)\s+you|(?:i|we)\s+(?:want|need|ask|request)\s+(?:(?:you|us)\s+)?to|(?:your|the)\s+task\s+is\s+to|help\s+me(?:\s+to)?|let['’]?s)\s*)?(?:please\s*)?$/i.test(
      prefix
    )
  )
    return true;
  if (/^(?:either|whether|should\s+i|which)\b/i.test(prefix)) return true;
  // Keep genuine coordinated requests; a noun prefix such as "The review and" does not qualify.
  if (
    /^(?:please\s+)?(?:review|audit|inspect|plan|design|document|implement|refactor|write|create|calculate|compute|analy[sz]e|compare|translate|explain)\b[\s\S]{0,140}\band\s*$/i.test(
      prefix
    )
  )
    return true;
  return activityContext && /^(?:we|i)\s+(?:are|am|were|was)\s*$/i.test(prefix);
}

function operationMatches(text: string, activityContext = false): OperationMatch[] {
  const matches: OperationMatch[] = [];
  for (const rule of OPERATION_RULES) {
    // RegExp instances are not shared mutable cursors across concurrent requests.
    for (const match of text.matchAll(new RegExp(rule.pattern.source, rule.pattern.flags))) {
      const start = match.index!;
      const end = start + match[0].length;
      if (rule.language === "en" && !directedEnglishOperation(text, start, end, activityContext))
        continue;
      matches.push({ ...rule, start, end });
    }
  }
  const specific = matches.sort(
    (a, b) => b.specificity - a.specificity || b.end - b.start - (a.end - a.start)
  );
  const kept: OperationMatch[] = [];
  for (const match of specific) {
    if (!kept.some((old) => match.start < old.end && old.start < match.end)) kept.push(match);
  }
  return kept.sort((a, b) => a.start - b.start);
}

const CONTINUATION_REQUEST = /^\s*(?:continue|resume|carry\s+on|go\s+on|keep\s+going)[.!?\s]*$/i;
export function inferFitFirstIntent(body: Record<string, unknown>): FitFirstIntent {
  const { ask, project, recentUserAsks } = selectorInputs(body);
  const current = operationText(ask);
  const continuation = CONTINUATION_REQUEST.test(current);
  let matches = operationMatches(current);
  let source: FitFirstIntent["source"] = matches.length ? "ask" : "fallback";
  let contextOrigin: FitFirstIntent["contextOrigin"] = matches.length ? "current_ask" : "unknown";
  if (!matches.length && continuation) {
    if (recentUserAsks.length) {
      // Inspect at most eight preceding user turns, not assistant/tool data or
      // unrelated generic instructions. An unknown recent topic stays unknown.
      for (const previous of [...recentUserAsks].reverse()) {
        const prior = operationText(previous);
        if (CONTINUATION_REQUEST.test(prior)) continue;
        matches = operationMatches(prior);
        if (matches.length) {
          source = "project";
          contextOrigin = "recent_user_history";
        }
        break;
      }
    } else {
      matches = operationMatches(operationText(project), true);
      if (matches.length) {
        source = "project";
        contextOrigin = "project_context";
      }
    }
  }
  const primary = matches[0];
  const semantic = matches.filter((match) => match.taskType !== "general");
  const alternatives =
    /\b(?:either|whether|should\s+i|which)\b/i.test(current) &&
    new Set(semantic.map((match) => match.taskType)).size > 1;
  const taskType: FitFirstTaskType = alternatives ? "general" : (primary?.taskType ?? "general");
  const languages = new Set(matches.map((match) => match.language));
  const language: FitFirstIntent["language"] =
    languages.size > 1 ? "mixed" : (matches[0]?.language ?? "unknown");
  // Offsets in the masked advisory scan match the original UTF-16 string.
  // A quoted/negated return is absent from matches and cannot grant a contract.
  const literalJsonOutput =
    source === "ask" &&
    matches.some(
      (match) =>
        match.operation === "constrained_output" &&
        /^\s+(?:(?:only|exactly|this|just|the|following|object)\s+){0,6}:?\s*\{/.test(
          ask.slice(match.end, match.end + 100)
        )
    );
  const outputContract: FitFirstIntent["outputContract"] =
    /\b(?:return|output|respond|reply|give|produce|generate|devuelve|responde)\s+(?:(?:only|exactly|just|valid|the|this|a|an|with|in|as)\s+){0,6}json\b/i.test(
      current
    ) ||
    /\b(?:format|return|output|reply|respond)\b[^.!?;\n]{0,100}\b(?:as|in)\s+(?:valid\s+)?json\b/i.test(
      current
    ) ||
    /^\s*(?:please\s+)?json\s+only\b/i.test(current) ||
    literalJsonOutput
      ? "json"
      : /\bcsv\b/i.test(current)
        ? "csv"
        : /\bcode\s+only\b/i.test(current)
          ? "code"
          : /\b(?:exactly|verbatim|nothing\s+else)\b/i.test(current)
            ? "verbatim"
            : /\b(?:brief|only\s+(?:with\s+)?(?:the\s+)?(?:number|word))\b/i.test(current)
              ? "brief"
              : null;
  const evidenceRequirements: FitFirstIntent["evidenceRequirements"] = [];
  if (/\b(?:cite|citations|source\s+evidence|supporting\s+sources)\b/i.test(current))
    evidenceRequirements.push("citations");
  if (/\b(?:show\s+(?:the\s+)?(?:calculation|counting|steps)|proof)\b/i.test(current))
    evidenceRequirements.push("calculation");
  if (/\b(?:assert|examples|test\s+cases)\b/i.test(current))
    evidenceRequirements.push("code_examples");
  const uncertainty: FitFirstIntent["uncertainty"] =
    ask.length > 12000
      ? "bounded_input"
      : alternatives
        ? "competing_operations"
        : source === "project"
          ? "context_inherited"
          : primary
            ? "none"
            : "no_explicit_operation";
  return {
    taskType,
    source,
    contextOrigin,
    primaryOperation: alternatives || !primary ? "unknown" : primary.operation,
    secondaryOperations: [
      ...new Set(semantic.filter((match) => match !== primary).map((match) => match.operation)),
    ],
    language,
    uncertainty,
    outputContract,
    evidenceRequirements,
    profile: {
      taskType,
      complexity: "standard",
      requiredCapabilities: [],
      confidence: !primary
        ? 0
        : ask.length > 12000
          ? 0.25
          : alternatives
            ? 0.3
            : source === "project"
              ? 0.45
              : 0.75,
    },
  };
}

/** Compatibility projection; unknown asks do not inherit arbitrary project keywords. */
export function inferFitFirstTaskType(
  body: Record<string, unknown>,
  _fallbackIntent = "medium"
): { taskType: FitFirstTaskType; source: "ask" | "project" | "fallback" } {
  const { taskType, source } = inferFitFirstIntent(body);
  return { taskType, source };
}

function containsVisualInput(value: unknown): boolean {
  if (!value) return false;
  if (Array.isArray(value)) return value.some(containsVisualInput);
  if (!isRecord(value)) return false;
  const type = String(value.type ?? "").toLowerCase();
  if (["image", "image_url", "input_image", "computer_screenshot"].includes(type)) return true;
  return Object.values(value).some(containsVisualInput);
}

export function inferRequiredCapabilities(body: Record<string, unknown>): string[] {
  const required = new Set<string>();
  if (noThinkingIntent(body).requested) required.add("reasoning_none");
  if (Array.isArray(body.tools) && body.tools.length > 0) required.add("tools");
  if (containsVisualInput(body.messages ?? body.input ?? body.contents)) required.add("vision");
  const reasoning = isRecord(body.reasoning) ? body.reasoning.effort : body.reasoning_effort;
  if (typeof reasoning === "string" && !/^(none|off|disabled|minimal)$/i.test(reasoning)) {
    required.add("reasoning");
  }
  return [...required].sort();
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function candidateModelString(candidate: FitFirstCandidate): string {
  return candidate.modelStr || `${candidate.provider}/${candidate.model}`;
}

/**
 * Key the V3 evidence shadow uses for a candidate: the canonical `provider/model` (provider alias
 * resolved exactly as tieIdentity() does, so a combo string with a provider alias reaches the
 * provider's own id), lower-cased; the raw combo string when canonicalisation yields no provider or model. Pure, never
 * throws. Only called from the flag-on shadow hook.
 */
export function v3ShadowKey(candidate: FitFirstCandidate): string {
  try {
    const canonical = resolveCanonicalProviderModel(candidate.provider, candidate.model);
    if (canonical.provider && canonical.model)
      return `${canonical.provider}/${canonical.model}`.toLowerCase();
  } catch {
    /* fall back to the raw string */
  }
  try {
    return (candidateModelString(candidate) || "").toLowerCase();
  } catch {
    return "";
  }
}

function isNonGenerativeSpecialtyModel(candidate: FitFirstCandidate): boolean {
  const model = candidateModelString(candidate).toLowerCase();
  return (
    /(?:^|[/_.-])(?:embed(?:ding|qa)?|rerank(?:er)?)(?:$|[/_.-])/.test(model) ||
    model.includes("retriever") ||
    /(?:^|[/_.-])(?:guard|nemoguard)(?:$|[/_.-])/.test(model) ||
    /content[-_.]?safety|topic[-_.]?control|safety[-_.]?guard/.test(model)
  );
}

/**
 * ROUTING_BENCH_PROFILE only: a provider's full list also holds models that speak, listen, draw or
 * only rate text. They cannot answer a chat, and the ranking job does not test them
 * (scripts/lib/model-ranking-names.json, not_chat). Known by their name, or by a catalog row that
 * says they give no text back.
 */
function isOtherKindOfModel(
  candidate: FitFirstCandidate,
  listedOf: (candidate: FitFirstCandidate) => { modalitiesOutput: string[] }
): boolean {
  if (
    /(?:^|[/_.-])(?:whisper|tts|stt|asr|speech|transcri(?:be|ption)|realtime|voice|music|ocr|moderation|safeguard|embeddings|image|imagen|dall-?e|stable-diffusion|sdxl|flux|video|sora|veo|[ti]2[iv])(?:$|[/_.-]|\d)/.test(
      candidateModelString(candidate).toLowerCase()
    )
  )
    return true;
  const output = listedOf(candidate).modalitiesOutput;
  return output.length > 0 && !output.includes("text");
}

/**
 * Conversation-stable seed for the neutral tie-break (see `getConversationTieKey` for the order
 * of preference and why long shared system prompts cannot collapse it). Between turns of ONE
 * conversation the latest ask changes every turn, so hashing the ask made equal candidates
 * alternate mid-session. When the request carries no conversation material at all (a bare
 * single-turn call) the seed is a hash of the project text and the ask.
 */
function requestFingerprint(
  body: Record<string, unknown>,
  conversationKey?: string | null
): string {
  if (typeof conversationKey === "string" && conversationKey) return conversationKey;
  const stable = getConversationTieKey(body);
  if (stable) return stable;
  const { ask, project } = selectorInputs(body);
  return createHash("sha256")
    .update(`${project.slice(0, 4000)}\0${ask.slice(0, 12000)}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Canonical model-name stem for the tie identity: lower-case, with only a trailing `@suffix`
 * (`x@default`) and then a trailing 8-digit date snapshot (`x-20251001`) removed. Variant and
 * size words (a `-12b` size, a speed or tier suffix) are kept, so they never merge with the base.
 * A string rule on the id's shape, not a vendor or family rule.
 */
function modelStem(modelId: string): string {
  return modelId
    .toLowerCase()
    .replace(/@[^/@]*$/, "")
    .replace(/-\d{8}$/, "");
}

/**
 * Identity used to count a model ONCE in the tie draw. Entries that are the same model reached
 * through several accounts, aliases or snapshot ids (`x`, `x@default`, `x-20251001`) would
 * otherwise each get a full draw, so a provider that lists many aliases of one model won
 * proportionally more ties (measured on a synced pool of 256 listed ids: 24 of 68 exactly tied
 * entries belonged to one provider, only 16 of them distinct models). Two entries share an
 * identity only when they come from the same provider and have the same canonical model stem.
 * It needs no catalog metadata, so providers with sparse metadata behave like the rest, and
 * models that differ by a variant or size word are never merged.
 */
function tieIdentity(candidate: FitFirstCandidate): string {
  const canonical = resolveCanonicalProviderModel(candidate.provider, candidate.model);
  return `id|${canonical.provider}|${modelStem(canonical.model ?? candidate.model)}`;
}

/**
 * Final, neutral tie-break for candidates whose score, task fitness and complexity fit are all
 * exactly equal. Two stages, both hashes of the conversation-stable fingerprint (see
 * requestFingerprint): first the candidate's tie identity (a model counts once, however many
 * accounts or aliases list it), then the candidate's own provider, model and connection to pick
 * within that identity. Neither reads list order, alphabetical order or a vendor constant, so
 * equal candidates alternate across conversations while one conversation keeps its pick from turn
 * to turn while the candidate set and evidence are unchanged. The two 64-hex halves are
 * concatenated, so comparing the strings compares identity first, then entry. Catalog price is
 * deliberately NOT a tie-break: the pool is already limited to zero-additional-cost providers
 * (see the "catalog token price" test), and evidence volume is not one either, since that would
 * let the most-used model keep winning ties.
 */
function neutralTieBreaker(
  fingerprint: string,
  candidate: FitFirstCandidate,
  spreadAcrossProviders = false
): string {
  const identity = createHash("sha256")
    .update(`${fingerprint}\0${tieIdentity(candidate)}`)
    .digest("hex");
  const entry = createHash("sha256")
    .update(
      `${fingerprint}\0${candidate.provider}\0${candidate.model}\0${candidate.connectionId ?? ""}`
    )
    .digest("hex");
  // ROUTING_SPREAD_TIEBREAK: draw the PROVIDER first (each provider counts once however many
  // models it lists), then the model within it, so a provider with a long model list does not win
  // proportionally more ties. Still a hash of the conversation key, so one conversation is stable.
  const provider = spreadAcrossProviders
    ? createHash("sha256")
        .update(
          `${fingerprint}\0provider\0${resolveCanonicalProviderModel(candidate.provider, candidate.model).provider}`
        )
        .digest("hex")
    : "";
  return `${provider}${identity}${entry}`;
}

// confidence = n / (n + 20), so 0.5 means at least 20 observed samples.
const CONFIDENT_FAILURE_MIN_CONFIDENCE = 0.5;

/**
 * Classify the task-fitness source tag; reads a provenance label, never a model id.
 *  - measured: owner override or arena rating.
 *  - capability_tier: a persisted models.dev tier row.
 *  - capability_derived: computed from the model's verified capabilities.
 *  - no_evidence: nothing verified, the neutral 0.5 prior (there is no static table any more).
 * Renamed 2026-11-20: the last value used to be "table_prior" and the third did not exist.
 */
function qualityEvidenceKind(source: string): QualityEvidenceKind {
  if (source === "user_override" || source === "arena_elo" || source === "arena_elo_free_alias") {
    return "measured";
  }
  if (source === "models_dev_tier") return "capability_tier";
  if (source === "capability_derived") return "capability_derived";
  return "no_evidence";
}

/** Task category used for the quality lookup (see rankFitFirstFreeCandidates). */
export function qualityTaskFor(
  taskType: string,
  requiredCapabilities: string[],
  intent?: string | null
): string {
  if (taskType !== "general") return taskType;
  if (requiredCapabilities.includes("tools")) return "coding";
  const normalized = String(intent ?? "").toLowerCase();
  return normalized === "code" || normalized === "coding" ? "coding" : taskType;
}

function weightProfile(level: ReturnType<typeof classifyTask>["level"]) {
  // Preserve each profile's existing operational weight budget. Reliability
  // receives four parts to speed's one, so a speed-only advantage cannot
  // outweigh an operational-reliability score deficit greater than 0.25.
  if (level === "light") {
    return {
      task: 0.32,
      complexity: 0.28,
      health: 0.08,
      quota: 0.07,
      reliability: 0.2,
      latency: 0.05,
    };
  }
  if (level === "heavy" || level === "critical") {
    return {
      task: 0.5,
      complexity: 0.32,
      health: 0.07,
      quota: 0.06,
      reliability: 0.05,
      latency: 0,
    };
  }
  return {
    task: 0.42,
    complexity: 0.3,
    health: 0.08,
    quota: 0.07,
    reliability: 0.104,
    latency: 0.026,
  };
}

function durableEvidenceFactors(note: DurableEvidenceNote): Partial<FitFirstFactors> {
  return {
    evidenceStatus: note.status,
    ...(note.windowHours !== undefined && { evidenceWindowHours: note.windowHours }),
    ...(note.halfLifeHours !== undefined && { evidenceHalfLifeHours: note.halfLifeHours }),
    ...(note.classFamily && { evidenceClassFamily: note.classFamily }),
    ...(note.minSizeBucket !== undefined && { evidenceMinSizeBucket: note.minSizeBucket }),
    ...(note.rowsUsed !== undefined && { evidenceRowsUsed: note.rowsUsed }),
    ...(note.rowsExcluded !== undefined && { evidenceRowsExcluded: note.rowsExcluded }),
  };
}

/**
 * ROUTING_TIERED_WEIGHTS: one candidate per provider, account and base model (tieredSelection
 * effortVariant). The tier picks which effort variant stays; the others are recorded as excluded
 * ("effort_variant_collapsed") so a decision shows them, and their ids are kept on the survivor.
 */
function collapseEffortVariants(
  candidates: FitFirstCandidate[],
  tier: TaskTier,
  excluded: FitFirstExclusion[],
  /** ROUTING_BENCH_PROFILE: only the variants of the best group (BENCH_GROUPS) compete. */
  groupOf: (candidate: FitFirstCandidate) => number = () => 0
): FitFirstCandidate[] {
  const groups = new Map<string, FitFirstCandidate[]>();
  for (const candidate of candidates) {
    const { base } = effortVariant(candidate.model);
    const key = `${candidate.provider}\0${candidate.connectionId ?? ""}\0${base.toLowerCase()}`;
    const group = groups.get(key) ?? [];
    group.push(candidate);
    groups.set(key, group);
  }
  const keep = new Set<FitFirstCandidate>();
  for (const group of groups.values()) {
    if (group.length === 1) {
      group[0].effortSiblings = undefined;
      keep.add(group[0]);
      continue;
    }
    const best = Math.min(...group.map(groupOf));
    const from = group.filter((candidate) => groupOf(candidate) === best);
    const chosen =
      from[
        pickEffortVariant(
          tier,
          from.map((c) => effortVariant(c.model).effort)
        )
      ];
    chosen.effortSiblings = group.filter((c) => c !== chosen).map((c) => c.model);
    keep.add(chosen);
    for (const other of group) {
      if (other === chosen) continue;
      excluded.push({
        provider: other.provider,
        model: other.model,
        reason: "effort_variant_collapsed",
        provenance: other.provenance,
      });
    }
  }
  return candidates.filter((candidate) => keep.has(candidate));
}

/**
 * ROUTING_MODEL_MEASUREMENT (measurementLane.ts): for a deterministic share of fresh conversations,
 * serve first ONE model drawn uniformly from the eligible models that have no speed record for this
 * request class, whatever their provider. Everything else keeps the ranking's order, so a failed
 * try-out falls back to the normal winner. Returns without touching `ranked` unless every gate holds.
 */
function applyMeasurementLane(
  ranked: RankedFitFirstCandidate[],
  options: {
    settings: MeasurementSettings;
    key: string;
    body: Record<string, unknown>;
    priorModel: string | null;
    localTier: (provider: string) => number;
    unproven: (entry: RankedFitFirstCandidate) => number;
  }
): void {
  const { settings, localTier, unproven } = options;
  if (!settings.enabled || settings.share <= 0 || ranked.length < 2 || options.priorModel) return;
  // Fresh simple or medium ask only; no tools unless explicitly allowed (a failed try-out can end a
  // tool request, a plain request falls back to the next model).
  const ask = tieredTaskTier(options.body);
  if (ask.continuation || ask.tier === "complex") return;
  if (!settings.allowTools && requestHasTools(deriveRequestClass(options.body))) return;
  const bucket = explorationBucket(`measure\0${options.key}`);
  if (!(bucket < settings.share)) return;
  const topTier = localTier(ranked[0].candidate.provider);
  const neutralMs = neutralSpeedMs();
  const pool = ranked
    .filter((entry) => {
      const candidate = entry.candidate;
      return (
        // No speed record of its own (null: the evidence was read and is thin; undefined: unknown,
        // so never drawn).
        candidate.speedEvidence === null &&
        localTier(candidate.provider) === topTier &&
        failureAvoidanceTier(candidate) === 0 &&
        !unproven(entry) &&
        (entry.factors.qualityScore ?? 0) >= settings.qualityFloor - 1e-9 &&
        !(typeof candidate.speedPriorMs === "number" && candidate.speedPriorMs > neutralMs)
      );
    })
    .sort((a, b) =>
      candidateModelString(a.candidate).localeCompare(candidateModelString(b.candidate))
    );
  if (pool.length === 0) return;
  // Finish what is started: only the models closest to a record (most outcomes toward it) are
  // drawn from, uniformly. A model needs 10 outcomes inside 7 days; spreading the draws thinly
  // over every unmeasured model would never get any of them there.
  const progress = (entry: RankedFitFirstCandidate) => entry.candidate.measurementSamples ?? 0;
  const furthest = Math.max(...pool.map(progress));
  const closest = pool.filter((entry) => progress(entry) === furthest);
  const chosen = closest[explorationPick(`measure\0${options.key}`, closest.length)];
  const displaced = ranked[0];
  if (chosen !== displaced)
    ranked.splice(0, ranked.length, chosen, ...ranked.filter((entry) => entry !== chosen));
  chosen.factors.measurement = {
    share: settings.share,
    bucket: Math.round(bucket * 10_000) / 10_000,
    unmeasuredEligible: pool.length,
    samples: furthest,
    closest: closest.length,
    displaced:
      chosen === displaced
        ? "none"
        : `${displaced.candidate.provider}/${displaced.candidate.model}`,
  };
}

/**
 * ROUTING_TIERED_WEIGHTS, simple tier only, after the band (tieredSelection.ts):
 *  1. exploration: when the CONVERSATION's key falls inside `share`, an eligible candidate of the
 *     head group (top local tier, not failure-demoted, clears the quality floor, proven quality)
 *     that has NO speed evidence for this class, and is not already known to be slow in another
 *     class (any-class expected time above the neutral point), goes first. Skipped while the
 *     conversation's prior model is still an eligible head-group candidate (no mid-conversation
 *     hop);
 *  2. escalation: everything after the first candidate is ordered by the MEDIUM-weight score
 *     (floor first), so a failed or empty simple pick is retried on a quality-leaning model.
 * Local-last tiers and failure demotion keep their order in both steps.
 */
function applySimpleTierExplorationAndEscalation(
  ranked: RankedFitFirstCandidate[],
  options: {
    share: number;
    key: string;
    priorModel: string | null;
    explorePriorMaxMs: number;
    localTier: (provider: string) => number;
    belowFloor: (entry: RankedFitFirstCandidate) => number;
    unproven: (entry: RankedFitFirstCandidate) => number;
    /** ROUTING_BENCH_PROFILE: fit, waiting, not fit (benchOrder; all 0 without it). */
    benchRank: (entry: RankedFitFirstCandidate) => number;
    /** Exploration only (simple and medium fresh asks); the escalation tail is simple only. */
    explore: boolean;
    escalate: boolean;
    /** Exploration targets must clear this quality whatever the tier (the simple floor). */
    exploreQualityFloor: number;
  }
): void {
  const { localTier, belowFloor, unproven } = options;
  const topTier = localTier(ranked[0].candidate.provider);
  const headEligible = (entry: RankedFitFirstCandidate) =>
    localTier(entry.candidate.provider) === topTier &&
    failureAvoidanceTier(entry.candidate) === 0 &&
    !belowFloor(entry) &&
    !unproven(entry) &&
    (entry.factors.qualityScore ?? 0) >= options.exploreQualityFloor - 1e-9;
  const prior = options.priorModel?.toLowerCase() ?? null;
  const priorStillEligible =
    !!prior &&
    ranked.some(
      (entry) =>
        headEligible(entry) && candidateModelString(entry.candidate).toLowerCase() === prior
    );
  // Evidence floor (ROUTING_TIERED_EVIDENCE_FLOOR): every unmeasured MODEL that clears the floor is
  // an equal candidate for the draw, whatever its provider: a model earns its own speed record, and
  // a provider with many models gets no more (or fewer) draws per model than one with a single
  // model. A bound conversation (it already has a prior model) never explores.
  if (options.explore && options.share > 0 && !priorStillEligible && !options.priorModel) {
    const bucket = explorationBucket(options.key);
    const unmeasured = ranked.filter(
      (entry) =>
        headEligible(entry) &&
        entry.factors.tiered?.speedScope === null &&
        !(
          typeof entry.factors.tiered?.priorMs === "number" &&
          entry.factors.tiered.priorMs > options.explorePriorMaxMs
        )
    );
    // A stable order (provider/model id) so the same conversation key always draws the same model.
    const pool = [...unmeasured].sort((a, b) =>
      candidateModelString(a.candidate).localeCompare(candidateModelString(b.candidate))
    );
    if (bucket < options.share && pool.length > 0) {
      const chosen = pool[explorationPick(options.key, pool.length)];
      const displaced = ranked[0];
      if (chosen !== displaced)
        ranked.splice(0, ranked.length, chosen, ...ranked.filter((e) => e !== chosen));
      chosen.factors.tiered!.exploration = {
        share: options.share,
        bucket: Math.round(bucket * 10_000) / 10_000,
        key: "conversation",
        unmeasuredEligible: unmeasured.length,
        displaced:
          chosen === displaced
            ? "none"
            : `${displaced.candidate.provider}/${displaced.candidate.model}`,
      };
    }
  }
  if (!options.escalate) return;
  const tail = ranked
    .slice(1)
    .sort(
      (a, b) =>
        localTier(a.candidate.provider) - localTier(b.candidate.provider) ||
        failureAvoidanceTier(a.candidate) - failureAvoidanceTier(b.candidate) ||
        options.benchRank(a) - options.benchRank(b) ||
        belowFloor(a) - belowFloor(b) ||
        unproven(a) - unproven(b) ||
        (b.factors.tiered?.escalationScore ?? 0) - (a.factors.tiered?.escalationScore ?? 0) ||
        a.tieBreaker.localeCompare(b.tieBreaker)
    );
  ranked.splice(1, ranked.length - 1, ...tail);
}

export function rankFitFirstFreeCandidates(args: {
  candidates: FitFirstCandidate[];
  body: Record<string, unknown>;
  fallbackIntent?: string;
  zeroAdditionalCostProviders: string[];
  configuredAccounts?: boolean;
  localFallbackPolicy?: "last" | null;
  taskProfile?: TaskProfileResolution;
  now?: number;
  answerQualityEvidence?: Map<string, AnswerQualityEvidence>;
  /** Precomputed conversation tie key (`getConversationTieKey`); derived from the body when absent. */
  conversationKey?: string | null;
  /** Fair-selection settings; read from the process environment when absent (all off by default). */
  settings?: FairSelectionSettings;
  /**
   * ROUTING_QUALITY_BAND only: the model this conversation used last (session_model_history,
   * `provider/model`). Kept while it is eligible and inside the band for the current task.
   */
  priorModel?: string | null;
  /** ROUTING_TIERED_WEIGHTS settings; read from the process environment when absent. */
  tiered?: TieredSettings;
  /** ROUTING_MODEL_MEASUREMENT settings; read from the process environment when absent. */
  measurement?: MeasurementSettings;
  /**
   * ROUTING_BENCH_PROFILE: the equal-test profile. Undefined: read from the environment (off by
   * default). Null: the ranking without it, whatever the environment says.
   */
  benchProfile?: BenchProfile | null;
  /**
   * ROUTING_NO_TRIAL_ON_DEADLINE: the combo promises an answer inside a deadline (deadline-aware
   * routing with a comboTimeoutMs). No trial draw (the evidence-floor exploration or the model
   * measurement lane) may take the first place on such a request: a model with no record can hang
   * until the deadline, so a try-out spends the user's whole wait. The ranking is untouched.
   */
  deadlineBound?: boolean;
}): FitFirstDecision {
  const task = classifyTask(args.body);
  const { profile: _taskProfileProposal, ...taskIntent } = inferFitFirstIntent(args.body);
  const deterministicTask = { taskType: taskIntent.taskType, source: taskIntent.source };
  const profile = args.taskProfile?.profile;
  const taskDecision =
    args.taskProfile?.source === "interpreter" && profile
      ? { taskType: profile.taskType, source: "interpreter" as const }
      : deterministicTask;
  // Advisory complexity cannot lower the complete request's structural floor.
  if (profile && TASK_LEVELS.indexOf(profile.complexity) > TASK_LEVELS.indexOf(task.level)) {
    task.level = profile.complexity;
    task.weight = TASK_LEVEL_WEIGHT[profile.complexity];
    task.reasons = [...task.reasons, "interpreter_complexity"];
  }
  const requiredCapabilities = [
    ...new Set([...inferRequiredCapabilities(args.body), ...(profile?.requiredCapabilities ?? [])]),
  ].sort();
  const now = args.now ?? Date.now();
  const allowedProviders = new Set(
    args.zeroAdditionalCostProviders.map((provider) => provider.toLowerCase())
  );
  const fair = args.settings ?? fairSelectionSettings();
  // ROUTING_QUALITY_FIRST: rank on task quality only; history may only exclude (qualityFirst.ts).
  const qualityFirst = fair.qualityFirst === true;
  const excluded: FitFirstExclusion[] = [];
  // ROUTING_TIERED_WEIGHTS (only on top of quality-first): the tier comes from the ASK
  // (taskAwareRouting.tieredTaskTier), not from the request size or tool inventory.
  const tieredConfig = args.tiered ?? tieredSettings();
  const tieredWanted = qualityFirst && tieredConfig.enabled === true;
  const tierInfo = tieredWanted ? tieredTaskTier(args.body) : null;
  // ROUTING_BENCH_PROFILE (only on top of tiered): quality and speed come from the profile (equal
  // tests, and the public rankings it carries), never from usage or the live leaderboard table,
  // however few of this request's candidates were tested.
  const benchWanted =
    tieredWanted &&
    (args.benchProfile !== undefined ? args.benchProfile !== null : benchProfileEnabled());
  const bench = benchWanted
    ? (args.benchProfile ?? loadBenchProfile() ?? EMPTY_BENCH_PROFILE)
    : null;
  // With a profile the listed capabilities are read twice per candidate, and looked up once.
  const listed = new Map<FitFirstCandidate, ReturnType<typeof getResolvedModelCapabilities>>();
  const listedOf = (candidate: FitFirstCandidate) => {
    const known =
      listed.get(candidate) ?? getResolvedModelCapabilities(candidateModelString(candidate));
    listed.set(candidate, known);
    return known;
  };
  // ROUTING_TOOLS_FROM_CATALOG: an UNKNOWN own-provider tool verdict (null) may be settled by the
  // models.dev catalog rows of the same model id; an explicit false anywhere still excludes.
  const toolsVerified = (candidate: FitFirstCandidate): boolean => {
    const own = getResolvedModelCapabilities(candidateModelString(candidate)).supportsTools;
    if (own === true) return true;
    if (own === false || fair.toolsFromCatalog !== true) return false;
    return getCatalogToolCallVerdict(candidate.model) === true;
  };
  let eligible = args.candidates.filter((candidate) => {
    let reason = "";
    if (allowedProviders.size === 0 || !allowedProviders.has(candidate.provider.toLowerCase())) {
      reason = args.configuredAccounts
        ? "provider_outside_configured_scope"
        : "not_verified_zero_additional_cost";
    } else if (
      isNonGenerativeSpecialtyModel(candidate) ||
      (bench && isOtherKindOfModel(candidate, listedOf))
    ) {
      reason = "non_generative_specialty_model";
    } else if (
      requiredCapabilities.includes("reasoning_none") &&
      (noThinkingIntent(args.body).conflict ||
        noThinkingHandling(candidate.provider, candidate.model) === null)
    ) {
      reason = "capability_unverified_reasoning_effort_none";
    } else if (
      requiredCapabilities.includes("vision") &&
      getResolvedModelCapabilities(candidateModelString(candidate)).supportsVision !== true
    ) {
      reason = "capability_mismatch_vision";
    } else if (
      requiredCapabilities.includes("tools") &&
      !toolsVerified(candidate) &&
      !providerSupportsEmulatedToolCalling(candidate.provider)
    ) {
      reason = "capability_unverified_tools";
    } else if (
      requiredCapabilities.includes("reasoning") &&
      getResolvedModelCapabilities(candidateModelString(candidate)).supportsThinking !== true
    ) {
      reason = "capability_unverified_reasoning";
    } else if (
      candidate.quotaCutoffBlocked === true ||
      (candidate.quotaPolicyBypassed !== true &&
        (candidate.quotaRemaining === null || candidate.quotaRemaining <= 0))
    ) {
      reason = "quota_unavailable";
    } else if (candidate.statusPenalty === true) {
      reason = "connection_unavailable";
    } else if (candidate.circuitBreakerState === "OPEN") {
      reason = "circuit_open";
    } else if (qualityFirst) {
      // Broken right now: lockout, provider cooldown or recent real failures. The 24 h
      // observed-failure veto below is history and does not apply under quality-first.
      if (candidate.brokenNow) reason = candidate.brokenNow.reason;
    } else if (
      Math.max(candidate.failureRate ?? 0, candidate.errorRate ?? 0) >= 1 &&
      healthEvidenceSupportsHardVeto(candidate.provenance)
    ) {
      reason = "observed_failure_rate";
    }
    if (!reason) return true;
    excluded.push({
      provider: candidate.provider,
      model: candidate.model,
      reason,
      provenance: candidate.provenance,
    });
    return false;
  });
  // Quality category: the fit-first task, except that a "general" (fallback) request that is
  // about code (classifier intent "code", or it carries tools) reads the coding leaderboard.
  // Live 2026-11-26: most terminal tool requests were "general" and ranked on overall chat.
  const qualityTask = qualityTaskFor(
    taskDecision.taskType,
    requiredCapabilities,
    args.fallbackIntent
  );
  /** Leaderboard quality of a candidate; its source starts with "neutral" when it has none. */
  const ratedQuality = (candidate: FitFirstCandidate) => {
    const quality = getTaskQualityWithSource(candidate.provider, candidate.model, qualityTask, now);
    if (!quality.source.startsWith("neutral")) return quality;
    // A collapsed effort variant with no quality row of its own borrows a sibling's (same base
    // model): the effort changes how it is run, not which model it is.
    for (const sibling of candidate.effortSiblings ?? []) {
      const borrowed = getTaskQualityWithSource(candidate.provider, sibling, qualityTask, now);
      if (!borrowed.source.startsWith("neutral")) return borrowed;
    }
    return quality;
  };
  const benchBy = new Map<FitFirstCandidate, BenchStanding>();
  if (bench && tierInfo) {
    const minRankings = benchMinRankings();
    const standings = new Map(
      eligible.map((candidate) => [
        candidate,
        benchStanding(bench, candidate, tierInfo.tier, minRankings),
      ])
    );
    eligible = collapseEffortVariants(eligible, tierInfo.tier, excluded, (candidate) =>
      benchVariantOrder(standings.get(candidate)!)
    );
    for (const candidate of eligible) {
      benchBy.set(candidate, standings.get(candidate)!);
      // Verdicts over a day of traffic are history, and more past successes would lift them. What is
      // wrong right now (broken now, a recent stall or empty answer) stays.
      if (candidate.failureAvoidance?.reason.startsWith("class_"))
        candidate.failureAvoidance = null;
    }
  } else if (tierInfo) eligible = collapseEffortVariants(eligible, tierInfo.tier, excluded);
  const benchAny = [...benchBy.values()].some((standing) => standing.group !== "untested");
  const benchRank = (entry: { candidate: FitFirstCandidate }) =>
    benchOrder(benchBy.get(entry.candidate));
  const requestClass = fair.classEvidence && !qualityFirst ? deriveRequestClass(args.body) : null;
  const classPool = requestClass
    ? eligible.find((candidate) => candidate.classEvidencePool)?.classEvidencePool
    : undefined;
  // With no classified row anywhere, or too few real rows of this request's tier, the class
  // evidence has nothing reliable to say: keep the old rule and say why.
  const requestTier = requestClass ? requestClassTier(requestClass) : null;
  const covered =
    !!classPool &&
    classPool.classifiedRows > 0 &&
    !!requestTier &&
    tierCovered(classPool, requestTier);
  const classActive = !!requestClass && covered;
  const classEvidenceStatus = !fair.classEvidence
    ? undefined
    : classActive
      ? "active"
      : (eligible.find((candidate) => candidate.classEvidenceStatus)?.classEvidenceStatus ??
        (classPool && classPool.classifiedRows > 0
          ? `insufficient_coverage:${requestTier ?? "unknown"}`
          : "no_rows"));
  const classByCandidate = new Map<FitFirstCandidate, ClassReliability>();
  const evidence = new Map<FitFirstCandidate, ReliabilityEvidence>(
    eligible.map((candidate) => {
      const legacy = operationalReliability(candidate, now);
      const byClass = classActive
        ? classReliability(classPool!, candidate.provider, candidate.model, requestClass!)
        : null;
      if (!byClass) return [candidate, legacy];
      classByCandidate.set(candidate, byClass);
      // Below CLASS_VERIFIED_MIN_SAMPLES the evidence is thin: neutral health, and the score was
      // already blended down (it may only lower).
      return [
        candidate,
        {
          ...legacy,
          score: byClass.score,
          confidence: byClass.tierSamples / (byClass.tierSamples + 20),
          source: "usage_24h_class" as const,
          reason: byClass.verified ? ("observed" as const) : ("insufficient_samples" as const),
        },
      ];
    })
  );
  const validLatency = (candidate: FitFirstCandidate) =>
    evidence.get(candidate)!.sampleCount > 0 &&
    (candidate.latencySampleSource === "successful_usage_24h" ||
      candidate.latencySampleSource === "successful_usage_durable") &&
    Number.isSafeInteger(candidate.successfulLatencySampleCount) &&
    candidate.successfulLatencySampleCount! >= 3 &&
    candidate.successfulLatencySampleCount! <= candidate.provenance!.health.sampleCount! &&
    Number.isFinite(candidate.p95LatencyMs) &&
    candidate.p95LatencyMs > 0;
  const maxLatency = Math.max(
    ...eligible.filter(validLatency).map((candidate) => candidate.p95LatencyMs),
    1
  );
  const required = new Set(
    requiredCapabilities.map((capability) => (capability === "tools" ? "search" : capability))
  );
  const legacyWeights = weightProfile(task.level);
  // Light asks, flag on only: weight moves from the size-closeness term to the measured
  // latency and reliability terms, and only for terms with measured evidence in this pool.
  const lightEvidence = task.level === "light" && isLightByAskEnabled() && !qualityFirst;
  const lightCoverage: LightEvidenceCoverage = {
    latencyMeasured: lightEvidence ? eligible.filter(validLatency).length : 0,
    reliabilityMeasured: lightEvidence
      ? eligible.filter((candidate) => evidence.get(candidate)!.reason === "observed").length
      : 0,
    total: eligible.length,
  };
  const weights = lightEvidence
    ? lightEvidenceWeights(legacyWeights, lightCoverage)
    : legacyWeights;
  const fingerprint = requestFingerprint(args.body, args.conversationKey);
  const verifiedRank = (entry: RankedFitFirstCandidate) =>
    entry.factors.classEvidence?.verified ? 1 : 0;
  // ROUTING_QUALITY_FIRST: task quality per candidate. A model with no quality data is UNPROVEN
  // (owner, 2026-11-26: select on quality, variety only when proven): it gets the quality of the
  // weakest MEASURED candidate in this pool, is ordered after every measured candidate at that
  // score, and never joins the quality band, so it can never tie or beat a proven model. With no
  // measured candidate at all it gets NEUTRAL_QUALITY_SCORE (the scale midpoint).
  const qualityByCandidate = new Map<
    FitFirstCandidate,
    ReturnType<typeof getTaskQualityWithSource>
  >();
  let neutralBasis: "pool_min" | "scale_midpoint" | undefined;
  let qualityRanking = qualityFirst;
  let qualityFallback: "no_measured_candidates" | undefined;
  if (qualityFirst) {
    for (const candidate of eligible) {
      const standing = benchBy.get(candidate);
      qualityByCandidate.set(
        candidate,
        standing
          ? {
              score: benchQuality(standing, capabilityStrength(listedOf(candidate)), bench!.ranked),
              source:
                standing.group === "untested"
                  ? standing.public
                    ? "public_rankings"
                    : "listed_capabilities"
                  : standing.public
                    ? "public_rankings_and_equal_tests"
                    : "equal_tests",
              category: tierInfo!.tier,
              key: null,
            }
          : ratedQuality(candidate)
      );
    }
    const measured = [...qualityByCandidate.values()]
      .filter((quality) => !quality.source.startsWith("neutral"))
      .map((quality) => quality.score)
      .sort((a, b) => a - b);
    if (measured.length > 0) {
      const poolMin = measured[0];
      neutralBasis = "pool_min";
      for (const [candidate, quality] of qualityByCandidate) {
        if (quality.source.startsWith("neutral")) {
          qualityByCandidate.set(candidate, {
            ...quality,
            score: poolMin,
          });
        }
      }
    } else if (eligible.length > 0) {
      // No measured candidate (empty or failed quality table, or a pool of unrated models): a
      // uniform hash over the whole pool would be no selection at all, so this request falls back
      // to the blended ranking and records why. No band is formed.
      neutralBasis = "scale_midpoint";
      qualityRanking = false;
      qualityFallback = "no_measured_candidates";
    }
  }
  const unproven = (entry: RankedFitFirstCandidate) =>
    neutralBasis === "pool_min" && entry.factors.qualitySource?.startsWith("neutral") ? 1 : 0;
  // ROUTING_TIERED_WEIGHTS (only on top of a quality-first ranking with measured candidates):
  // score = wq * qualityNorm + ws * speedNorm, weights by the request's tier (tieredSelection.ts).
  const tiered = qualityRanking && tieredWanted;
  // A candidate with no quality key cannot be scored on quality: under tiered selection it is
  // ineligible, recorded with the reason, never given an invented score. Only while some candidate
  // IS measured (otherwise the request falls back to the blended ranking, as before).
  if (tiered) {
    eligible = eligible.filter((candidate) => {
      if (!qualityByCandidate.get(candidate)?.source.startsWith("neutral")) return true;
      excluded.push({
        provider: candidate.provider,
        model: candidate.model,
        reason: "no_quality_key",
        provenance: candidate.provenance,
      });
      return false;
    });
  }
  const tier = tierInfo?.tier ?? taskTierForLevel(task.level);
  // DEL-10 (2026-11-29): every provider, local and free included, competes on the same score. The
  // tiered order never consults the local-last policy; the other rankings keep it unchanged.
  const localTierOf = (provider: string) =>
    tiered ? 0 : localFallbackTier(provider, args.localFallbackPolicy);
  const tieredByCandidate = new Map<FitFirstCandidate, { score: number; factors: TieredFactors }>();
  if (tiered) {
    const measuredBest = Math.max(
      ...[...qualityByCandidate.values()]
        .filter((quality) => !quality.source.startsWith("neutral"))
        .map((quality) => quality.score)
    );
    const fastMs = tieredConfig.speedFastMs ?? DEFAULT_SPEED_FAST_MS;
    const slowMs = tieredConfig.speedSlowMs ?? DEFAULT_SPEED_SLOW_MS;
    const minSamples = tieredConfig.speedMinSamples ?? SPEED_MIN_SAMPLES;
    // Measured speed: fixed anchors (pool-independent), shrunk toward neutral by the samples.
    const measuredSpeed = (evidence: SpeedEvidence) =>
      shrinkSpeed(
        anchoredSpeed(evidence.normalizedMs, fastMs, slowMs),
        evidence.samples,
        minSamples
      );
    // Equal tests: same number of answers behind every value, so there is nothing to shrink.
    const testedPool = eligible.flatMap((candidate) => benchBy.get(candidate)?.expectedMs ?? []);
    const anchors = BENCH_SPEED_ANCHORS[tier];
    const benchSpeed = (ms: number) => anchoredSpeed(ms, anchors.fastMs, anchors.slowMs);
    const measuredPool = eligible.filter((candidate) => candidate.speedEvidence);
    const poolMedian = (values: number[]) => {
      const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
      if (!sorted.length) return null;
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    };
    const poolSpeed = bench
      ? poolMedian(testedPool.map(benchSpeed))
      : poolMedian(measuredPool.map((c) => measuredSpeed(c.speedEvidence!)));
    const poolEstimate = bench
      ? poolMedian(testedPool)
      : poolMedian(measuredPool.map((c) => c.speedEvidence!.expectedMs));
    eligible.forEach((candidate) => {
      const quality = qualityByCandidate.get(candidate)!;
      const standing = benchBy.get(candidate);
      const qualityNorm = standing ? quality.score : normalizeQuality(quality.score, measuredBest);
      // With a profile the usage record is not read at all: not as a value, a cap or a tie.
      const speed = bench ? null : (candidate.speedEvidence ?? null);
      const testedMs = benchBy.get(candidate)?.expectedMs ?? undefined;
      // Every model competes on its OWN speed record; a provider never lends or lowers a model's
      // speed. Unmeasured: the median of the measured candidates of this pool (the same starting
      // point for every unmeasured model), else neutral. Never the ~11 s anchor midpoint while the
      // pool has measured candidates: that made the most-measured incumbent win by default.
      let speedSource: TieredFactors["speedSource"] = speed
        ? "measured"
        : testedMs !== undefined
          ? "bench"
          : poolSpeed !== null
            ? bench
              ? "bench_pool_median"
              : "pool_class_median"
            : "neutral";
      let speedNorm = speed
        ? measuredSpeed(speed)
        : testedMs !== undefined
          ? benchSpeed(testedMs)
          : (poolSpeed ?? 0.5);
      // An unmeasured model already known to be slower in other classes never gets a faster
      // estimate than its own record (a 13 s tool-turn model is not assumed fast for a greeting).
      const ownAnyClass = speed || bench ? null : (candidate.anyClassSpeedEvidence ?? null);
      if (ownAnyClass && measuredSpeed(ownAnyClass) < speedNorm) {
        speedNorm = measuredSpeed(ownAnyClass);
        speedSource = "own_any_class";
      }
      const round = (value: number) => Math.round(value * 1000) / 1000;
      const finiteOrNull = (value: number | null | undefined) =>
        typeof value === "number" && Number.isFinite(value) ? value : null;
      const estimateMs =
        speed || testedMs !== undefined
          ? null
          : speedSource === "own_any_class"
            ? finiteOrNull(ownAnyClass!.expectedMs)
            : finiteOrNull(poolEstimate);
      const factors: TieredFactors = {
        tier,
        ...(tierInfo && { tierReasons: tierInfo.reasons }),
        weights: TIER_WEIGHTS[tier],
        qualityNorm: round(qualityNorm),
        speedNorm: round(speedNorm),
        expectedMs: speed
          ? finiteOrNull(speed.expectedMs)
          : testedMs === undefined
            ? null
            : finiteOrNull(Math.round(testedMs)),
        normalizedMs: speed ? finiteOrNull(speed.normalizedMs) : null,
        successRate: speed ? speed.successRate : null,
        speedSamples: speed ? speed.samples : testedMs !== undefined ? bench!.tests[tier] : 0,
        ...(standing && {
          benchGroup: standing.group,
          benchTests: { n: standing.n, passed: standing.passed },
          ...(standing.n > 0 && { ownPassShare: round(standing.passed / standing.n) }),
          ...(standing.public && {
            publicScore: standing.public.score,
            publicRankings: standing.public.rankings,
          }),
        }),
        speedScope: speed ? speed.scope : null,
        priorMs: bench ? null : finiteOrNull(candidate.speedPriorMs),
        speedSource,
        ...(benchWanted && {
          benchStatus: benchAny ? ("active" as const) : ("no_results" as const),
        }),
        estimateMs: estimateMs === null ? null : Math.round(estimateMs),
        ...(candidate.effortSiblings?.length && {
          effortVariantsCollapsed: candidate.effortSiblings.length,
        }),
        ...(tier === "simple" && {
          qualityFloor: tieredConfig.simpleQualityFloor,
          // No quality data never clears the floor: unknown is not proven good enough. With equal
          // tests, passing the simple ones IS that proof.
          belowFloor: standing
            ? standing.group !== "fit"
            : quality.source.startsWith("neutral") ||
              quality.score < tieredConfig.simpleQualityFloor - 1e-9,
          escalationScore: round(tieredScore("medium", qualityNorm, speedNorm)),
        }),
      };
      tieredByCandidate.set(candidate, {
        score: tieredScore(tier, qualityNorm, speedNorm),
        factors,
      });
    });
  }
  const belowFloor = (entry: RankedFitFirstCandidate) => (entry.factors.tiered?.belowFloor ? 1 : 0);
  const ranked = eligible
    .map((candidate): RankedFitFirstCandidate => {
      const modelStr = candidateModelString(candidate);
      const fitness = getTaskFitnessWithSource(modelStr, taskDecision.taskType);
      const complexityFit = clamp01(scoreModelForTask(modelStr, task, required) / 100);
      const operational = evidence.get(candidate)!;
      // Recent samples earned the full health factor whether the calls succeeded or
      // failed. Under the heavy/critical profile reliability weighs 0.05, so a model
      // with a measured 2% success rate still outscored one that had never been tried
      // (health 1 vs 0.5) and kept winning. A model observed often enough (>= 20
      // samples) and failing most of the time gets its reliability as health instead.
      const confidentlyFailing =
        operational.reason === "observed" &&
        operational.confidence >= CONFIDENT_FAILURE_MIN_CONFIDENCE &&
        operational.score < 0.5;
      const classEvidenceHealth = classByCandidate.has(candidate)
        ? classHealthFactor(candidate.circuitBreakerState, operational)
        : null;
      const health =
        classEvidenceHealth !== null
          ? classEvidenceHealth
          : candidate.circuitBreakerState === "CLOSED" &&
              healthEvidenceHasRecentSamples(candidate.provenance)
            ? operational.source === "usage_durable" && operational.reason === "observed"
              ? // ROUTING_DURABLE_EVIDENCE only: health follows the record instead of being 1 for
                // any record that is not confidently failing, so a 57% model ranks below an
                // untried one (durableHealth: neutral at a 0.7 score).
                durableHealth(operational.score, operational.healthWeight)
              : confidentlyFailing
                ? operational.score
                : 1
            : 0.5;
      const quota = quotaRankingFactor(candidate);
      const reliability = operational.score;
      const lightLatency = lightEvidence
        ? latencyEvidenceFit(
            validLatency(candidate) ? candidate.p95LatencyMs : null,
            candidate.successfulLatencySampleCount,
            operational.reason === "observed" ? operational.score : undefined
          )
        : null;
      const latencyFit = lightLatency
        ? lightLatency.fit
        : validLatency(candidate)
          ? clamp01(1 - candidate.p95LatencyMs / maxLatency)
          : 0.5;
      const answerQuality = validatedQualityAdjustment(
        args.answerQualityEvidence?.get(
          qualityCandidateKey(candidate.provider, candidate.connectionId ?? "", candidate.model)
        ),
        args.now
      );
      const quality = qualityRanking ? qualityByCandidate.get(candidate)! : null;
      const qualityAge = quality ? qualityAgeHours(quality.syncedAt, now) : null;
      const blendedScore = clamp01(
        fitness.score * weights.task +
          complexityFit * weights.complexity +
          health * weights.health +
          quota * weights.quota +
          reliability * weights.reliability +
          latencyFit * weights.latency -
          answerQuality.penalty
      );
      const tieredEntry = tieredByCandidate.get(candidate);
      const score = tieredEntry ? tieredEntry.score : quality ? quality.score : blendedScore;
      return {
        candidate,
        factors: {
          taskFitness: fitness.score,
          taskFitnessSource: fitness.source,
          complexityFit,
          health,
          quota,
          reliability,
          reliabilityConfidence: operational.confidence,
          reliabilitySampleCount: operational.sampleCount,
          reliabilitySource: operational.source,
          answerQuality: answerQuality.score,
          answerQualitySource: answerQuality.samples ? "client_validated_contract" : "unavailable",
          answerQualityPenalty: answerQuality.penalty,
          answerQualitySamples: answerQuality.samples,
          latencyEvidence: validLatency(candidate) ? "observed" : "neutral_prior",
          latencyFit,
          score,
          ...(classEvidenceStatus && { classEvidenceStatus }),
          ...(candidate.durableEvidence && durableEvidenceFactors(candidate.durableEvidence)),
          ...(classByCandidate.has(candidate) && {
            requestClass: requestClass!,
            classEvidence: classByCandidate.get(candidate)!,
          }),
          ...(lightLatency && {
            lightProfile: "evidence-weighted" as const,
            lightWeights: weights,
            lightCoverage,
            latencySamples: lightLatency.measured ? candidate.successfulLatencySampleCount! : 0,
            latencyP95Ms: lightLatency.measured ? candidate.p95LatencyMs : null,
            latencyShrink: lightLatency.shrink,
            reliabilityMeasured: operational.reason === "observed",
            qualityEvidence: qualityEvidenceKind(fitness.source),
          }),
          ...(quality && {
            rankingPolicy: tieredEntry
              ? ("tiered_quality_speed" as const)
              : ("quality_first" as const),
            qualityScore: quality.score,
            qualitySource: quality.source,
            qualityCategory: quality.category,
            qualityKey: quality.key,
            ...(quality.source.startsWith("neutral") && { qualityNeutralBasis: neutralBasis }),
            ...(quality.keySource && { qualityKeySource: quality.keySource }),
            ...(quality.eloRaw !== undefined && { qualityElo: quality.eloRaw }),
            qualityAgeHours: qualityAge === null ? null : Math.round(qualityAge * 10) / 10,
            qualityStale: qualityAge !== null && qualityAge > QUALITY_STALE_AFTER_HOURS,
            tieBreak: "spread_conversation_hash" as const,
          }),
          ...(qualityFallback && { qualityFallback }),
          ...(candidate.failureAvoidance && { failureAvoidance: candidate.failureAvoidance }),
          ...(tieredEntry && { tiered: tieredEntry.factors }),
        },
        tieBreaker: neutralTieBreaker(
          fingerprint,
          candidate,
          fair.spreadTieBreak || qualityRanking
        ),
      };
    })
    .sort((a, b) =>
      tiered
        ? // Tiered: failure demotion, the simple quality floor, proven quality before unproven,
          // then the tiered score and the provider-spread conversation hash. No local-last or
          // free-first tier: every provider competes on the same score (DEL-10).
          failureAvoidanceTier(a.candidate) - failureAvoidanceTier(b.candidate) ||
          benchRank(a) - benchRank(b) ||
          belowFloor(a) - belowFloor(b) ||
          unproven(a) - unproven(b) ||
          b.factors.score - a.factors.score ||
          a.tieBreaker.localeCompare(b.tieBreaker)
        : qualityRanking
          ? // Quality-first: local-last tier (a cost policy), then quality, then the provider-spread
            // conversation hash. Nothing measured from usage breaks a quality tie.
            localFallbackTier(a.candidate.provider, args.localFallbackPolicy) -
              localFallbackTier(b.candidate.provider, args.localFallbackPolicy) ||
            // Failure demotion: a recent stall/empty answer or class unreliability goes after
            // every healthy candidate of the tier, whatever its quality.
            failureAvoidanceTier(a.candidate) - failureAvoidanceTier(b.candidate) ||
            b.factors.score - a.factors.score ||
            unproven(a) - unproven(b) ||
            a.tieBreaker.localeCompare(b.tieBreaker)
          : localFallbackTier(a.candidate.provider, args.localFallbackPolicy) -
              localFallbackTier(b.candidate.provider, args.localFallbackPolicy) ||
            failureAvoidanceTier(a.candidate) - failureAvoidanceTier(b.candidate) ||
            b.factors.score - a.factors.score ||
            b.factors.taskFitness - a.factors.taskFitness ||
            b.factors.complexityFit - a.factors.complexityFit ||
            // ROUTING_SPREAD_TIEBREAK: among exact ties a candidate verified for this request class
            // goes before one that is not, so a tie is never won by the thinner evidence.
            (fair.spreadTieBreak ? verifiedRank(b) - verifiedRank(a) : 0) ||
            a.tieBreaker.localeCompare(b.tieBreaker)
    );

  // ROUTING_QUALITY_BAND (quality-first only): every candidate of the top local-fallback tier whose
  // quality is within `band` of the best counts as equal quality; the provider-spread conversation
  // hash orders them (a hash of the conversation key, so one conversation keeps its pick turn to
  // turn while the pool and the scores are unchanged). Nothing else moves.
  const qualityBand = qualityRanking ? (fair.qualityBand ?? 0) : 0;
  if (qualityBand > 0 && ranked.length > 0) {
    const topTier = localTierOf(ranked[0].candidate.provider);
    const floor = ranked[0].factors.score - qualityBand - 1e-9;
    const members = ranked.filter(
      (entry) =>
        localTierOf(entry.candidate.provider) === topTier &&
        entry.factors.score >= floor &&
        !unproven(entry) &&
        !belowFloor(entry) &&
        benchRank(entry) === benchRank(ranked[0]) &&
        failureAvoidanceTier(entry.candidate) === 0
    );
    const memberSet = new Set(members);
    members.sort((a, b) => a.tieBreaker.localeCompare(b.tieBreaker));
    // Conversation continuity: the model this conversation used last stays first while it is
    // still eligible and inside the band for THIS request's task. The task category can change
    // between turns (general -> debugging -> review), which moves the band and the hash; without
    // this a terminal hopped models (and lost its prompt cache) on about half its turns.
    const prior = args.priorModel ? args.priorModel.toLowerCase() : null;
    // ROUTING_QUALITY_BAND_FIRST_TEXT: a conversation with NO prior model (a fresh one, or a combo
    // that keeps no conversation pin) orders the band by measured first-text time for the request
    // class instead of the hash. All-or-nothing: one member without enough timed rows and the whole
    // band keeps the hash order, so two different metrics are never compared. Ties keep the hash
    // order (stable sort over the hash-ordered list). A conversation WITH a prior is not touched.
    let bandOrder: "hash" | "first_text" = "hash";
    // First-text times come from usage too, so a profile leaves the band to the neutral draw.
    if (fair.qualityBandFirstText === true && !bench && !prior && members.length > 1) {
      const timed = members.map((entry) => entry.candidate.firstTextEvidence ?? null);
      if (timed.every((e) => e !== null && e.samples >= FIRST_TEXT_MIN_SAMPLES)) {
        const order = new Map(members.map((entry, index) => [entry, index]));
        members.sort(
          (a, b) =>
            a.candidate.firstTextEvidence!.medianMs - b.candidate.firstTextEvidence!.medianMs ||
            order.get(a)! - order.get(b)!
        );
        bandOrder = "first_text";
      }
    }
    const priorIndex = prior
      ? members.findIndex((entry) => candidateModelString(entry.candidate).toLowerCase() === prior)
      : -1;
    if (priorIndex > 0) members.unshift(...members.splice(priorIndex, 1));
    const reordered = [...members, ...ranked.filter((entry) => !memberSet.has(entry))];
    const winner = `${reordered[0].candidate.provider}/${reordered[0].candidate.model}`;
    for (const entry of reordered) {
      entry.factors.qualityBand = qualityBand;
      entry.factors.qualityBandSize = members.length;
      entry.factors.qualityBandMember = memberSet.has(entry);
      entry.factors.qualityBandWinner = winner;
      if (prior) entry.factors.qualityBandKeptPrior = priorIndex >= 0;
      if (fair.qualityBandFirstText === true) {
        entry.factors.qualityBandOrder = bandOrder;
        const timed = entry.candidate.firstTextEvidence;
        if (timed) {
          entry.factors.qualityBandFirstTextMs = timed.medianMs;
          entry.factors.qualityBandFirstTextSamples = timed.samples;
        }
      }
    }
    ranked.splice(0, ranked.length, ...reordered);
  }

  // Exploration (evidence gathering for unmeasured models): simple and medium FRESH asks only,
  // never complex work and never inside a tool loop. Escalation tail: simple only.
  const freshAsk = !tierInfo?.continuation;
  if (tiered && tier !== "complex" && ranked.length > 1) {
    applySimpleTierExplorationAndEscalation(ranked, {
      // No try-outs on user requests with a profile: a model earns its record in the equal tests.
      explore:
        !bench && freshAsk && tieredConfig.evidenceFloor === true && args.deadlineBound !== true,
      escalate: tier === "simple",
      exploreQualityFloor: tieredConfig.simpleQualityFloor,
      share: tieredConfig.explorationShare,
      // The conversation, never the request: one conversation draws the same way every turn.
      key: fingerprint,
      priorModel: args.priorModel ?? null,
      explorePriorMaxMs: neutralSpeedMs(
        tieredConfig.speedFastMs ?? DEFAULT_SPEED_FAST_MS,
        tieredConfig.speedSlowMs ?? DEFAULT_SPEED_SLOW_MS
      ),
      localTier: localTierOf,
      belowFloor,
      unproven,
      benchRank,
    });
  }

  // Band selection only reorders the head of the list, only with its own setting above zero, and
  // only when no local-last tier split the list.
  const oneTier = ranked.every(
    (entry) => localTierOf(entry.candidate.provider) === localTierOf(ranked[0].candidate.provider)
  );
  if (classActive && ranked.length > 1 && oneTier) {
    if (fair.tieBand > 0) applyBand(ranked, fair.tieBand);
  }
  // No band or tie reordering may lift a demoted candidate back above a healthy one.
  demoteAvoidedCandidates(ranked, localTierOf);

  // Independent of the weights: only on the quality-first ranking, never together with tiered
  // selection (which has its own exploration).
  if (qualityRanking && !tiered && args.deadlineBound !== true) {
    applyMeasurementLane(ranked, {
      settings: args.measurement ?? measurementSettings(),
      key: fingerprint,
      body: args.body,
      priorModel: args.priorModel ?? null,
      localTier: localTierOf,
      unproven,
    });
  }

  // ROUTING_V3_EVIDENCE_SHADOW (default off): observation only. Computes what a bounded V3 evidence
  // nudge WOULD have picked next to the real tiered pick and logs the difference. It reads `ranked`
  // and returns nothing; any failure is swallowed, so it can never change the decision.
  if (tiered && v3ShadowEnabled()) {
    try {
      v3ShadowRuntime().observe({
        entries: ranked.map((entry) => ({
          key: v3ShadowKey(entry.candidate),
          group: [
            failureAvoidanceTier(entry.candidate),
            benchRank(entry),
            belowFloor(entry),
            unproven(entry),
          ],
          score: entry.factors.score,
          tieBreaker: entry.tieBreaker,
        })),
        actualKey: v3ShadowKey(ranked[0].candidate),
        tier,
        requestClass: deriveRequestClass(args.body),
        decisionKey: typeof fingerprint === "string" ? fingerprint.slice(0, 32) : null,
      });
    } catch {
      /* shadow must never affect routing */
    }
  }

  return {
    taskIntent,
    taskType: taskDecision.taskType,
    taskSource: taskDecision.source,
    taskProfileSource: args.taskProfile?.source ?? "deterministic",
    taskProfileFallbackReason: args.taskProfile
      ? args.taskProfile.fallbackReason
      : "not_configured",
    taskProfileConfidence: profile?.confidence ?? 0,
    taskLevel: task.level,
    taskReasons: task.reasons,
    requiredCapabilities,
    ranked,
    excluded,
  };
}

export { classifyToolContinuation } from "./toolContinuation.ts";

export function hasToolContinuation(body: Record<string, unknown>): boolean {
  return classifyToolContinuation(body).continuation;
}
