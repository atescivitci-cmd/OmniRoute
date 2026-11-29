/**
 * Gemini returned [400] "Invalid JSON payload received. Unknown name \"encrypted\" at
 * 'tools[0].function_declarations[5].parameters.properties[0].value': Cannot find field."
 * (live, 2026-11-29: a Codex request carrying an image, routed to
 * gemini/gemini-3-flash-preview).
 *
 * Root cause: `cleanJSONSchemaForAntigravity` stripped a DENYLIST of JSON-schema keywords,
 * so every new client-specific annotation (`encrypted`, and before it `strict`,
 * `prefixItems`, `multipleOf`, `enumDescriptions`, ...) reached Gemini until someone
 * added one more entry. Gemini's function-declaration schema is a closed OpenAPI 3.0
 * subset that rejects any unknown field.
 *
 * Fix: after the existing conversions, keep only the keywords Gemini's Schema accepts
 * (an allowlist) at every schema level: properties, items, nested objects.
 */
import test from "node:test";
import assert from "node:assert/strict";

import * as geminiHelper from "../../open-sse/translator/helpers/geminiHelper.ts";
import { buildGeminiTools } from "../../open-sse/translator/helpers/geminiToolsSanitizer.ts";

const { cleanJSONSchemaForAntigravity } = geminiHelper;
// Namespace access so the behavioural tests still run (and fail) on a base without the export.
const GEMINI_SUPPORTED_SCHEMA_KEYS: Set<string> =
  (geminiHelper as { GEMINI_SUPPORTED_SCHEMA_KEYS?: Set<string> }).GEMINI_SUPPORTED_SCHEMA_KEYS ??
  new Set<string>();

// Shaped like the live failure: property 0 of the parameters schema carries `encrypted`.
const liveShapedSchema = {
  type: "object",
  properties: {
    image: {
      type: "string",
      description: "Image payload",
      encrypted: true,
    },
    detail: { type: "string", enum: ["low", "high"] },
    nested: {
      type: "object",
      vendorHint: { anything: 1 },
      properties: {
        blob: { type: "string", encrypted: { scheme: "aes" } },
        list: {
          type: "array",
          items: { type: "object", encrypted: true, properties: { id: { type: "integer" } } },
        },
      },
      required: ["blob"],
    },
  },
  required: ["image"],
};

function collectKeys(node: unknown, out: Set<string>, insideProperties = false): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectKeys(item, out);
    return;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (!insideProperties) out.add(key);
    if (key === "enum" || key === "required") continue;
    collectKeys(value, out, !insideProperties && key === "properties");
  }
}

test("buildGeminiTools never sends `encrypted` (OpenAI- and Claude-shaped tools)", () => {
  const openaiTool = {
    type: "function",
    function: { name: "view_image", parameters: liveShapedSchema },
  };
  const claudeTool = { name: "view_image2", description: "d", input_schema: liveShapedSchema };
  for (const tool of [openaiTool, claudeTool]) {
    const out = JSON.stringify(buildGeminiTools([tool]));
    assert.ok(!out.includes("encrypted"), `encrypted must not reach Gemini: ${out}`);
    assert.ok(!out.includes("vendorHint"), `unknown keys must not reach Gemini: ${out}`);
  }
});

test("every schema keyword left after cleaning is in the Gemini allowlist", () => {
  const cleaned = cleanJSONSchemaForAntigravity(liveShapedSchema);
  const keys = new Set<string>();
  collectKeys(cleaned, keys);
  for (const key of keys) {
    assert.ok(GEMINI_SUPPORTED_SCHEMA_KEYS.has(key), `unexpected schema keyword: ${key}`);
  }
});

test("allowlisting keeps the structure and the supported keywords intact", () => {
  const cleaned = cleanJSONSchemaForAntigravity(liveShapedSchema) as {
    properties: Record<string, Record<string, unknown>>;
    required: string[];
  };
  assert.deepEqual(cleaned.properties.image, { type: "string", description: "Image payload" });
  assert.deepEqual(cleaned.properties.detail, { type: "string", enum: ["low", "high"] });
  assert.deepEqual(cleaned.required, ["image"]);
  const nested = cleaned.properties.nested as {
    properties: Record<string, Record<string, unknown>>;
    required: string[];
  };
  assert.deepEqual(nested.properties.blob, { type: "string" });
  assert.deepEqual(nested.required, ["blob"]);
  assert.deepEqual(nested.properties.list, {
    type: "array",
    items: { type: "object", properties: { id: { type: "integer" } } },
  });
});

test("user property NAMES that collide with keywords are never stripped", () => {
  const cleaned = cleanJSONSchemaForAntigravity({
    type: "object",
    properties: {
      encrypted: { type: "boolean", description: "whether to encrypt" },
      pattern: { type: "string", pattern: "^a" },
    },
    required: ["encrypted"],
  }) as { properties: Record<string, Record<string, unknown>>; required: string[] };
  assert.deepEqual(cleaned.properties.encrypted, {
    type: "boolean",
    description: "whether to encrypt",
  });
  assert.deepEqual(cleaned.properties.pattern, { type: "string", pattern: "^a" });
  assert.deepEqual(cleaned.required, ["encrypted"]);
});

test("enum values are data, not schema, and are never filtered", () => {
  const cleaned = cleanJSONSchemaForAntigravity({
    type: "object",
    properties: { mode: { type: "string", enum: ["encrypted", "strict", "title"] } },
  }) as { properties: { mode: { enum: string[] } } };
  assert.deepEqual(cleaned.properties.mode.enum, ["encrypted", "strict", "title"]);
});
