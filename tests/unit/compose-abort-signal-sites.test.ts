import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { composeAbortSignals } from "../../open-sse/utils/composeAbortSignal.ts";
import { composeAbortSignals as composeAbortSignalsMjs } from "../../open-sse/services/localComposeAbortSignal.mjs";

// gateway-abort-sites (2026-12-12): every native AbortSignal.any call in open-sse/ and src/ was
// converted to composeAbortSignals (native retained request bodies, see compose-abort-signal.test.ts
// and scripts/perf/gateway-heap-growth.ts). This file pins the SEMANTICS those call sites rely on
// against the native implementation (the ABORT_SIGNAL_ANY_NATIVE=1 kill switch), for both the
// TypeScript helper and the JS-only twin used by the local continuation .mjs modules, plus a
// repo-wide guard so a native call cannot come back unnoticed.

type Compose = (s: Array<AbortSignal | null | undefined>) => { signal: AbortSignal; dispose(): void };
const nativeAny: Compose = (s) => ({
  signal: AbortSignal.any(s.filter(Boolean) as AbortSignal[]),
  dispose() {},
});
const impls: Record<string, Compose> = {
  native: nativeAny,
  "ts helper": composeAbortSignals,
  "mjs twin": composeAbortSignalsMjs,
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Observation {
  aborted: boolean;
  reason: string; // label of the source whose reason the composite carries, or "none"
  events: number;
  throws: boolean;
}

/** Each scenario builds sources, composes them, drives aborts, and reports what the composite did. */
const scenarios: Record<string, (c: Compose) => Promise<Observation>> = {
  "first source aborts, default reason (client disconnect)": async (c) => {
    const a = new AbortController();
    const b = new AbortController();
    const out = c([a.signal, b.signal]);
    let events = 0;
    out.signal.addEventListener("abort", () => events++);
    a.abort();
    return observe(out.signal, events, { a: a.signal.reason, b: b.signal.reason });
  },
  "custom reason (felo/ddg TimeoutError pattern)": async (c) => {
    const req = new AbortController();
    const own = new AbortController();
    const out = c([req.signal, own.signal]);
    const err = new Error("felo-web execute timeout after 5ms");
    err.name = "TimeoutError";
    own.abort(err);
    return observe(out.signal, 0, { own: err });
  },
  "already-aborted source with a custom reason": async (c) => {
    const a = new AbortController();
    const b = new AbortController();
    const reason = new Error("gone before dispatch");
    a.abort(reason);
    const out = c([b.signal, a.signal]);
    return observe(out.signal, 0, { a: reason });
  },
  "already-aborted source with the default reason": async (c) => {
    const a = new AbortController();
    a.abort();
    const out = c([new AbortController().signal, a.signal]);
    return observe(out.signal, 0, { a: a.signal.reason });
  },
  "abort ordering: first abort wins, later aborts change nothing": async (c) => {
    const a = new AbortController();
    const b = new AbortController();
    const out = c([a.signal, b.signal]);
    let events = 0;
    out.signal.addEventListener("abort", () => events++);
    b.abort("b first");
    a.abort("a second");
    return observe(out.signal, events, { a: "a second", b: "b first" });
  },
  "AbortSignal.timeout as a source fires with a TimeoutError reason": async (c) => {
    const req = new AbortController();
    const out = c([req.signal, AbortSignal.timeout(20)]);
    await wait(80);
    return observe(out.signal, 0, { req: req.signal.reason });
  },
  "request abort beats a pending AbortSignal.timeout": async (c) => {
    const req = new AbortController();
    const timeout = AbortSignal.timeout(5_000);
    const out = c([req.signal, timeout]);
    req.abort("client left");
    return observe(out.signal, 0, { req: "client left", timeout: "never" });
  },
  "AbortSignal.timeout fires first, request signal still pending": async (c) => {
    const req = new AbortController();
    const out = c([AbortSignal.timeout(15), req.signal]);
    await wait(80);
    const obs = observe(out.signal, 0, { req: "unused" });
    req.abort("too late");
    return obs;
  },
  "four sources with null/undefined holes (stage scope pattern)": async (c) => {
    const owner = new AbortController();
    const target = new AbortController();
    const scope = new AbortController();
    const lease = new AbortController();
    const out = c([owner.signal, undefined, target.signal, null, scope.signal, lease.signal]);
    lease.abort("lease done");
    return observe(out.signal, 0, { lease: "lease done" });
  },
  "the same signal twice (combo owner/guard pattern)": async (c) => {
    const s = new AbortController();
    const out = c([s.signal, s.signal]);
    let events = 0;
    out.signal.addEventListener("abort", () => events++);
    s.abort("once");
    return observe(out.signal, events, { s: "once" });
  },
  "no sources never aborts": async (c) => {
    const out = c([]);
    return observe(out.signal, 0, {});
  },
  "single source follows it": async (c) => {
    const a = new AbortController();
    const out = c([undefined, a.signal]);
    a.abort("only");
    return observe(out.signal, 0, { a: "only" });
  },
  "stage target: a pending composite stays pending until a source aborts": async (c) => {
    const a = new AbortController();
    const b = new AbortController();
    const out = c([a.signal, b.signal]);
    return observe(out.signal, 0, {});
  },
};

function observe(
  signal: AbortSignal,
  events: number,
  labelled: Record<string, unknown>
): Observation {
  let reason = "none";
  if (signal.aborted) {
    reason = "unlabelled";
    for (const [label, value] of Object.entries(labelled)) {
      if (Object.is(signal.reason, value)) {
        reason = label;
        break;
      }
    }
    // A reason that is a fresh TimeoutError (AbortSignal.timeout) is reported by name.
    if (reason === "unlabelled" && (signal.reason as Error)?.name === "TimeoutError")
      reason = "TimeoutError";
  }
  let throws = false;
  try {
    signal.throwIfAborted();
  } catch (error) {
    throws = Object.is(error, signal.reason);
  }
  return { aborted: signal.aborted, reason, events, throws };
}

describe("composeAbortSignals matches native AbortSignal.any on every converted call-site pattern", () => {
  for (const [name, scenario] of Object.entries(scenarios)) {
    it(name, async () => {
      const expected = await scenario(nativeAny);
      for (const [label, impl] of Object.entries(impls)) {
        if (label === "native") continue;
        assert.deepEqual(await scenario(impl), expected, `${label} diverges from native`);
      }
    });
  }

  it("the kill switch ABORT_SIGNAL_ANY_NATIVE=1 routes the helpers to the native implementation", async () => {
    const saved = process.env.ABORT_SIGNAL_ANY_NATIVE;
    process.env.ABORT_SIGNAL_ANY_NATIVE = "1";
    try {
      for (const impl of [composeAbortSignals, composeAbortSignalsMjs]) {
        const a = new AbortController();
        const b = new AbortController();
        const out = impl([a.signal, b.signal]);
        // A native composite is not backed by listeners on its sources, so check the visible
        // contract: it still aborts with the source's reason and dispose() is a harmless no-op.
        a.abort("x");
        assert.equal(out.signal.aborted, true);
        assert.equal(out.signal.reason, "x");
        assert.equal(typeof out.dispose, "function");
        out.dispose(); // no-op, must not throw
      }
    } finally {
      if (saved === undefined) delete process.env.ABORT_SIGNAL_ANY_NATIVE;
      else process.env.ABORT_SIGNAL_ANY_NATIVE = saved;
    }
  });
});

/** A signal whose "abort" listener bookkeeping is observable, for dispose() assertions. */
function spied() {
  const controller = new AbortController();
  let added = 0;
  let removed = 0;
  const add = controller.signal.addEventListener.bind(controller.signal);
  const remove = controller.signal.removeEventListener.bind(controller.signal);
  controller.signal.addEventListener = ((type: string, l: any, o?: any) => {
    if (type === "abort") added++;
    return add(type, l, o);
  }) as typeof controller.signal.addEventListener;
  controller.signal.removeEventListener = ((type: string, l: any, o?: any) => {
    if (type === "abort") removed++;
    return remove(type, l, o);
  }) as typeof controller.signal.removeEventListener;
  return {
    controller,
    signal: controller.signal,
    /** listeners still attached (added and neither removed nor fired-once) */
    outstanding: () => added - removed,
  };
}

describe("dispose() at the converted call sites detaches from long-lived sources", () => {
  for (const [label, impl] of Object.entries(impls)) {
    if (label === "native") continue;
    it(`${label}: dispose removes every listener and is idempotent`, () => {
      const req = spied();
      const own = new AbortController();
      const out = impl([req.signal, own.signal, AbortSignal.timeout(60_000)]);
      assert.equal(req.outstanding(), 1);
      out.dispose();
      out.dispose();
      assert.equal(req.outstanding(), 0);
      req.controller.abort("after dispose");
      assert.equal(out.signal.aborted, false, "a disposed composite must not follow its sources");
    });

    it(`${label}: an abort detaches the composite from the sources that did not abort`, () => {
      const req = spied();
      const own = new AbortController();
      const out = impl([req.signal, own.signal]);
      own.abort("own");
      assert.equal(out.signal.aborted, true);
      assert.equal(req.outstanding(), 0, "listener on the surviving request signal must be gone");
    });
  }

  describe("behavioural, through the real call sites", () => {
    const realFetch = globalThis.fetch;
    afterEach(() => {
      globalThis.fetch = realFetch;
    });

    it("felo-web testConnection leaves no listener on the caller's signal", async () => {
      const { FeloWebExecutor } = await import("../../open-sse/executors/felo-web.ts");
      const req = spied();
      let seen: AbortSignal | undefined;
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        seen = init?.signal ?? undefined;
        return new Response(JSON.stringify({ stream_key: "k" }), { status: 200 });
      }) as typeof fetch;
      assert.equal(await new FeloWebExecutor().testConnection({}, req.signal), true);
      assert.equal(req.outstanding(), 0);
      req.controller.abort();
      assert.equal(seen?.aborted, false, "the finished attempt's signal must not follow the request");
    });

    it("duckduckgo-web testConnection leaves no listener on the caller's signal", async () => {
      const { DuckDuckGoWebExecutor } = await import("../../open-sse/executors/duckduckgo-web.ts");
      const req = spied();
      globalThis.fetch = (async () =>
        new Response("", { status: 200, headers: { "x-vqd-4": "v" } })) as typeof fetch;
      await new DuckDuckGoWebExecutor().testConnection({}, req.signal);
      assert.equal(req.outstanding(), 0);
    });

    it("fetchRemoteImage disposes on success and on failure", async () => {
      const { fetchRemoteImage } = await import("../../src/shared/network/remoteImageFetch.ts");
      const lookup = async () => [{ address: "203.0.113.5", family: 4 }];
      const ok = spied();
      await fetchRemoteImage("https://cdn.example.com/a.png", {
        signal: ok.signal,
        fetchImpl: async () =>
          new Response(new Uint8Array([1]), { status: 200, headers: { "content-type": "image/png" } }),
        guard: "public-only",
        lookup,
      });
      assert.equal(ok.outstanding(), 0, "success path");
      const bad = spied();
      await assert.rejects(
        fetchRemoteImage("https://cdn.example.com/b.png", {
          signal: bad.signal,
          fetchImpl: async () => new Response("no", { status: 500 }),
          guard: "public-only",
          lookup,
        }),
        /Remote image fetch error 500/
      );
      assert.equal(bad.outstanding(), 0, "failure path");
    });

    it("fetchRemoteImage still honours the caller's abort and the timeout", async () => {
      const { fetchRemoteImage } = await import("../../src/shared/network/remoteImageFetch.ts");
      const lookup = async () => [{ address: "203.0.113.5", family: 4 }];
      const never = (_u: unknown, init?: RequestInit) =>
        new Promise<Response>((_res, rej) =>
          init?.signal?.addEventListener("abort", () => rej(init.signal!.reason))
        );
      const req = new AbortController();
      const pending = fetchRemoteImage("https://cdn.example.com/c.png", {
        signal: req.signal,
        fetchImpl: never as typeof fetch,
        guard: "public-only",
        lookup,
      });
      await wait(10);
      req.abort(new Error("client left"));
      await assert.rejects(pending, /client left/);
      await assert.rejects(
        fetchRemoteImage("https://cdn.example.com/d.png", {
          timeoutMs: 20,
          fetchImpl: never as typeof fetch,
          guard: "public-only",
          lookup,
        }),
        (e: Error) => e.name === "TimeoutError"
      );
    });

    it("antigravity loadCodeAssist bootstrap disposes per attempt", async () => {
      const { ensureAntigravityProjectAssigned, clearAntigravityProjectCache } = await import(
        "../../open-sse/services/antigravityProjectBootstrap.ts"
      );
      clearAntigravityProjectCache();
      const req = spied();
      await ensureAntigravityProjectAssigned(
        "token-dispose-1",
        (async () =>
          new Response(JSON.stringify({ cloudaicompanionProject: "p" }), { status: 200 })) as typeof fetch,
        "ide",
        req.signal
      );
      assert.equal(req.outstanding(), 0);
      clearAntigravityProjectCache();
      const failing = spied();
      await ensureAntigravityProjectAssigned(
        "token-dispose-2",
        (async () => new Response("no", { status: 500 })) as typeof fetch,
        "ide",
        failing.signal
      );
      assert.equal(failing.outstanding(), 0, "every attempt, including failed ones, detaches");
    });

    it("localContext readResidentCapacity and waitForResidentCapacity dispose", async () => {
      const { readResidentCapacity, LOCAL_MODEL, LOCAL_MODEL_DIGEST } = await import(
        "../../open-sse/services/localContext.mjs"
      );
      const fetcher = async () =>
        Response.json({
          models: [{ name: LOCAL_MODEL, digest: LOCAL_MODEL_DIGEST, context_length: 16384 }],
        });
      const ok = spied();
      await readResidentCapacity(undefined, fetcher, ok.signal);
      assert.equal(ok.outstanding(), 0, "success path");
      const bad = spied();
      await assert.rejects(
        readResidentCapacity(undefined, (async () => new Response("no", { status: 500 })) as any, bad.signal)
      );
      assert.equal(bad.outstanding(), 0, "failure path");
    });
  });
});

describe("no native AbortSignal.any anywhere in open-sse/ or src/ (gateway-abort-sites guard)", () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const skipDir = new Set(["node_modules", ".next", "dist", "build", ".git", "coverage"]);
  const exts = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
  // The only files allowed to name it: the helpers, and only in their kill-switch branch.
  const allowed = new Set([
    "open-sse/utils/composeAbortSignal.ts",
    "open-sse/services/localComposeAbortSignal.mjs",
  ]);

  function* walk(dir: string): Generator<string> {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!skipDir.has(entry.name)) yield* walk(path.join(dir, entry.name));
      } else if (exts.has(path.extname(entry.name))) {
        yield path.join(dir, entry.name);
      }
    }
  }

  const callsOf = (file: string) => {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const hits: Array<{ line: number; context: string }> = [];
    lines.forEach((text, i) => {
      const t = text.trim();
      if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
      if (/AbortSignal\.any\s*\(/.test(text.replace(/\/\/.*$/, ""))) {
        hits.push({ line: i + 1, context: lines.slice(Math.max(0, i - 3), i + 1).join("\n") });
      }
    });
    return hits;
  };

  it("finds no direct call outside the helpers", () => {
    const offenders: string[] = [];
    for (const top of ["open-sse", "src"]) {
      for (const file of walk(path.join(root, top))) {
        const rel = path.relative(root, file);
        if (allowed.has(rel)) continue;
        for (const hit of callsOf(file)) offenders.push(`${rel}:${hit.line}`);
      }
    }
    assert.deepEqual(
      offenders,
      [],
      "native AbortSignal.any retains request bodies on Node 26 (gateway-heap); use composeAbortSignals"
    );
  });

  it("the helpers call it only inside the isNativeAbortSignalAnyForced() kill-switch branch", () => {
    for (const rel of allowed) {
      const hits = callsOf(path.join(root, rel));
      assert.equal(hits.length, 1, `${rel} should name AbortSignal.any exactly once`);
      assert.match(hits[0].context, /isNativeAbortSignalAnyForced\(\)/, `${rel} must gate it`);
    }
  });

  it("the walk really covers the tree (guards the guard)", () => {
    const seen = new Set<string>();
    for (const top of ["open-sse", "src"])
      for (const file of walk(path.join(root, top))) seen.add(path.relative(root, file));
    for (const f of [
      "open-sse/handlers/chatCore.ts",
      "open-sse/services/combo.ts",
      "open-sse/services/localContext.mjs",
      "src/sse/handlers/chat.ts",
      "src/shared/network/remoteImageFetch.ts",
    ])
      assert.ok(seen.has(f), `${f} not scanned`);
    assert.ok(seen.size > 500, `only ${seen.size} files scanned`);
  });

  it("the JS twin and the TS helper stay in step (same exported kill-switch parsing)", () => {
    const ts = fs.readFileSync(path.join(root, "open-sse/utils/composeAbortSignal.ts"), "utf8");
    const mjs = fs.readFileSync(path.join(root, "open-sse/services/localComposeAbortSignal.mjs"), "utf8");
    for (const word of ['"1"', '"true"', '"on"', '"yes"', "ABORT_SIGNAL_ANY_NATIVE"]) {
      assert.ok(ts.includes(word) && mjs.includes(word), `${word} missing from one of the helpers`);
    }
  });

  it("each site that has a clear end of life disposes its composite", () => {
    const mustDispose: Record<string, number> = {
      "open-sse/executors/cursor.ts": 1,
      "open-sse/executors/trae.ts": 3,
      "open-sse/executors/bedrock.ts": 2,
      "open-sse/executors/felo-web.ts": 1,
      "open-sse/executors/duckduckgo-web.ts": 1,
      "open-sse/services/antigravityProjectBootstrap.ts": 1,
      "open-sse/services/localContext.mjs": 2,
      "open-sse/services/localTokenBudget.mjs": 1,
      "src/shared/network/remoteImageFetch.ts": 1,
      "src/sse/handlers/chat.ts": 0,
    };
    for (const [rel, min] of Object.entries(mustDispose)) {
      const src = fs.readFileSync(path.join(root, rel), "utf8");
      const n = (src.match(/\.dispose\(\)/g) ?? []).length;
      assert.ok(n >= min, `${rel}: expected >= ${min} dispose() calls, found ${n}`);
      assert.match(src, /composeAbortSignals\(/, `${rel} must use composeAbortSignals`);
    }
  });
});
