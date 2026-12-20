/**
 * ROUTING_EARLY_EOF_COMBO_FAILOVER (default OFF). An early EOF (HTTP 200, then the stream ends
 * before any content) on a combo attempt used to trigger chat.ts's same-connection retry even when
 * the attempt's routing token had already dispatched once. The token allows exactly one dispatch,
 * so that retry was certain to be refused: the request ended as terminal
 * nested_transport_retry_blocked, the next combo target was never tried, and the healthy account
 * was cooled down by the refused attempt's generic failure path.
 *
 * With the flag on, that certain-to-be-refused retry is skipped; the plain 502 result returns (as it
 * already does for a pinned target), the combo fails over, and the account is not marked. A direct
 * request, or a combo attempt without a dispatched token, is untouched. Read at call time, only on
 * the early-EOF path.
 */
export const EARLY_EOF_COMBO_FAILOVER_ENV = "ROUTING_EARLY_EOF_COMBO_FAILOVER";

export function isEarlyEofComboFailoverEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = (env[EARLY_EOF_COMBO_FAILOVER_ENV] ?? "").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(raw);
}

/** True when a same-connection early-EOF retry is certain to be refused and must be skipped. */
export function skipEarlyEofRetryForDispatchedToken(
  token: { entered(): boolean } | null | undefined,
  env: Record<string, string | undefined> = process.env
): boolean {
  return !!token && isEarlyEofComboFailoverEnabled(env) && token.entered() === true;
}
