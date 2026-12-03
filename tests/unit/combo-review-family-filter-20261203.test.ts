/**
 * Item 12: different-family review rule — unit tests for the eligibility filter.
 *
 * These tests cover the pure helpers in
 * `open-sse/services/combo/reviewFamilyFilter.ts`. Integration through the full
 * `resolveComboTargetPipeline` is covered by the existing combo fixtures.
 */
import test from "node:test";
import assert from "node:assert/strict";

const {
  parseReviewOfFamily,
  modelFamily,
  applyReviewFamilyFilter,
  withReviewDiversityHeader,
  REVIEW_HEADER,
  UNMET_HEADER,
} = await import("../../open-sse/services/combo/reviewFamilyFilter.ts");

function t(modelStr: string) {
  return {
    provider: "p",
    providerId: "p",
    modelStr,
    connectionId: null,
    allowedConnectionIds: null,
    executionKey: modelStr,
    stepId: null,
  } as unknown as Parameters<typeof applyReviewFamilyFilter>[0][number];
}

test("parseReviewOfFamily reads lowercased header value", () => {
  assert.equal(parseReviewOfFamily({ [REVIEW_HEADER]: "Anthropic" }), "anthropic");
  assert.equal(parseReviewOfFamily({ "X-Cammy-Review-Of": "openai" }), "openai");
});

test("parseReviewOfFamily collapses unknown values to 'other'", () => {
  assert.equal(parseReviewOfFamily({ [REVIEW_HEADER]: "pigeon" }), "other");
});

test("parseReviewOfFamily returns null when header is missing/blank/non-string", () => {
  assert.equal(parseReviewOfFamily({}), null);
  assert.equal(parseReviewOfFamily({ [REVIEW_HEADER]: "  " }), null);
  assert.equal(parseReviewOfFamily({ [REVIEW_HEADER]: 7 as unknown as string }), null);
  assert.equal(parseReviewOfFamily(null), null);
});

test("modelFamily derives family from model name (not provider prefix)", () => {
  assert.equal(modelFamily("anthropic/claude-opus-5"), "anthropic");
  assert.equal(modelFamily("github/claude-sonnet-4-6"), "anthropic");
  assert.equal(modelFamily("nvidia/claude-opus-5-fake"), "anthropic");
  assert.equal(modelFamily("gpt-5.6-sol-high"), "openai");
  assert.equal(modelFamily("openai/gpt-4o"), "openai");
  assert.equal(modelFamily("o3-mini"), "openai");
  assert.equal(modelFamily("google/gemini-3.5-flash"), "google");
  assert.equal(modelFamily("gemini-3-pro"), "google");
  assert.equal(modelFamily("meta-llama/llama-3-70b"), "meta");
  assert.equal(modelFamily("mistralai/mixtral-8x22b"), "mistral");
  assert.equal(modelFamily("nvidia/mistralai-mixtral-8x22b"), "mistral");
  assert.equal(modelFamily("deepseek/deepseek-v3"), "deepseek");
  assert.equal(modelFamily("qwen/qwen3-max"), "qwen");
  assert.equal(modelFamily("moonshotai/kimi-k3.1-pro"), "moonshot");
  assert.equal(modelFamily("stepfun-ai/step-5-preview"), "stepfun");
  assert.equal(modelFamily("nvidia/nemotron-3-ultra-550b-a55b"), "nvidia");
  assert.equal(modelFamily("xai/grok-4"), "xai");
  assert.equal(modelFamily(""), "other");
  assert.equal(modelFamily(undefined), "other");
  assert.equal(modelFamily("some-brand-new-pigeon-model"), "other");
});

test("applyReviewFamilyFilter drops same-family candidates before scoring", () => {
  const targets = [
    t("anthropic/claude-opus-5"),
    t("openai/gpt-5.6-sol-high"),
    t("google/gemini-3.5-flash"),
    t("github/claude-sonnet-4-6"), // same family, different provider
  ];
  const result = applyReviewFamilyFilter(targets, "anthropic");
  assert.equal(result.unmet, false);
  assert.equal(result.filteredFamily, "anthropic");
  assert.deepEqual(
    result.targets.map((x) => x.modelStr),
    ["openai/gpt-5.6-sol-high", "google/gemini-3.5-flash"]
  );
});

test("applyReviewFamilyFilter is a no-op when no family requested", () => {
  const targets = [t("anthropic/claude-opus-5"), t("openai/gpt-5.6-sol-high")];
  const result = applyReviewFamilyFilter(targets, null);
  assert.equal(result.unmet, false);
  assert.equal(result.targets.length, 2);
});

test("applyReviewFamilyFilter falls back with unmet when the pool would be empty", () => {
  const targets = [t("anthropic/claude-opus-5"), t("github/claude-sonnet-4-6")];
  const result = applyReviewFamilyFilter(targets, "anthropic");
  assert.equal(result.unmet, true);
  assert.equal(result.filteredFamily, "anthropic");
  assert.equal(result.targets.length, 2); // unfiltered fallback
});

test("applyReviewFamilyFilter preserves ranking for survivors", () => {
  // The filter must not reorder: it only drops. Caller's scoring runs after.
  const targets = [
    t("openai/gpt-5.6-sol-high"),
    t("anthropic/claude-opus-5"),
    t("google/gemini-3.5-flash"),
    t("nvidia/nemotron-3-ultra-550b-a55b"),
  ];
  const result = applyReviewFamilyFilter(targets, "anthropic");
  assert.deepEqual(
    result.targets.map((x) => x.modelStr),
    ["openai/gpt-5.6-sol-high", "google/gemini-3.5-flash", "nvidia/nemotron-3-ultra-550b-a55b"]
  );
});

test("withReviewDiversityHeader stamps 'satisfied' when served model is different family", () => {
  const res = new Response("ok", {
    status: 200,
    headers: { "x-omniroute-model": "openai/gpt-5.6-sol-high" },
  });
  const out = withReviewDiversityHeader(res, {
    requested: "anthropic",
    unmet: false,
    filtered: "anthropic",
  });
  assert.equal(out.headers.get(UNMET_HEADER), "satisfied");
});

test("withReviewDiversityHeader stamps 'unmet' when served model is same family despite filter pass", () => {
  const res = new Response("ok", {
    status: 200,
    headers: { "x-omniroute-model": "anthropic/claude-opus-5" },
  });
  const out = withReviewDiversityHeader(res, {
    requested: "anthropic",
    unmet: false,
    filtered: "anthropic",
  });
  assert.equal(out.headers.get(UNMET_HEADER), "unmet");
});

test("withReviewDiversityHeader stamps 'unmet' when fallback fired", () => {
  const res = new Response("ok", { status: 200 });
  const out = withReviewDiversityHeader(res, {
    requested: "anthropic",
    unmet: true,
    filtered: "anthropic",
  });
  assert.equal(out.headers.get(UNMET_HEADER), "unmet");
});

test("withReviewDiversityHeader is a no-op when request was not a review", () => {
  const res = new Response("ok", { status: 200 });
  const out = withReviewDiversityHeader(res, { requested: null });
  assert.equal(out.headers.get(UNMET_HEADER), null);
});

test("applyReviewFamilyFilter returns unmet when pool is empty and reviewOf is set", () => {
  const result = applyReviewFamilyFilter([], "anthropic");
  assert.equal(result.unmet, true);
  assert.equal(result.filteredFamily, "anthropic");
  assert.equal(result.targets.length, 0);
});

test("withReviewDiversityHeader stamps 'satisfied' when no served model header but filter says not unmet", () => {
  // Fallback: no x-omniroute-model header → cannot verify → trust the filter result
  const res = new Response("ok", { status: 200 });
  const out = withReviewDiversityHeader(res, {
    requested: "anthropic",
    unmet: false,
    filtered: "anthropic",
  });
  // modelFamily(null) → "other" ≠ "anthropic" → "satisfied"
  assert.equal(out.headers.get(UNMET_HEADER), "satisfied");
});
