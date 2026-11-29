import { getModelTargetFormat } from "../config/providerModels.ts";
import { getTargetFormat } from "./provider.ts";
import { stripUnsupportedParams } from "../translator/paramSupport.ts";
import { getEffectiveToolLimit, getKnownToolLimit } from "./toolLimitDetector.ts";
import type { RequestCompatibilityTarget } from "./requestCompatibility.ts";
import {
  hasStrictSystemBlocks,
  noThinkingIntent,
  strictThinkingEfforts,
} from "./reasoningEffortCompatibility.ts";
import {
  ClaudeSystemSchemaError,
  projectClaudeSystemTools,
} from "../executors/base/claudeSystemSchema.ts";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * R4 P4: explicit effort carriers whose value a strict catalog effort set cannot honor. The
 * executor would refuse these before dispatch; naming them here lets selection skip the
 * target instead. Catalog data decides which targets are strict, never a model name.
 */
function strictEffortViolations(
  body: Record<string, unknown>,
  allowed: readonly string[]
): string[] {
  const fields: string[] = [];
  if (Object.hasOwn(body, "reasoning_effort") && !allowed.includes(body.reasoning_effort as string))
    fields.push("reasoning_effort");
  for (const field of ["reasoning", "output_config"] as const) {
    const carrier = body[field];
    if (
      isPlainRecord(carrier) &&
      Object.hasOwn(carrier, "effort") &&
      !allowed.includes(carrier.effort as string)
    )
      fields.push(field);
  }
  return fields;
}

/** R4 P4: would the strict native system-block validation refuse this body's `system`? */
function systemBlocksRefused(body: Record<string, unknown>): boolean {
  if (!Array.isArray(body.system) || Object.hasOwn(body, "safeguards")) return false;
  try {
    projectClaudeSystemTools(body);
    return false;
  } catch (error) {
    return error instanceof ClaudeSystemSchemaError;
  }
}

/** The existing operator/endpoint parameter policy is evidence of which native
 * controls cannot survive this target. Do not silently erase those controls.
 * Only small control fields are probed, never a full history per candidate.
 */
// Efforts the openai-to-claude translator maps to a `thinking` block (budget or adaptive).
const THINKING_EFFORTS = new Set(["low", "medium", "high", "max", "xhigh"]);
/** Source field whose value the claude translator will turn into `thinking`, else null. */
function translatedThinkingSource(body: Record<string, unknown>): string | null {
  if (typeof body.reasoning_effort === "string") {
    return THINKING_EFFORTS.has(body.reasoning_effort.trim().toLowerCase())
      ? "reasoning_effort"
      : null;
  }
  const reasoning = body.reasoning;
  if (reasoning && typeof reasoning === "object" && !Array.isArray(reasoning)) {
    const effort = (reasoning as Record<string, unknown>).effort;
    if (typeof effort === "string" && THINKING_EFFORTS.has(effort.trim().toLowerCase()))
      return "reasoning";
  }
  return null;
}

export function resolveRequestCompatibilityTarget(
  body: Record<string, unknown>,
  provider: string | null | undefined,
  model: string,
  targetFormat?: string
): RequestCompatibilityTarget {
  const canonical = provider === "gh" ? "github" : provider === "cc" ? "claude" : provider || "";
  const format =
    targetFormat ??
    getModelTargetFormat(canonical === "github" ? "gh" : canonical, model) ??
    getTargetFormat(canonical);
  const unsupportedControls: string[] = [];
  if (format === "claude") {
    const fields = ["thinking", "reasoning_effort", "output_config"] as const;
    const probe: Record<string, unknown> = {};
    for (const field of fields) {
      if (Object.hasOwn(body, field) && body[field] !== undefined) {
        probe[field] = structuredClone(body[field]);
      }
    }
    // COMPAT_REFUSED_CONTROL_V1: an OpenAI-shaped body carries reasoning as `reasoning_effort`
    // (chat) or `reasoning.effort` (Responses). The claude translator turns low/medium/high/
    // max/xhigh into `thinking` (openai-to-claude.ts), and the executor then re-checks the
    // TRANSLATED body, so a target that strips `thinking` was ranked here and refused at
    // dispatch (live 2026-11-29: every github Claude model for every Codex turn). Probe the
    // `thinking` the translation will produce and report it against the source field.
    const predictedThinkingSource = !Object.hasOwn(probe, "thinking")
      ? translatedThinkingSource(body)
      : null;
    const present = Object.keys(probe);
    if (predictedThinkingSource) probe.thinking = { type: "enabled" };
    stripUnsupportedParams(canonical, model, probe);
    if (predictedThinkingSource) {
      if (!Object.hasOwn(probe, "thinking")) unsupportedControls.push(predictedThinkingSource);
      delete probe.thinking; // only the predicted carrier; a client-sent thinking is kept
    }
    // The generic no-thinking promise already has a separately qualified final
    // mapping. Erasing that carrier here is not evidence that its meaning is lost.
    const genericNone = noThinkingIntent(body).genericRequested;
    unsupportedControls.push(
      ...present.filter(
        (field) => !Object.hasOwn(probe, field) && !(field === "reasoning_effort" && genericNone)
      )
    );
    // The existing non-Anthropic native passthrough strips this required
    // structured-output contract (#1719). Refuse that selected target before
    // translation instead of losing it before the final integrity snapshot.
    if (canonical !== "claude") {
      const output = body.output_config;
      if (
        output &&
        typeof output === "object" &&
        !Array.isArray(output) &&
        Object.hasOwn(output, "format") &&
        (output as Record<string, unknown>).format !== undefined
      )
        unsupportedControls.push("output_config");
      if (Object.hasOwn(body, "output_format") && body.output_format !== undefined)
        unsupportedControls.push("output_format");
    }
  }
  // R4 P4: value-level limits from catalog data, so selection skips a target the executor
  // would refuse before dispatch.
  const strictEfforts = canonical ? strictThinkingEfforts(canonical, model) : null;
  if (strictEfforts) unsupportedControls.push(...strictEffortViolations(body, strictEfforts));
  if (
    format === "claude" &&
    canonical &&
    hasStrictSystemBlocks(canonical) &&
    systemBlocksRefused(body)
  )
    unsupportedControls.push("system");
  // Only a Responses-format target keeps `namespace` tool groups intact.
  const expandsNamespaceTools = format !== "openai-responses";
  return {
    provider: canonical,
    model,
    contextManagement:
      canonical === "claude" && format === "claude"
        ? "native"
        : format === "claude" && canonical === "github"
          ? "unsupported"
          : "unknown",
    // GitHub's executor already enforced 128; expose that same constraint
    // before selection instead of silently slicing the selected request.
    maxTools:
      canonical === "github"
        ? Math.min(getKnownToolLimit(canonical) ?? 128, 128)
        : (getKnownToolLimit(canonical) ??
          // The dispatcher applies its default cap to providers without a known limit.
          // Mirror it only when expanded namespace tools make the translated body larger
          // than the request looks; plain-tool requests keep their existing behaviour.
          (expandsNamespaceTools && hasNamespaceTools(body)
            ? getEffectiveToolLimit(canonical)
            : null)),
    unsupportedControls,
    expandsNamespaceTools,
  };
}

function hasNamespaceTools(body: Record<string, unknown>): boolean {
  return (
    Array.isArray(body?.tools) &&
    body.tools.some(
      (tool) =>
        tool !== null &&
        typeof tool === "object" &&
        (tool as Record<string, unknown>).type === "namespace"
    )
  );
}
