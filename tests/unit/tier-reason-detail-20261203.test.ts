import test from "node:test";
import assert from "node:assert/strict";

const body = (ask: string) => ({
  stream: false,
  system: "You are a planner.",
  messages: [{ role: "user", content: ask }],
});

test("complex tier lists which rule fired, complex_ask stays first", async () => {
  const { tieredTaskTier, COMPLEX_ASK_MIN_CHARS } =
    await import("../../open-sse/services/taskAwareRouting.ts");

  const len = tieredTaskTier(body("x".repeat(COMPLEX_ASK_MIN_CHARS + 5)));
  assert.equal(len.tier, "complex");
  assert.equal(len.reasons[0], "complex_ask");
  assert.ok(len.reasons.includes(`ask_length:${COMPLEX_ASK_MIN_CHARS + 5}`));
  assert.ok(!len.reasons.some((r) => r.startsWith("heavy_keyword")));

  const heavy = tieredTaskTier(body("Plan a trip and compare two hotels near the station"));
  assert.equal(heavy.tier, "complex");
  assert.deepEqual(heavy.reasons.slice(0, 2), ["complex_ask", "heavy_keyword:compare"]);
  assert.equal(heavy.reasons[2], "heavy_context:Plan a trip and compare two hotels near the station");

  const critical = tieredTaskTier(body("what is the security situation in town"));
  assert.ok(critical.reasons.includes("critical_keyword:security"));

  const cue = tieredTaskTier(body("Please design a three day route"));
  assert.ok(cue.reasons.includes("heavy_keyword:design"));
  assert.ok(cue.reasons.includes("operation_cue:please design"));
});

test("tier decisions are unchanged and non-complex reasons are untouched", async () => {
  const { tieredTaskTier } = await import("../../open-sse/services/taskAwareRouting.ts");
  assert.deepEqual(tieredTaskTier(body("thanks")).reasons, ["simple_ask"]);
  assert.equal(tieredTaskTier(body("thanks")).tier, "simple");
  assert.deepEqual(tieredTaskTier(body("fix the failing test in parser.ts")).reasons, [
    "medium_ask",
  ]);
});

test("keyword context is a short single-line window with ellipses, capped each side", async () => {
  const { tieredTaskTier } = await import("../../open-sse/services/taskAwareRouting.ts");
  const pad = "word ".repeat(40);
  const t = tieredTaskTier(body(`${pad}\n\nplease   analyze\tthis ${pad}`));
  const ctx = t.reasons.find((r) => r.startsWith("heavy_context:"))!;
  assert.ok(ctx.startsWith("heavy_context:…"), ctx);
  assert.ok(ctx.endsWith("…"), ctx);
  assert.ok(ctx.includes("analyze"), ctx);
  assert.ok(!/[\n\t]| {2}/.test(ctx), "whitespace is collapsed");
  assert.ok(ctx.length <= "heavy_context:".length + 30 + "analyze".length + 30 + 2, ctx.length);

  const crit = tieredTaskTier(body("what is the security situation in town"));
  assert.ok(crit.reasons.includes("critical_context:what is the security situation in town"));

  const none = tieredTaskTier(body("x".repeat(4100)));
  assert.ok(!none.reasons.some((r) => r.includes("_context:")), "length-only has no snippet");
});
