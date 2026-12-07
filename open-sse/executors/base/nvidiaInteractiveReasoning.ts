import { clientHeadersOptIntoLowEffortNoThinking } from "../../translator/request/openai-to-claude/manualLowEffort.ts";

/** Selected native NVIDIA execution only. Never an admission or model-selection input. */
export function applyNvidiaInteractiveReasoning(
  body: unknown,
  provider: string,
  selectedModel: string,
  url: string,
  clientHeaders: Record<string, string> | null | undefined,
  env: Record<string, string | undefined> = process.env
): unknown {
  const model = "nvidia/nemotron-3-ultra-550b-a55b";
  if (
    provider !== "nvidia" ||
    selectedModel !== model ||
    url !== "https://integrate.api.nvidia.com/v1/chat/completions" ||
    !clientHeadersOptIntoLowEffortNoThinking(clientHeaders, env) ||
    !body ||
    typeof body !== "object" ||
    Array.isArray(body)
  )
    return body;
  const input = body as Record<string, unknown>;
  if (input.model !== model || input.reasoning_effort !== "low") return body;
  // Explicit native or alternative reasoning controls remain authoritative.
  if (
    [
      "reasoning",
      "thinking",
      "output_config",
      "reasoning_budget",
      "thinking_budget",
      "max_thinking_tokens",
      "nvext",
    ].some((key) => Object.hasOwn(input, key))
  )
    return body;
  const kwargs = input.chat_template_kwargs;
  if (kwargs !== undefined && (!kwargs || typeof kwargs !== "object" || Array.isArray(kwargs)))
    return body;
  const native = (kwargs ?? {}) as Record<string, unknown>;
  if (
    [
      "enable_thinking",
      "reasoning_budget",
      "thinking_budget",
      "max_thinking_tokens",
      "nvext",
      "reasoning_effort",
    ].some((key) => Object.hasOwn(native, key))
  )
    return body;
  const result: Record<string, unknown> = {
    ...input,
    chat_template_kwargs: { ...native, enable_thinking: false },
  };
  delete result.reasoning_effort;
  return result;
}
