import test from "node:test";
import assert from "node:assert/strict";

// ROUTING_TIER_OUTPUT_CONTRACT_GUARD (option 3 of the analyze-rule scope, 2026-12-03).
// The two Busola rows (2026-12-02 02:38Z and 2026-12-03 07:01:39Z) were untruncated in the call log;
// these fixtures are SYNTHETIC reproductions of their shape (wrapper tags, a large JSON data block,
// a ~1.9 KB extraction instruction with a heavy word, a machine-only contract), not copies.

const body = (ask: string) => ({
  stream: false,
  system: "You are a planner.",
  messages: [{ role: "user", content: ask }],
});
const ENV = [
  "ROUTING_TIER_KEYWORD_GUARD",
  "ROUTING_TIER_ASK_PROSE",
  "ROUTING_TIER_OUTPUT_CONTRACT_GUARD",
] as const;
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
// The live configuration on the Mac Studio: B and C on.
const LIVE = { ROUTING_TIER_KEYWORD_GUARD: "1", ROUTING_TIER_ASK_PROSE: "1" };
const LIVE_PLUS = { ...LIVE, ROUTING_TIER_OUTPUT_CONTRACT_GUARD: "1" };

const page = (i: number) =>
  `{"ref":"p${i}","url":"https://example.test/offers/${i}","title":"Offers ${i}","observedAt":"2026-12-03T07:01:06.571Z","spans":[{"id":"q0","text":"Offer ${i} from $${100 + i}"}],"prices":[{"id":"pr0","text":"$${100 + i}"}],"links":[]}`;
const DATA_BLOCK = `{"trip":{"destination":"Istanbul","travelers":2},"pages":[${[1, 2, 3, 4, 5, 6, 7, 8].map(page).join(",")}]}`;
const INSTRUCTION = [
  "Analyze these retrieved flight product pages for this traveler. Interpret relevant published base rates and units in their actual source context, retaining every material qualifier; return only evidence-backed offers, with missing coverage left unknown.",
  "Emit compact single-line JSON, without indentation or blank lines. Select priceRef from this page's prices array for the applicable actual price; do not output amount or currency. Use its spanRef for the price context; productRef may select a separate exact product heading, unitRef an actual separate unit statement, applicabilityRef material conditions.",
  "Do not select a page introduction unless it actually contains the price. Do not generate quotations. Each reference is resolved and verified against its own page. Use the offered basis enum for this component. Use null for unsupported scope; emit fare only when the supplied fields include it, with null when unsupported.",
  "Table prices are bound by tools to their exact numeric cell and column currency header. The server supplies the visited URL, product title and component from pageRef. Return at most one relevant base offer per page. Keep each offer's pageRef and all its quotations tied to that same page; never join evidence across pages.",
  "Complete every required field; use null for every unsupported source scope value. Analyze the retrieved flight product pages for this traveler and return only source-backed offers.",
].join(" ");
const CONTRACT = "Return only valid JSON matching complete system output contract.";
const wrap = (data: string, instruction: string, tail: string) =>
  `<facts-9c0bfe7b>\nPUBLIC SOURCE DATA\n\n${data}\n\n${instruction}\n</facts-9c0bfe7b>\n\n${tail}`.trim();

// 07:01:39Z shape: data block, instruction after it.
const ROW_0701 = wrap(DATA_BLOCK, INSTRUCTION, CONTRACT);
// 02:38Z shape: the data block arrived compressed to a marker line plus leftover fragments.
const ROW_0238 = wrap(
  `[859 items compressed to 440 (from 1 source line). Retrieve more: hash=4a986a85a5ef1276e1dcee1f]\n\n${DATA_BLOCK}`,
  INSTRUCTION,
  CONTRACT
);

test("fixtures have the production shape: long prose, heavy word, big paste removed", async () => {
  const { askProse } = await mod();
  for (const row of [ROW_0701, ROW_0238]) {
    const prose = askProse(row);
    assert.ok(prose.length >= 1000, `prose ${prose.length}`);
    assert.ok(row.length - prose.length >= 500, `removed ${row.length - prose.length}`);
    assert.ok(/analy[sz]e/i.test(prose));
  }
});

test("flag off (default, live B and C on): the Busola Analyze asks stay complex, exactly as today", async () => {
  const { tieredTaskTier } = await mod();
  for (const flags of [LIVE, { ...LIVE, ROUTING_TIER_OUTPUT_CONTRACT_GUARD: "0" }]) {
    await withFlags(flags, () => {
      for (const row of [ROW_0701, ROW_0238]) {
        const t = tieredTaskTier(body(row));
        assert.equal(t.tier, "complex");
        assert.ok(t.reasons.includes("heavy_keyword:analyze"));
        assert.ok(!t.reasons.some((r) => r.startsWith("output_contract_guard")));
      }
    });
  }
});

test("flag on: both Busola Analyze asks drop to medium and say why", async () => {
  const { tieredTaskTier } = await mod();
  await withFlags(LIVE_PLUS, () => {
    for (const row of [ROW_0701, ROW_0238]) {
      const t = tieredTaskTier(body(row));
      assert.equal(t.tier, "medium");
      assert.equal(t.reasons[0], "medium_ask");
      assert.ok(t.reasons.includes("output_contract_guard:analyze"), t.reasons.join("|"));
      assert.ok(t.reasons.some((r) => r.startsWith("prose_chars:")));
      assert.ok(!t.reasons.some((r) => r.startsWith("keyword_guarded")));
    }
  });
});

test("flag on: a heavy word with NO machine-only contract stays complex", async () => {
  const { tieredTaskTier } = await mod();
  const prose = INSTRUCTION.replace(
    "Emit compact single-line JSON, without indentation or blank lines.",
    "Write the answer for a person."
  );
  const row = wrap(DATA_BLOCK, prose, "Summarize the findings in a short report.");
  await withFlags(LIVE_PLUS, () => {
    const t = tieredTaskTier(body(row));
    assert.equal(t.tier, "complex");
    assert.ok(t.reasons.includes("heavy_keyword:analyze"));
  });
});

test("flag on: a machine-only contract with a SMALL paste (under 500 chars removed) stays complex", async () => {
  const { tieredTaskTier, askProse, CONTRACT_MIN_PASTE_CHARS } = await mod();
  const small = "```\n" + "x".repeat(300) + "\n```";
  const ask = `${small}\n${INSTRUCTION}\n${CONTRACT}`;
  assert.ok(ask.length - askProse(ask).length < CONTRACT_MIN_PASTE_CHARS);
  await withFlags(LIVE_PLUS, () => {
    const t = tieredTaskTier(body(ask));
    assert.equal(t.tier, "complex");
    assert.ok(t.reasons.includes("heavy_keyword:analyze"));
    assert.ok(!t.reasons.some((r) => r.startsWith("output_contract_guard")));
  });
});

test("flag on: a critical word keeps the ask complex even with contract and big paste", async () => {
  const { tieredTaskTier } = await mod();
  const row = wrap(
    DATA_BLOCK,
    `${INSTRUCTION} Flag any vulnerability you see in the page text.`,
    CONTRACT
  );
  await withFlags(LIVE_PLUS, () => {
    const t = tieredTaskTier(body(row));
    assert.equal(t.tier, "complex");
    assert.ok(t.reasons.includes("critical_keyword:vulnerability"));
  });
  // critical only (no heavy word at all): unchanged
  const only = wrap(
    DATA_BLOCK,
    "List every security notice you find. " + "Filler detail. ".repeat(80),
    CONTRACT
  );
  await withFlags(LIVE_PLUS, () => {
    assert.equal(tieredTaskTier(body(only)).tier, "complex");
  });
});

test("flag on: a contract that exists only inside pasted data does not count", async () => {
  const { tieredTaskTier } = await mod();
  const data = `{"note":"Return only valid JSON, no prose","pages":[${[1, 2, 3, 4, 5, 6].map(page).join(",")}]}`;
  const row = wrap(
    data,
    INSTRUCTION.replace("Emit compact single-line JSON", "Write plain sentences").replace(
      "return only source-backed offers",
      "describe the offers"
    ),
    "Thanks."
  );
  await withFlags(LIVE_PLUS, () => {
    const t = tieredTaskTier(body(row));
    assert.equal(t.tier, "complex");
  });
});

test("flag on: a leading operation cue and the length rule are unchanged", async () => {
  const { tieredTaskTier, COMPLEX_ASK_MIN_CHARS } = await mod();
  await withFlags(LIVE_PLUS, () => {
    const cue = tieredTaskTier(body(`Analyze these pages.\n${DATA_BLOCK}\n${CONTRACT}`));
    assert.equal(cue.tier, "complex");
    assert.ok(cue.reasons.some((r) => r.startsWith("operation_cue:")));
    const long = tieredTaskTier(
      body(
        wrap(DATA_BLOCK, INSTRUCTION + " ".repeat(10) + "y".repeat(COMPLEX_ASK_MIN_CHARS), CONTRACT)
      )
    );
    assert.equal(long.tier, "complex");
    assert.ok(long.reasons.some((r) => r.startsWith("ask_length:")));
  });
});

test("KNOWN TRADEOFF: a genuine 'analyze this codebase, return only JSON' with a big paste drops to medium", async () => {
  const { tieredTaskTier } = await mod();
  const code =
    "```ts\n" + "export function handler(req: Request) { return route(req); }\n".repeat(20) + "```";
  const ask = `Here is the repository. ${"Context line about the repository layout. ".repeat(26)}\n${code}\nPlease analyze this codebase for dead modules and return only valid JSON listing them.`;
  await withFlags(LIVE, () => {
    const off = tieredTaskTier(body(ask));
    assert.equal(off.tier, "complex");
    assert.ok(
      off.reasons.includes("heavy_keyword:analyze") ||
        off.reasons.includes("heavy_keyword:codebase")
    );
  });
  await withFlags(LIVE_PLUS, () => {
    const on = tieredTaskTier(body(ask));
    assert.equal(
      on.tier,
      "medium",
      "documented tradeoff: contract plus paste is treated as extraction"
    );
    assert.ok(on.reasons.some((r) => r.startsWith("output_contract_guard:")));
  });
});

test("flag on without ROUTING_TIER_ASK_PROSE: the rule still reads the prose, not the paste", async () => {
  const { tieredTaskTier } = await mod();
  const short = `Compare the offers.\n`; // no leading cue match issue: compare is a cue only at the start
  const ask = `Pages follow.\n${DATA_BLOCK}\nPlease compare the offers on these pages and respond with only JSON.`;
  assert.ok(ask.length < 4000 && short);
  await withFlags({}, () => assert.equal(tieredTaskTier(body(ask)).tier, "complex"));
  await withFlags({ ROUTING_TIER_OUTPUT_CONTRACT_GUARD: "1" }, () => {
    const t = tieredTaskTier(body(ask));
    assert.equal(t.tier, "medium");
    assert.ok(t.reasons.includes("output_contract_guard:compare"));
  });
});

test("flag values: only 1/true/yes/on enable it", async () => {
  const { isTierOutputContractGuardEnabled } = await mod();
  for (const [v, want] of [
    ["1", true],
    ["true", true],
    ["YES", true],
    ["on", true],
    ["0", false],
    ["off", false],
    ["", false],
    ["maybe", false],
  ] as const) {
    await withFlags({ ROUTING_TIER_OUTPUT_CONTRACT_GUARD: v }, () => {
      assert.equal(isTierOutputContractGuardEnabled(), want, v);
    });
  }
});

test("regression: with the flag off (unset, 0) every ask in a mixed battery classifies identically to flag-on-without-contract", async () => {
  const { tieredTaskTier } = await mod();
  const battery = [
    "hi",
    "what is the weather in Boston",
    "what is the security situation in town",
    "Plan a trip and compare two hotels",
    "Please design a three day route",
    `Compare these options. ${"detail ".repeat(160)}`,
    `List the fares you see. Badges & Certificates Security Get the KAYAK app ${"filler ".repeat(30)}`,
    wrap(DATA_BLOCK, "Summarize the page for a person in three sentences.", "Thanks."),
    wrap(
      DATA_BLOCK,
      INSTRUCTION.replace(/Emit compact single-line JSON/, "Write sentences").replace(
        "return only source-backed offers",
        "describe them"
      ),
      "Be brief."
    ),
    "x".repeat(5000),
    'Return only valid JSON for {"a":1}',
    "Refactor the router and return only JSON",
  ];
  const results: Record<string, unknown[]> = { unset: [], zero: [], onNoContract: [] };
  await withFlags(LIVE, () => battery.forEach((a) => results.unset.push(tieredTaskTier(body(a)))));
  await withFlags({ ...LIVE, ROUTING_TIER_OUTPUT_CONTRACT_GUARD: "0" }, () =>
    battery.forEach((a) => results.zero.push(tieredTaskTier(body(a))))
  );
  await withFlags(LIVE_PLUS, () =>
    battery.forEach((a) => results.onNoContract.push(tieredTaskTier(body(a))))
  );
  assert.deepEqual(results.zero, results.unset);
  // Flag on may differ ONLY where a contract and a 500-char paste are both present; none of these has both.
  assert.deepEqual(results.onNoContract, results.unset);
  // and the same battery with B and C off
  const a: unknown[] = [];
  const b: unknown[] = [];
  await withFlags({}, () => battery.forEach((x) => a.push(tieredTaskTier(body(x)))));
  await withFlags({ ROUTING_TIER_OUTPUT_CONTRACT_GUARD: "0" }, () =>
    battery.forEach((x) => b.push(tieredTaskTier(body(x))))
  );
  assert.deepEqual(b, a);
});

test("hasMachineOutputContract: positives and negatives", async () => {
  const { hasMachineOutputContract } = await mod();
  const yes = [
    "Return only valid JSON matching the schema.",
    "return ONLY JSON",
    "Respond with only a JSON object.",
    "Output JSON only.",
    "Emit compact single-line JSON, without indentation.",
    "Emit strict JSON.",
    "Respond with valid JSON.",
    "Reply with raw JSON",
    "Answer in JSON only, no prose.",
    "Give me the result as JSON. No prose.",
    "Produce just the JSON array and nothing else, as JSON.",
  ];
  const no = [
    "Return a JSON summary of the tradeoffs in plain sentences.",
    "Explain how JSON parsing works.",
    "Return only the three most relevant points.",
    "No prose please, just talk to me.",
    "Write a report. Only the JSON spec is attached.",
    "Return the results in a table.",
    "I like JSON. Output a poem.",
  ];
  for (const t of yes) assert.equal(hasMachineOutputContract(t), true, t);
  for (const t of no) assert.equal(hasMachineOutputContract(t), false, t);
});

test("hasMachineOutputContract stays linear-ish on pathological input", async () => {
  const { hasMachineOutputContract } = await mod();
  const nasty = [
    "return ".repeat(2000),
    "json ".repeat(4000),
    `output ${"only ".repeat(3000)}`,
    "emit valid ".repeat(2000),
  ];
  const t0 = Date.now();
  for (const s of nasty) hasMachineOutputContract(s);
  assert.ok(Date.now() - t0 < 500, `took ${Date.now() - t0} ms`);
});
