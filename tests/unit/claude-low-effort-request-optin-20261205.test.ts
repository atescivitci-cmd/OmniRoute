/**
 * ROUTING_CLAUDE_MANUAL_LOW_EFFORT_REQUEST_OPTIN (default off): a request-scoped way to get the
 * "no thinking carrier for `low` on a manual-budget Claude model" behaviour without the
 * process-global ROUTING_CLAUDE_MANUAL_LOW_EFFORT_NO_THINKING flag.
 *
 * Offline: no network, no credentials, no service. Uses the real translateRequest(openai -> claude).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const { translateRequest } = await import("../../open-sse/translator/index.ts");
await import("../../open-sse/translator/request/openai-to-claude.ts");
const {
  CLAUDE_LOW_EFFORT_REQUEST_HEADER,
  CLAUDE_LOW_EFFORT_CREDENTIALS_KEY,
  credentialsOptIntoClaudeLowEffortNoThinking,
  isClaudeManualLowEffortRequestOptinEnabled,
  requestOptsIntoClaudeLowEffortNoThinking,
} = await import("../../open-sse/translator/request/openai-to-claude/manualLowEffort.ts");

const GLOBAL = "ROUTING_CLAUDE_MANUAL_LOW_EFFORT_NO_THINKING";
const OPTIN = "ROUTING_CLAUDE_MANUAL_LOW_EFFORT_REQUEST_OPTIN";
const MANUAL = ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"];
const ADAPTIVE = ["claude-opus-4-7", "claude-sonnet-5-5", "claude-fable-5"];
const EFFORTS = [null, "none", "minimal", "low", "medium", "high", "max", "xhigh"];

function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    prev[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(env)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

function run(model: string, effort: string | null, optIn: boolean | undefined) {
  const body: Record<string, unknown> = {
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 2000,
  };
  if (effort) body.reasoning_effort = effort;
  return translateRequest(
    "openai",
    "claude",
    model,
    body,
    true,
    null,
    "claude",
    null,
    optIn === undefined ? undefined : { claudeLowEffortNoThinking: optIn }
  ) as Record<string, unknown>;
}

const shape = (r: Record<string, unknown>) => ({
  thinking: r.thinking ?? null,
  output_config: r.output_config ?? null,
  max_tokens: r.max_tokens,
});

test("flag helper: default off, truthy values on", () => {
  assert.equal(isClaudeManualLowEffortRequestOptinEnabled({}), false);
  assert.equal(isClaudeManualLowEffortRequestOptinEnabled({ [OPTIN]: "0" }), false);
  assert.equal(isClaudeManualLowEffortRequestOptinEnabled({ [OPTIN]: "" }), false);
  for (const v of ["1", "true", "TRUE", "on", "yes", " 1 "]) {
    assert.equal(isClaudeManualLowEffortRequestOptinEnabled({ [OPTIN]: v }), true, v);
  }
});

test("header resolver: flag off -> never opts in, whatever the header says", () => {
  for (const env of [{}, { [OPTIN]: "0" }, { [GLOBAL]: "1" }]) {
    assert.equal(requestOptsIntoClaudeLowEffortNoThinking("no-thinking", env), false);
  }
});

test("header resolver: flag on -> exact value only (case-insensitive, trimmed)", () => {
  const env = { [OPTIN]: "1" };
  assert.equal(requestOptsIntoClaudeLowEffortNoThinking("no-thinking", env), true);
  assert.equal(requestOptsIntoClaudeLowEffortNoThinking("  No-Thinking ", env), true);
  for (const bad of [
    undefined,
    null,
    "",
    "thinking",
    "no_thinking",
    "true",
    "1",
    "no-thinking,x",
  ]) {
    assert.equal(requestOptsIntoClaudeLowEffortNoThinking(bad as never, env), false, String(bad));
  }
});

test("credentials marker: only a boolean true counts, never strings or objects", () => {
  assert.equal(credentialsOptIntoClaudeLowEffortNoThinking(null), false);
  assert.equal(credentialsOptIntoClaudeLowEffortNoThinking({}), false);
  for (const v of ["true", 1, "no-thinking", {}]) {
    assert.equal(
      credentialsOptIntoClaudeLowEffortNoThinking({ [CLAUDE_LOW_EFFORT_CREDENTIALS_KEY]: v }),
      false
    );
  }
  assert.equal(
    credentialsOptIntoClaudeLowEffortNoThinking({ [CLAUDE_LOW_EFFORT_CREDENTIALS_KEY]: true }),
    true
  );
});

test("opt-in OFF in options: output is byte-identical to no options, every model/effort", () => {
  withEnv({ [GLOBAL]: undefined, [OPTIN]: undefined }, () => {
    for (const model of [...MANUAL, ...ADAPTIVE]) {
      for (const effort of EFFORTS) {
        assert.deepEqual(shape(run(model, effort, false)), shape(run(model, effort, undefined)));
      }
    }
  });
});

test("opt-in ON, global flag OFF: only low on manual-budget models changes", () => {
  withEnv({ [GLOBAL]: undefined, [OPTIN]: "1" }, () => {
    for (const model of [...MANUAL, ...ADAPTIVE]) {
      for (const effort of EFFORTS) {
        const base = shape(run(model, effort, undefined));
        const opted = shape(run(model, effort, true));
        if (effort === "low" && MANUAL.includes(model)) {
          assert.equal(base.thinking !== null, true, `${model} low baseline has thinking`);
          assert.equal(opted.thinking, null, `${model} low opted-in drops thinking`);
          assert.equal(opted.output_config, null);
          assert.equal(opted.max_tokens, 2000, "caller max_tokens kept, no budget inflation");
        } else {
          assert.deepEqual(opted, base, `${model} ${effort} unchanged`);
        }
      }
    }
  });
});

test("opt-in marker is per request: a following request without it keeps thinking", () => {
  withEnv({ [GLOBAL]: undefined, [OPTIN]: "1" }, () => {
    assert.equal(run("claude-opus-4-6", "low", true).thinking, undefined);
    assert.deepEqual(run("claude-opus-4-6", "low", false).thinking, {
      type: "enabled",
      budget_tokens: 1024,
    });
    assert.deepEqual(run("claude-opus-4-6", "low", undefined).thinking, {
      type: "enabled",
      budget_tokens: 1024,
    });
  });
});

test("global flag keeps its meaning and works alone (opt-in flag unset)", () => {
  withEnv({ [GLOBAL]: "1", [OPTIN]: undefined }, () => {
    assert.equal(run("claude-opus-4-6", "low", undefined).thinking, undefined);
    assert.equal(run("claude-opus-4-6", "low", false).thinking, undefined);
  });
});

test("adaptive-only models keep adaptive + output_config.effort low when opted in", () => {
  withEnv({ [GLOBAL]: undefined, [OPTIN]: "1" }, () => {
    for (const model of ADAPTIVE) {
      const r = run(model, "low", true);
      assert.deepEqual(r.thinking, { type: "adaptive" }, model);
      assert.deepEqual(r.output_config, { effort: "low" }, model);
    }
  });
});

test("caller-supplied credentials flag is not honoured through the request body", () => {
  withEnv({ [GLOBAL]: undefined, [OPTIN]: "1" }, () => {
    const r = translateRequest(
      "openai",
      "claude",
      "claude-opus-4-6",
      {
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 2000,
        reasoning_effort: "low",
        [CLAUDE_LOW_EFFORT_CREDENTIALS_KEY]: true,
        claudeLowEffortNoThinking: true,
      },
      true,
      null,
      "claude"
    ) as Record<string, unknown>;
    assert.deepEqual(r.thinking, { type: "enabled", budget_tokens: 1024 });
  });
});

// ── Scope: the header is not a routing / selection / admission input ─────────────────────────
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(name)) out.push(p);
  }
  return out;
}

test("header literal and resolver are referenced only by chatCore (translate step) and the leaf module", () => {
  const root = join(import.meta.dirname, "..", "..");
  const files = [...walk(join(root, "open-sse")), ...walk(join(root, "src"))];
  const literal = CLAUDE_LOW_EFFORT_REQUEST_HEADER;
  const users = files
    .filter((f) => {
      const s = readFileSync(f, "utf8");
      return (
        s.includes(literal) ||
        s.includes("requestOptsIntoClaudeLowEffortNoThinking") ||
        s.includes("CLAUDE_LOW_EFFORT_REQUEST_HEADER")
      );
    })
    .map((f) => f.slice(root.length + 1))
    .sort();
  assert.deepEqual(users, [
    "open-sse/handlers/chatCore.ts",
    "open-sse/translator/request/openai-to-claude/manualLowEffort.ts",
  ]);
  // Selection, admission and routing code never mentions the header or the opt-in flag.
  for (const f of files.filter((p) => /open-sse\/services\//.test(p) || /\/combo/i.test(p))) {
    const s = readFileSync(f, "utf8");
    assert.equal(s.includes(OPTIN), false, f);
    assert.equal(s.toLowerCase().includes(literal), false, f);
  }
});
