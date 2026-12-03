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

// ── B: measure the instruction, not pasted data ──────────────────────────────

// Shape of the Busola extraction ask seen in call_logs (2026-12-03): a data fence holding a JSON
// payload full of scraped page text, then an instruction fence, then a trailer line.
function factsAsk(jsonChars: number, instruction: string): string {
  const scraped = {
    trip: { destination: "Istanbul" },
    pages: [{ text: `Security Get the KAYAK app tenant ${"x".repeat(jsonChars)}` }],
  };
  return [
    "<facts-aaaa1111>",
    "PUBLIC SOURCE DATA",
    "",
    JSON.stringify(scraped),
    "</facts-aaaa1111>",
    "",
    "<facts-bbbb2222>",
    instruction,
    "</facts-bbbb2222>",
    "",
    "Return only valid JSON matching complete system output contract.",
  ].join("\n");
}

test("B off (default): a big data block makes the ask complex by length", async () => {
  const { tieredTaskTier } = await mod();
  await withFlags({}, () => {
    assert.equal(
      tieredTaskTier(body(factsAsk(6000, "List the fares you can see."))).tier,
      "complex"
    );
  });
});

test("B on: pasted JSON and wrapper tags do not count; the short instruction decides", async () => {
  const { tieredTaskTier, askProse } = await mod();
  await withFlags({ ROUTING_TIER_ASK_PROSE: "1" }, () => {
    const ask = factsAsk(6000, "List the fares you can see.");
    const prose = askProse(ask);
    assert.ok(prose.length < 300, `prose ${prose.length}`);
    assert.ok(!prose.includes("KAYAK") && !prose.includes("<facts-"));
    assert.ok(prose.includes("List the fares you can see."));
    const t = tieredTaskTier(body(ask));
    assert.equal(t.tier, "medium");
    assert.ok(t.reasons.some((r) => r.startsWith("prose_chars:")));
  });
});

test("B on: an instruction that is itself heavy stays complex, with its own keyword as the reason", async () => {
  const { tieredTaskTier } = await mod();
  await withFlags({ ROUTING_TIER_ASK_PROSE: "1" }, () => {
    const instruction = `Analyze these retrieved stay product pages for this traveler. ${"Interpret published rates in their source context and keep every material qualifier. ".repeat(14)}`;
    const t = tieredTaskTier(body(factsAsk(6000, instruction)));
    assert.equal(t.tier, "complex");
    assert.ok(t.reasons.includes("heavy_keyword:analyze"));
    assert.ok(
      !t.reasons.some((r) => r.startsWith("critical_keyword")),
      "scraped words are excluded"
    );
  });
});

test("B on: small braces, unbalanced braces and code fences are handled and stay bounded", async () => {
  const { askProse } = await mod();
  await withFlags({ ROUTING_TIER_ASK_PROSE: "1" }, () => {
    assert.equal(askProse('use {"a":1} here'), 'use {"a":1} here', "a small JSON value is prose");
    const fenced = askProse("before\n```json\n" + "x".repeat(900) + "\n```\nafter");
    assert.ok(fenced.includes("before") && fenced.includes("after") && !fenced.includes("xxxx"));
    const started = Date.now();
    const hostile = askProse("{ ".repeat(200_000) + "the real question");
    assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
    assert.ok(hostile.includes("the real question"));
    assert.equal(askProse(""), "");
  });
});

test("B and C together: pasted data and a bare keyword in a short instruction decide nothing", async () => {
  const { tieredTaskTier } = await mod();
  await withFlags({ ROUTING_TIER_ASK_PROSE: "1", ROUTING_TIER_KEYWORD_GUARD: "1" }, () => {
    const t = tieredTaskTier(body(factsAsk(6000, "Compare the two fares you can see.")));
    assert.equal(t.tier, "medium");
    assert.ok(t.reasons.includes("keyword_guarded:compare"));
  });
});
