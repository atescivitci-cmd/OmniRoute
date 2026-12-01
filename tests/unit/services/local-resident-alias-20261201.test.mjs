/**
 * Native local path behind an Ollama alias (2026-12-01).
 *
 * Live finding after the 13b deploy (43750a9): every direct request to
 * ollama-local/qwen3.6:35b-a3b returned 503 resident_settle_timeout. Ollama had the pinned weights
 * resident, but under the alias cammy-chat:latest (an `ollama cp` copy: same manifest digest
 * 07d35212591f..., same blob, renderer, parser, parameters, no system prompt). Residency was matched
 * by name only, so the model looked absent. Loading qwen3.6:35b-a3b by its own name would put a
 * second ~23 GB copy in RAM, so the fix is to recognise the resident alias by the pinned digest and
 * send the request to Ollama under the resident name.
 *
 * Unchanged on purpose: the identity stays qwen3.6:35b-a3b everywhere except the one field sent to
 * Ollama (token-counter guards, response model, capacity checks); an alias with any other digest is
 * still not resident; two matching rows are still ambiguous; context, digest and origin changes
 * still refuse.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  LOCAL_MODEL,
  LOCAL_MODEL_DIGEST,
  DEFAULT_LOCAL_ORIGIN,
  readResidentCapacity,
  validateCapacity,
  residentModelName,
} from "../../../open-sse/services/localContext.mjs";
import {
  executeNativeLocal,
  buildNativeRequest,
} from "../../../open-sse/services/localFinalFallback.mjs";
import {
  prepareLocalContinuation,
  inferWithArchive,
} from "../../../open-sse/services/localArchiveContinuation.mjs";

const PINNED = "07d35212591fc27746f0a317c975a6d68754fb38e9053d82e25f06057af28522";
const ALIAS = "cammy-chat:latest";
const OTHER = "a".repeat(64);
const row = (name, digest = PINNED, context = 16384) => ({ name, digest, context_length: context });
const ps = (models) => async () => Response.json({ models });
const reason = (value) => (error) => {
  assert.equal(error.details?.reason, value);
  return true;
};

test("the pinned digest is the one the token counter already trusts", () => {
  assert.equal(LOCAL_MODEL_DIGEST, PINNED);
  const budget = fs.readFileSync(
    path.join(import.meta.dirname, "../../../open-sse/services/localTokenBudget.mjs"),
    "utf8"
  );
  assert.ok(budget.includes(`const MODEL_DIGEST = "${PINNED}"`));
});

test("an alias holding the pinned weights counts as resident, under its own name", async () => {
  const capacity = await readResidentCapacity(
    undefined,
    ps([row("nomic-embed-text:latest", OTHER, 2048), row(ALIAS)])
  );
  assert.equal(capacity.model, LOCAL_MODEL, "identity stays the pinned model");
  assert.equal(capacity.digest, PINNED);
  assert.equal(capacity.context, 16384);
  assert.equal(residentModelName(capacity), ALIAS);
});

test("the exact name is unchanged: no extra field, dispatch name is the model", async () => {
  const capacity = await readResidentCapacity(undefined, ps([row(LOCAL_MODEL)]));
  assert.deepEqual(capacity, {
    model: LOCAL_MODEL,
    context: 16384,
    digest: PINNED,
    origin: DEFAULT_LOCAL_ORIGIN,
  });
  assert.equal(residentModelName(capacity), LOCAL_MODEL);
});

test("an alias with any other digest is not the pinned model", async () => {
  await assert.rejects(
    readResidentCapacity(undefined, ps([row(ALIAS, OTHER)])),
    reason("model_not_resident")
  );
});

test("the exact name and an alias resident together stay ambiguous", async () => {
  await assert.rejects(
    readResidentCapacity(undefined, ps([row(LOCAL_MODEL), row(ALIAS)])),
    reason("model_residency_ambiguous")
  );
});

test("a resident name is only accepted for the pinned digest and a plain Ollama name", () => {
  const base = { model: LOCAL_MODEL, context: 16384, digest: PINNED, origin: DEFAULT_LOCAL_ORIGIN };
  assert.equal(residentModelName(validateCapacity({ ...base, residentName: ALIAS })), ALIAS);
  assert.throws(
    () => validateCapacity({ ...base, digest: OTHER, residentName: ALIAS }),
    reason("invalid_resident_metadata")
  );
  for (const bad of ["", "has space", "x".repeat(200), "../etc", 7])
    assert.throws(
      () => validateCapacity({ ...base, residentName: bad }),
      reason("invalid_resident_metadata"),
      String(bad)
    );
});

function nativeCall(models) {
  const sent = [];
  let gets = 0;
  const fetcher = async (url, init) => {
    if (init.method === "GET") {
      const value = typeof models === "function" ? models(++gets) : models;
      return Response.json({ models: value });
    }
    assert.equal(url, DEFAULT_LOCAL_ORIGIN + "/api/chat");
    sent.push(JSON.parse(init.body));
    return Response.json({
      done: true,
      done_reason: "stop",
      message: { role: "assistant", content: "READY" },
      eval_count: 1,
      prompt_eval_count: 10,
    });
  };
  return { sent, fetcher };
}
const executor = {
  buildUrl: () => DEFAULT_LOCAL_ORIGIN + "/v1/chat/completions",
  transformRequest: (_model, body) => body,
};
const input = {
  model: LOCAL_MODEL,
  body: { messages: [{ role: "user", content: "Reply READY" }], max_tokens: 60 },
  stream: false,
  clientHeaders: {},
};

test("native entry sends to the resident alias at its loaded context and answers as the pinned model", async () => {
  const { sent, fetcher } = nativeCall([row(ALIAS)]);
  const result = await executeNativeLocal(input, executor, fetcher);
  assert.equal(result.response.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].model, ALIAS, "never ask Ollama to load a second copy by name");
  assert.equal(sent[0].options.num_ctx, 16384, "same context as loaded, so no reload");
  const out = await result.response.json();
  assert.equal(out.model, LOCAL_MODEL);
  assert.equal(out.choices[0].message.content, "READY");
});

test("native entry uses the name that is resident at send time", async () => {
  const { sent, fetcher } = nativeCall((get) => [row(get === 1 ? ALIAS : LOCAL_MODEL)]);
  const result = await executeNativeLocal(input, executor, fetcher);
  assert.equal(result.response.status, 200);
  assert.equal(sent[0].model, LOCAL_MODEL);
});

test("native entry still refuses when the alias changes context between checks", async () => {
  const { sent, fetcher } = nativeCall((get) => [row(ALIAS, PINNED, get === 1 ? 16384 : 32768)]);
  const result = await executeNativeLocal(input, executor, fetcher);
  assert.equal(result.response.status, 503);
  assert.equal(sent.length, 0);
  assert.equal((await result.response.json()).error.details.reason, "resident_capacity_changed");
});

test("archive continuation sends to the resident alias too", async () => {
  const parent = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "local-alias-archive-"));
  const root = path.join(parent, "archive");
  try {
    const capacity = {
      model: LOCAL_MODEL,
      origin: DEFAULT_LOCAL_ORIGIN,
      context: 65536,
      digest: PINNED,
    };
    const headers = new Headers({
      "x-session-id": "alias-fixture-session",
      authorization: "Bearer SYNTHETIC_FIXTURE_ONLY",
    });
    const prepared = prepareLocalContinuation(
      { messages: [{ role: "user", content: "fixture task" }], max_tokens: 320 },
      { id: "fixture-owner" },
      headers,
      root,
      capacity,
      () => 1,
      true
    );
    headers.set("x-omniroute-local-archive", prepared.token);
    const request = buildNativeRequest({ stream: false }, prepared.body, capacity);
    const sent = [];
    const response = await inferWithArchive(
      request,
      { clientHeaders: headers, stream: false },
      DEFAULT_LOCAL_ORIGIN + "/api/chat",
      async (_url, init) => {
        assert.equal(init.method, "GET", "only metadata reads go through the plain fetcher");
        return Response.json({ models: [row(ALIAS, PINNED, 65536)] });
      },
      root,
      () => () => 1,
      async (_url, init) => {
        sent.push(JSON.parse(init.body));
        return Response.json({
          done: true,
          done_reason: "stop",
          message: { role: "assistant", content: "archive READY" },
          eval_count: 1,
          prompt_eval_count: 10,
        });
      }
    );
    assert.equal(response.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].model, ALIAS);
    assert.equal(request.model, LOCAL_MODEL, "the caller's request keeps the pinned identity");
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
