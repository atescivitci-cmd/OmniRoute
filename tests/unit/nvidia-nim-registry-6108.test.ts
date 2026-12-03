import test from "node:test";
import assert from "node:assert/strict";

import { nvidiaProvider } from "../../open-sse/config/providers/registry/nvidia/index.ts";

// Regression guard #6108, refreshed 2026-12-03 against upstream ground truth
// (GET https://integrate.api.nvidia.com/v1/models -> 31 live ids, plus direct
// chat-completions probes). The previous expectations had themselves gone
// stale: z-ai/glm-5.2 now returns 410 Gone, as does the bulk of the registry.
// Only ids confirmed present upstream may be asserted as live here.
const modelIds = new Set(nvidiaProvider.models.map((m) => m.id));

test("#6108: NVIDIA NIM registry contains refreshed live models", () => {
  for (const id of [
    "z-ai/glm-5.3-flash",
    "minimaxai/minimax-m3.1-flash",
    "nvidia/nemotron-3-ultra-550b-a55b",
  ]) {
    assert.ok(modelIds.has(id), `${id} must be present`);
  }
});

test("#6108: NVIDIA NIM registry no longer lists EOL z-ai models", () => {
  assert.ok(!modelIds.has("z-ai/glm-5.1"), "EOL z-ai/glm-5.1 must be removed");
  assert.ok(!modelIds.has("z-ai/glm-5.2"), "EOL z-ai/glm-5.2 (410) must be removed");
});
