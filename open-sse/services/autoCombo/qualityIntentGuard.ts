/**
 * Quality-category guard for the keyword "code" intent (ROUTING_QUALITY_CODE_INTENT_STRICT, pure).
 *
 * Why it exists (routing row 15392, 2026-12-03): a Busola ask the deterministic classifier called
 * "general / unknown operation" ranked on the CODING leaderboard (winner.qualityCategory "coding",
 * quality band of one model). The cause is not the deterministic classifier. For a "general" task
 * without tools, fitFirstPolicy.qualityTaskFor falls back to the legacy keyword intent
 * (intentClassifier.classifyWithConfig), and that classifier decides "code" when ANY code keyword is
 * a plain SUBSTRING of the prompt: "let" inside "complete", "class" inside "first class" or
 * "reclassify", "var" inside "variables", "import" inside "important", "def" inside "default",
 * "function" inside "functional". Replay of 706 stored request bodies (2026-11-29 to 12-05): 159 of
 * 417 general asks without tools were ranked as coding that way; 156 of the 159 still match when only
 * whole words count ("return" in "return only JSON", "class" in "first class"), so a word boundary
 * alone is not enough.
 *
 * With the flag on, a keyword-derived "code" intent decides the QUALITY CATEGORY only when the prompt
 * carries a strong code signal:
 *   - a fenced code block (three backticks), or
 *   - a code-only English token as a whole word (STRONG_CODE_WORDS_EN), or
 *   - a keyword of another language that contains a non-ASCII character (a CJK, Cyrillic, Arabic or
 *     accented keyword is not an English word hiding in prose).
 * Structural signals (STRUCTURAL_CODE_PATTERNS) also count: a call like `getUser()`, an arrow `=>`,
 * `select ... from`, an `npm ERR!` line, "undefined is not", or a stack trace. Each was measured
 * against the 161 asks the guard moves in the 2026-11-29..12-05 replay and re-flags 0 of them.
 * Inline backtick spans (8 of 161) and file extensions (10 of 161) were NOT added: they match
 * Busola and orchestrator brain-context text, not code.
 * Ordinary English words that are also code keywords (let, class, return, import, function, code,
 * query, schema, package, ...) never decide it alone. ASCII-only Portuguese, Spanish and German
 * keywords are not signals either (several are ordinary words in English prose).
 *
 * Narrow on purpose:
 *   - It changes only the `fallbackIntent` that feeds the QUALITY CATEGORY. The legacy intent still
 *     feeds recordComboIntent and the legacy taskType mapping unchanged.
 *   - A request with tools keeps the coding category (qualityTaskFor's tool branch), and an ask the
 *     deterministic classifier already typed (coding, debugging, review, ...) keeps that type.
 *   - No weight, cap, band, tier or per-route rule changes; every consumer shares this one rule.
 *   - Fail-safe: any error returns the unchanged intent.
 */
import { CODE_KEYWORDS } from "../intentClassifier.ts";

export const QUALITY_CODE_INTENT_STRICT_FLAG = "ROUTING_QUALITY_CODE_INTENT_STRICT";

export function isQualityCodeIntentStrictEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env[QUALITY_CODE_INTENT_STRICT_FLAG] ?? "")
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/**
 * English code keywords that are not ordinary words in prose. Every other English entry of
 * CODE_KEYWORDS (function, class, import, let, return, code, select, query, schema, api, interface,
 * package, module, script, install, deploy, database, repository, dependency, implement, compile,
 * generic, "write a", "create a component") is an everyday word and cannot decide alone.
 */
export const STRONG_CODE_WORDS_EN: readonly string[] = [
  "def",
  "async",
  "await",
  "const",
  "var",
  "algorithm",
  "debug",
  "refactor",
  "typescript",
  "python",
  "javascript",
  "endpoint",
  "enum",
  // Measured 2026-12-05 against the 161 asks the guard moves: each re-flags 0 of 161.
  "sql",
  "bash",
  "dockerfile",
  "rust",
];

const WORD_CHARS = "a-z0-9_";
const strongWordPattern = new RegExp(
  `(?<![${WORD_CHARS}])(?:${STRONG_CODE_WORDS_EN.join("|")})(?![${WORD_CHARS}])`
);
export const STRUCTURAL_CODE_PATTERNS: readonly RegExp[] = [
  /\b\w+\(\)/,
  /=>/,
  /\bselect\b[^.]{0,80}\bfrom\b/,
  /npm err!/,
  /undefined is not/,
  /stack ?trace|traceback/,
];
const nonAsciiKeywords = CODE_KEYWORDS.filter((keyword) => /[^\x00-\x7f]/.test(keyword)).map(
  (keyword) => keyword.toLowerCase()
);

export interface CodeSignal {
  strong: boolean;
  /** What decided it: "fence", "word:<token>", "keyword:<token>", or null when nothing did. */
  evidence: string | null;
}

export function strictCodeSignal(prompt: string, systemPrompt?: string): CodeSignal {
  const text = `${systemPrompt ?? ""} ${prompt}`.toLowerCase();
  if (text.includes("```")) return { strong: true, evidence: "fence" };
  const word = strongWordPattern.exec(text);
  if (word) return { strong: true, evidence: `word:${word[0]}` };
  for (const pattern of STRUCTURAL_CODE_PATTERNS) {
    const hit = pattern.exec(text);
    if (hit) return { strong: true, evidence: `structure:${hit[0].slice(0, 24)}` };
  }
  for (const keyword of nonAsciiKeywords) {
    if (text.includes(keyword)) return { strong: true, evidence: `keyword:${keyword}` };
  }
  return { strong: false, evidence: null };
}

export interface GuardedIntent {
  intent: string;
  /** Present only when the guard changed the intent: why the keyword "code" was not accepted. */
  guard?: { from: string; to: string; reason: "no_strong_code_signal" };
}

/**
 * The intent the quality category may use. With the flag off, an intent that is not "code", or a
 * strong code signal, it is returned untouched. Otherwise "code" becomes "medium" (the value
 * qualityTaskFor reads as "not code"). Never throws.
 */
export function guardQualityIntent(
  intent: string,
  prompt: string,
  systemPrompt?: string,
  env: NodeJS.ProcessEnv = process.env
): GuardedIntent {
  try {
    if (!isQualityCodeIntentStrictEnabled(env)) return { intent };
    const normalized = String(intent ?? "").toLowerCase();
    if (normalized !== "code" && normalized !== "coding") return { intent };
    if (strictCodeSignal(prompt, systemPrompt).strong) return { intent };
    return {
      intent: "medium",
      guard: { from: intent, to: "medium", reason: "no_strong_code_signal" },
    };
  } catch {
    return { intent };
  }
}
