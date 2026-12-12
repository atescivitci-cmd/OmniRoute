// JS-only twin of ../utils/composeAbortSignal.ts for the local continuation modules
// (localContext.mjs, localTokenBudget.mjs). Those .mjs files import nothing but other .mjs/.cjs
// files so Node can load them without a TypeScript loader; they therefore cannot import the .ts
// helper. Behaviour, including the ABORT_SIGNAL_ANY_NATIVE=1 kill switch, must stay identical to
// the .ts helper; tests/unit/compose-abort-signal-sites.test.ts runs both against the same cases.
// Why not native AbortSignal.any: it retained request bodies after the request finished
// (gateway-heap, 2026-12-12), see the .ts helper for the measurements.
export function isNativeAbortSignalAnyForced(env = process.env) {
  const raw = (env.ABORT_SIGNAL_ANY_NATIVE ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

export function composeAbortSignals(signals) {
  const sources = signals.filter(Boolean);
  const noop = () => {};

  if (sources.length === 1) return { signal: sources[0], dispose: noop };

  if (isNativeAbortSignalAnyForced()) {
    return { signal: AbortSignal.any(sources), dispose: noop };
  }

  const controller = new AbortController();
  const first = sources.find((s) => s.aborted);
  if (first) {
    controller.abort(first.reason);
    return { signal: controller.signal, dispose: noop };
  }

  const listeners = [];
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const [source, listener] of listeners) source.removeEventListener("abort", listener);
    listeners.length = 0;
  };

  for (const source of sources) {
    const listener = () => {
      const reason = source.reason;
      dispose();
      if (!controller.signal.aborted) controller.abort(reason);
    };
    listeners.push([source, listener]);
    source.addEventListener("abort", listener, { once: true });
  }

  return { signal: controller.signal, dispose };
}
