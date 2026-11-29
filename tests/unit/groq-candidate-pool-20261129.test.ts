/**
 * Groq in the auto-combo candidate pool (2026-11-29).
 *
 * Live report: in the latest 200 routing decisions groq never appeared in `alternatives`, only in
 * 6 `capability_mismatch_vision` exclusions, so it looked dropped before ranking. A read-only
 * replay of the live candidate pipeline (snapshot of the live database, live routing flags) showed
 * it is NOT dropped: both visible groq models (openai/gpt-oss-120b, openai/gpt-oss-20b) pass
 * expansion, assembly, zero-cost (cash class free) and request compatibility, and are ranked 33rd
 * and 35th of 54 on quality. The decision record kept only the next five alternatives, so a
 * provider ranked below sixth was invisible. The record now carries `rankedCount`,
 * `providerRanks` (best position and count per provider) and `demoted`.
 *
 * These tests run the same shared pipeline on a fresh database: a model-free auto route whose
 * allowlist includes groq must rank groq models for a plain text request like any other free
 * provider, and the decision summary must show where groq landed.
 */
import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { resetDbInstance } from "@/lib/db/core";
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import { replaceSyncedAvailableModelsForConnection } from "../../src/lib/db/models.ts";
import { rankFitFirstFreeCandidates } from "../../open-sse/services/autoCombo/fitFirstPolicy.ts";
import { fairSelectionSettings } from "../../open-sse/services/autoCombo/fairSelectionSettings.ts";
import { deriveRequestClass } from "../../open-sse/services/autoCombo/requestClass.ts";
import {
  demoteAvoidedCandidates,
  demotedCandidates,
  summarizeProviderRanks,
} from "../../open-sse/services/autoCombo/failureEvidence.ts";

test.after(() => resetDbInstance());

const ROUTE = {
  name: "groq-route-test",
  strategy: "auto",
  models: [],
  allowedProviders: ["claude", "groq"],
  config: {
    explorationRate: 0,
    selectionPolicy: "fit-first-free",
    zeroAdditionalCostProviders: ["claude", "groq"],
  },
};
const TEXT = {
  stream: false,
  messages: [{ role: "user", content: "Summarize why the sky is blue in two sentences." }],
};

let seeded = false;
async function seed() {
  if (seeded) return;
  seeded = true;
  const groq = (await createProviderConnection({
    provider: "groq",
    authType: "apikey",
    name: "Groq",
    apiKey: "gsk-test-not-a-real-key",
    providerSpecificData: { cashClass: "free" },
  })) as { id: string };
  await replaceSyncedAvailableModelsForConnection("groq", groq.id, [
    { id: "openai/gpt-oss-120b", name: "GPT OSS 120B" },
    { id: "openai/gpt-oss-20b", name: "GPT OSS 20B" },
  ]);
  const claude = (await createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name: "Claude",
    accessToken: "test-access-token",
    providerSpecificData: { cashClass: "subscription" },
  })) as { id: string };
  await replaceSyncedAvailableModelsForConnection("claude", claude.id, [
    { id: "claude-opus-4-7", name: "Claude Opus 4.7" },
  ]);
}

async function rankRoute(body: Record<string, unknown>) {
  await seed();
  const { expandAutoComboCandidatePool, buildAutoCandidates } =
    await import("../../open-sse/services/combo.ts");
  const expanded = await expandAutoComboCandidatePool([], ROUTE);
  const candidates = await buildAutoCandidates(expanded, ROUTE.name, null, undefined, null, true, {
    requestClass: deriveRequestClass(body),
  });
  const decision = rankFitFirstFreeCandidates({
    candidates: candidates as never,
    body,
    zeroAdditionalCostProviders: ROUTE.config.zeroAdditionalCostProviders,
    settings: fairSelectionSettings({}),
  });
  return { expanded, candidates, decision };
}

test("a plain text request on a route allowing groq ranks the groq models as candidates", async () => {
  const { expanded, candidates, decision } = await rankRoute(TEXT);
  const groqIds = ["groq/openai/gpt-oss-120b", "groq/openai/gpt-oss-20b"];
  for (const modelStr of groqIds) {
    assert.ok(
      expanded.some((t) => t.modelStr === modelStr),
      `${modelStr} expanded`
    );
    assert.ok(
      candidates.some((c) => c.modelStr === modelStr),
      `${modelStr} assembled`
    );
    assert.ok(
      decision.ranked.some((e) => `${e.candidate.provider}/${e.candidate.model}` === modelStr),
      `${modelStr} ranked`
    );
  }
  assert.equal(
    decision.excluded.filter((e) => e.provider === "groq").length,
    0,
    "no groq model is excluded for a plain text request"
  );
  const ranks = summarizeProviderRanks(decision.ranked);
  assert.equal(ranks.groq?.candidates, 2);
  assert.ok(ranks.groq.bestRank >= 1 && ranks.groq.bestRank <= decision.ranked.length);
  assert.ok(ranks.claude);
});

test("vision requests exclude the text-only groq models with a recorded reason (the only live exclusion)", async () => {
  const { decision } = await rankRoute({
    stream: false,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "What is in this picture?" },
          { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
        ],
      },
    ],
  });
  const groqExcluded = decision.excluded.filter((e) => e.provider === "groq");
  assert.equal(groqExcluded.length, 2);
  assert.ok(groqExcluded.every((e) => e.reason === "capability_mismatch_vision"));
});

test("demoteAvoidedCandidates: stable, keeps the local-fallback tier first, strongest demotion last", () => {
  const entry = (provider: string, model: string, tier?: 1 | 2) => ({
    candidate: {
      provider,
      model,
      failureAvoidance: tier
        ? { tier, reason: tier === 2 ? "recent_stall" : "class_unreliable", requestClass: "c0n" }
        : null,
    },
  });
  const ranked = [
    entry("nvidia", "kimi", 2),
    entry("gemini", "flash", 1),
    entry("claude", "opus"),
    entry("groq", "gpt-oss-120b"),
    entry("ollama-local", "qwen"),
  ] as Parameters<typeof demoteAvoidedCandidates>[0];
  const localLast = (provider: string) => (provider === "ollama-local" ? 1 : 0);
  demoteAvoidedCandidates(ranked, localLast);
  assert.deepEqual(
    ranked.map((e) => e.candidate.model),
    ["opus", "gpt-oss-120b", "flash", "kimi", "qwen"]
  );
  assert.deepEqual(
    demotedCandidates(ranked).map((d) => [d.model, d.rank, d.reason]),
    [
      ["flash", 3, "class_unreliable"],
      ["kimi", 4, "recent_stall"],
    ]
  );
});
