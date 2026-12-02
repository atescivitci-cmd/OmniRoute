import test from "node:test";
import assert from "node:assert/strict";

import { CodexExecutor } from "../../open-sse/executors/codex.ts";
import {
  createRoutingTransportAttempt,
  runWithRoutingTransportAttempt,
} from "../../open-sse/services/routingTransportContext.ts";

// A suffix the ROUTER picked (terra-max, sol-ultra, sol-xhigh) is not a client choice, so it must
// not raise an effort the client explicitly asked to be lower. A client that names a suffixed model
// itself (no routing attempt) keeps the suffix override (#2331). Production inputs: the real
// executor, inside and outside a real routing transport attempt.
const run = (model: string, body: Record<string, unknown>) =>
  new CodexExecutor().transformRequest(
    model,
    { _nativeCodexPassthrough: true, input: [], stream: false, ...body },
    false,
    {}
  ) as { reasoning?: { effort?: string } };

const inRoutingAttempt = <T>(fn: () => T): Promise<T> =>
  runWithRoutingTransportAttempt(createRoutingTransportAttempt(), async () => fn());

test("routed suffix model: explicit low caps terra-max to low", async () => {
  const out = await inRoutingAttempt(() => run("gpt-5.6-terra-max", { reasoning_effort: "low" }));
  assert.equal(out.reasoning?.effort, "low");
});

test("routed suffix model: explicit reasoning.effort caps sol-ultra", async () => {
  const out = await inRoutingAttempt(() =>
    run("gpt-5.6-sol-ultra", { reasoning: { effort: "medium" } })
  );
  assert.equal(out.reasoning?.effort, "medium");
});

test("routed suffix model: an explicit effort ABOVE the suffix never raises it", async () => {
  const out = await inRoutingAttempt(() => run("gpt-5.5-low", { reasoning_effort: "high" }));
  assert.equal(out.reasoning?.effort, "low");
});

test("routed suffix model with no explicit client effort keeps the suffix", async () => {
  const out = await inRoutingAttempt(() => run("gpt-5.6-terra-max", {}));
  assert.equal(out.reasoning?.effort, "max");
});

test("direct request for a suffixed model (no routing attempt) keeps the suffix override", () => {
  const out = run("gpt-5.6-terra-max", { reasoning_effort: "low" });
  assert.equal(out.reasoning?.effort, "max");
});

test("routed model with no suffix still honours the client effort", async () => {
  const out = await inRoutingAttempt(() => run("gpt-5.5", { reasoning_effort: "low" }));
  assert.equal(out.reasoning?.effort, "low");
});
