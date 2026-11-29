import { AsyncLocalStorage } from "node:async_hooks";
export type NativeDeadlineEvidenceContext = { deadlineAt: number; declaredBudgetMs: number };
const KEY = Symbol.for("omniroute.nativeDeadlineEvidence.v1");
const shared = globalThis as typeof globalThis & {
  [KEY]?: AsyncLocalStorage<NativeDeadlineEvidenceContext>;
};
const context =
  shared[KEY] ?? (shared[KEY] = new AsyncLocalStorage<NativeDeadlineEvidenceContext>());
export function getNativeDeadlineEvidenceContext(): NativeDeadlineEvidenceContext | undefined {
  return context.getStore();
}
export function getNativeDeadlineAt(): number | undefined {
  return context.getStore()?.deadlineAt;
}
/**
 * Request-local deadline evidence, set only by the combo target runner for a deadline-aware route.
 * Never cancels or dispatches anything itself; the routing guard reads its presence to grant the
 * stall-failover fallback reservation (360aaa9, DEADLINE_AWARE_FIRST_EVENT_V1).
 */
export function runWithNativeDeadline<T>(
  value: NativeDeadlineEvidenceContext | undefined,
  fn: () => T
): T {
  if (
    !value ||
    !Number.isSafeInteger(value.deadlineAt) ||
    !Number.isSafeInteger(value.declaredBudgetMs) ||
    value.deadlineAt <= 0 ||
    value.declaredBudgetMs <= 0
  )
    return fn();
  const prior = context.getStore();
  if (prior && prior.deadlineAt <= value.deadlineAt) return fn();
  return context.run(value, fn);
}
