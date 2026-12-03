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
  assert.deepEqual(heavy.reasons, ["complex_ask", "heavy_keyword:compare"]);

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
