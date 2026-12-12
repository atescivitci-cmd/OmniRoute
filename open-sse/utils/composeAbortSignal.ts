/**
 * Compose several AbortSignals into one without `AbortSignal.any`.
 *
 * Why this exists (gateway-heap, 2026-12-12): on the live gateway (Node 26) the per-attempt
 * `AbortSignal.any([streamController.signal, stallSignal])` in chatCore kept every request body
 * reachable after the request finished (measured with scripts/perf/gateway-heap-growth.ts:
 * ~5.7 MiB retained per 1 MiB request when ROUTING_STALL_DEADLINE_MS is set, ~0.05 MiB with this
 * helper). ~700 large requests were enough to fill the 4 GB heap and trip the heap-pressure guard,
 * which then shed every request for about 51 hours.
 *
 * Semantics match `AbortSignal.any`: the result aborts as soon as any source aborts, with that
 * source's `reason`; a source that is already aborted yields an already-aborted result; a list of
 * one returns that signal itself.
 *
 * The listeners are `{ once: true }` and are removed from every source when the composite aborts.
 * Call `dispose()` (on the returned object) when the work is finished to drop the listeners from
 * sources that outlive it.
 *
 * Env `ABORT_SIGNAL_ANY_NATIVE=1` restores the native `AbortSignal.any` (kill switch).
 */
export interface ComposedAbortSignal {
  signal: AbortSignal;
  /** Remove this composite's listeners from the source signals. Idempotent. */
  dispose: () => void;
}

export function isNativeAbortSignalAnyForced(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = (env.ABORT_SIGNAL_ANY_NATIVE ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

export function composeAbortSignals(
  signals: ReadonlyArray<AbortSignal | null | undefined>
): ComposedAbortSignal {
  const sources = signals.filter((s): s is AbortSignal => Boolean(s));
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

  const listeners: Array<[AbortSignal, () => void]> = [];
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
