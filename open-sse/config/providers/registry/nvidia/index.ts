import type { RegistryEntry } from "../../shared.ts";

export const nvidiaProvider: RegistryEntry = {
  id: "nvidia",
  alias: "nvidia",
  format: "openai",
  executor: "default",
  baseUrl: "https://integrate.api.nvidia.com/v1/chat/completions",
  authType: "apikey",
  authHeader: "bearer",
  // #6773: nvidia multiplexes 17 models from 9 different upstream vendors
  // (z-ai/, minimaxai/, deepseek-ai/, qwen/, mistralai/, stepfun-ai/,
  // moonshotai/, openai/, nvidia/) behind ONE connection — mark it passthrough
  // so a single stale/renamed model's 404 locks out only that model instead
  // of cooling down the whole connection (see accountFallback.ts
  // hasPerModelQuota doc comment; matches modelscope/synthetic/kilo-gateway).
  passthroughModels: true,
  models: [
    // Native documented modes; absence of `none` is a hard compatibility fact.
    {
      id: "z-ai/glm-5.3-flash",
      // Exact hosted card: https://docs.api.nvidia.com/nim/reference/z-ai-glm-5-3-flash
      contextLength: 1_048_576,
      toolCalling: true,
      supportsVision: true,
      supportsReasoning: true,
      name: "GLM 5.3 Flash",
      supportedThinkingEfforts: ["low", "high", "max"],
    },
    {
      id: "minimaxai/minimax-m3.1-flash",
      supportsReasoning: true,
      name: "MiniMax M3.1 Flash",
      supportedThinkingEfforts: ["low", "medium", "high", "xhigh", "max"],
    },
    {
      // Exact hosted endpoint: https://docs.api.nvidia.com/nim/reference/mistralai-mistral-large-4-1t-a52b-infer
      // Combined context uses conservative decimal 1M; no provider-wide inference.
      id: "mistralai/mistral-large-4-1t-a52b",
      name: "Mistral Large 4 1T A52B",
      contextLength: 1_000_000,
      maxOutputTokens: 262_144,
      toolCalling: true,
      supportsVision: true,
      supportsReasoning: true,
      supportedThinkingEfforts: ["none", "high"],
      reasoningEffortStrict: true,
      reasoningEffortNoneHandling: "native",
    },
    { id: "nvidia/nemotron-3-ultra-550b-a55b", name: "Nemotron 3 Ultra 550B" },
    {
      id: "nvidia/llama-3.1-nemoguard-8b-topic-control",
      name: "Llama 3.1 Nemoguard 8B Topic Control",
    },
    {
      id: "nvidia/llama-3.1-nemotron-safety-guard-8b-v3",
      name: "Llama 3.1 Nemotron Safety Guard 8B v3",
    },
    {
      id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
      name: "Nemotron 3 Nano Omni 30B A3B Reasoning",
      // Exact NVIDIA model card documents tool calling; do not infer for other IDs.
      // https://docs.api.nvidia.com/nim/reference/nvidia-nemotron-3-nano-omni-30b-a3b-reasoning
      toolCalling: true,
      supportsReasoning: true,
      supportedThinkingEfforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
      reasoningEffortNoneHandling: "native",
      supportsVision: true,
    },
    { id: "nvidia/nemotron-3.5-content-safety", name: "Nemotron 3.5 Content Safety" },
  ],
};
