import "../../scripts/tools/replayIsolation.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { getDbInstance, resetDbInstance } from "@/lib/db/core";
import { fairSelectionSettings } from "../../open-sse/services/autoCombo/fairSelectionSettings.ts";
import { rankFitFirstFreeCandidates } from "../../open-sse/services/autoCombo/fitFirstPolicy.ts";
import { deriveRequestClass } from "../../open-sse/services/autoCombo/requestClass.ts";
import { failureAvoidanceTier } from "../../open-sse/services/autoCombo/failureEvidence.ts";
test.after(() => resetDbInstance());
const LIVE = {
  ROUTING_QUALITY_FIRST: "1",
  ROUTING_QUALITY_BAND: "0.035",
  ROUTING_MODEL_MEASUREMENT: "1",
  ROUTING_MODEL_MEASUREMENT_SHARE: "0.5",
  ROUTING_TIERED_WEIGHTS: "1",
  ROUTING_TIERED_EVIDENCE_FLOOR: "1",
  ROUTING_CANARY_NOT_EVIDENCE: "1",
  ROUTING_REQUEST_CLASS_WRITE: "1",
  ROUTING_TOOLS_FROM_CATALOG: "1",
  ROUTING_LIGHT_BY_ASK: "1",
  ROUTING_TIER_ASK_PROSE: "1",
};
function setEnv(extra: Record<string, string>) {
  for (const k of Object.keys(process.env)) if (k.startsWith("ROUTING_")) delete process.env[k];
  Object.assign(process.env, LIVE, extra);
}
function insertRow(
  provider: string,
  model: string,
  o: { ok?: boolean; minutesAgo: number; code?: string | null; cls?: string }
) {
  const ok = o.ok ?? true;
  getDbInstance()
    .prepare(
      `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, tokens_reasoning, status, success, latency_ms, ttft_ms, error_code, request_class, timestamp) VALUES (?, ?, 40, ?, 0, ?, ?, ?, 0, ?, ?, ?)`
    )
    .run(
      provider,
      model,
      ok ? 60 : 0,
      ok ? "200" : "504",
      ok ? 1 : 0,
      ok ? 2000 : 64000,
      ok ? null : (o.code ?? "routing_deadline"),
      o.cls ?? "c0n",
      new Date(Date.now() - o.minutesAgo * 60000).toISOString()
    );
}
const POOL: Array<[string, string]> = [
  ["claude", "claude-opus-4-7"],
  ["nvidia", "google/gemma-3-4b-it"],
  ["groq", "openai/gpt-oss-120b"],
  ["gemini", "gemini-3.5-flash"],
  ["openai", "gpt-5.5"],
];
async function rank(body: Record<string, unknown> & { conversation_id?: string }, pairs = POOL) {
  const { buildAutoCandidates } = await import("../../open-sse/services/combo.ts");
  const candidates = (await buildAutoCandidates(
    pairs.map(([provider, model]) => ({
      kind: "model",
      provider,
      modelStr: `${provider}/${model}`,
      stepId: `${provider}/${model}`,
      executionKey: `${provider}/${model}`,
      connectionId: null,
    })) as never,
    "x",
    null,
    undefined,
    null,
    true,
    { requestClass: deriveRequestClass(body) }
  )) as never;
  return rankFitFirstFreeCandidates({
    candidates,
    body,
    zeroAdditionalCostProviders: [...new Set(pairs.map((p) => p[0]))],
    settings: fairSelectionSettings(),
    conversationKey: body.conversation_id,
  });
}
const bodies = (n: number, extra: Record<string, unknown> = {}) =>
  Array.from({ length: n }, (_, i) => ({
    stream: false,
    conversation_id: "conv" + i,
    messages: [
      {
        role: "user",
        content:
          i % 3 === 0
            ? "hi"
            : i % 3 === 1
              ? "Write two sentences about tea."
              : "Design and implement a distributed lock manager with full tests and explain all trade-offs in detail. ".repeat(
                  20
                ),
      },
    ],
    ...extra,
  }));
for (const staller of ["1", "0"])
  test(
    "live-like flags, staller=" +
      staller +
      ": demoted is never above a healthy candidate; and flag-off baseline comparison",
    async () => {
      setEnv({ ROUTING_CLASS_STALLER_DEMOTION: staller });
      getDbInstance().prepare("DELETE FROM usage_history").run();
      // class of the body: compute from first body
      const cls = deriveRequestClass(bodies(1)[0]);
      for (const [i, [p, m]] of POOL.entries()) {
        if (i === 0) {
          insertRow(p, m, { ok: false, minutesAgo: 40, cls });
          for (let k = 0; k < 9; k++) insertRow(p, m, { minutesAgo: 45 + k * 10, cls });
        } else if (i <= 2)
          for (let k = 0; k < 12; k++) insertRow(p, m, { minutesAgo: 20 + k, cls }); // measured healthy
        // i=3,4 unmeasured -> exploration/measurement candidates
      }
      let firstIsStaller = 0,
        violations = 0,
        total = 0;
      const firsts: Record<string, number> = {};
      for (const b of bodies(60))
        for (const variant of [
          {},
          {
            tools: [{ type: "function", function: { name: "x", parameters: { type: "object" } } }],
          },
        ]) {
          const body = { ...b, ...variant };
          const d = await rank(body);
          total++;
          const tiers = d.ranked.map((e) => failureAvoidanceTier(e.candidate));
          for (let i = 1; i < tiers.length; i++) if (tiers[i] < tiers[i - 1]) violations++;
          const f = `${d.ranked[0].candidate.provider}/${d.ranked[0].candidate.model}`;
          firsts[f] = (firsts[f] ?? 0) + 1;
          if (d.ranked[0].candidate.provider === "claude") firstIsStaller++;
          if (
            staller === "1" &&
            Object.keys(variant).length === 0 &&
            tiers[0] !== 0 &&
            d.ranked.length
          )
            violations += 100;
        }
      console.log(
        "staller=" + staller,
        JSON.stringify({ total, firstIsStaller, violations, firsts, cls })
      );
      if (staller === "1") assert.equal(violations, 0);
      setEnv({});
    }
  );
