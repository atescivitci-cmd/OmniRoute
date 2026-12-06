import test from "node:test";
import assert from "node:assert/strict";

import { openaiToClaudeResponse } from "../../open-sse/translator/response/openai-to-claude.ts";
import { geminiToClaudeResponse } from "../../open-sse/translator/response/gemini-to-claude.ts";
import { translateNonStreamingResponse } from "../../open-sse/handlers/responseTranslator.ts";
import { resolveDeclaredToolName } from "../../open-sse/translator/helpers/declaredToolName.ts";

// Regression guard: when a Claude-format client (Claude Code) is served by a non-Claude
// model through a combo, tool_use names returned to the client must match the names the
// client declared in its own tools[]. Previously:
//   - the XML <invoke> and Gemini paths rewrote `Bash` → `bash` via REVERSE_MAP
//     unconditionally (correct only for OpenCode-style lowercase clients), and
//   - the JSON tool_calls path passed a model's own lowercase `bash` through verbatim.
// Claude Code then rejected every such call: "No such tool available: bash".

const CLAUDE_CODE_TOOLS = new Map([
  ["Bash", { type: "object" }],
  ["Read", { type: "object" }],
  ["mcp__One_Brain__brain_search", { type: "object" }],
]);
const OPENCODE_TOOLS = new Map([
  ["bash", { type: "object" }],
  ["read", { type: "object" }],
]);

function flatten(items) {
  return items.flatMap((item) => item || []);
}

function toolStartNames(events) {
  return events
    .filter((e) => e?.type === "content_block_start" && e.content_block?.type === "tool_use")
    .map((e) => e.content_block.name);
}

function openaiStream(chunks, toolSchemas) {
  const state = { toolCalls: new Map(), toolSchemas };
  return flatten(chunks.map((chunk) => openaiToClaudeResponse(chunk, state)));
}

function jsonToolCallChunks(name) {
  return [
    {
      id: "chatcmpl-1",
      model: "gpt-x",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name, arguments: '{"command":"ls"}' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      id: "chatcmpl-1",
      model: "gpt-x",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    },
  ];
}

function xmlInvokeChunks(name) {
  return [
    {
      id: "chatcmpl-2",
      model: "nvidia/dracarys",
      choices: [
        {
          index: 0,
          delta: {
            content: `<invoke name="${name}"><parameter name="command">ls</parameter></invoke>`,
          },
          finish_reason: null,
        },
      ],
    },
    {
      id: "chatcmpl-2",
      model: "nvidia/dracarys",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    },
  ];
}

test("resolveDeclaredToolName: exact, unique case-insensitive, and unresolved", () => {
  assert.equal(resolveDeclaredToolName("Bash", CLAUDE_CODE_TOOLS), "Bash");
  assert.equal(resolveDeclaredToolName("bash", CLAUDE_CODE_TOOLS), "Bash");
  assert.equal(resolveDeclaredToolName("BASH", OPENCODE_TOOLS), "bash");
  assert.equal(resolveDeclaredToolName("nope", CLAUDE_CODE_TOOLS), null);
  assert.equal(resolveDeclaredToolName("bash", null), null);
  assert.equal(resolveDeclaredToolName("", CLAUDE_CODE_TOOLS), null);
  // Ambiguous case-insensitive matches are left unresolved rather than guessed.
  const ambiguous = new Map([
    ["Bash", {}],
    ["BASH", {}],
  ]);
  assert.equal(resolveDeclaredToolName("bash", ambiguous), null);
});

test("OpenAI JSON tool_calls: model's lowercase `bash` is restored to Claude Code's `Bash`", () => {
  const events = openaiStream(jsonToolCallChunks("bash"), CLAUDE_CODE_TOOLS);
  assert.deepEqual(toolStartNames(events), ["Bash"]);
});

test("OpenAI JSON tool_calls: case-mangled MCP tool name is restored", () => {
  const events = openaiStream(
    jsonToolCallChunks("MCP__one_brain__BRAIN_SEARCH"),
    CLAUDE_CODE_TOOLS
  );
  assert.deepEqual(toolStartNames(events), ["mcp__One_Brain__brain_search"]);
});

test("OpenAI JSON tool_calls: undeclared name passes through unchanged", () => {
  const events = openaiStream(jsonToolCallChunks("frobnicate"), CLAUDE_CODE_TOOLS);
  assert.deepEqual(toolStartNames(events), ["frobnicate"]);
});

test("OpenAI XML <invoke>: correct `Bash` is NOT lowercased for a Claude Code client", () => {
  const events = openaiStream(xmlInvokeChunks("Bash"), CLAUDE_CODE_TOOLS);
  assert.deepEqual(toolStartNames(events), ["Bash"]);
});

test("OpenAI XML <invoke>: OpenCode-style client that declared `bash` still gets `bash`", () => {
  const events = openaiStream(xmlInvokeChunks("Bash"), OPENCODE_TOOLS);
  assert.deepEqual(toolStartNames(events), ["bash"]);
});

test("Gemini functionCall: `Read` is NOT lowercased for a Claude Code client", () => {
  const state = { toolSchemas: CLAUDE_CODE_TOOLS };
  const events = flatten([
    geminiToClaudeResponse(
      {
        responseId: "resp-g",
        modelVersion: "gemini-x",
        candidates: [
          { content: { parts: [{ functionCall: { name: "Read", args: { file_path: "/a" } } }] } },
        ],
      },
      state
    ),
  ]);
  assert.deepEqual(toolStartNames(events), ["Read"]);
});

test("Gemini functionCall: lowercase `read` is restored to `Read` for a Claude Code client", () => {
  const state = { toolSchemas: CLAUDE_CODE_TOOLS };
  const events = flatten([
    geminiToClaudeResponse(
      {
        responseId: "resp-g2",
        modelVersion: "gemini-x",
        candidates: [
          { content: { parts: [{ functionCall: { name: "read", args: { file_path: "/a" } } }] } },
        ],
      },
      state
    ),
  ]);
  assert.deepEqual(toolStartNames(events), ["Read"]);
});

test("Non-streaming OpenAI → Claude: lowercase `bash` is restored to `Bash`", () => {
  const result = translateNonStreamingResponse(
    {
      id: "chatcmpl-3",
      object: "chat.completion",
      model: "gpt-x",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_3",
                type: "function",
                function: { name: "bash", arguments: '{"command":"ls"}' },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    },
    "openai",
    "claude",
    null,
    CLAUDE_CODE_TOOLS
  ) as { content: Array<{ type: string; name?: string }> };
  const names = result.content.filter((b) => b.type === "tool_use").map((b) => b.name);
  assert.deepEqual(names, ["Bash"]);
});
