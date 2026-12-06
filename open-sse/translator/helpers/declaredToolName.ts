// Pure helper: map a tool name emitted by an upstream model onto the exact name the
// client declared in its own request tools[]. Non-Claude models served to a
// Claude-format client (e.g. Claude Code through a combo) often change the case of
// tool names (`Bash` → `bash`), which the client rejects as an unknown tool.

/**
 * Resolve `name` against the client's declared tool names.
 *
 * - exact match → `name`
 * - exactly one case-insensitive match → that declared name
 * - otherwise (no declared tools, no match, or ambiguous) → `null`, so the caller
 *   keeps its existing fallback behaviour.
 */
export function resolveDeclaredToolName(
  name: string,
  declaredTools: ReadonlyMap<string, unknown> | null | undefined
): string | null {
  if (!name || !(declaredTools instanceof Map) || declaredTools.size === 0) return null;
  if (declaredTools.has(name)) return name;

  const lower = name.toLowerCase();
  let match: string | null = null;
  for (const declared of declaredTools.keys()) {
    if (declared.toLowerCase() !== lower) continue;
    if (match !== null) return null;
    match = declared;
  }
  return match;
}
