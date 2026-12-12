import { describe, it } from "node:test";
import assert from "node:assert/strict";
import v8 from "node:v8";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { composeAbortSignals } from "../../open-sse/utils/composeAbortSignal.ts";

// Behavioural retention gate (gateway-heap). On Node 26 a native AbortSignal.any composite that
// receives a non-once "abort" listener and is aborted with the default reason keeps the
// listener-captured object reachable after everything else is dropped (20 of 20 in the minimal
// repro). composeAbortSignals must free it. This fails if the helper is ever reimplemented on top
// of the native composite, which the source-text guard alone cannot detect.

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

function attempt(compose: (s: AbortSignal[]) => AbortSignal): WeakRef<object> {
  const payload = { big: new Array(1000).fill("x") };
  const a = new AbortController();
  const b = new AbortController();
  const composite = compose([a.signal, b.signal]);
  composite.addEventListener("abort", () => {
    void payload.big.length;
  });
  a.abort(); // default reason, the client-disconnect shape
  return new WeakRef(payload);
}

async function settle() {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 10));
    gc();
  }
}

describe("composeAbortSignals retention (gateway-heap behavioural gate)", () => {
  it("frees a listener-captured object after a default-reason abort", async () => {
    const saved = process.env.ABORT_SIGNAL_ANY_NATIVE;
    delete process.env.ABORT_SIGNAL_ANY_NATIVE;
    try {
      const refs: WeakRef<object>[] = [];
      for (let i = 0; i < 20; i++) refs.push(attempt((s) => composeAbortSignals(s).signal));
      await settle();
      const alive = refs.filter((r) => r.deref() !== undefined).length;
      assert.equal(alive, 0, `${alive}/20 captured objects still reachable after abort + gc`);
    } finally {
      if (saved !== undefined) process.env.ABORT_SIGNAL_ANY_NATIVE = saved;
    }
  });

  it("frees the captured object when the work finishes without an abort and dispose() is called", async () => {
    const longLived = new AbortController();
    const finish = (): WeakRef<object> => {
      const payload = { big: new Array(1000).fill("x") };
      const c = composeAbortSignals([longLived.signal, new AbortController().signal]);
      c.signal.addEventListener("abort", () => void payload.big.length);
      c.dispose();
      return new WeakRef(payload);
    };
    const refs: WeakRef<object>[] = [];
    for (let i = 0; i < 20; i++) refs.push(finish());
    await settle();
    assert.equal(refs.filter((r) => r.deref() !== undefined).length, 0);
  });
});

describe("no native AbortSignal.any on the measured leaking site (gateway-heap)", () => {
  // chatCore's per-attempt composite is the site measured to retain request bodies
  // (scripts/perf/gateway-heap-growth.ts --combo --deadline-aware --client-abort: ~5.7 MiB per
  // 1 MiB request native, ~0.05 composed). Every other call site was converted too
  // (gateway-abort-sites, 2026-12-12); tests/unit/compose-abort-signal-sites.test.ts holds the
  // repo-wide guard. This stays as the chatCore-specific pin.
  const files = ["open-sse/handlers/chatCore.ts"];
  for (const f of files) {
    it(`${f} uses composeAbortSignals`, () => {
      const src = readFileSync(new URL(`../../${f}`, import.meta.url), "utf8");
      const code = src
        .split("\n")
        .filter((l) => !l.trim().startsWith("//"))
        .join("\n");
      assert.doesNotMatch(code, /AbortSignal\.any\(/);
      assert.match(code, /composeAbortSignals\(/);
    });
  }
});
