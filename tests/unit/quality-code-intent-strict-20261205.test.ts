/**
 * ROUTING_QUALITY_CODE_INTENT_STRICT (Ates 2026-12-05, counterfactual replay first): a general ask
 * without tools was ranked on the CODING leaderboard because the legacy keyword classifier accepts
 * any code keyword as a substring ("let" in "complete", "class" in "first class"). Routing row
 * 15392 is the example. With the flag on, the keyword "code" intent picks the coding category only
 * with a strong code signal; with it off nothing changes.
 *
 * The decisive tests go through resolveAutoStrategyOrder (the production call site) and read the
 * routing decision it persists, so a guard that is not wired to the ranker cannot pass.
 */
import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getDbInstance, resetDbInstance } from "@/lib/db/core";
import { replaceModelIntelligenceBySource } from "../../src/lib/db/modelIntelligence.ts";
import {
  QUALITY_CATEGORY_PLAN,
  QUALITY_SOURCE,
  parseLeaderboardPage,
  transformQualitySnapshot,
} from "../../src/lib/qualityScoreSync.ts";
import { invalidateFitnessCache } from "../../open-sse/services/autoCombo/taskFitness.ts";
import {
  CODE_KEYWORDS,
  classifyWithConfig,
  DEFAULT_INTENT_CONFIG,
} from "../../open-sse/services/intentClassifier.ts";
import {
  STRONG_CODE_WORDS_EN,
  guardQualityIntent,
  isQualityCodeIntentStrictEnabled,
  strictCodeSignal,
} from "../../open-sse/services/autoCombo/qualityIntentGuard.ts";
import { resolveAutoStrategyOrder } from "../../open-sse/services/combo/resolveAutoStrategy.ts";

const SNAPSHOT = JSON.parse(
  fs.readFileSync(
    path.join(
      import.meta.dirname,
      "../fixtures/quality/lmarena-snapshot-20261122-live-models.json"
    ),
    "utf8"
  )
) as { categories: Record<string, Array<Record<string, unknown>>> };

replaceModelIntelligenceBySource(
  QUALITY_SOURCE,
  transformQualitySnapshot(
    Object.fromEntries(
      QUALITY_CATEGORY_PLAN.map(({ category }) => [
        category,
        parseLeaderboardPage(
          { rows: SNAPSHOT.categories[category].map((row) => ({ row })), num_rows_total: 0 },
          category
        ).rows,
      ])
    )
  )
);
invalidateFitnessCache();
test.after(() => resetDbInstance());

const FLAG = "ROUTING_QUALITY_CODE_INTENT_STRICT";
const ON = { [FLAG]: "1" };

// Asks shaped like the Busola rows that were misclassified (words only, no traveller content).
const BUSOLA_LIKE =
  'Update the plan. Return only valid JSON: {"status":"complete","summary":"..."}. ' +
  "Keep the complete system output, and first class is not needed. Various variables are important.";

// ── the signal ──────────────────────────────────────────────────────────────────────────
test("the legacy classifier calls the Busola-like ask code only because of substrings", () => {
  assert.equal(classifyWithConfig(BUSOLA_LIKE, DEFAULT_INTENT_CONFIG), "code");
  // "api" is inside "capital": the same substring defect on a plain question.
  assert.equal(classifyWithConfig("what is the capital of France", DEFAULT_INTENT_CONFIG), "code");
  assert.equal(
    classifyWithConfig("what is a good name for a dog", DEFAULT_INTENT_CONFIG),
    "simple"
  );
});

test("strong signal: fence, code-only English word, or a non-ASCII keyword", () => {
  assert.deepEqual(strictCodeSignal("see ```js\nfoo()\n```"), { strong: true, evidence: "fence" });
  assert.equal(strictCodeSignal("why does await foo() fail").strong, true);
  assert.equal(strictCodeSignal("a python script").strong, true);
  assert.equal(strictCodeSignal("这个函数有问题").strong, true);
  assert.equal(strictCodeSignal("esta función falla").strong, true);
});

test("ordinary English words that are code keywords never decide alone", () => {
  for (const text of [
    BUSOLA_LIKE,
    "return flight, first class, a package, the query, my function is planning",
    "let me import the important variables by default",
    "the complete classification of various defined things",
  ]) {
    assert.equal(strictCodeSignal(text).strong, false, text);
  }
});

test("whole words only: 'asynchronous' is not async, 'constant' is not const", () => {
  assert.equal(strictCodeSignal("an asynchronous constant debugger").strong, false);
  assert.equal(strictCodeSignal("a debug build").strong, true);
});

test("every strong word decides on its own (a removed word cannot go unnoticed)", () => {
  for (const word of STRONG_CODE_WORDS_EN) {
    assert.equal(strictCodeSignal(`please look at this ${word} thing`).strong, true, word);
  }
});

test("structural signals decide on their own, and the measured false-keep sources do not", () => {
  const code = [
    "why does getUser() return null",
    "undefined is not a function",
    "npm ERR! code ERESOLVE",
    "SELECT id, name FROM users WHERE id = 3",
    "the handler is x => x + 1",
    "here is the stack trace from production",
    "write a bash script that rotates logs",
    "write a Dockerfile for this service",
    "write a rust program that parses csv",
    "run this sql migration",
  ];
  for (const text of code) assert.equal(strictCodeSignal(text).strong, true, text);
  // Inline backtick spans and file paths were measured to re-flag brain-context text (8 and 10 of
  // 161 moved asks), so they are deliberately not signals.
  assert.equal(strictCodeSignal("read_email_inbox accepts a `query` argument").strong, false);
  assert.equal(strictCodeSignal("see https://example.com/page.html for details").strong, false);
});

test("the guard only narrows: a non-code intent is untouched whatever the text says", () => {
  const on = { ROUTING_QUALITY_CODE_INTENT_STRICT: "1" };
  assert.deepEqual(guardQualityIntent("medium", "no signal at all", undefined, on), {
    intent: "medium",
  });
  assert.deepEqual(guardQualityIntent("simple", "def x(): pass", undefined, on), {
    intent: "simple",
  });
});

test("the system prompt counts as a signal, the 'coding' alias is guarded, and every truthy flag spelling turns it on", () => {
  const on = { ROUTING_QUALITY_CODE_INTENT_STRICT: "1" };
  assert.equal(strictCodeSignal("a plain question", "You review typescript code").strong, true);
  assert.equal(guardQualityIntent("coding", "a plain question", undefined, on).intent, "medium");
  for (const v of ["1", "true", "yes", "on", " ON ", "True"]) {
    assert.equal(
      isQualityCodeIntentStrictEnabled({ ROUTING_QUALITY_CODE_INTENT_STRICT: v }),
      true,
      v
    );
  }
  for (const v of ["", "0", "false", "no", "off", "2"]) {
    assert.equal(
      isQualityCodeIntentStrictEnabled({ ROUTING_QUALITY_CODE_INTENT_STRICT: v }),
      false,
      v
    );
  }
});

test("scope contract: only the quality category reads the guarded intent", () => {
  const src = fs.readFileSync(
    path.join(import.meta.dirname, "../../open-sse/services/combo/resolveAutoStrategy.ts"),
    "utf8"
  );
  assert.match(src, /recordComboIntent\(combo\.name, intent\)/);
  assert.match(src, /mapIntentToTaskType\(intent\)/);
  assert.match(src, /fallbackIntent: qualityIntent\.intent/);
  assert.doesNotMatch(src, /mapIntentToTaskType\(qualityIntent/);
  assert.doesNotMatch(src, /recordComboIntent\(combo\.name, qualityIntent/);
});

// ── the guard ───────────────────────────────────────────────────────────────────────────
test("flag off (default): the intent is returned untouched", () => {
  assert.equal(isQualityCodeIntentStrictEnabled({}), false);
  assert.deepEqual(guardQualityIntent("code", BUSOLA_LIKE, undefined, {}), { intent: "code" });
  assert.deepEqual(guardQualityIntent("code", BUSOLA_LIKE, undefined, { [FLAG]: "0" }), {
    intent: "code",
  });
});

test("flag on: a keyword-only code intent becomes medium and says why", () => {
  const r = guardQualityIntent("code", BUSOLA_LIKE, undefined, ON);
  assert.equal(r.intent, "medium");
  assert.deepEqual(r.guard, { from: "code", to: "medium", reason: "no_strong_code_signal" });
});

test("flag on: a strong signal, or a non-code intent, is untouched", () => {
  assert.deepEqual(guardQualityIntent("code", "fix: ```py\nx=1\n```", undefined, ON), {
    intent: "code",
  });
  assert.deepEqual(guardQualityIntent("simple", BUSOLA_LIKE, undefined, ON), { intent: "simple" });
  assert.deepEqual(guardQualityIntent("reasoning", BUSOLA_LIKE, undefined, ON), {
    intent: "reasoning",
  });
});

test("the guard never throws", () => {
  assert.doesNotThrow(() => guardQualityIntent("code", undefined as never, undefined, ON));
  assert.doesNotThrow(() => guardQualityIntent(undefined as never, "x", undefined, ON));
});

// ── through the production entry point ───────────────────────────────────────────────────
const log = { info() {}, warn() {}, error() {}, debug() {} } as never;
const mkTarget = (provider: string, model: string) =>
  ({
    kind: "model",
    stepId: `s-${provider}-${model}`,
    executionKey: `${provider}>${model}`,
    modelStr: `${provider}/${model}`,
    provider,
    providerId: null,
    connectionId: null,
    weight: 1,
    label: null,
  }) as never;
const A = mkTarget("claude", "claude-opus-5-5");
const B = mkTarget("github", "claude-fable-5");
const cand = (entry: ReturnType<typeof mkTarget>) => {
  const t = entry as unknown as {
    stepId: string;
    executionKey: string;
    modelStr: string;
    provider: string;
  };
  return {
    kind: "model",
    stepId: t.stepId,
    executionKey: t.executionKey,
    modelStr: t.modelStr,
    provider: t.provider,
    model: t.modelStr.split("/").slice(1).join("/"),
    quotaRemaining: 100,
    quotaTotal: 100,
    circuitBreakerState: "CLOSED",
    costPer1MTokens: 1,
    p95LatencyMs: 100,
    latencyStdDev: 10,
    errorRate: 0,
  };
};

async function decisionFor(body: Record<string, unknown>, env: Record<string, string>) {
  const saved = { ...process.env };
  Object.assign(process.env, { ROUTING_QUALITY_FIRST: "1", ...env });
  try {
    getDbInstance().prepare("DELETE FROM routing_decisions").run();
    await resolveAutoStrategyOrder({
      orderedTargets: [A, B],
      body,
      combo: {
        id: "q-combo",
        name: "q-auto",
        config: {
          auto: {
            selectionPolicy: "fit-first-free",
            zeroAdditionalCostProviders: ["claude", "github"],
          },
        },
      },
      settings: null,
      config: {},
      relayOptions: null,
      resilienceSettings: { quotaPreflight: { enabled: false } },
      log,
      buildAutoCandidates: (async () => [cand(A), cand(B)]) as never,
      expandAutoCandidatePool: async () => [A, B],
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const row = getDbInstance()
      .prepare("SELECT factors_json FROM routing_decisions ORDER BY id DESC LIMIT 1")
      .get() as { factors_json: string } | undefined;
    assert.ok(row, "a routing decision was recorded");
    return JSON.parse(row.factors_json);
  } finally {
    for (const key of ["ROUTING_QUALITY_FIRST", ...Object.keys(env)]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}
const chat = (content: string) => ({
  stream: false,
  messages: [{ role: "user", content }],
});

test("production path, flag OFF: the Busola-like ask ranks on the coding leaderboard (the defect)", async () => {
  const f = await decisionFor(chat(BUSOLA_LIKE), {});
  assert.equal(f.taskType ?? "general", "general");
  assert.equal(f.winner.qualityCategory, "coding");
  assert.equal(f.qualityIntentGuard, undefined);
});

test("production path, flag ON: the same ask ranks on the overall leaderboard and records the guard", async () => {
  const f = await decisionFor(chat(BUSOLA_LIKE), ON);
  assert.equal(f.winner.qualityCategory, "default");
  assert.deepEqual(f.qualityIntentGuard, {
    from: "code",
    to: "medium",
    reason: "no_strong_code_signal",
  });
});

test("production path, flag ON: a real code ask and a tool request keep the coding category", async () => {
  const fenced = await decisionFor(chat("What is wrong here?\n```js\nawait foo();\n```"), ON);
  assert.equal(fenced.winner.qualityCategory, "coding");
  assert.equal(fenced.qualityIntentGuard, undefined);
  const tools = await decisionFor(
    {
      ...chat(BUSOLA_LIKE),
      tools: [{ name: "Bash", input_schema: { type: "object" } }],
    },
    ON
  );
  assert.equal(tools.winner.qualityCategory, "coding", "the tool branch is untouched");
});

test("production path, flag ON: the guard is recorded only when it moved the category", async () => {
  // The deterministic classifier already types this as coding, so the guard changes nothing and
  // must not be counted as having moved the ask.
  const typed = await decisionFor(
    chat("write a function to reverse a string, return only the code, complete"),
    ON
  );
  assert.equal(typed.winner.qualityCategory, "coding");
  assert.equal(typed.qualityIntentGuard, undefined);
  const withTools = await decisionFor(
    { ...chat(BUSOLA_LIKE), tools: [{ name: "Bash", input_schema: { type: "object" } }] },
    ON
  );
  assert.equal(withTools.winner.qualityCategory, "coding");
  assert.equal(withTools.qualityIntentGuard, undefined);
});

test("production path, flag ON: real unfenced code asks keep the coding category", async () => {
  for (const text of [
    "why does getUser() return null in this handler, let me know",
    "write a bash script that rotates logs and returns the status",
  ]) {
    const f = await decisionFor(chat(text), ON);
    assert.equal(f.winner.qualityCategory, "coding", text);
  }
});
