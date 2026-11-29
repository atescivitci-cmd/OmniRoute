/**
 * Gemini returned [400] "Invalid JSON payload received. Unknown name \"prefixItems\"
 * at 'tools[0].function_declarations[3].parameters.properties[6].value.properties[0]
 * .value.items': Cannot find field." (live, 2026-11-28 20:49:57Z, three requests).
 *
 * Root cause: JSON Schema 2020-12 tuple validation (`prefixItems`, often paired with a
 * boolean `items: false`) is not part of the Gemini function-declaration schema subset,
 * and `cleanJSONSchemaForAntigravity` passed it through untouched, so `buildGeminiTools`
 * sent it upstream.
 *
 * Fix: convert `prefixItems` into a single `items` schema (the best member, chosen the
 * same way anyOf/oneOf are flattened) when no object `items` exists, drop boolean
 * `items`, and strip any leftover `prefixItems`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { cleanJSONSchemaForAntigravity } from "../../open-sse/translator/helpers/geminiHelper.ts";
import { buildGeminiTools } from "../../open-sse/translator/helpers/geminiToolsSanitizer.ts";

const tupleSchema = {
  type: "object",
  properties: {
    edits: {
      type: "object",
      properties: {
        ranges: {
          type: "array",
          items: {
            type: "array",
            prefixItems: [{ type: "integer" }, { type: "integer" }],
            items: false,
          },
        },
      },
    },
    pair: { type: "array", prefixItems: [{ type: "string" }, { type: "number" }] },
  },
};

test("buildGeminiTools never sends prefixItems (Claude- and OpenAI-shaped tools)", () => {
  const claudeTool = { name: "demo", description: "d", input_schema: tupleSchema };
  const openaiTool = { type: "function", function: { name: "demo2", parameters: tupleSchema } };
  for (const tool of [claudeTool, openaiTool]) {
    const out = JSON.stringify(buildGeminiTools([tool]));
    assert.ok(!out.includes("prefixItems"), `prefixItems must not reach Gemini: ${out}`);
    assert.ok(!/"items":(true|false)/.test(out), `boolean items must not reach Gemini: ${out}`);
  }
});

test("prefixItems becomes a single items schema so the array stays typed", () => {
  const cleaned = cleanJSONSchemaForAntigravity(tupleSchema) as {
    properties: {
      edits: { properties: { ranges: { items: { type: string; items: unknown } } } };
      pair: { type: string; items: { type: string } };
    };
  };
  const inner = cleaned.properties.edits.properties.ranges.items;
  assert.equal(inner.type, "array");
  assert.deepEqual(inner.items, { type: "integer" });
  assert.equal(cleaned.properties.pair.type, "array");
  assert.equal(typeof cleaned.properties.pair.items.type, "string");
});

test("an existing object items schema wins over prefixItems", () => {
  const cleaned = cleanJSONSchemaForAntigravity({
    type: "array",
    prefixItems: [{ type: "integer" }],
    items: { type: "string" },
  }) as { items: unknown; prefixItems?: unknown };
  assert.deepEqual(cleaned.items, { type: "string" });
  assert.equal(cleaned.prefixItems, undefined);
});

test("a property NAMED prefixItems is preserved", () => {
  const cleaned = cleanJSONSchemaForAntigravity({
    type: "object",
    properties: { prefixItems: { type: "string" } },
  }) as { properties: Record<string, unknown> };
  assert.deepEqual(cleaned.properties.prefixItems, { type: "string" });
});

test("input schema object is not mutated", () => {
  const input = JSON.parse(JSON.stringify(tupleSchema));
  cleanJSONSchemaForAntigravity(input);
  assert.deepEqual(input, tupleSchema);
});

// Review finding on #62: nullable tuple members (`anyOf: [T, null]`) must keep their type. The
// outer union must not wrap an unresolved inner union that keyword cleanup later deletes.
test("nullable tuple members keep their type (no empty items schema)", () => {
  const nullableInt = { anyOf: [{ type: "integer" }, { type: "null" }] };
  const cleaned = cleanJSONSchemaForAntigravity({
    type: "object",
    properties: { range: { type: "array", prefixItems: [nullableInt, nullableInt] } },
  }) as { properties: { range: { type: string; items: Record<string, unknown> } } };
  assert.equal(cleaned.properties.range.type, "array");
  assert.equal(cleaned.properties.range.items.type, "integer", JSON.stringify(cleaned));
  assert.equal(JSON.stringify(cleaned).includes("anyOf"), false);

  const mixed = cleanJSONSchemaForAntigravity({
    type: "array",
    prefixItems: [nullableInt, { anyOf: [{ type: "string" }, { type: "null" }] }],
  }) as { items: Record<string, unknown> };
  assert.ok(typeof mixed.items.type === "string", JSON.stringify(mixed));
});
