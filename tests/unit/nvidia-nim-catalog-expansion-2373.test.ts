import test from "node:test";
import assert from "node:assert/strict";

import { nvidiaProvider } from "../../open-sse/config/providers/registry/nvidia/index.ts";

// Port of decolua/9router#2373 ("fix(nvidia): expand NIM chat model catalog"). Upstream's
// PR also added a per-model `thinkingFormat`/`kind` capability shape in a legacy
// open-sse/providers/capabilities.js file that has no equivalent in OmniRoute — reasoning
// translation here is per-PROVIDER (open-sse/translator/paramSupport.ts,
// executors/default.ts, both gated on `this.provider === "nvidia"`), not per-model, so
// only the catalog (RegistryModel.supportsReasoning/supportsVision) needed porting.
// Embedding/ASR/TTS entries from the same upstream PR are already covered by
// open-sse/config/embeddingRegistry.ts and audioRegistry.ts, so they are not duplicated
// here. `minimaxai/minimax-m3` is intentionally excluded — see the #3329 guard
// (nvidia-minimax-m3-removed-3329.test.ts).
const modelIds = new Set(nvidiaProvider.models.map((m) => m.id));

test("#2373: NVIDIA NIM registry gains the newly-observed chat-completions models", () => {
  for (const id of [
    // 2026-12-03: pruned against upstream ground truth. 21 of the 22 ids
    // ported from decolua/9router#2373 now return 410 Gone and were removed
    // from the registry; only upstream-confirmed ids remain asserted.
    "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  ]) {
    assert.ok(modelIds.has(id), `expected nvidia registry to include ${id}`);
  }
});

test("#2373: reasoning-capable NVIDIA-hosted models are flagged supportsReasoning", () => {
  const reasoningIds = ["nvidia/nemotron-3-nano-omni-30b-a3b-reasoning"];
  for (const id of reasoningIds) {
    const model = nvidiaProvider.models.find((m) => m.id === id);
    assert.ok(model, `model ${id} must exist`);
    assert.equal(model?.supportsReasoning, true, `${id} must be supportsReasoning: true`);
  }
});

test("#2373/#3329: minimaxai/minimax-m3 stays excluded from the nvidia tier", () => {
  assert.ok(
    !modelIds.has("minimaxai/minimax-m3"),
    "minimaxai/minimax-m3 must not be re-added to the nvidia registry (404 upstream, #3329)"
  );
  // 2026-12-03: minimax-m2.7 also reached end-of-life upstream (410 Gone).
  assert.ok(!modelIds.has("minimaxai/minimax-m2.7"), "EOL minimaxai/minimax-m2.7 (410) removed");
  assert.ok(
    modelIds.has("minimaxai/minimax-m3.1-flash"),
    "minimaxai/minimax-m3.1-flash stays available"
  );
});

test("#2373: non-chat model kinds (NER/diffusion) from the upstream PR are not ported into the chat registry", () => {
  assert.ok(
    !modelIds.has("nvidia/gliner-pii"),
    "nvidia/gliner-pii is an NER/PII tagger, not a chat-completions model"
  );
  assert.ok(
    !modelIds.has("google/diffusiongemma-26b-a4b-it"),
    "google/diffusiongemma-26b-a4b-it is a diffusion model, not a chat-completions model"
  );
});
