import test from "node:test";
import assert from "node:assert/strict";

const body = (ask: string) => ({
  stream: false,
  system: "You are a planner.",
  messages: [{ role: "user", content: ask }],
});
const ENV = ["ROUTING_TIER_KEYWORD_GUARD", "ROUTING_TIER_ASK_PROSE"] as const;
function withFlags(
  on: Partial<Record<(typeof ENV)[number], string>>,
  fn: () => void | Promise<void>
) {
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  Object.assign(process.env, on);
  const restore = () => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  return Promise.resolve(fn()).finally(restore);
}
const mod = () => import("../../open-sse/services/taskAwareRouting.ts");

// Row shapes seen in routing_decisions after PRs #88 and #91 (2026-12-03).
const SCRAPED = `Badges & Certificates Security Get the KAYAK app ${"filler words about flights ".repeat(5)}`;

test("C off (default): a bare keyword still makes a short ask complex", async () => {
  const { tieredTaskTier } = await mod();
  await withFlags({}, () => {
    assert.equal(tieredTaskTier(body("what is the security situation in town")).tier, "complex");
    assert.equal(tieredTaskTier(body("Plan a trip and compare two hotels")).tier, "complex");
  });
});

test("C on: a bare keyword in a short ask no longer decides complexity, and says so", async () => {
  const { tieredTaskTier } = await mod();
  await withFlags({ ROUTING_TIER_KEYWORD_GUARD: "1" }, () => {
    const t = tieredTaskTier(body("what is the security situation in town"));
    assert.equal(t.tier, "medium");
    assert.deepEqual(t.reasons, ["medium_ask", "keyword_guarded:security"]);
    const c = tieredTaskTier(body("Plan a trip and compare two hotels"));
    assert.equal(c.tier, "medium");
    assert.ok(c.reasons.includes("keyword_guarded:compare"));
  });
});

test("C on: operation cue and length rules are unchanged", async () => {
  const { tieredTaskTier, COMPLEX_ASK_MIN_CHARS } = await mod();
  await withFlags({ ROUTING_TIER_KEYWORD_GUARD: "1" }, () => {
    const cue = tieredTaskTier(body("Please design a three day route"));
    assert.equal(cue.tier, "complex");
    assert.ok(cue.reasons.includes("operation_cue:please design"));
    const len = tieredTaskTier(body("x".repeat(COMPLEX_ASK_MIN_CHARS + 1)));
    assert.equal(len.tier, "complex");
    assert.ok(len.reasons.some((r) => r.startsWith("ask_length:")));
  });
});

test("C on: a keyword still counts once the ask is long enough to be real work", async () => {
  const { tieredTaskTier, KEYWORD_MIN_ASK_CHARS } = await mod();
  await withFlags({ ROUTING_TIER_KEYWORD_GUARD: "1" }, () => {
    const ask = `Compare these options. ${"detail ".repeat(Math.ceil(KEYWORD_MIN_ASK_CHARS / 7))}`;
    const t = tieredTaskTier(body(ask));
    assert.equal(t.tier, "complex");
    assert.ok(t.reasons.includes("heavy_keyword:compare"));
  });
});

test("C on: scraped-page words alone (security, tenant) in a mid-size ask do not decide", async () => {
  const { tieredTaskTier } = await mod();
  await withFlags({ ROUTING_TIER_KEYWORD_GUARD: "1" }, () => {
    const t = tieredTaskTier(body(`List the fares you see. ${SCRAPED}`));
    assert.equal(t.tier, "medium");
    assert.ok(t.reasons.some((r) => r.startsWith("keyword_guarded:")));
  });
});
