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

/**
 * An absolute file:// dynamic import is only safe when the bundler leaves it alone
 * (webpackIgnore): then Node's native import() loads the URL. Without the marker the bundler turns
 * it into an external require() of the URL string, which can never resolve (the 13b bug).
 * localFinalFallback.mjs keeps one deliberate webpackIgnore import of the archive module; its
 * store is file-based (signing key and archives on disk), so a second module instance is safe.
 */
const FILE_URL_IMPORT = /(import|require)\(\s*((?:\/\*[\s\S]*?\*\/\s*)*)["'`]file:\/\//g;

function bundledFileUrlImports(text: string): number {
  let count = 0;
  for (const match of text.matchAll(FILE_URL_IMPORT)) {
    const native = match[1] === "import" && /webpackIgnore:\s*true/.test(match[2] ?? "");
    if (!native) count += 1;
  }
  return count;
}

test("the rule catches the 13b form and allows a webpackIgnore native import", () => {
  assert.equal(
    bundledFileUrlImports('await import("file:///opt/x/localFinalFallback.mjs")'),
    1,
    "the pre-fix executor form"
  );
  assert.equal(bundledFileUrlImports('require("file:///opt/x/a.mjs")'), 1);
  assert.equal(
    bundledFileUrlImports('await import(\n  /* webpackIgnore: true */ "file:///opt/x/a.mjs"\n)'),
    0
  );
  assert.equal(bundledFileUrlImports('await import("../services/a.mjs")'), 0);
});

test("no runtime source has a file:// import the bundler would turn into require()", () => {
  const offenders: string[] = [];
  for (const file of [...sourceFiles("open-sse"), ...sourceFiles("src")]) {
    if (bundledFileUrlImports(fs.readFileSync(path.join(ROOT, file), "utf8")) > 0) {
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
