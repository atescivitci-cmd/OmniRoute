/**
 * 13b local reliability (2026-12-01): every direct request to ollama-local/qwen3.6:35b-a3b failed
 * in ~20 ms with HTTP 502 "Failed to load external module
 * file:///opt/homebrew/lib/node_modules/omniroute/open-sse/services/localFinalFallback.mjs:
 * Cannot find module" (11 calls on 2026-12-01 02:53-02:54Z, the only calls ever made to it).
 *
 * Cause: DefaultExecutor loaded the native local path with an absolute file:// specifier, carried
 * over from a hand-patched install (baseline 1c2c823). The production bundle compiles it into an
 * external require() of the URL string, which Node cannot resolve, while tsx (tests, dev) imports
 * the URL fine, so no test ever saw it. src/sse/handlers/chat.ts loaded localArchiveContinuation.mjs
 * the same way (never reached in production yet; it would have failed with 503
 * local_archive_unavailable). Both now use relative specifiers, which the bundler resolves into
 * the bundle like the static "./localFinalFallback.mjs" import in localArchiveRequest.ts already is.
 *
 * These tests read the source, because the failure exists only in the compiled bundle: a runtime
 * import under tsx succeeds either way.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dirname, "../..");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "__tests__") continue;
      out.push(...sourceFiles(rel));
    } else if (/\.(ts|tsx|mjs|js|cjs)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

test("no runtime source imports a module through an absolute file:// URL", () => {
  const offenders: string[] = [];
  for (const file of [...sourceFiles("open-sse"), ...sourceFiles("src")]) {
    const text = fs.readFileSync(path.join(ROOT, file), "utf8");
    if (/import\(\s*["'`]file:\/\//.test(text) || /require\(\s*["'`]file:\/\//.test(text)) {
      offenders.push(file);
    }
  }
  assert.deepEqual(offenders, []);
});

test("the native local executor and archive continuation load relative modules that exist", () => {
  const cases: Array<[string, RegExp]> = [
    ["open-sse/executors/default.ts", /import\(\s*"(\.{1,2}\/[^"]*localFinalFallback\.mjs)"\s*\)/],
    ["src/sse/handlers/chat.ts", /import\(\s*"(\.{1,2}\/[^"]*localArchiveContinuation\.mjs)"\s*\)/],
  ];
  for (const [file, pattern] of cases) {
    const match = pattern.exec(fs.readFileSync(path.join(ROOT, file), "utf8"));
    assert.ok(match, `${file} must import the module with a relative specifier`);
    const target = path.resolve(path.dirname(path.join(ROOT, file)), match[1]);
    assert.ok(fs.existsSync(target), `${file} -> ${match[1]} must exist (${target})`);
  }
});

test("the native local module exports what the executor calls", async () => {
  const mod = await import("../../open-sse/services/localFinalFallback.mjs");
  assert.equal(typeof mod.executeNativeLocal, "function");
  assert.equal(mod.LOCAL_MODEL, "qwen3.6:35b-a3b");
  const archive = await import("../../open-sse/services/localArchiveContinuation.mjs");
  assert.equal(typeof archive.prepareResidentContinuation, "function");
});
