import { CLAUDE_OAUTH_TOOL_PREFIX } from "../../translator/request/openai-to-claude.ts";
import { resolveDeclaredToolName } from "../../translator/helpers/declaredToolName.ts";

export function buildClaudePassthroughToolNameMap(body: Record<string, unknown> | null | undefined) {
  if (!body || !Array.isArray(body.tools)) return null;

  const toolNameMap = new Map<string, string>();
  for (const tool of body.tools) {
    const toolRecord = tool as Record<string, unknown>;
    const toolData =
      toolRecord?.type === "function" &&
      toolRecord.function &&
      typeof toolRecord.function === "object"
        ? (toolRecord.function as Record<string, unknown>)
        : toolRecord;
    const originalName = typeof toolData?.name === "string" ? toolData.name.trim() : "";
    if (!originalName) continue;
    toolNameMap.set(`${CLAUDE_OAUTH_TOOL_PREFIX}${originalName}`, originalName);
  }

  return toolNameMap.size > 0 ? toolNameMap : null;
}

export function restoreClaudePassthroughToolNames(
  responseBody: Record<string, unknown>,
  toolNameMap: Map<string, string> | null
) {
  if (!toolNameMap || !Array.isArray(responseBody?.content)) return responseBody;

  let changed = false;
  const content = responseBody.content.map((block: Record<string, unknown>) => {
    if (block?.type !== "tool_use" || typeof block?.name !== "string") return block;
    const restoredName = toolNameMap.get(block.name) ?? block.name;
    if (restoredName === block.name) return block;
    changed = true;
    return {
      ...block,
      name: restoredName,
    };
  });

  if (!changed) return responseBody;
  return {
    ...responseBody,
    content,
  };
}

export function mergeResponseToolNameMap(
  baseToolNameMap: Map<string, string> | null,
  transformedBody: Record<string, unknown> | null | undefined
) {
  const executorToolNameMap =
    transformedBody && transformedBody._toolNameMap instanceof Map
      ? (transformedBody._toolNameMap as Map<string, string>)
      : null;

  if (!executorToolNameMap?.size) return baseToolNameMap;
  if (!baseToolNameMap?.size) return executorToolNameMap;

  const merged = new Map(baseToolNameMap);
  for (const [toolName, originalName] of executorToolNameMap.entries()) {
    merged.set(toolName, originalName);
  }
  return merged;
}

/**
 * ROUTING_CLAUDE_PASSTHROUGH_TOOLNAME_RESTORE (default off). On the Claude-to-Claude passthrough,
 * some models answer a tool call with the name in a different case than the client declared
 * ("bash" for a declared "Bash": 6 of 7 stored terminal-claude tool_use responses on 2026-12-12/13),
 * and a client that matches tool names exactly then cannot dispatch the call. With the flag on, a
 * response tool_use name that matches exactly one declared tool case-insensitively is rewritten to
 * the declared name. Names that match no declared tool, or more than one, are never touched.
 */
export const ROUTING_CLAUDE_PASSTHROUGH_TOOLNAME_RESTORE_ENV =
  "ROUTING_CLAUDE_PASSTHROUGH_TOOLNAME_RESTORE";

export function isClaudePassthroughToolNameRestoreEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = (env[ROUTING_CLAUDE_PASSTHROUGH_TOOLNAME_RESTORE_ENV] ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

/**
 * Names the client declared in its own request `tools[]` (Claude `{name}` or function-wrapped
 * `{function:{name}}` shape). Names only, so a tool without an input schema still counts toward
 * ambiguity. Null when nothing is declared.
 */
export function collectDeclaredClaudeToolNames(
  body: Record<string, unknown> | null | undefined
): Map<string, true> | null {
  if (!body || !Array.isArray(body.tools)) return null;
  const declared = new Map<string, true>();
  for (const tool of body.tools) {
    const toolRecord = tool as Record<string, unknown> | null;
    const fn =
      toolRecord?.function && typeof toolRecord.function === "object"
        ? (toolRecord.function as Record<string, unknown>)
        : null;
    const name = (fn?.name ?? toolRecord?.name) as unknown;
    if (typeof name === "string" && name.trim()) declared.set(name.trim(), true);
  }
  return declared.size > 0 ? declared : null;
}

/**
 * Lookup table the existing restore seams already read with `toolNameMap.get(name) ?? name`
 * (restoreClaudePassthroughToolNames for JSON, the Claude SSE passthrough for content_block_start).
 * Entries (the proxy_ prefix map) win; otherwise a name that differs from a declared tool only by
 * case resolves to the declared name. Only `get` is overridden; `has`, iteration and size report
 * the explicit entries only.
 */
class DeclaredCaseToolNameMap extends Map<string, string> {
  constructor(
    entries: Map<string, string> | null,
    private readonly declared: ReadonlyMap<string, unknown>,
    private readonly onRestore?: ToolNameRestoreObserver
  ) {
    super(entries ?? undefined);
  }

  override get(name: string): string | undefined {
    const explicit = super.get(name);
    if (explicit !== undefined) return explicit;
    const resolved = resolveDeclaredToolName(name, this.declared);
    if (resolved === null || resolved === name) return undefined;
    if (this.onRestore) {
      try {
        this.onRestore(name, resolved);
      } catch {
        // An observer must never change or break the response.
      }
    }
    return resolved;
  }
}

/** Called once per rename (raw upstream name, declared name), only when a rewrite happens. */
export type ToolNameRestoreObserver = (rawName: string, restoredName: string) => void;

/**
 * Wrap the response tool-name map with the declared-name case fallback. Flag off, or nothing
 * declared: returns `toolNameMap` itself (same instance), so behaviour is byte-identical and
 * `onRestore` is never involved. `onRestore` observes each rename (stored call logs only keep the
 * restored name, so this is the only record of the raw upstream casing); its errors are swallowed.
 */
export function restoreDeclaredToolNameCase(
  toolNameMap: Map<string, string> | null,
  declaredToolNames: ReadonlyMap<string, unknown> | null,
  env: Record<string, string | undefined> = process.env,
  onRestore?: ToolNameRestoreObserver
): Map<string, string> | null {
  if (!declaredToolNames || !isClaudePassthroughToolNameRestoreEnabled(env)) return toolNameMap;
  return new DeclaredCaseToolNameMap(toolNameMap, declaredToolNames, onRestore);
}
