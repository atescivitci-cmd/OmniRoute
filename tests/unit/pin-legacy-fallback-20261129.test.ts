/**
 * Install-time continuity for the family-scoped context pin (R4 P3, PR #63).
 *
 * Before P3 the pin was stored under the plain session id. After install every live session's
 * family key (`<session>#pin-family:tools|chat`) is empty, so its first turn would skip the pin
 * and re-rank. For a request that depends on provider-held state (previous_response_id,
 * conversation, container) a re-rank onto another provider fails upstream. Fix: when the
 * family key has no row, fall back to the plain session record once (the old behaviour);
 * the first success then writes the family row.
 *
 * Also (LOW parity finding): the 3-failure auto-clear must clear the plain record too, as the
 * old code did, or same-terminal continuity still sees the cleared model.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-pin-legacy-fallback-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "pin-legacy-fallback-secret";

const { resetDbInstance } = await import("../../src/lib/db/core.ts");
const { getLastSessionModel, recordSessionModelUsage } =
  await import("../../src/lib/db/contextHandoffs.ts");
const pinKey = await import("../../open-sse/services/combo/contextPinKey.ts");
const { recordComboFailure } = await import("../../open-sse/services/combo/failureTracker.ts");

test.after(() => {
  resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

const COMBO = "ac-terminal-continuity";
const toolsBody = { tools: [{ name: "read_file" }], messages: [] };

test("an empty family key falls back to the plain session record (install-time sessions)", () => {
  recordSessionModelUsage("sess-legacy", COMBO, "codex/gpt-5.6-sol-max", "codex");
  const key = pinKey.contextPinSessionKey("sess-legacy", toolsBody);
  assert.equal(getLastSessionModel(key, COMBO), null, "family row is empty right after install");
  assert.equal(
    pinKey.readContextPin(key, COMBO, getLastSessionModel),
    "codex/gpt-5.6-sol-max",
    "the old pin is used once instead of re-ranking"
  );
});

test("a family row, once written, wins over the plain record", () => {
  recordSessionModelUsage("sess-both", COMBO, "github/claude-fable-5", "github");
  const key = pinKey.contextPinSessionKey("sess-both", toolsBody);
  recordSessionModelUsage(key, COMBO, "claude/claude-opus-4-8", "claude");
  assert.equal(pinKey.readContextPin(key, COMBO, getLastSessionModel), "claude/claude-opus-4-8");
});

test("no session means no pin", () => {
  assert.equal(pinKey.readContextPin(null, COMBO, getLastSessionModel), null);
});

test("the failure-streak auto-clear clears the family pin and the plain record", () => {
  recordSessionModelUsage("sess-clear", COMBO, "nvidia/kimi", "nvidia");
  const key = pinKey.contextPinSessionKey("sess-clear", toolsBody);
  recordSessionModelUsage(key, COMBO, "nvidia/kimi", "nvidia");
  let cleared = false;
  for (let i = 0; i < 5 && !cleared; i++) cleared = recordComboFailure(key, COMBO).pinClearedNow;
  assert.equal(cleared, true);
  assert.equal(getLastSessionModel(key, COMBO), null, "family pin cleared");
  assert.equal(getLastSessionModel("sess-clear", COMBO), null, "plain record cleared too");
});
