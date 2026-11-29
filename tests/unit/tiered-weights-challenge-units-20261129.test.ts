/**
 * CHALLENGER unit cases for open-sse/services/autoCombo/tieredSelection.ts (builder branch
 * feat/tiered-quality-speed-20261129). Pure functions only; the production-path cases live in
 * tiered-weights-challenge-20261129.test.ts.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  computeSpeedEvidence,
  explorationBucket,
  normalizeQuality,
  normalizeSpeeds,
  tieredScore,
  tieredSettings,
} from "../../open-sse/services/autoCombo/tieredSelection.ts";

const winnerOf = (
  tier: "simple" | "medium" | "complex",
  pool: Array<{ id: string; q: number; p50: number | null }>
) => {
  const best = Math.max(...pool.map((c) => c.q));
  const s = normalizeSpeeds(pool.map((c) => c.p50));
  return pool
    .map((c, i) => ({ id: c.id, score: tieredScore(tier, normalizeQuality(c.q, best), s[i]) }))
    .sort((a, b) => b.score - a.score)[0].id;
};

test("U1 speed normalisation: a dominated SLOW candidate must not flip the winner (IIA)", () => {
  const A = { id: "A", q: 0.941, p50: 2_000 };
  const B = { id: "B", q: 0.92, p50: 1_500 };
  const C = { id: "C", q: 0.776, p50: 60_000 }; // worse AND slower than both: irrelevant
  for (const tier of ["simple", "medium", "complex"] as const) {
    assert.equal(winnerOf(tier, [A, B, C]), winnerOf(tier, [A, B]), `tier ${tier}`);
  }
});

test("U2 speed normalisation: unknown speed is neutral, never NaN, with 0, 1 or 2 measured", () => {
  for (const input of [
    [null, null],
    [1_000, null],
    [1_000, 1_000, null],
    [0, -5, NaN as unknown as number, null],
  ]) {
    const out = normalizeSpeeds(input);
    assert.equal(out.length, input.length);
    for (const v of out)
      assert.ok(Number.isFinite(v) && v >= 0 && v <= 1, JSON.stringify({ input, out }));
  }
});

test("U3 quality normalisation: NaN/Infinity inputs never produce NaN", () => {
  for (const [s, b] of [
    [NaN, 0.9],
    [0.9, NaN],
    [Infinity, 0.9],
    [0.9, -Infinity],
  ]) {
    const v = normalizeQuality(s, b);
    assert.ok(Number.isFinite(v) && v >= 0 && v <= 1);
  }
});

test("U4 speed evidence: empty 200s, failures, canary rows and future rows are not speed", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  const at = (min: number) => new Date(now - min * 60_000).toISOString();
  const rows = [
    // failures and a canary burst for X
    ...Array.from({ length: 5 }, (_, i) => ({
      provider: "p",
      model: "X",
      success: false,
      latencyMs: 100,
      requestClass: "c0s",
      timestamp: at(i + 1),
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      provider: "p",
      model: "X",
      success: true,
      latencyMs: 100,
      source: "routing-canary",
      requestClass: "c0s",
      timestamp: at(i + 1),
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      provider: "p",
      model: "X",
      success: true,
      latencyMs: 100,
      requestClass: "c0s",
      timestamp: new Date(now + (i + 1) * 60_000).toISOString(),
    })),
  ];
  const ev = computeSpeedEvidence(rows, { requestClass: "c0s", now, excludeRoutingCanary: true });
  assert.equal(ev.get("p/X"), undefined);
});

test("U5 speed evidence for a chat request is not read from tool-class rows", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  const at = (min: number) => new Date(now - min * 60_000).toISOString();
  const rows = Array.from({ length: 30 }, (_, i) => ({
    provider: "p",
    model: "Y",
    success: true,
    latencyMs: 14_000,
    requestClass: "t2s",
    timestamp: at(i + 1),
  }));
  const ev = computeSpeedEvidence(rows, { requestClass: "c0n", now });
  // Chat request: tool-family rows describe a different workload.
  assert.equal(ev.get("p/Y"), undefined, JSON.stringify(ev.get("p/Y")));
});

test("U6 settings: garbage and negative values fall back; exploration is capped", () => {
  const s = tieredSettings({
    ROUTING_TIERED_WEIGHTS: "1",
    ROUTING_TIERED_EXPLORATION: "0.9",
    ROUTING_TIERED_SIMPLE_FLOOR: "-1",
  });
  assert.equal(s.enabled, true);
  assert.ok(s.explorationShare <= 0.2);
  assert.ok(s.simpleQualityFloor > 0);
  for (const raw of ["", "0", "false", "off", "no", "2", "tru", " 1x"]) {
    assert.equal(tieredSettings({ ROUTING_TIERED_WEIGHTS: raw }).enabled, false, raw);
  }
});

test("U7 exploration bucket is uniform: 5% share hits 4..6% of 20k keys", () => {
  let hits = 0;
  const N = 20_000;
  for (let i = 0; i < N; i++) if (explorationBucket(`req-${i}`) < 0.05) hits++;
  assert.ok(hits / N > 0.04 && hits / N < 0.06, String(hits / N));
});

test("U8 pipeline: prompt-cache affinity (on by default) reshuffles the escalation tail of every request with a prefix", async () => {
  // targetResolution.ts still runs applyPromptCacheStage after a tiered order (only the task-aware
  // reorder is skipped). It keeps the first target and orders the REST by rendezvous hash, so the
  // MEDIUM escalation tail, below-floor-last and failure-demoted-last are lost for any request
  // with a system prompt, earlier turns or a prompt_cache_key (Cammy and every terminal client).
  const { applyPromptCacheAffinity } =
    await import("../../open-sse/services/combo/promptCacheAffinity.ts");
  const t = (key: string) =>
    ({
      kind: "model",
      stepId: key,
      executionKey: key,
      modelStr: key,
      provider: key.split("/")[0],
      providerId: null,
      connectionId: null,
    }) as never;
  // Tiered SIMPLE output: winner, MEDIUM-ranked escalation, then below-floor, then failure-demoted.
  const tiered = [
    "gemini/flash",
    "claude/opus",
    "claude/sonnet",
    "codex/sol",
    "nvidia/gemma-below-floor",
    "nvidia/kimi-just-stalled",
  ].map(t);
  let scrambled = 0;
  for (let i = 0; i < 50; i++) {
    const body = {
      messages: [
        { role: "system", content: `You are Cammy #${i}` },
        { role: "user", content: "hi" },
      ],
    };
    const out = applyPromptCacheAffinity(tiered, body, true);
    if (!out.applied) continue;
    const tail = out.targets
      .map((x: { executionKey: string }) => x.executionKey)
      .filter((k: string) => k !== "gemini/flash");
    if (
      tail.join() !==
      [
        "claude/opus",
        "claude/sonnet",
        "codex/sol",
        "nvidia/gemma-below-floor",
        "nvidia/kimi-just-stalled",
      ].join()
    )
      scrambled++;
  }
  assert.equal(
    scrambled,
    0,
    `escalation tail reordered by cache affinity on ${scrambled}/50 prefixed requests`
  );
});
