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

// The wire effort is not in any stored row, so the capped decision logs one line (app.log) that
// names the model, the suffix, the client's effort and the effort actually sent.
const captureInfo = async (fn: () => unknown): Promise<string[]> => {
  const lines: string[] = [];
  const original = console.info;
  console.info = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    await fn();
  } finally {
    console.info = original;
  }
  return lines;
};

test("a routed suffix model under an explicit client effort logs the effort actually sent", async () => {
  const lines = await captureInfo(() =>
    inRoutingAttempt(() => run("gpt-5.6-terra-max", { reasoning_effort: "low" }))
  );
  const line = lines.find((l) => l.includes("[Codex] routed-suffix-effort"));
  assert.ok(line, `no effort line in: ${JSON.stringify(lines)}`);
  assert.match(line!, /model=gpt-5\.6-terra/);
  assert.match(line!, /suffix=max/);
  assert.match(line!, /client=low/);
  assert.match(line!, /sent=low/);
});

test("no effort line for a direct suffixed request or a request with no client effort", async () => {
  const direct = await captureInfo(() => run("gpt-5.6-terra-max", { reasoning_effort: "low" }));
  const noClient = await captureInfo(() => inRoutingAttempt(() => run("gpt-5.6-terra-max", {})));
  assert.equal(direct.filter((l) => l.includes("routed-suffix-effort")).length, 0);
  assert.equal(noClient.filter((l) => l.includes("routed-suffix-effort")).length, 0);
});
